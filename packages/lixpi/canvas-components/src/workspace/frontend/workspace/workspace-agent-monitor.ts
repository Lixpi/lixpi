import {
    type AgentOrchestrationOptions,
    type AgentHarnessInventoryEntry,
    type ConversationChildTrace,
    type ConversationEvent,
    type ConversationLaunchChoice,
    type ConversationParticipant,
    type ConversationSessionCommandRecord,
    type ConversationSessionReadRequest,
    type ConversationSessionStatus,
    type ConversationSnapshot,
    type ConversationTaskReport,
} from '@lixpi/constants'
import {
    type WorkspaceConversationPorts,
} from './workspace-conversation-controller.ts'

export type WorkspaceAgentMonitorSession = {
    conversation: ConversationSnapshot
    status?: ConversationSessionStatus
    participants: ConversationParticipant[]
    commands: ConversationSessionCommandRecord[]
    reports: ConversationTaskReport[]
    events: ConversationEvent[]
    historyComplete: boolean
    error?: string
}

export type WorkspaceAgentMonitorState = {
    sessions: WorkspaceAgentMonitorSession[]
    harnesses: AgentHarnessInventoryEntry[]
    inventoryUnavailable: boolean
    profiles: ConversationLaunchChoice[]
    enrolledProfiles: AgentOrchestrationOptions['profiles']
    profilesUnavailable: boolean
    loading: boolean
    error?: string
}

const refreshIntervalMs = 15_000
const eventBatchMs = 200
const concurrentSessions = 4
const pageSize = 100

type History = Pick<WorkspaceAgentMonitorSession, 'events' | 'historyComplete'> & { cursor: number }
type ConversationAddress = Pick<ConversationSnapshot, 'workspaceId' | 'conversationAssetId'>

const addressKey = ({
    workspaceId,
    conversationAssetId,
}: ConversationAddress): string => JSON.stringify([workspaceId, conversationAssetId])
const childAddress = (trace: ConversationChildTrace): ConversationAddress => ({
    workspaceId: trace.childWorkspaceId,
    conversationAssetId: trace.childConversationAssetId,
})

const emptyState = (): WorkspaceAgentMonitorState => ({
    sessions: [],
    harnesses: [],
    inventoryUnavailable: false,
    profiles: [],
    enrolledProfiles: [],
    profilesUnavailable: false,
    loading: true,
})

const blankSession = (conversation: ConversationSnapshot): WorkspaceAgentMonitorSession => ({
    conversation,
    participants: [],
    commands: [],
    reports: [],
    events: [],
    historyComplete: false,
})

const accessLost = (error: unknown): boolean =>
    error instanceof Error && /(?:ACCESS_DENIED|PERMISSION_DENIED|NOT_FOUND|UNAUTHORIZED|ACCOUNT_ADMISSION_DENIED)/u.test(error.message)

export class WorkspaceAgentMonitor {
    private readonly listeners = new Set<() => void>()
    private readonly history = new Map<string, History>()
    private readonly revoked = new Set<string>()
    private readonly changedSessions = new Set<string>()
    private readonly changedChildren = new Set<string>()
    private readonly childSubscriptions = new Map<string, () => void>()
    private readonly unlisted = new Set<string>()
    private current = emptyState()
    private unsubscribe?: () => void
    private pollTimer?: ReturnType<typeof setTimeout>
    private eventTimer?: ReturnType<typeof setTimeout>
    private pending?: Promise<void>
    private enrollmentUnavailable = false
    private fullRefresh = false
    private disposed = false

    constructor(
        private readonly workspaceId: string,
        private readonly ports: WorkspaceConversationPorts,
    ) {}

    get state(): WorkspaceAgentMonitorState {
        return this.current
    }

    onChange(listener: () => void): () => void {
        this.listeners.add(listener)

        return () => this.listeners.delete(listener)
    }

    async listModelProfiles(
        workspaceId: string,
        conversationAssetId: string,
        generation: number,
        cursor: string,
    ) {
        const status = await this.ports.session?.status({
            protocolVersion: 1,
            workspaceId,
            conversationAssetId,
            cursor,
        })

        if (
            this.disposed
            || status?.sessionGeneration !== generation
            || !status.modelConfiguration?.canSelect
        )
            throw new Error('Model profiles are unavailable for this session.')

        return status.modelConfiguration
    }

    async selectModelConfiguration(
        workspaceId: string,
        conversationAssetId: string,
        sessionGeneration: number,
        profileId?: string,
    ): Promise<void> {
        const session = this.ports.session

        if (
            !session
            || this.disposed
        )
            throw new Error('The conversation is unavailable.')

        const result = await session.command({
            protocolVersion: 1,
            workspaceId,
            conversationAssetId,
            sessionGeneration,
            commandId: crypto.randomUUID(),
            command: {
                kind: 'select-model-configuration',
                ...(profileId && { profileId }),
            },
        })

        if (result.status === 'rejected')
            throw new Error(result.error.message)

        await this.refresh()
    }

    async start(): Promise<void> {
        if (this.disposed)
            return

        this.schedulePoll()
        await this.refresh()
    }

    async refresh(): Promise<void> {
        if (this.disposed)
            return

        this.bind()
        this.fullRefresh = true
        await this.drain()
    }

    destroy(): void {
        this.disposed = true
        this.unsubscribe?.()
        this.unsubscribe = undefined

        for (const dispose of this.childSubscriptions.values())
            dispose()

        this.childSubscriptions.clear()
        clearTimeout(this.pollTimer)
        clearTimeout(this.eventTimer)
        this.listeners.clear()
        this.history.clear()
        this.changedSessions.clear()
        this.changedChildren.clear()
        this.unlisted.clear()
        this.revoked.clear()
        this.current = {
            ...emptyState(),
            loading: false,
        }
    }

    private bind(): void {
        if (
            this.unsubscribe
            || !this.ports.subscribeWorkspace
        )
            return

        try {
            this.unsubscribe = this.ports.subscribeWorkspace(
                this.workspaceId,
                this.receive,
                () => void this.refresh(),
            )
        } catch {
            // A snapshot and replay still recover the state while live delivery is unavailable.
        }
    }

    private schedulePoll(): void {
        clearTimeout(this.pollTimer)
        this.pollTimer = setTimeout(async () => {
            await this.refresh()

            if (!this.disposed)
                this.schedulePoll()
        }, refreshIntervalMs)
    }

    private receive = (event: ConversationEvent): void => {
        if (event.workspaceId === this.workspaceId)
            this.queueEvent(event)
    }

    private queueEvent(event: ConversationEvent): void {
        if (this.disposed)
            return

        const id = event.conversationAssetId
        const key = addressKey(event)

        if (
            event.type === 'session.lifecycle.changed'
            && ['clearing', 'cleared'].includes(event.payload.state)
        ) {
            this.revoked.add(key)
            this.forget(event)
            this.publish(
                this.current.sessions.filter(session => addressKey(session.conversation) !== key),
            )

            return
        }

        if (
            (event.type === 'message.delta' && event.payload.offset >= 512)
            || this.revoked.has(key)
            || event.eventSeq <= (this.history.get(key)?.cursor ?? 0)
        )
            return

        if (event.workspaceId === this.workspaceId)
            this.changedSessions.add(id)
        else
            this.changedChildren.add(key)

        if (!this.eventTimer)
            this.eventTimer = setTimeout(() => {
                this.eventTimer = undefined
                void this.drain()
            }, eventBatchMs)
    }

    private async drain(): Promise<void> {
        if (this.pending) {
            await this.pending

            return
        }

        this.pending = this.syncPending()

        try {
            await this.pending
        } finally {
            this.pending = undefined
        }
    }

    private async syncPending(): Promise<void> {
        while (
            !this.disposed
            && (this.fullRefresh || this.changedSessions.size || this.changedChildren.size)
        ) {
            const full = this.fullRefresh
            this.fullRefresh = false
            const changed = [...this.changedSessions]
            this.changedSessions.clear()
            const changedChildren = new Set(this.changedChildren)
            this.changedChildren.clear()

            try {
                await this.sync(
                    full,
                    changed,
                    changedChildren,
                )
            } catch (error) {
                if (this.disposed)
                    return

                if (accessLost(error)) {
                    this.history.clear()
                    this.unlisted.clear()
                    this.current = emptyState()
                }

                this.publish(this.current.sessions, 'Could not refresh workspace agent sessions.')
            }
        }
    }

    private async sync(
        full: boolean,
        changed: string[],
        changedChildren: ReadonlySet<string>,
    ): Promise<void> {
        const previous = new Map(
            this.current.sessions.filter(row => row.conversation.workspaceId === this.workspaceId).map(
                row => [row.conversation.conversationAssetId, row],
            ),
        )
        const listed = full ? await this.pages(async cursor => {
            const page = await this.ports.list({
                protocolVersion: 1,
                workspaceId: this.workspaceId,
                cursor,
                limit: pageSize,
            })

            return {
                items: page.conversations,
                cursor: page.cursor,
            }
        }) : []

        if (this.disposed)
            return

        const inventory = full ? this.readInventory() : undefined

        if (
            full
            && this.ports.enrolledAgentProfiles
        ) {
            try {
                const options = await this.ports.enrolledAgentProfiles()

                if (this.disposed)
                    return

                this.current = {
                    ...this.current,
                    enrolledProfiles: options.profiles,
                }
                this.enrollmentUnavailable = !options.enrollmentAvailable
            } catch {
                if (this.disposed)
                    return

                this.current = {
                    ...this.current,
                    enrolledProfiles: [],
                }
                this.enrollmentUnavailable = true
            }
        }

        const snapshots = new Map(
            listed.filter(row => row.workspaceId === this.workspaceId).map(row => [row.conversationAssetId, row]),
        )
        const ids = new Set(full ? [...snapshots.keys(), ...this.unlisted, ...changed] : changed)
        const rows = full ? new Map<string, WorkspaceAgentMonitorSession>() : new Map(previous)

        for (const id of snapshots.keys())
            this.unlisted.delete(id)

        const primary = (id: string): ConversationAddress => ({
            workspaceId: this.workspaceId,
            conversationAssetId: id,
        })
        const requested = [...ids].filter(
            id => !this.revoked.has(
                addressKey(
                    primary(id),
                ),
            ),
        )

        for (
            let offset = 0;
            offset < requested.length
            && !this.disposed;
            offset += concurrentSessions
        ) {
            const results = await Promise.all(
                requested.slice(offset, offset + concurrentSessions).map(async id => {
                    const row = await this.readSession(
                        primary(id),
                        snapshots.get(id),
                        previous.get(id),
                    )

                    return {
                        id,
                        row,
                    }
                }),
            )

            if (this.disposed)
                return

            for (const {
                id,
                row,
            } of results) {
                if (
                    !row
                    || this.revoked.has(
                        addressKey(
                            primary(id),
                        ),
                    )
                ) {
                    rows.delete(id)
                    this.forget(
                        primary(id),
                    )

                    continue
                }

                rows.set(id, row)

                if (
                    !snapshots.has(id)
                    && !previous.has(id)
                )
                    this.unlisted.add(id)
            }
        }

        if (full) {
            for (const id of previous.keys()) {
                if (!rows.has(id))
                    this.forget(
                        primary(id),
                    )
            }
        }

        const roots = [...rows.values()].filter(
            row => !this.revoked.has(
                addressKey(row.conversation),
            ),
        )
        const linked = await this.linkedSessions(
            roots,
            full,
            changedChildren,
        )
        this.publish([...roots, ...linked])
        await inventory
    }

    private async readInventory(): Promise<void> {
        if (!this.ports.agentHarnessInventory)
            return

        let harnesses: AgentHarnessInventoryEntry[] = []
        let inventoryUnavailable = false

        try {
            harnesses = await this.ports.agentHarnessInventory()
        } catch {
            inventoryUnavailable = true
        }

        if (this.disposed)
            return

        this.current = {
            ...this.current,
            harnesses,
            inventoryUnavailable,
        }
        this.notify()
    }

    private async readSession(
        address: ConversationAddress,
        snapshot?: ConversationSnapshot,
        previous?: WorkspaceAgentMonitorSession,
    ): Promise<WorkspaceAgentMonitorSession | undefined> {
        const scope: ConversationSessionReadRequest = {
            protocolVersion: 1,
            ...address,
        }
        const key = addressKey(scope)

        try {
            const conversation = await this.readSnapshot(scope)

            if (
                !conversation
                || this.disposed
                || this.revoked.has(key)
            )
                return undefined

            const session = this.ports.session

            if (!session)
                return blankSession(conversation)

            if (scope.workspaceId !== this.workspaceId)
                this.bindChild(scope)

            const [status, participants, history] = await Promise.all([
                session.status(scope),
                this.pages(async cursor => {
                    const page = await session.participants({
                        ...scope,
                        cursor,
                        limit: pageSize,
                    })

                    return {
                        items: page.participants,
                        cursor: page.cursor,
                    }
                }),
                this.replay(scope, conversation.eventSeq),
            ])

            if (
                status.lifecycle === 'clearing'
                || status.lifecycle === 'cleared'
            ) {
                this.revoked.add(key)

                return undefined
            }

            if (
                this.disposed
                || this.revoked.has(key)
            )
                return undefined

            const refreshRecords = !previous
                || previous.error
                || history.cursor !== this.history.get(key)?.cursor
            const [commands, reports] = refreshRecords ? await Promise.all([
                this.pages(async cursor => {
                    const page = await session.activity({
                        ...scope,
                        cursor,
                        limit: pageSize,
                    })

                    return {
                        items: page.commands,
                        cursor: page.cursor,
                    }
                }),
                this.pages(async cursor => {
                    const page = await session.reports({
                        ...scope,
                        cursor,
                        limit: pageSize,
                    })

                    return {
                        items: page.reports,
                        cursor: page.cursor,
                    }
                }),
            ]) : [previous.commands, previous.reports]

            if (
                this.disposed
                || this.revoked.has(key)
            )
                return undefined

            this.history.set(key, history)

            return {
                conversation,
                status,
                participants,
                commands,
                reports,
                events: history.events,
                historyComplete: history.historyComplete && history.cursor >= conversation.eventSeq,
            }
        } catch (error) {
            if (
                accessLost(error)
                || (!snapshot && !previous)
            )
                return undefined

            return {
                ...(previous ?? blankSession(snapshot!)),
                error: 'Could not refresh this agent session.',
            }
        }
    }

    private async readSnapshot(scope: ConversationSessionReadRequest): Promise<ConversationSnapshot | undefined> {
        let snapshot: ConversationSnapshot | undefined
        const key = addressKey(scope)
        const childTraces = await this.pages(async childTraceCursor => {
            const page = await this.ports.get({
                ...scope,
                includeChildTraces: true,
                childTraceCursor,
            })

            if (
                !page
                || addressKey(page) !== key
            )
                throw new Error('CONVERSATION_NOT_FOUND')

            snapshot ??= page

            return {
                items: page.childTraces ?? [],
                cursor: page.childTraceCursor,
            }
        })

        return (
            snapshot && {
                ...snapshot,
                childTraces,
                childTraceCursor: undefined,
            }
        )
    }

    private async linkedSessions(
        roots: WorkspaceAgentMonitorSession[],
        full: boolean,
        changed: ReadonlySet<string>,
    ): Promise<WorkspaceAgentMonitorSession[]> {
        const visited = new Set(
            roots.map(row => addressKey(row.conversation)),
        )
        const previous = new Map(
            this.current.sessions.map(row => [addressKey(row.conversation), row]),
        )
        const reachable = [...roots]

        for (const parent of reachable) {
            if (this.disposed)
                return []

            for (const trace of parent.conversation.childTraces ?? []) {
                const address = childAddress(trace)
                const key = addressKey(address)

                if (
                    visited.has(key)
                    || this.revoked.has(key)
                )
                    continue

                visited.add(key)
                const cached = previous.get(key)
                const row = full
                    || changed.has(key)
                    || !cached
                    ? await this.readSession(
                        address,
                        undefined,
                        cached,
                    )
                    : cached

                if (
                    row
                    && !this.revoked.has(key)
                )
                    reachable.push(row)
                else
                    this.forget(address)
            }
        }

        return reachable.slice(roots.length)
    }

    private bindChild(address: ConversationAddress): void {
        const key = addressKey(address)

        if (this.childSubscriptions.has(key))
            return

        try {
            this.childSubscriptions.set(
                key,
                this.ports.subscribe(
                    address.workspaceId,
                    address.conversationAssetId,
                    event => {
                        if (
                            this.childSubscriptions.has(key)
                            && addressKey(event) === key
                        )
                            this.queueEvent(event)
                    },
                    () => void this.refresh(),
                ),
            )
        } catch {
            // The bounded workspace poll still rechecks the exact authorized child.
        }
    }

    private removeChildSubscription(key: string): void {
        const dispose = this.childSubscriptions.get(key)
        this.childSubscriptions.delete(key)
        this.changedChildren.delete(key)
        dispose?.()
    }

    private async replay(
        scope: ConversationSessionReadRequest,
        target: number,
    ): Promise<History> {
        const previous = this.history.get(
            addressKey(scope),
        )
        const history = previous ?? {
            events: [],
            cursor: 0,
            historyComplete: true,
        }

        if (history.cursor === target)
            return history

        let cursor = history.cursor
        const events = [...history.events]

        while (!this.disposed) {
            const page = await this.ports.replay({
                ...scope,
                afterEventSeq: cursor,
                limit: pageSize,
            })

            if (page.snapshotRequired)
                return {
                    events: cursor > page.eventSeq ? [] : events,
                    cursor: page.eventSeq,
                    historyComplete: false,
                }

            for (const event of page.events) {
                if (event.eventSeq <= cursor)
                    continue

                if (
                    event.eventSeq !== cursor + 1
                    || event.workspaceId !== scope.workspaceId
                    || event.conversationAssetId !== scope.conversationAssetId
                )
                    return {
                        events,
                        cursor: page.eventSeq,
                        historyComplete: false,
                    }

                cursor = event.eventSeq

                if (event.type !== 'message.delta')
                    events.push(event)
                else if (event.payload.offset < 512)
                    events.push({
                        ...event,
                        payload: {
                            ...event.payload,
                            text: event.payload.text.slice(0, 512 - event.payload.offset),
                        },
                    })
            }

            if (
                !page.hasMore
                || cursor >= target
            )
                return {
                    events,
                    cursor,
                    historyComplete: history.historyComplete,
                }

            if (!page.events.length)
                return {
                    events,
                    cursor,
                    historyComplete: false,
                }
        }

        return history
    }

    private async pages<T>(read: (cursor?: string) => Promise<{
        items: T[]
        cursor?: string
    }>): Promise<T[]> {
        const items: T[] = []
        const seen = new Set<string>()
        let cursor: string | undefined

        while (!this.disposed) {
            const page = await read(cursor)
            items.push(...page.items)

            if (!page.cursor)
                break

            if (seen.has(page.cursor))
                throw new Error('Pagination cursor did not advance.')

            seen.add(page.cursor)
            cursor = page.cursor
        }

        return items
    }

    private forget(address: ConversationAddress): void {
        if (address.workspaceId === this.workspaceId) {
            this.changedSessions.delete(address.conversationAssetId)
            this.unlisted.delete(address.conversationAssetId)
        }

        const key = addressKey(address)
        this.removeChildSubscription(key)
        this.history.delete(key)
    }

    private publish(
        sessions: WorkspaceAgentMonitorSession[],
        error?: string,
    ): void {
        if (this.disposed)
            return

        const available = new Map(
            sessions.filter(
                row => !this.revoked.has(
                    addressKey(row.conversation),
                ),
            ).map(row => [addressKey(row.conversation), row]),
        )
        const reachable = new Map(
            [...available].filter(([, row]) => row.conversation.workspaceId === this.workspaceId),
        )

        for (const row of reachable.values()) {
            for (const trace of row.conversation.childTraces ?? []) {
                const key = addressKey(
                    childAddress(trace),
                )
                const linked = available.get(key)

                if (
                    linked
                    && !reachable.has(key)
                )
                    reachable.set(key, linked)
            }
        }

        for (const row of this.current.sessions) {
            if (
                row.conversation.workspaceId !== this.workspaceId
                && !reachable.has(
                    addressKey(row.conversation),
                )
            )
                this.forget(row.conversation)
        }

        for (const key of this.childSubscriptions.keys()) {
            if (!reachable.has(key)) {
                this.removeChildSubscription(key)
                this.history.delete(key)
            }
        }

        sessions = [...reachable.values()]
        const profiles = new Map<string, ConversationLaunchChoice>()
        let profilesUnavailable = this.enrollmentUnavailable || Boolean(error)

        for (const session of sessions) {
            if (
                session.error
                || session.status?.launchChoicesUnavailable
            ) {
                profilesUnavailable = true

                continue
            }

            for (const choice of session.status?.launchChoices ?? [])
                profiles.set(
                    JSON.stringify([choice.runnerId, choice.profileId, choice.authMode]),
                    choice,
                )
        }

        this.current = {
            ...this.current,
            sessions: sessions.sort(
                (a, b) =>
                    b.conversation.updatedAt - a.conversation.updatedAt || a.conversation.conversationAssetId.localeCompare(b.conversation.conversationAssetId),
            ),
            profiles: [...profiles.values()],
            profilesUnavailable,
            loading: false,
            error,
        }

        this.notify()
    }

    private notify(): void {
        for (const listener of this.listeners)
            listener()
    }
}
