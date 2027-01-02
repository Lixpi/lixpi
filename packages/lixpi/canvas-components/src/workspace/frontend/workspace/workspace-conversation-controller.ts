import {
    CONVERSATION_DEFAULT_PARTICIPANT_ID,
    conversationModelPreferencesEqual,
    type AgentLocalModelDescriptor,
    type AgentOrchestrationOptions,
    type AgentHarnessInventoryEntry,
    type ConversationAcknowledgement,
    type ConversationCreateRequest,
    type ConversationEvent,
    type ConversationGetRequest,
    type ConversationListRequest,
    type ConversationMessageNode,
    type ConversationHumanAction,
    type ConversationHumanActionResult,
    type ConversationMessage,
    type ConversationMessagesPage,
    type ConversationMessagesRequest,
    type ConversationQueueRequest,
    type ConversationReference,
    type ConversationReplay,
    type ConversationReplayRequest,
    type ConversationSettings,
    type ConversationSettingsRequest,
    type ConversationSnapshot,
    type ConversationStopRequest,
    type ConversationSubmitRequest,
    type ConversationOperationSummary,
} from '@lixpi/constants'
import {
    WorkspaceConversationSession,
    canAddressConversationParticipant,
    type WorkspaceConversationSessionPorts,
} from './workspace-conversation-session.ts'
import {
    type WorkspaceAgentConfigurationPorts,
} from './workspace-agent-configuration.ts'

export type WorkspaceConversationPorts = {
    activeArtifact?: (workspaceId: string) => Pick<ConversationSubmitRequest, 'canvasId' | 'documentId'>
    session?: WorkspaceConversationSessionPorts
    agentConfiguration?: WorkspaceAgentConfigurationPorts
    agentHarnessInventory?: () => Promise<AgentHarnessInventoryEntry[]>
    enrolledAgentProfiles?: () => Promise<AgentOrchestrationOptions>
    listLocalReasoningModels?: () => Promise<AgentLocalModelDescriptor[]>
    subscribeWorkspace?: (
        workspaceId: string,
        receive: (event: ConversationEvent) => void,
        reconnected: () => void,
    ) => () => void
    rename?: (
        workspaceId: string,
        conversationAssetId: string,
        title: string,
    ) => Promise<void>
    create: (request: ConversationCreateRequest) => Promise<ConversationSnapshot>
    list: (request: ConversationListRequest) => Promise<{
        conversations: ConversationSnapshot[]
        cursor?: string
    }>
    get: (request: ConversationGetRequest) => Promise<ConversationSnapshot>
    messages?: (request: ConversationMessagesRequest) => Promise<ConversationMessagesPage>
    submit: (request: ConversationSubmitRequest) => Promise<ConversationAcknowledgement>
    settings: (request: ConversationSettingsRequest) => Promise<ConversationSnapshot>
    stop: (request: ConversationStopRequest) => Promise<unknown>
    queue: (request: ConversationQueueRequest) => Promise<unknown>
    replay: (request: ConversationReplayRequest) => Promise<ConversationReplay>
    subscribe: (
        workspaceId: string,
        conversationAssetId: string,
        receive: (event: ConversationEvent) => void,
        reconnected?: () => void,
    ) => () => void
}

// How often a message waiting for a new conversation's inherited lead is sent
// again, and how long it waits before reporting that the lead is still starting.
const inheritedLeadPollMs = 1000
const inheritedLeadWaitMs = 120_000

class ConversationSubmissionCancelled extends Error {}

export class WorkspaceConversationController {
    conversations: ConversationSnapshot[] = []
    current?: ConversationSnapshot
    error = ''
    submitting = false
    // The name of the inherited lead a submitted message is waiting for.
    waitingForLead?: string
    selecting = false
    loadingEarlier = false
    readonly operations = new Map<string, ConversationOperationSummary>()
    readonly session?: WorkspaceConversationSession
    pendingSubmission?: ConversationSubmitRequest
    private readonly listeners = new Set<() => void>()
    private subscription?: () => void
    private generation = 0
    private destroyed = false
    private replaying?: Promise<void>
    private readonly buffered = new Map<number, ConversationEvent>()
    private readonly activeKey: string
    private readonly reservations = new Set<string>()
    private recoveryError?: string
    private snapshotNeeded = false

    constructor(
        readonly workspaceId: string,
        private readonly userId: string,
        readonly ports: WorkspaceConversationPorts,
        private readonly storage: Pick<Storage, 'getItem' | 'setItem'>,
        private readonly createId: () => string,
    ) {
        this.activeKey = `lixpi:conversation-active:${userId}:${workspaceId}`

        if (ports.session)
            this.session = new WorkspaceConversationSession(
                workspaceId,
                userId,
                ports.session,
                storage,
                createId,
                this.changedSession,
            )
    }

    onChange(listener: () => void): () => void {
        this.listeners.add(listener)

        return () => this.listeners.delete(listener)
    }

    async initialize(legacyConversationId?: string): Promise<void> {
        try {
            let cursor: string | undefined

            do {
                const page = await this.ports.list({
                    protocolVersion: 1,
                    workspaceId: this.workspaceId,
                    ...(cursor ? { cursor } : {}),
                    limit: 100,
                })

                if (this.destroyed)
                    return

                this.conversations.push(
                    ...page.conversations.filter(
                        item => !this.conversations.some(existing => existing.conversationAssetId === item.conversationAssetId),
                    ),
                )
                cursor = page.cursor
            } while (cursor)

            let saved: string | null = null

            try {
                saved = this.storage.getItem(this.activeKey)
            } catch {}

            await this.restoreSelection([saved, legacyConversationId])
        } catch (error) {
            this.failRecovery(error)
        }
    }

    async refreshList(): Promise<void> {
        try {
            const conversations: ConversationSnapshot[] = []
            let cursor: string | undefined

            do {
                const page = await this.ports.list({
                    protocolVersion: 1,
                    workspaceId: this.workspaceId,
                    limit: 100,
                    ...(cursor ? { cursor } : {}),
                })

                if (this.destroyed)
                    return

                conversations.push(...page.conversations)
                cursor = page.cursor
            } while (cursor)

            this.conversations = conversations.map(item => (item.conversationAssetId === this.current?.conversationAssetId ? this.current : item))

            for (const item of conversations)
                this.reservations.delete(item.conversationAssetId)

            if (
                this.current
                && this.reservations.has(this.current.conversationAssetId)
            )
                this.conversations.unshift(this.current)

            this.clearRecoveryError()

            if (
                !this.current
                && !this.selecting
                && !this.submitting
            ) {
                let selected: string | null = null

                try {
                    selected = this.storage.getItem(this.activeKey)
                } catch {}

                await this.restoreSelection([selected])
            }

            this.emit()
        } catch (error) {
            this.failRecovery(error)
        }
    }

    async rename(title: string): Promise<void> {
        if (
            !this.current
            || !this.ports.rename
        )
            return

        try {
            await this.ports.rename(
                this.workspaceId,
                this.current.conversationAssetId,
                title,
            )
            await this.refresh(this.current.conversationAssetId)
        } catch (error) {
            this.fail(error)
        }
    }

    isUnread(snapshot: ConversationSnapshot): boolean {
        if (snapshot.conversationAssetId === this.current?.conversationAssetId)
            return false

        try {
            return snapshot.eventSeq > Number(this.storage.getItem(`${this.activeKey}:read:${snapshot.conversationAssetId}`) ?? 0)
        } catch {
            return false
        }
    }

    saveScroll(
        conversationAssetId: string,
        position: number,
    ): void {
        try {
            this.storage.setItem(
                `${this.activeKey}:scroll:${conversationAssetId}`,
                String(position),
            )
        } catch {}
    }

    readScroll(conversationAssetId: string): number | undefined {
        try {
            const value = this.storage.getItem(`${this.activeKey}:scroll:${conversationAssetId}`)

            return value === null ? undefined : Number(value)
        } catch {
            return undefined
        }
    }

    async create(forSubmission = false): Promise<void> {
        if (
            this.destroyed
            || (this.submitting && !forSubmission)
        )
            return

        try {
            const snapshot = await this.ports.create({
                protocolVersion: 1,
                workspaceId: this.workspaceId,
                clientConversationId: this.createId(),
            })

            if (this.destroyed)
                return

            this.conversations.unshift(snapshot)
            this.reservations.add(snapshot.conversationAssetId)
            await this.select(snapshot.conversationAssetId, forSubmission)
        } catch (error) {
            this.fail(error)
        }
    }

    async select(
        conversationAssetId: string,
        forSubmission = false,
    ): Promise<boolean> {
        if (
            this.submitting
            && !forSubmission
        )
            return false

        const generation = ++this.generation

        this.selecting = true
        this.session?.attach()
        this.subscription?.()
        this.subscription = undefined
        this.buffered.clear()
        this.operations.clear()
        this.snapshotNeeded = false
        this.replaying = undefined
        this.loadingEarlier = false
        this.error = ''
        this.emit()

        try {
            this.subscription = this.ports.subscribe(
                this.workspaceId,
                conversationAssetId,
                event => {
                    if (generation === this.generation)
                        this.receive(event)
                },
            )
            const snapshot = await this.ports.get({
                protocolVersion: 1,
                workspaceId: this.workspaceId,
                conversationAssetId,
            })

            if (
                this.destroyed
                || generation !== this.generation
            )
                return false

            this.current = snapshot
            this.session?.attach(conversationAssetId)
            this.mergeOperations(snapshot.operations ?? [])
            this.markRead()
            this.pendingSubmission = this.readPending(conversationAssetId)

            try {
                this.storage.setItem(this.activeKey, conversationAssetId)
            } catch {}

            this.emit()
            await this.recover()

            return true
        } catch (error) {
            if (generation === this.generation)
                this.fail(error)

            return false
        } finally {
            if (generation === this.generation) {
                this.selecting = false
                this.emit()
            }
        }
    }

    private async restoreSelection(preferred: Array<string | null | undefined>): Promise<void> {
        const candidates = new Set([
            ...preferred,
            this.conversations[0]?.conversationAssetId,
        ])

        for (const conversationAssetId of candidates) {
            if (
                !conversationAssetId
                || this.destroyed
            )
                continue

            if (!(await this.select(conversationAssetId)))
                continue

            if (
                this.current
                && !this.conversations.some(item => item.conversationAssetId === conversationAssetId)
            ) {
                this.reservations.add(conversationAssetId)
                this.conversations.unshift(this.current)
            }

            this.emit()

            return
        }

        this.emit()
    }

    reportSubmissionError(error: Error): void {
        if (!(error instanceof ConversationSubmissionCancelled))
            this.fail(error)
    }

    get pendingHumanAction(): {
        interruptId: string
        action: ConversationHumanAction
    } | undefined {
        const run = this.current?.run

        if (
            run?.state === 'waiting-input'
            && run.interruptId
            && run.humanAction?.userId === this.userId
        )
            return {
                interruptId: run.interruptId,
                action: run.humanAction,
            }

        return undefined
    }

    async completeHumanAction(
        interruptId: string,
        result: ConversationHumanActionResult,
    ): Promise<void> {
        const current = this.current
        const pending = this.pendingHumanAction

        if (
            !current
            || !pending
            || pending.interruptId !== interruptId
        )
            throw new Error('This action is no longer active.')

        const response = {
            file: 'Selected a file.',
            attestation: 'Confirmed the subject identity.',
            'provider-verification': 'Completed provider verification.',
            download: 'Started the media download.',
            'workspace-export': 'Started the workspace export.',
        }

        await this.submit(
            {
                type: 'aiUserMessage',
                content: [{
                    type: 'paragraph',
                    content: [{
                        type: 'text',
                        text: response[pending.action.kind],
                    }],
                }],
            },
            [],
            current.settings.models,
            result,
        )
    }

    async submit(
        fragment: ConversationMessageNode,
        references: ConversationReference[],
        models: ConversationSettings['models'],
        humanActionResult?: ConversationHumanActionResult,
    ): Promise<void> {
        if (this.submitting)
            throw new Error('A message is awaiting acknowledgement.')

        if (this.selecting)
            throw new Error('The selected conversation is loading.')

        if (
            this.pendingHumanAction
            && !humanActionResult
        )
            throw new Error('Use the requested action in this conversation to continue.')

        if (
            this.session?.status
            && this.session.status.lifecycle !== 'active'
        )
            throw new Error('Start a new conversation to send messages.')

        if (references.length > 24) {
            this.error = 'Attach at most 24 references to one message.'
            this.emit()

            throw new Error(this.error)
        }

        const target = this.ports.activeArtifact?.(this.workspaceId)
        this.submitting = true
        this.error = ''
        this.emit()

        try {
            if (!this.current)
                await this.create(true)

            if (this.destroyed)
                throw new ConversationSubmissionCancelled('The chat closed before the message could be sent.')

            if (!this.current)
                throw new Error(this.error || 'A conversation could not be created.')

            const conversationAssetId = this.current.conversationAssetId
            const generation = this.generation
            const requireSelectedConversation = (): void => {
                if (
                    this.destroyed
                    || generation !== this.generation
                    || this.current?.conversationAssetId !== conversationAssetId
                )
                    throw new ConversationSubmissionCancelled('The chat changed before the message could be sent.')
            }

            // Preferences are settings only. They never pre-create generation work.
            if (!conversationModelPreferencesEqual(models, this.current.settings.models))
                await this.changeSettings({ models })

            requireSelectedConversation()
            const selectedRecipient = this.session?.recipientParticipantId

            if (
                selectedRecipient
                && !humanActionResult
                && (!this.session?.currentRecipient || !canAddressConversationParticipant(this.session.currentRecipient))
            )
                throw new Error('The selected participant is unavailable. Choose another recipient.')

            const routedParticipant = selectedRecipient
                ?? this.session?.lead?.participantId
                ?? CONVERSATION_DEFAULT_PARTICIPANT_ID
            const interruptId = this.current.run?.state === 'waiting-input'
                && (humanActionResult || routedParticipant === CONVERSATION_DEFAULT_PARTICIPANT_ID)
                ? this.current.run.interruptId
                : undefined
            const recipientParticipantId = interruptId
                && this.session?.status
                ? CONVERSATION_DEFAULT_PARTICIPANT_ID
                : selectedRecipient
            const request: ConversationSubmitRequest = {
                protocolVersion: 1,
                ...target,
                workspaceId: this.workspaceId,
                conversationAssetId,
                clientMessageId: this.createId(),
                fragment: structuredClone(fragment),
                references: structuredClone(references),
                settingsRevision: this.current.settingsRevision,
                ...(humanActionResult ? { humanActionResult } : {}),
                ...(recipientParticipantId ? { recipientParticipantId } : {}),
                ...(interruptId ? { interruptId } : {}),
            }
            const previous = this.pendingSubmission
            this.pendingSubmission = previous
                && previous.conversationAssetId === conversationAssetId
                && previous.canvasId === request.canvasId
                && previous.documentId === request.documentId
                && JSON.stringify(previous.fragment) === JSON.stringify(fragment)
                && previous.interruptId === request.interruptId
                && previous.recipientParticipantId === request.recipientParticipantId
                && JSON.stringify(previous.humanActionResult) === JSON.stringify(request.humanActionResult)
                && JSON.stringify(previous.references) === JSON.stringify(references)
                ? previous
                : request
            const submission = this.pendingSubmission
            this.writePending(conversationAssetId, submission)
            let acknowledgement = await this.deliver(conversationAssetId, submission)
            requireSelectedConversation()
            const waitUntil = Date.now() + inheritedLeadWaitMs

            // A new conversation's inherited lead may still be starting. The
            // same message is sent again once the API has promoted it.
            while (
                acknowledgement.status === 'rejected'
                && acknowledgement.error.code === 'CONVERSATION_INHERITED_LEAD_PENDING'
                && Date.now() < waitUntil
            ) {
                this.waitingForLead = this.session?.status?.inheritedLead?.displayName ?? 'Lead agent'
                this.emit()
                await new Promise(resolve => setTimeout(resolve, inheritedLeadPollMs))
                requireSelectedConversation()
                await this.session?.refresh()
                requireSelectedConversation()
                acknowledgement = await this.deliver(conversationAssetId, submission)
                requireSelectedConversation()
            }

            this.waitingForLead = undefined

            if (acknowledgement.status === 'rejected') {
                this.pendingSubmission = undefined
                this.writePending(conversationAssetId)

                throw new Error(acknowledgement.error.message)
            }

            this.pendingSubmission = undefined
            this.writePending(conversationAssetId)

            try {
                await this.refresh(conversationAssetId)
            } catch (error) {
                this.fail(error)
            }
        } catch (error) {
            if (
                !(error instanceof ConversationSubmissionCancelled)
                && !this.destroyed
            )
                this.fail(error)

            throw error
        } finally {
            this.submitting = false
            this.waitingForLead = undefined
            this.emit()
        }
    }

    // Sends one submission. After a lost reply, the conversation is read back
    // to learn whether the API accepted it.
    private async deliver(
        conversationAssetId: string,
        request: ConversationSubmitRequest,
    ): Promise<ConversationAcknowledgement> {
        try {
            return await this.ports.submit(request)
        } catch (error) {
            const snapshot = await this.ports.get({
                protocolVersion: 1,
                workspaceId: this.workspaceId,
                conversationAssetId,
                clientMessageId: request.clientMessageId,
            })

            if (!snapshot.acknowledgement)
                throw error

            return snapshot.acknowledgement
        }
    }

    async changeSettings(patch: Partial<ConversationSettings>): Promise<void> {
        if (!this.current)
            return

        const snapshot = await this.ports.settings({
            protocolVersion: 1,
            workspaceId: this.workspaceId,
            conversationAssetId: this.current.conversationAssetId,
            expectedRevision: this.current.settingsRevision,
            patch,
        })

        if (snapshot.conversationAssetId === this.current?.conversationAssetId)
            this.install(snapshot)
    }

    async stop(): Promise<void> {
        if (!this.current?.run)
            return

        try {
            await this.ports.stop({
                protocolVersion: 1,
                workspaceId: this.workspaceId,
                conversationAssetId: this.current.conversationAssetId,
                runId: this.current.run.runId,
                clientCommandId: this.createId(),
            })
            await this.refresh(this.current.conversationAssetId)
        } catch (error) {
            this.fail(error)
        }
    }

    async queue(
        action: 'cancel-message' | 'resume',
        turnIds: string[] = [],
    ): Promise<void> {
        if (!this.current)
            return

        try {
            await this.ports.queue({
                protocolVersion: 1,
                workspaceId: this.workspaceId,
                conversationAssetId: this.current.conversationAssetId,
                expectedRevision: this.current.queueRevision,
                clientCommandId: this.createId(),
                action,
                turnIds,
            })
            await this.refresh(this.current.conversationAssetId)
        } catch (error) {
            this.fail(error)
        }
    }

    async loadEarlier(): Promise<void> {
        const current = this.current

        if (
            !current?.messageCursor
            || !this.ports.messages
            || this.loadingEarlier
            || this.selecting
        )
            return

        const generation = this.generation
        const cursor = current.messageCursor
        this.loadingEarlier = true
        this.error = ''
        this.emit()

        try {
            const page = await this.ports.messages({
                protocolVersion: 1,
                workspaceId: this.workspaceId,
                conversationAssetId: current.conversationAssetId,
                cursor,
                limit: 50,
            })

            if (
                this.destroyed
                || generation !== this.generation
                || this.current?.conversationAssetId !== current.conversationAssetId
            )
                return

            this.current.messages = this.mergeMessages(page.messages, this.current.messages)
            this.mergeOperations(page.operations ?? [])

            if (this.current.messageCursor === cursor)
                this.current.messageCursor = page.cursor
        } catch (error) {
            if (generation === this.generation)
                this.fail(error)
        } finally {
            if (generation === this.generation) {
                this.loadingEarlier = false
                this.emit()
            }
        }
    }

    async recover(): Promise<void> {
        if (this.session?.status?.lifecycle === 'cleared')
            return

        if (this.replaying)
            return await this.replaying

        const generation = this.generation
        const run = async () => {
            if (!this.current)
                return

            let more = true

            while (
                more
                && !this.destroyed
                && generation === this.generation
            ) {
                const result = await this.ports.replay({
                    protocolVersion: 1,
                    workspaceId: this.workspaceId,
                    conversationAssetId: this.current.conversationAssetId,
                    afterEventSeq: this.current.eventSeq,
                    limit: 100,
                })

                if (
                    generation !== this.generation
                    || this.destroyed
                )
                    return

                if (result.snapshotRequired) {
                    await this.session?.refresh()
                    await this.refresh(this.current.conversationAssetId)

                    return
                }

                for (const event of result.events)
                    this.buffered.set(event.eventSeq, event)

                this.drain()
                more = result.hasMore

                if (
                    more
                    && !result.events.length
                )
                    throw new Error('Conversation replay did not advance.')
            }

            if (
                this.snapshotNeeded
                && this.current
                && generation === this.generation
            )
                await this.refresh(this.current.conversationAssetId)
        }
        this.replaying = run()

        try {
            await this.replaying

            if (
                this.current
                && generation === this.generation
            )
                this.clearRecoveryError()
        } catch (error) {
            this.failRecovery(error)
        } finally {
            if (generation === this.generation)
                this.replaying = undefined
        }
    }

    destroy(): void {
        this.destroyed = true
        this.session?.attach()
        this.generation++
        this.subscription?.()
        this.listeners.clear()
        this.buffered.clear()
    }

    private receive(event: ConversationEvent): void {
        if (
            this.destroyed
            || event.workspaceId !== this.workspaceId
            || event.conversationAssetId !== this.current?.conversationAssetId
            || event.eventSeq <= this.current.eventSeq
        )
            return

        this.buffered.set(event.eventSeq, event)
        this.drain()

        if (this.buffered.size)
            void this.recover()
    }

    private drain(): void {
        if (!this.current)
            return

        for (const sequence of this.buffered.keys())
            if (sequence <= this.current.eventSeq)
                this.buffered.delete(sequence)

        let event = this.buffered.get(this.current.eventSeq + 1)

        while (event) {
            this.buffered.delete(event.eventSeq)
            this.current.eventSeq = event.eventSeq
            this.session?.receive(event)

            if (this.session?.historyRevoked) {
                event = this.buffered.get(this.current.eventSeq + 1)

                continue
            }

            if (event.type === 'message.delta') {
                const payload = event.payload
                const message = this.current.messages.find(message => message.messageId === payload.messageId)

                if (
                    message
                    && message.text.length === event.payload.offset
                )
                    message.text += event.payload.text
                else if (
                    !message
                    && event.payload.offset === 0
                )
                    this.current.messages.push({
                        messageId: event.payload.messageId,
                        turnId: event.turnId ?? '',
                        role: 'assistant',
                        text: event.payload.text,
                        complete: false,
                        createdAt: event.createdAt,
                    })
                else
                    void this.refreshSafely(this.current.conversationAssetId)
            } else if (event.type === 'message.completed') {
                const payload = event.payload
                this.current.messages = this.mergeMessages(this.current.messages, [payload])
            } else if (event.type === 'run.state') {
                const run = event.payload

                if (
                    !this.current.run
                    || event.payload.epoch >= this.current.run.epoch
                ) {
                    this.current.run = event.payload
                    this.current.queuedTurns = this.current.queuedTurns.filter(turn => turn.turnId !== run.turnId)
                    void this.refreshSafely(this.current.conversationAssetId)
                }
            } else if (event.type === 'settings.changed') {
                if (event.payload.revision > this.current.settingsRevision) {
                    this.current.settings = event.payload.settings
                    this.current.settingsRevision = event.payload.revision
                }
            } else if (event.type === 'operation.status') {
                this.mergeOperations([{
                    ...event.payload,
                    outputAssetIds: event.payload.state === 'succeeded' ? event.payload.outputAssetIds : {},
                }])
                const operation = event.payload

                if (!this.current.messages.some(message => message.messageId === operation.responseMessageId))
                    this.current.messages = this.mergeMessages(
                        this.current.messages,
                        [{
                            messageId: operation.responseMessageId,
                            turnId: operation.turnId,
                            role: 'assistant',
                            text: '',
                            complete: false,
                            createdAt: operation.createdAt,
                        }],
                    )
            } else if (event.type === 'output.committed') {
                const operation = this.operations.get(event.payload.operationId)

                if (operation)
                    this.mergeOperations([{
                        ...operation,
                        outputAssetIds: {
                            ...operation.outputAssetIds,
                            [event.payload.outputSlot]: event.payload.assetId,
                        },
                        updatedAt: Math.max(operation.updatedAt, event.createdAt),
                    }])
                else
                    void this.refreshSafely(this.current.conversationAssetId)
            } else if (event.type === 'error')
                this.error = event.payload.message
            else if (event.type === 'queue.state') {
                const queue = event.payload

                if (event.payload.revision >= this.current.queueRevision) {
                    this.current.queueRevision = event.payload.revision
                    this.current.queuePaused = event.payload.paused
                    this.current.queuedTurns = this.current.queuedTurns.filter(turn => queue.turnIds.includes(turn.turnId))
                }

                void this.refreshSafely(this.current.conversationAssetId)
            } else if (event.type === 'message.accepted')
                void this.refreshSafely(this.current.conversationAssetId)

            event = this.buffered.get(this.current.eventSeq + 1)
        }

        this.emit()
    }

    private async refresh(conversationAssetId: string): Promise<void> {
        const snapshot = await this.ports.get({
            protocolVersion: 1,
            workspaceId: this.workspaceId,
            conversationAssetId,
        })

        if (
            !this.destroyed
            && snapshot.conversationAssetId === this.current?.conversationAssetId
            && snapshot.eventSeq >= this.current.eventSeq
        ) {
            this.snapshotNeeded = false
            this.install(snapshot)
        }
    }

    private readonly changedSession = (): void => {
        if (
            this.session?.historyRevoked
            && this.current
        ) {
            const conversationAssetId = this.current.conversationAssetId
            this.clearLocalHistory(this.current)
            this.conversations = this.conversations.map(snapshot => (snapshot.conversationAssetId === conversationAssetId ? this.current! : snapshot))
            this.operations.clear()
            this.pendingSubmission = undefined
            this.writePending(conversationAssetId)

            if (this.session.status?.lifecycle === 'cleared') {
                this.subscription?.()
                this.subscription = undefined
                this.buffered.clear()
            }
        }

        this.emit()
    }

    private clearLocalHistory(snapshot: ConversationSnapshot): void {
        snapshot.messages = []
        snapshot.messageCursor = undefined
        snapshot.run = undefined
        snapshot.operations = []
        snapshot.queuedTurns = []
        snapshot.documentRevision = 0
    }

    private install(snapshot: ConversationSnapshot): void {
        if (
            snapshot.conversationAssetId === this.current?.conversationAssetId
            && snapshot.eventSeq < this.current.eventSeq
        )
            return

        if (snapshot.conversationAssetId === this.current?.conversationAssetId) {
            const ids = new Set(
                this.current.messages.map(message => message.messageId),
            )
            const overlaps = snapshot.messages.some(message => ids.has(message.messageId))
            snapshot.messages = this.mergeMessages(this.current.messages, snapshot.messages)

            if (overlaps)
                snapshot.messageCursor = this.current.messageCursor
        }

        if (this.session?.historyRevoked)
            this.clearLocalHistory(snapshot)

        this.current = snapshot
        this.mergeOperations(snapshot.operations ?? [])
        this.conversations = this.conversations.map(item => (item.conversationAssetId === snapshot.conversationAssetId ? snapshot : item))
        this.emit()
    }

    private mergeOperations(incoming: ConversationOperationSummary[]): void {
        for (const operation of incoming) {
            const previous = this.operations.get(operation.operationId)
            const latest = previous
                && previous.updatedAt > operation.updatedAt
                ? previous
                : operation
            this.operations.set(
                operation.operationId,
                {
                    operationId: latest.operationId,
                    turnId: latest.turnId,
                    responseMessageId: latest.responseMessageId,
                    operationKey: latest.operationKey,
                    ...(latest.executionId ? { executionId: latest.executionId } : {}),
                    ...(latest.stepId ? { stepId: latest.stepId } : {}),
                    ...(latest.stepLabel ? { stepLabel: latest.stepLabel } : {}),
                    state: latest.state,
                    outputAssetIds: {
                        ...previous?.outputAssetIds,
                        ...operation.outputAssetIds,
                    },
                    ...(latest.error ? { error: latest.error } : {}),
                    createdAt: latest.createdAt,
                    updatedAt: latest.updatedAt,
                },
            )
        }

        if (this.current)
            this.current.operations = [...this.operations.values()]
    }

    private mergeMessages(
        earlier: ConversationMessage[],
        later: ConversationMessage[],
    ): ConversationMessage[] {
        const messages = new Map(
            earlier.map(message => [message.messageId, message]),
        )

        for (const message of later)
            messages.set(
                message.messageId,
                {
                    ...messages.get(message.messageId),
                    ...message,
                },
            )

        return [...messages.values()].sort((left, right) => {
            const leftOrder = left.orderKey ?? left.messageId
            const rightOrder = right.orderKey ?? right.messageId

            return leftOrder < rightOrder
                ? -1
                : leftOrder > rightOrder
                    ? 1
                    : left.createdAt - right.createdAt
        })
    }

    private async refreshSafely(conversationAssetId: string): Promise<void> {
        this.snapshotNeeded = true

        try {
            await this.refresh(conversationAssetId)
        } catch (error) {
            if (conversationAssetId === this.current?.conversationAssetId)
                this.fail(error)
        }
    }

    private readPending(conversationAssetId: string): ConversationSubmitRequest | undefined {
        try {
            const raw = this.storage.getItem(`${this.activeKey}:pending:${conversationAssetId}`)
            const value = raw ? (JSON.parse(raw) as ConversationSubmitRequest) : undefined

            return value?.workspaceId === this.workspaceId
                && value.conversationAssetId === conversationAssetId
                && value.protocolVersion === 1
                ? value
                : undefined
        } catch {
            return undefined
        }
    }

    private writePending(
        conversationAssetId: string,
        request?: ConversationSubmitRequest,
    ): void {
        try {
            this.storage.setItem(
                `${this.activeKey}:pending:${conversationAssetId}`,
                JSON.stringify(request ?? null),
            )
        } catch {}
    }

    private fail(error: unknown): void {
        this.error = error instanceof Error ? error.message : 'Conversation connection failed.'
        this.emit()
    }

    private failRecovery(error: unknown): void {
        this.recoveryError = error instanceof Error ? error.message : 'Conversation connection failed.'
        this.fail(error)
    }

    private clearRecoveryError(): void {
        if (
            this.recoveryError
            && this.error === this.recoveryError
        ) {
            this.error = ''
            this.emit()
        }

        this.recoveryError = undefined
    }

    private emit(): void {
        if (!this.destroyed) {
            this.markRead()
            this.listeners.forEach(listener => listener())
        }
    }

    private markRead(): void {
        if (this.current) try {
            this.storage.setItem(
                `${this.activeKey}:read:${this.current.conversationAssetId}`,
                String(this.current.eventSeq),
            )
        } catch {}
    }
}
