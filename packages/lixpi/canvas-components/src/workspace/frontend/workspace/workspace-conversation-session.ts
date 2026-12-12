import {
    CONVERSATION_DEFAULT_PARTICIPANT_ID,
    type AgentOrchestrationParticipantScope,
    type ConversationActivityPage,
    type ConversationEvent,
    type ConversationRun,
    type ConversationLaunchChoice,
    type ConversationNativeAgentActivityPage,
    type ConversationNativeAgentActivityReadRequest,
    type ConversationNativeAgentTreePage,
    type ConversationNativeAgentTreeReadRequest,
    type ConversationApprovalRequest,
    type ConversationApprovalResponse,
    type ConversationPendingApproval,
    type AgentFileGrantSelection,
    type ConversationParticipant,
    type ConversationParticipantsPage,
    type ConversationReportsPage,
    type ConversationSessionAcknowledgement,
    type ConversationSessionCommand,
    type ConversationSessionCommandRequest,
    type ConversationSessionReadRequest,
    type ConversationSessionStatus,
} from '@lixpi/constants'

export type WorkspaceConversationSessionPorts = {
    approvals?: (request: ConversationApprovalRequest) => Promise<ConversationApprovalResponse>
    participants: (request: ConversationSessionReadRequest) => Promise<ConversationParticipantsPage>
    status: (request: ConversationSessionReadRequest) => Promise<ConversationSessionStatus>
    activity: (request: ConversationSessionReadRequest) => Promise<ConversationActivityPage>
    nativeAgents?: (request: ConversationNativeAgentTreeReadRequest) => Promise<ConversationNativeAgentTreePage>
    nativeAgentActivity?: (request: ConversationNativeAgentActivityReadRequest) => Promise<ConversationNativeAgentActivityPage>
    reports: (request: ConversationSessionReadRequest) => Promise<ConversationReportsPage>
    command: (request: ConversationSessionCommandRequest) => Promise<ConversationSessionAcknowledgement>
    revokeHistory?: (conversationAssetId: string) => void
    browserAgent?: {
        readonly available: boolean
        open: (signal: AbortSignal) => Promise<void>
        failureMessage?: (error: unknown) => string
    }
    openPreferences?: (scope: Omit<AgentOrchestrationParticipantScope, 'kind' | 'organizationId'> & { participantName: string }) => void
}

const lifecycleOrder = ['active', 'closing', 'closed', 'clearing', 'cleared'] as const

export const canAddressConversationParticipant = (participant: ConversationParticipant): boolean =>
    participant.state !== 'terminating' && participant.state !== 'terminated'

type SessionContext = Readonly<{
    conversationAssetId: string
}>

export class WorkspaceConversationSession {
    participants: ConversationParticipant[] = []
    approvals: ConversationPendingApproval[] = []
    status?: ConversationSessionStatus
    activity?: ConversationActivityPage
    reports?: ConversationReportsPage
    recipientParticipantId?: string
    unreadReports = 0
    feedback = ''
    sending = false
    readingActivity = false
    private context?: SessionContext
    private refreshTask?: Promise<void>
    private approvalTimer?: ReturnType<typeof setTimeout>
    private nativeApprovalRun?: string
    private claudeLaunch?: AbortController
    private refreshAgain = false
    private readReportSeq = 0
    private readonly reportNotices = new Set<number>()
    private readonly pendingCommands = new Map<string, ConversationSessionCommandRequest>()
    private reportRead = 0

    constructor(
        private readonly workspaceId: string,
        private readonly userId: string,
        private readonly ports: WorkspaceConversationSessionPorts,
        private readonly storage: Pick<Storage, 'getItem' | 'setItem'>,
        private readonly createId: () => string,
        private readonly changed: () => void,
    ) {}

    attach(conversationAssetId?: string): void {
        if (this.context?.conversationAssetId === conversationAssetId)
            return

        this.stopApprovalPolling()
        this.claudeLaunch?.abort()
        this.claudeLaunch = undefined
        this.context = conversationAssetId ? { conversationAssetId } : undefined
        this.nativeApprovalRun = undefined
        this.refreshTask = undefined
        this.refreshAgain = false
        this.status = undefined
        this.approvals = []
        this.participants = []
        this.activity = undefined
        this.reports = undefined
        this.recipientParticipantId = undefined
        this.readReportSeq = 0
        this.reportRead += 1
        this.reportNotices.clear()
        this.unreadReports = 0
        this.pendingCommands.clear()
        this.feedback = ''
        this.sending = false
        this.readingActivity = false

        if (this.context)
            void this.refresh()
    }

    observeNativeRun = (
        conversationAssetId: string,
        run?: Pick<ConversationRun, 'runId' | 'epoch' | 'continuationEpoch' | 'state'>,
    ): void => {
        const context = this.context

        if (
            !context
            || context.conversationAssetId !== conversationAssetId
        )
            return

        const next = run
            && (run.state === 'running' || run.state === 'waiting-tools')
            ? `${run.runId}:${run.epoch}:${run.continuationEpoch}`
            : undefined

        if (next === this.nativeApprovalRun)
            return

        this.nativeApprovalRun = next
        this.approvals = this.approvals.filter(item => item.participantId !== CONVERSATION_DEFAULT_PARTICIPANT_ID)
        this.scheduleApprovalRefresh(context)
    }

    private stopApprovalPolling(): void {
        clearTimeout(this.approvalTimer)
        this.approvalTimer = undefined
    }

    private scheduleApprovalRefresh(context: SessionContext): void {
        this.stopApprovalPolling()
        const status = this.status
        const approvals = this.ports.approvals

        if (
            this.context !== context
            || status?.lifecycle !== 'active'
            || !approvals
        )
            return

        const waiting = this.nativeApprovalRun || this.participants.some(
            participant =>
                participant.harness === 'codex' && participant.state === 'available' && participant.execution?.activeAttemptId && participant.supportedOperations?.includes('approval'),
        )

        if (!waiting)
            return

        this.approvalTimer = setTimeout(
            async () => {
                const reply = await approvals({
                    ...this.request(context),
                    sessionGeneration:status.sessionGeneration,
                    kind:"list",
                }).catch(() => undefined)

                if (
                    this.context !== context
                    || this.status !== status
                    || this.approvalTimer !== timer
                )
                    return

                this.approvals = reply?.status === "ok" ? reply.approvals.filter(item => item.expiresAt > Date.now()) : []
                this.changed()
                this.scheduleApprovalRefresh(context)
            },
            3000,
        )
        const timer = this.approvalTimer
    }

    private request(context: SessionContext): ConversationSessionReadRequest {
        return {
            protocolVersion: 1,
            workspaceId: this.workspaceId,
            conversationAssetId: context.conversationAssetId,
        }
    }

    get lead(): ConversationParticipant | undefined {
        return this.participants.find(participant => participant.participantId === this.status?.leadParticipantId)
    }

    get currentRecipient(): ConversationParticipant | undefined {
        return this.recipientParticipantId
            ? this.participants.find(participant => participant.participantId === this.recipientParticipantId)
            : this.lead
    }

    get hasMultipleParticipants(): boolean {
        return this.participants.some(participant => participant.participantId !== CONVERSATION_DEFAULT_PARTICIPANT_ID)
    }

    get historyRevoked(): boolean {
        return this.status?.lifecycle === 'clearing' || this.status?.lifecycle === 'cleared'
    }

    get canOpenPreferences(): boolean {
        return Boolean(this.ports.openPreferences)
    }

    get canOpenClaudeCode(): boolean {
        return Boolean(this.context && this.status?.lifecycle === 'active' && this.ports.browserAgent?.available)
    }

    get openingClaudeCode(): boolean {
        return Boolean(this.claudeLaunch)
    }

    async openClaudeCode(): Promise<void> {
        if (
            !this.canOpenClaudeCode
            || this.claudeLaunch
            || !this.ports.browserAgent
        )
            return

        const launch = new AbortController()
        this.claudeLaunch = launch
        this.feedback = ''
        this.changed()

        try {
            await this.ports.browserAgent.open(launch.signal)

            if (!launch.signal.aborted)
                this.feedback = 'Claude Code opened in a new tab.'
        } catch (error) {
            if (!launch.signal.aborted)
                this.feedback = this.ports.browserAgent.failureMessage?.(error) ?? 'Could not open Claude Code. Try again.'
        } finally {
            if (this.claudeLaunch === launch) {
                this.claudeLaunch = undefined
                this.changed()
            }
        }
    }

    openPreferences(participant: ConversationParticipant): void {
        const context = this.context
        const status = this.status

        if (
            !context
            || !status
        )
            return

        this.ports.openPreferences?.({
            workspaceId: this.workspaceId,
            conversationAssetId: context.conversationAssetId,
            sessionGeneration: status.sessionGeneration,
            participantId: participant.participantId,
            participantName: participant.displayName,
        })
    }

    selectRecipient(participantId: string): void {
        if (
            participantId
            && !this.participants.some(participant => participant.participantId === participantId && canAddressConversationParticipant(participant))
        )
            return

        this.recipientParticipantId = participantId || undefined
        this.changed()
    }

    refresh(): Promise<void> {
        if (this.refreshTask) {
            this.refreshAgain = true

            return this.refreshTask
        }

        const context = this.context

        if (!context)
            return Promise.resolve()

        const run = async (): Promise<void> => {
            try {
                do {
                    this.refreshAgain = false
                    const request = this.request(context)
                    const [status, initial] = await Promise.all([
                        this.ports.status(request),
                        this.ports.participants(request),
                    ])

                    if (this.context !== context)
                        return

                    const participants: ConversationParticipant[] = []
                    const seenCursors = new Set<string>()
                    let page = initial

                    while (page.sessionGeneration === status.sessionGeneration) {
                        participants.push(...page.participants)

                        if (
                            !page.cursor
                            || seenCursors.has(page.cursor)
                        )
                            break

                        seenCursors.add(page.cursor)
                        page = await this.ports.participants({
                            ...request,
                            cursor: page.cursor,
                        })

                        if (this.context !== context)
                            return
                    }

                    const approvalList = status.lifecycle === "active"
                        && this.ports.approvals
                        ? await this.ports.approvals({
                            ...request,
                            sessionGeneration:status.sessionGeneration,
                            kind:"list",
                        }).catch(() => undefined)
                        : undefined

                    if (this.context !== context)
                        return

                    const previous = this.status

                    if (
                        previous
                        && (status.sessionGeneration < previous.sessionGeneration || (status.sessionGeneration === previous.sessionGeneration && lifecycleOrder.indexOf(status.lifecycle) < lifecycleOrder.indexOf(previous.lifecycle)))
                    )
                        continue

                    const generationChanged = previous?.sessionGeneration !== status.sessionGeneration
                    this.status = status
                    this.participants = participants
                    this.approvals = approvalList?.status === 'ok' ? approvalList.approvals : []
                    this.scheduleApprovalRefresh(context)

                    for (const [key, pending] of this.pendingCommands) {
                        const command = pending.command

                        if (
                            command.kind === 'request-child'
                            && participants.some(item => item.participantId === command.childParticipantId)
                        )
                            this.pendingCommands.delete(key)
                    }

                    if (generationChanged) {
                        this.pendingCommands.clear()
                        this.recipientParticipantId = undefined
                        this.activity = undefined
                        this.reports = undefined
                        this.reportNotices.clear()
                        this.readReportSeq = this.readReportPosition()

                        if (
                            status.lifecycle === 'active'
                            && this.hasMultipleParticipants
                        )
                            void this.loadReports()
                    }

                    if (this.historyRevoked) {
                        if (
                            previous?.lifecycle !== 'clearing'
                            && previous?.lifecycle !== 'cleared'
                        )
                            this.ports.revokeHistory?.(context.conversationAssetId)

                        this.activity = undefined
                        this.reports = undefined
                        this.reportNotices.clear()
                    }

                    this.reflectUnread()
                    this.changed()
                } while (
                    this.refreshAgain
                    && this.context === context
                )
            } catch {
                // A legacy server or disconnected session keeps the ordinary conversation controls available.
                if (this.context === context)
                    this.stopApprovalPolling()

                if (
                    this.context === context
                    && this.approvals.length
                ) {
                    this.approvals = []
                    this.changed()
                }
            } finally {
                if (this.context === context)
                    this.refreshTask = undefined
            }
        }
        this.refreshTask = run()

        return this.refreshTask
    }

    receive(event: ConversationEvent): void {
        if (!event.type.startsWith('session.'))
            return

        if (event.type === 'session.lifecycle.changed') {
            const {
                state,
                sessionGeneration,
            } = event.payload

            if ((this.status?.sessionGeneration ?? 0) <= sessionGeneration) {
                const wasRevoked = this.historyRevoked

                if (state !== 'active') {
                    this.stopApprovalPolling()
                    this.approvals = []
                }

                this.status = {
                    leadParticipantId: this.status?.leadParticipantId ?? CONVERSATION_DEFAULT_PARTICIPANT_ID,
                    leadRevision: this.status?.leadRevision ?? 0,
                    lifecycle: state,
                    sessionGeneration,
                    outstandingTasks: [],
                    hasMoreTasks: false,
                }

                if (this.historyRevoked) {
                    if (
                        !wasRevoked
                        && this.context
                    )
                        this.ports.revokeHistory?.(this.context.conversationAssetId)

                    this.activity = undefined
                    this.reports = undefined
                    this.reportNotices.clear()
                    this.reflectUnread()
                }

                this.changed()
            }
        }

        if (
            event.type === 'session.report.completed'
            && !this.historyRevoked
        ) {
            this.reportNotices.add(event.payload.reportSeq)
            this.reflectUnread()
        }

        void this.refresh()
    }

    async respondToApproval(
        approvalId:string,
        decision:'allow' | 'deny',
    ): Promise<void> {
        const context = this.context
        const status = this.status

        if (
            !context
            || status?.lifecycle !== 'active'
            || this.sending
            || !this.ports.approvals
        )
            return

        if (!this.approvals.some(item => item.approvalId === approvalId && item.expiresAt > Date.now())) {
            await this.refresh()

            return
        }

        this.sending = true
        this.changed()

        try {
            const reply = await this.ports.approvals({
                ...this.request(context),
                kind:'respond',
                approvalId,
                decision,
                sessionGeneration:status.sessionGeneration,
            })

            if (this.context !== context)
                return

            this.feedback = reply.status === 'accepted'
                ? 'Decision recorded.'
                : reply.status === 'rejected'
                    ? reply.error.message
                    : 'Approval unavailable.'
        } catch {
            if (this.context === context)
                this.feedback = 'Could not confirm your decision.'
        } finally {
            if (this.context === context) {
                this.sending = false
                await this.refresh()
                this.changed()
            }
        }
    }

    async launch(
        choice: ConversationLaunchChoice,
        fileGrants: AgentFileGrantSelection[] = [],
    ): Promise<void> {
        const status = this.status

        if (
            !status
            || status.lifecycle !== 'active'
            || this.sending
        )
            return

        const retry = [...this.pendingCommands.values()].find(
            request =>
                request.sessionGeneration === status.sessionGeneration && request.command.kind === 'request-child' && request.command.runnerId === choice.runnerId && request.command.profileId === choice.profileId,
        )

        if (
            retry?.command.kind === 'request-child'
            && (retry.command.expectedAuthMode !== choice.authMode || JSON.stringify(retry.command.fileGrants ?? []) !== JSON.stringify(fileGrants))
        ) {
            this.feedback = 'An earlier launch with different permissions is unconfirmed. Refresh the session before launching again.'
            this.changed()
            await this.refresh()

            return
        }

        await this.send(
            retry?.command ?? {
                kind:"request-child",
                parentParticipantId:status.leadParticipantId,
                childParticipantId:this.createId(),
                harness:choice.harness,
                expectedAuthMode:choice.authMode,
                displayName:choice.profileId,
                runnerId:choice.runnerId,
                profileId:choice.profileId,
                ...(fileGrants.length ? {fileGrants} : {}),
            },
        )
    }

    async send(command: ConversationSessionCommand): Promise<void> {
        const context = this.context
        const status = this.status

        if (
            !context
            || !status
            || this.sending
        )
            return

        const generation = status.sessionGeneration
        const commandKey = JSON.stringify([generation, command])
        const request = this.pendingCommands.get(commandKey) ?? {
            ...this.request(context),
            sessionGeneration: generation,
            commandId: this.createId(),
            command,
        }
        this.pendingCommands.set(commandKey, request)
        this.sending = true
        this.feedback = ''
        this.changed()

        try {
            const result = await this.ports.command(request)

            if (this.context !== context)
                return

            this.pendingCommands.delete(commandKey)
            this.feedback = result.status === 'rejected' ? result.error.message : 'Request accepted. Check the session status for updates.'
            await this.refresh()
        } catch {
            if (this.context === context)
                this.feedback = 'Could not confirm that the request was accepted. Try again to check the same request.'
        } finally {
            if (this.context === context) {
                this.sending = false
                this.changed()
            }
        }
    }

    async loadActivity(more = false): Promise<void> {
        const context = this.context
        const generation = this.status?.sessionGeneration

        if (
            !context
            || this.historyRevoked
            || this.readingActivity
            || (more && !this.activity?.cursor)
        )
            return

        this.readingActivity = true
        this.changed()

        try {
            const cursor = more ? this.activity?.cursor : undefined
            const page = await this.ports.activity({
                ...this.request(context),
                ...(cursor ? { cursor } : {}),
                limit: 25,
            })

            if (
                this.context !== context
                || this.historyRevoked
                || generation !== this.status?.sessionGeneration
            )
                return

            this.activity = {
                ...page,
                commands: [...(more ? this.activity?.commands ?? [] : []), ...page.commands],
            }
        } catch {
            if (this.context === context)
                this.feedback = 'Could not load activity. Try again.'
        } finally {
            if (this.context === context) {
                this.readingActivity = false
                this.changed()
            }
        }
    }

    async loadReports(
        more = false,
        markRead = false,
    ): Promise<void> {
        const context = this.context
        const generation = this.status?.sessionGeneration

        if (
            !context
            || this.historyRevoked
            || (more && !this.reports?.cursor)
        )
            return

        const read = ++this.reportRead

        try {
            const cursor = more ? this.reports?.cursor : undefined
            const page = await this.ports.reports({
                ...this.request(context),
                ...(cursor ? { cursor } : {}),
                limit: 25,
            })

            if (
                read !== this.reportRead
                || this.context !== context
                || this.historyRevoked
                || generation !== this.status?.sessionGeneration
            )
                return

            const known = more ? (this.reports?.reports ?? []) : []
            const reports = [...new Map(
                [...known, ...page.reports].map(report => [report.reportSeq, report]),
            ).values()]
            this.reports = {
                ...page,
                reports,
            }

            for (const report of reports)
                this.reportNotices.add(report.reportSeq)

            if (markRead)
                this.markReportsRead()
            else
                this.reflectUnread()

            this.changed()
        } catch {
            if (
                this.context === context
                && markRead
            ) {
                this.feedback = 'Could not load reports. Try again.'
                this.changed()
            }
        }
    }

    private positionKey(): string {
        return `lixpi:conversation-report-read:${this.userId}:${this.workspaceId}:${this.context?.conversationAssetId}:${this.status?.sessionGeneration}`
    }

    private readReportPosition(): number {
        try {
            const value = Number(
                this.storage.getItem(
                    this.positionKey(),
                ),
            )

            return Number.isSafeInteger(value)
                && value > 0
                ? value
                : 0
        } catch {
            return 0
        }
    }

    private markReportsRead(): void {
        for (const report of this.reports?.reports ?? []) {
            if (report.reportSeq === this.readReportSeq + 1)
                this.readReportSeq = report.reportSeq
        }

        try {
            this.storage.setItem(
                this.positionKey(),
                String(this.readReportSeq),
            )
        } catch {}

        this.reflectUnread()
    }

    private reflectUnread(): void {
        for (const reportSeq of this.reportNotices)
            if (reportSeq <= this.readReportSeq)
                this.reportNotices.delete(reportSeq)

        this.unreadReports = this.reportNotices.size
    }
}
