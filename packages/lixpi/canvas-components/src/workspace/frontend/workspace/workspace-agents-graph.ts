import {
    CONVERSATION_DEFAULT_PARTICIPANT_ID,
    type ConversationEvent,
    type ConversationMessage,
    type ConversationNativeAgentActivityReadRequest,
    type ConversationNativeAgentSummary,
    type ConversationOperationSummary,
    type ConversationParticipant,
    type ConversationRun,
} from '@lixpi/constants'
import {
    type WorkspaceAgentMonitorSession,
    type WorkspaceAgentMonitorState,
} from './workspace-agent-monitor.ts'

export type AgentsGraphKind = 'harness' | 'conversation' | 'agent' | 'native-agent' | 'turn' | 'run' | 'task' | 'attempt' | 'tool' | 'report' | 'message' | 'output'

type Harness = ConversationParticipant['harness']
type WorkerState = 'working' | 'waiting-tools' | 'waiting-input' | 'stopping'
export type NativeAgentActivityIdentity = Pick<ConversationNativeAgentActivityReadRequest, 'workspaceId' | 'conversationAssetId' | 'sessionGeneration' | 'observationId'>

export type AgentsGraphNode = {
    id: string
    kind: AgentsGraphKind
    label: string
    state?: string
    detail?: string
    harness?: Harness
    active?: boolean
    connected?: boolean
    conversationAssetId?: string
    modelConfiguration?: NonNullable<WorkspaceAgentMonitorSession['status']>['modelConfiguration']
    workspaceId?: string
    sessionGeneration?: number
    nativeObservation?: NativeAgentActivityIdentity
    outputAssetId?: string
    updatedAt?: number
    history?: string[]
}

export type AgentsGraphEdge = {
    id: string
    from: string
    to: string
    label: string
    lineage: boolean
}

type NodeReference = Pick<AgentsGraphEdge, 'from' | 'to' | 'label' | 'lineage'>

export type AgentsGraph = {
    nodes: AgentsGraphNode[]
    edges: AgentsGraphEdge[]
}

const harnessLabels = {
    lixpi: 'Lixpi',
    codex: 'Codex',
    'claude-code': 'Claude Code',
    custom: 'Custom agent',
}

const labels: Record<string, string> = {
    available: 'Available',
    requested: 'Waiting to start',
    disconnected: 'Disconnected',
    terminating: 'Stopping',
    terminated: 'Stopped',
    'outcome-unknown': 'Outcome uncertain',
    'waiting-tools': 'Waiting for tools',
    'waiting-input': 'Waiting for input',
    'waiting-reports': 'Waiting for reports',
    'needs-reauthentication': 'Needs sign-in',
    'awaiting-review': 'Waiting for review',
    'signed-out': 'Signed out',
}

const nativeCoverageLabels = {
    reported: 'Harness-reported activity',
    partial: 'Partial visibility',
    unavailable: 'Activity unavailable',
}

export const agentsGraphStateLabel = (state: string): string => labels[state] ?? state.charAt(0).toUpperCase() + state.slice(1).replaceAll('-', ' ')

const key = (...parts: string[]): string => JSON.stringify(parts)
const conversationKey = (id: string): string => key('conversation', id)
const harnessKey = (harness: Harness): string => key('harness', harness)
const terminalStates = new Set([
    'completed',
    'failed',
    'stopped',
    'cancelled',
    'outcome-unknown',
])

const activeBuiltinState = (run?: ConversationRun): WorkerState | undefined => {
    if (
        !run
        || run.budgetBlockedOn
    )
        return

    switch (run.state) {
        case 'running':
            return 'working'
        case 'waiting-tools':
        case 'waiting-input':
        case 'stopping':
            return run.state
    }
}

class AgentsGraphProjection {
    private readonly nodes = new Map<string, AgentsGraphNode>()
    private readonly references: NodeReference[] = []

    add(node: AgentsGraphNode): void {
        const previous = this.nodes.get(node.id)
        const history = previous?.state
            && node.state
            && previous.state !== node.state
            ? [...(previous.history ?? []), agentsGraphStateLabel(previous.state)]
            : previous?.history

        if (
            previous
            && (previous.updatedAt ?? 0) > (node.updatedAt ?? 0)
        ) {
            const older = node.state
                && node.state !== previous.state
                ? agentsGraphStateLabel(node.state)
                : undefined

            const history = older
                && !previous.history?.includes(older)
                ? [...(previous.history ?? []), older]
                : previous.history

            this.nodes.set(
                node.id,
                {
                    ...previous,
                    ...(!previous.detail && node.detail && { detail: node.detail }),
                    ...(history && { history }),
                },
            )

            return
        }

        this.nodes.set(
            node.id,
            {
                ...previous,
                ...node,
                ...(history && { history }),
            },
        )
    }

    link(
        from: string,
        to: string,
        label: string,
        lineage = false,
    ): void {
        if (from !== to)
            this.references.push({
                from,
                to,
                label,
                lineage,
            })
    }

    has(id: string): boolean {
        return this.nodes.has(id)
    }

    result(): AgentsGraph {
        const edges = new Map<string, AgentsGraphEdge>()
        const parents = new Map<string, string>()

        for (const reference of this.references) {
            const {
                from,
                to,
                label,
            } = reference

            if (
                !this.has(from)
                || !this.has(to)
            )
                continue

            const id = key(
                from,
                to,
                label,
            )

            if (edges.has(id))
                continue

            let lineage = false

            if (
                reference.lineage
                && !parents.has(to)
            ) {
                let ancestor: string | undefined = from

                while (
                    ancestor
                    && ancestor !== to
                )
                    ancestor = parents.get(ancestor)

                if (ancestor !== to) {
                    parents.set(to, from)
                    lineage = true
                }
            }

            edges.set(
                id,
                {
                    ...reference,
                    id,
                    lineage,
                },
            )
        }

        return {
            nodes: [...this.nodes.values()],
            edges: [...edges.values()],
        }
    }
}

const projectSession = (
    graph: AgentsGraphProjection,
    session: WorkspaceAgentMonitorSession,
    activeWorkers: Map<string, WorkerState>,
): void => {
    const {
        conversation,
        status,
    } = session
    const conversationAssetId = conversation.conversationAssetId
    const rootId = conversationKey(conversationAssetId)
    const id = (
        kind: AgentsGraphKind,
        value: string,
    ): string => key(
        conversationAssetId,
        kind,
        value,
    )
    const add = (
        kind: AgentsGraphKind,
        value: string,
        data: Omit<AgentsGraphNode, 'id' | 'kind' | 'conversationAssetId'>,
    ): string => {
        const nodeId = id(kind, value)
        graph.add({
            ...data,
            id: nodeId,
            kind,
            conversationAssetId,
        })

        return nodeId
    }

    graph.add({
        id: rootId,
        kind: 'conversation',
        label: conversation.title || 'Conversation',
        state: status?.lifecycle,
        ...(status?.lifecycle === 'active' && status.modelConfiguration && {
            modelConfiguration: status.modelConfiguration,
            workspaceId: conversation.workspaceId,
            sessionGeneration: status.sessionGeneration,
        }),
        detail: session.error ?? (!session.historyComplete
            || status?.hasMoreEffects
            ? 'Some activity could not be loaded.'
            : undefined),
        conversationAssetId,
        updatedAt: conversation.updatedAt,
    })

    if (
        status?.lifecycle === 'clearing'
        || status?.lifecycle === 'cleared'
    )
        return

    if (conversation.delegatedBy) {
        const parent = conversation.delegatedBy
        graph.link(
            key(
                parent.conversationAssetId,
                'tool',
                parent.operationId,
            ),
            rootId,
            'Started this conversation',
            true,
        )
    }

    for (const child of conversation.childTraces ?? [])
        graph.link(
            id('tool', child.operationId),
            conversationKey(child.childConversationAssetId),
            'Started this conversation',
            true,
        )

    const agent = (participant: ConversationParticipant): void => {
        if (
            status
            && participant.sessionGeneration !== status.sessionGeneration
        )
            return

        const nodeId = add(
            'agent',
            participant.participantId,
            {
                label: participant.displayName,
                harness: participant.harness,
                state: participant.state === 'available'
                    && participant.execution?.activeAttemptId
                    ? 'working'
                    : participant.state,
                detail: [
                    harnessLabels[participant.harness],
                    conversation.title || 'Conversation',
                    ...(participant.participantId === status?.leadParticipantId ? ['Session lead'] : []),
                    ...(participant.launchReason ? [participant.launchReason] : []),
                ].join(' · '),
                updatedAt: participant.updatedAt,
            },
        )

        if (participant.spawnedBy)
            graph.link(
                id('agent', participant.spawnedBy.participantId),
                nodeId,
                'Spawned helper',
                true,
            )

        if (participant.spawnedBy?.taskId)
            graph.link(
                id('task', participant.spawnedBy.taskId),
                nodeId,
                'Started for task',
            )

        if (participant.execution?.activeAttemptId) {
            const attemptId = id('attempt', participant.execution.activeAttemptId)

            if (!graph.has(attemptId))
                add(
                    'attempt',
                    participant.execution.activeAttemptId,
                    { label: 'Task attempt' },
                )

            if (participant.execution.activeTaskId)
                graph.link(
                    task(participant.execution.activeTaskId),
                    attemptId,
                    'Attempt for task',
                    true,
                )

            graph.link(
                nodeId,
                attemptId,
                'Current attempt',
            )
        }

        graph.link(
            rootId,
            nodeId,
            'Participates in conversation',
            true,
        )
    }

    const turn = (
        turnId: string,
        state?: string,
        updatedAt?: number,
    ): string => {
        const nodeId = add(
            'turn',
            turnId,
            {
                label: 'Conversation turn',
                ...(state && { state }),
                updatedAt,
            },
        )
        graph.link(
            rootId,
            nodeId,
            'Conversation turn',
            true,
        )

        return nodeId
    }

    const run = (entry: ConversationRun): void => {
        const turnId = turn(entry.turnId)
        const nodeId = add(
            'run',
            entry.runId,
            {
                label: 'Lixpi run',
                state: entry.state,
                detail: entry.budgetBlockedOn ? 'Waiting for budget' : entry.error?.message,
                updatedAt: entry.updatedAt,
            },
        )
        graph.link(
            turnId,
            nodeId,
            'Run for turn',
            true,
        )
        graph.link(
            id('agent', CONVERSATION_DEFAULT_PARTICIPANT_ID),
            nodeId,
            'Ran turn',
        )

        if (entry.continuedFromRunId)
            graph.link(
                id('run', entry.continuedFromRunId),
                nodeId,
                'Continued run',
            )

        for (const operationId of entry.operationIds)
            graph.link(
                nodeId,
                id('tool', operationId),
                'Ran operation',
                true,
            )
    }

    const messageOutput = (message: ConversationMessage): void => {
        if (message.role !== 'assistant')
            return

        const output = add(
            'output',
            key('message', message.messageId),
            {
                label: 'Agent response',
                state: message.failure
                    ? 'failed'
                    : message.complete
                        ? 'completed'
                        : 'streaming',
                detail: message.failure?.message ?? message.text.slice(0, 512),
                updatedAt: message.createdAt,
            },
        )
        graph.link(
            turn(message.turnId),
            output,
            'Produced output',
            true,
        )
    }

    const committedOutput = (
        operationId: string,
        slot: string,
        assetId: string,
        updatedAt: number,
    ): void => {
        if (!graph.has(
            id('tool', operationId),
        ))
            add(
                'tool',
                operationId,
                { label: 'Operation' },
            )

        const outputId = add(
            'output',
            key(operationId, slot),
            {
                label: slot,
                detail: assetId,
                outputAssetId: assetId,
                state: 'committed',
                updatedAt,
            },
        )
        graph.link(
            id('tool', operationId),
            outputId,
            'Produced output',
            true,
        )
    }

    const operation = (
        entry: ConversationOperationSummary,
        runId?: string | null,
    ): void => {
        const turnId = turn(entry.turnId)
        const nodeId = add(
            'tool',
            entry.operationId,
            {
                label: entry.stepLabel || entry.operationKey,
                state: entry.state,
                detail: entry.error?.message,
                updatedAt: entry.updatedAt,
            },
        )

        if (runId)
            graph.link(
                id('run', runId),
                nodeId,
                'Ran operation',
                true,
            )

        graph.link(
            turnId,
            nodeId,
            'Operation for turn',
            true,
        )

        for (const [slot, assetId] of Object.entries(entry.outputAssetIds ?? {}))
            committedOutput(
                entry.operationId,
                slot,
                assetId,
                entry.updatedAt,
            )
    }

    const task = (
        taskId: string,
        state?: string,
        detail?: string,
        updatedAt?: number,
    ): string =>
        add(
            'task',
            taskId,
            {
                label: 'Delegated task',
                ...(state && { state }),
                ...(detail && { detail }),
                updatedAt,
            },
        )

    const report = (
        entry: Extract<ConversationEvent, { type: 'session.report.completed' }>['payload'],
        state: string,
        updatedAt: number,
        detail?: string,
    ): void => {
        const nodeId = add(
            'report',
            String(entry.reportSeq),
            {
                label: 'Task report',
                state,
                ...(detail && { detail }),
                updatedAt,
            },
        )
        graph.link(
            id('attempt', entry.attemptId),
            nodeId,
            'Produced report',
            true,
        )
        graph.link(
            task(entry.taskId),
            nodeId,
            'Report for task',
            true,
        )
        graph.link(
            nodeId,
            id('agent', entry.delegatorParticipantId),
            'Report for delegator',
        )
    }

    for (const entry of session.reports)
        report(
            entry,
            'completed',
            entry.createdAt,
            entry.summary,
        )

    const reportedTasks = new Set(
        session.reports.map(report => report.taskId),
    )
    const waitingForReports = new Map<string, string[]>()
    const assignedWorkers = new Map<string, string>()

    for (const event of session.events)
        if (event.type === 'session.task.parallel-assignment')
            assignedWorkers.set(event.payload.taskId, event.payload.assigneeParticipantId)

    for (const command of session.commands) {
        if (
            status
            && command.sessionGeneration !== status.sessionGeneration
        )
            continue

        const {
            command: value,
            acceptedAt,
        } = command

        if (value.kind === 'delegate') {
            const missing = value.requiredReportTaskIds?.filter(taskId => !reportedTasks.has(taskId)) ?? []

            if (missing.length)
                waitingForReports.set(value.taskId, missing)

            const nodeId = task(
                value.taskId,
                missing.length ? 'waiting-reports' : 'accepted',
                missing.length ? `Waiting for ${  missing.join(', ')}` : value.instruction,
                acceptedAt,
            )

            for (const prerequisite of value.requiredReportTaskIds ?? [])
                graph.link(
                    id('task', prerequisite),
                    nodeId,
                    'Required report from task',
                )

            if (value.parentTaskId)
                graph.link(
                    id('task', value.parentTaskId),
                    nodeId,
                    'Delegated subtask',
                    true,
                )

            graph.link(
                id('agent', value.delegatorParticipantId),
                nodeId,
                'Delegated task',
                true,
            )
            graph.link(
                nodeId,
                id('agent', assignedWorkers.get(value.taskId) ?? value.assigneeParticipantId),
                'Assigned to',
            )
        } else if (value.kind === 'request-child') {
            graph.link(
                id('agent', value.parentParticipantId),
                id('agent', value.childParticipantId),
                'Spawned helper',
                true,
            )

            if (value.taskId)
                graph.link(
                    id('task', value.taskId),
                    id('agent', value.childParticipantId),
                    'Started for task',
                )
        }
    }

    // A pickup names its wake rather than listing every report, so the
    // reports each wake covers come from the delivery events before it.
    const wakeReports = new Map<number, Set<number>>()
    const pickedUpReports = (
        wakeIntentSeqs: (number | undefined)[],
        listed: number[] = [],
    ): number[] => [...new Set([
        ...listed,
        ...wakeIntentSeqs.flatMap(wakeIntentSeq => wakeIntentSeq === undefined ? [] : [...wakeReports.get(wakeIntentSeq) ?? []]),
    ])]

    const responsePreviews = new Map<string, string>()
    const nativeAgents = new Map<string, ConversationNativeAgentSummary>()
    const rememberObservation = (observation: ConversationNativeAgentSummary): void => {
        const previous = nativeAgents.get(observation.observationId)

        if (
            observation.sessionGeneration === status?.sessionGeneration
            && (!previous || observation.revision > previous.revision)
        )
            nativeAgents.set(observation.observationId, observation)
    }

    for (const observation of session.nativeAgents ?? [])
        rememberObservation(observation)

    for (const event of [...session.events].sort((left, right) => left.eventSeq - right.eventSeq)) {
        const updatedAt = event.createdAt

        switch (event.type) {
            case 'message.accepted':
                if (event.payload.status !== 'rejected') {
                    const turnId = turn(
                        event.payload.turnId,
                        'accepted',
                        updatedAt,
                    )

                    if (event.payload.recipientParticipantId)
                        graph.link(
                            turnId,
                            id('agent', event.payload.recipientParticipantId),
                            'Addressed to',
                        )
                }

                break
            case 'message.delta': {
                if (!event.turnId)
                    break

                const {
                    messageId,
                    offset,
                    text,
                } = event.payload
                const prefix = responsePreviews.get(messageId) ?? ''

                if (
                    prefix.length === offset
                    && offset < 512
                ) {
                    const preview = prefix + text.slice(0, 512 - offset)
                    responsePreviews.set(messageId, preview)
                    messageOutput({
                        messageId,
                        turnId: event.turnId,
                        role: 'assistant',
                        text: preview,
                        complete: false,
                        createdAt: updatedAt,
                    })
                }

                break
            }
            case 'message.completed':
                messageOutput({
                    ...event.payload,
                    createdAt: updatedAt,
                })

                if (event.payload.role === 'assistant') {
                    const turnId = turn(
                        event.payload.turnId,
                        event.payload.failure ? 'failed' : 'completed',
                        updatedAt,
                    )

                    if (event.payload.participantId)
                        graph.link(
                            id('agent', event.payload.participantId),
                            turnId,
                            'Answered turn',
                        )
                }

                break
            case 'session.workflow.inputs-ready':
                for (const reportSeq of event.payload.reportSeqs ?? event.payload.reports?.map(input => input.reportSeq) ?? [])
                    graph.link(
                        id(
                            'report',
                            String(reportSeq),
                        ),
                        id('task', event.payload.taskId),
                        'Required synthesis input',
                    )

                break
            case 'output.committed':
                committedOutput(
                    event.payload.operationId,
                    event.payload.outputSlot,
                    event.payload.assetId,
                    updatedAt,
                )

                break
            case 'session.participant.changed':
                agent(event.payload)

                break
            case 'native.child.changed':
                if (
                    event.workspaceId === conversation.workspaceId
                    && event.conversationAssetId === conversationAssetId
                )
                    rememberObservation(event.payload)

                break
            case 'run.state':
                run(event.payload)

                break
            case 'operation.status':
                operation(event.payload, event.runId)

                break
            case 'session.attempt.changed': {
                const {
                    attemptId,
                    taskId,
                    participantId,
                    predecessorAttemptId,
                    turnId,
                } = event.payload
                const nodeId = add(
                    'attempt',
                    attemptId,
                    {
                        label: 'Task attempt',
                        state: event.payload.state,
                        detail: event.payload.terminationReason,
                        updatedAt,
                    },
                )
                graph.link(
                    task(
                        taskId,
                        event.payload.state,
                        undefined,
                        updatedAt,
                    ),
                    nodeId,
                    'Attempt for task',
                    true,
                )
                graph.link(
                    id('agent', participantId),
                    nodeId,
                    'Executed attempt',
                )

                if (predecessorAttemptId)
                    graph.link(
                        id('attempt', predecessorAttemptId),
                        nodeId,
                        'Previous attempt',
                    )

                if (turnId)
                    graph.link(
                        nodeId,
                        turn(turnId),
                        'Attempt turn',
                    )

                break
            }
            case 'session.delegation.changed': {
                const entry = event.payload
                const nodeId = add(
                    'tool',
                    entry.invocationId,
                    {
                        label: `Delegate to ${entry.destination}`,
                        state: entry.state,
                        detail: entry.destinationId,
                        updatedAt,
                    },
                )

                if (entry.attemptId)
                    graph.link(
                        id('attempt', entry.attemptId),
                        nodeId,
                        'Invoked delegation',
                        true,
                    )

                graph.link(
                    id('agent', entry.participantId),
                    nodeId,
                    'Invoked delegation',
                    true,
                )

                if (entry.taskId)
                    graph.link(
                        nodeId,
                        id('task', entry.taskId),
                        'Delegated task',
                    )

                if (entry.operationId)
                    graph.link(
                        nodeId,
                        id('tool', entry.operationId),
                        'Delegation operation',
                        true,
                    )

                break
            }
            case 'session.peer-message.changed': {
                const entry = event.payload
                const nodeId = add(
                    'message',
                    entry.messageId,
                    {
                        label: `Agent ${entry.messageType}`,
                        state: entry.state,
                        detail: entry.reason,
                        updatedAt,
                    },
                )

                if (entry.attemptId)
                    graph.link(
                        id('attempt', entry.attemptId),
                        nodeId,
                        'Sent during attempt',
                        true,
                    )

                graph.link(
                    id('agent', entry.senderParticipantId),
                    nodeId,
                    'Sent message',
                    true,
                )
                graph.link(
                    nodeId,
                    id('agent', entry.participantId),
                    'Message recipient',
                )

                break
            }
            case 'session.report.completed':
                report(
                    event.payload,
                    'completed',
                    updatedAt,
                )

                break
            case 'session.report.delivered':
                report(
                    event.payload,
                    'delivered',
                    updatedAt,
                )
                wakeReports.set(
                    event.payload.wakeIntentSeq,
                    (wakeReports.get(event.payload.wakeIntentSeq) ?? new Set<number>()).add(event.payload.reportSeq),
                )

                if (event.payload.recipientParticipantId)
                    graph.link(
                        id(
                            'report',
                            String(event.payload.reportSeq),
                        ),
                        id('agent', event.payload.recipientParticipantId),
                        'Report for session lead',
                    )

                break
            case 'session.report.pickup':
                for (const reportSeq of pickedUpReports(
                    [
                        event.payload.wakeIntentSeq,
                        event.payload.referenceWakeIntentSeq,
                    ],
                    event.payload.reportSeqs,
                )) {
                    graph.link(
                        id(
                            'report',
                            String(reportSeq),
                        ),
                        id('agent', event.payload.participantId),
                        'Agent picked up report',
                    )

                    if (event.turnId)
                        graph.link(
                            id(
                                'report',
                                String(reportSeq),
                            ),
                            turn(event.turnId),
                            'Report pickup turn',
                        )
                }

                break
            case 'session.delivery.processing-failed':
            case 'session.delivery-failure.pickup': {
                const failure = event.type === 'session.delivery-failure.pickup' ? event.payload.failure : event.payload
                const notice = add(
                    'message',
                    key(
                        'failure',
                        failure.delivery,
                        String(failure.failedIntentSeq ?? failure.turnId),
                    ),
                    {
                        label: 'Delivery failure',
                        state: 'failed',
                        detail: failure.reason,
                        updatedAt,
                    },
                )

                if (failure.peerMessageId)
                    graph.link(
                        id('message', failure.peerMessageId),
                        notice,
                        'Delivery failed',
                    )

                if (failure.taskId)
                    graph.link(
                        id('task', failure.taskId),
                        notice,
                        'Delivery failed',
                    )

                if (failure.turnId)
                    graph.link(
                        turn(failure.turnId),
                        notice,
                        'Delivery failed',
                    )

                for (const reportSeq of pickedUpReports([failure.wakeIntentSeq], failure.reportSeqs))
                    graph.link(
                        id(
                            'report',
                            String(reportSeq),
                        ),
                        notice,
                        'Delivery failed',
                    )

                if (event.type === 'session.delivery-failure.pickup') {
                    graph.link(
                        notice,
                        id('agent', event.payload.participantId),
                        'Failure woke participant',
                    )

                    if (event.turnId)
                        graph.link(
                            notice,
                            turn(event.turnId),
                            'Failure pickup turn',
                        )
                }

                break
            }
            case 'session.report.delivery-failed':
            case 'session.report.pickup-failed':
                for (const reportSeq of pickedUpReports([event.payload.wakeIntentSeq], event.payload.reportSeqs)) {
                    const nodeId = add(
                        'report',
                        String(reportSeq),
                        {
                            label: 'Task report',
                            state: event.type === 'session.report.delivery-failed' ? 'delivery-failed' : 'pickup-failed',
                            detail: event.payload.reason,
                            updatedAt,
                        },
                    )
                    graph.link(
                        nodeId,
                        id('agent', event.payload.participantId),
                        'Report for delegator',
                    )
                }

                break
            case 'session.file-lock.changed': {
                const entry = event.payload
                const nodeId = add(
                    'tool',
                    key(
                        'lock',
                        entry.fileLockId,
                        entry.requestId,
                    ),
                    {
                        label: 'File lock',
                        state: entry.state,
                        detail: entry.path || entry.resourceId,
                        updatedAt,
                    },
                )

                if (entry.attemptId)
                    graph.link(
                        id('attempt', entry.attemptId),
                        nodeId,
                        'File lock request',
                        true,
                    )

                graph.link(
                    id('agent', entry.participantId),
                    nodeId,
                    'File lock request',
                    true,
                )

                break
            }
        }
    }

    for (const participant of session.participants)
        agent(participant)

    for (const observation of nativeAgents.values()) {
        const owner = id('agent', observation.parentParticipantId)

        if (!graph.has(owner))
            continue

        const reportedParent = observation.parentage === 'linked'
            && observation.parentObservationId
            ? nativeAgents.get(observation.parentObservationId)
            : undefined
        const parent = reportedParent?.parentParticipantId === observation.parentParticipantId
            && reportedParent.observationId !== observation.observationId
            ? id('native-agent', reportedParent.observationId)
            : undefined
        const node = add(
            'native-agent',
            observation.observationId,
            {
                label: observation.label || 'Native subagent',
                state: observation.state,
                harness: observation.harness,
                detail: nativeCoverageLabels[observation.coverage],
                nativeObservation: {
                    workspaceId: conversation.workspaceId,
                    conversationAssetId,
                    sessionGeneration: observation.sessionGeneration,
                    observationId: observation.observationId,
                },
                updatedAt: observation.updatedAt,
            },
        )
        const attempt = id('attempt', observation.parentAttemptId)
        const anchor = graph.has(attempt) ? attempt : owner
        graph.link(
            parent ?? anchor,
            node,
            parent
                || observation.parentage === 'root'
                ? 'Observed native child'
                : 'Observed under harness',
            true,
        )
    }

    if (
        !session.error
        && (!status || status.lifecycle === 'active' || status.lifecycle === 'closing')
    ) {
        const builtin = activeBuiltinState(conversation.run)

        if (builtin) {
            const workerId = id('agent', CONVERSATION_DEFAULT_PARTICIPANT_ID)

            if (!graph.has(workerId))
                add(
                    'agent',
                    CONVERSATION_DEFAULT_PARTICIPANT_ID,
                    {
                        label: 'Lixpi',
                        harness: 'lixpi',
                        detail: conversation.title || 'Conversation',
                    },
                )

            activeWorkers.set(workerId, builtin)
        }

        for (const participant of session.participants)
            if (
                participant.harness !== 'lixpi'
                && participant.state === 'available'
                && participant.execution?.activeAttemptId
                && (!status || participant.sessionGeneration === status.sessionGeneration)
            )
                activeWorkers.set(
                    id('agent', participant.participantId),
                    'working',
                )
    }

    for (const entry of status?.outstandingTasks ?? []) {
        const nodeId = task(
            entry.taskId,
            entry.state === 'accepted'
                && waitingForReports.has(entry.taskId)
                ? 'waiting-reports'
                : entry.state,
            undefined,
            conversation.updatedAt,
        )
        graph.link(
            id('agent', entry.delegatorParticipantId),
            nodeId,
            'Delegated task',
            true,
        )
        graph.link(
            nodeId,
            id('agent', entry.assigneeParticipantId),
            'Assigned to',
        )
    }

    for (const queued of conversation.queuedTurns ?? [])
        turn(
            queued.turnId,
            queued.state,
            queued.createdAt,
        )

    for (const message of conversation.messages ?? []) {
        messageOutput(message)

        if (message.role === 'assistant')
            turn(
                message.turnId,
                message.failure
                    ? 'failed'
                    : message.complete
                        ? 'completed'
                        : undefined,
                message.createdAt,
            )
    }

    if (conversation.run)
        run(conversation.run)

    for (const entry of conversation.operations ?? [])
        operation(entry)

    for (const [index, effect] of (status?.effects ?? []).entries()) {
        const nodeId = add(
            'tool',
            key(
                effect.attemptId,
                effect.toolName,
                String(effect.updatedAt),
                String(index),
            ),
            {
                label: effect.toolName,
                state: effect.state,
                detail: effect.resources.join(', '),
                updatedAt: effect.updatedAt,
            },
        )
        graph.link(
            id('attempt', effect.attemptId),
            nodeId,
            'Recorded tool effect',
            true,
        )
        graph.link(
            id('agent', effect.participantId),
            nodeId,
            'Recorded tool effect',
            true,
        )
    }
}

export const projectWorkspaceAgentsGraph = (state: WorkspaceAgentMonitorState): AgentsGraph => {
    const graph = new AgentsGraphProjection()
    const activeWorkers = new Map<string, WorkerState>()

    for (const session of state.sessions)
        projectSession(
            graph,
            session,
            activeWorkers,
        )

    const result = graph.result()
    const nodes = new Map(
        result.nodes.map(node => [node.id, node]),
    )
    const activity = new Map<string, AgentsGraphNode>()
    const observedOwners = new Set<string>()
    const sessions = new Map(
        state.sessions.map(session => [session.conversation.conversationAssetId, session]),
    )

    for (const edge of result.edges) {
        if (
            nodes.get(edge.from)?.kind === 'agent'
            && nodes.get(edge.to)?.kind === 'native-agent'
        )
            observedOwners.add(edge.from)

        if (
            edge.label !== 'Ran turn'
            && edge.label !== 'Executed attempt'
            && edge.label !== 'Answered turn'
        )
            continue

        const work = nodes.get(edge.to)!
        const previous = activity.get(edge.from)

        if (
            work.state !== 'queued'
            && (!previous || (work.updatedAt ?? 0) >= (previous.updatedAt ?? 0))
        )
            activity.set(edge.from, work)
    }

    const workingHarnesses = new Set<Harness>()
    const historicalHarnesses = new Set<Harness>()
    const owners: AgentsGraphEdge[] = []
    const workers = result.nodes.map(node => {
        if (
            node.kind !== 'agent'
            || !node.harness
        )
            return node

        const activeState = activeWorkers.get(node.id)
        const last = activity.get(node.id)

        if (
            !activeState
            && !last
            && !observedOwners.has(node.id)
        )
            return node

        if (activeState)
            workingHarnesses.add(node.harness)
        else
            historicalHarnesses.add(node.harness)

        const from = harnessKey(node.harness)
        const label = activeState ? 'Runs on harness' : 'Worker history'
        owners.push({
            id: key(
                from,
                node.id,
                label,
            ),
            from,
            to: node.id,
            label,
            lineage: true,
        })

        const session = node.conversationAssetId ? sessions.get(node.conversationAssetId) : undefined
        const previousState = last?.state
            && terminalStates.has(last.state)
            ? last.state
            : session?.error
                ? 'unavailable'
                : node.state === 'available'
                    || node.state === 'working'
                    ? 'idle'
                    : node.state

        return {
            ...node,
            label: node.harness === 'lixpi'
                ? session?.conversation.title || node.label
                : node.label,
            active: Boolean(activeState),
            state: activeState ?? previousState,
        }
    })
    const inventory = new Map<Harness, WorkspaceAgentMonitorState['harnesses'][number]>(
        (state.harnesses ?? []).map(entry => [entry.harness, entry]),
    )
    const harnesses: AgentsGraphNode[] = []

    for (const harness of Object.keys(harnessLabels) as Harness[]) {
        const entry = inventory.get(harness)
        const working = workingHarnesses.has(harness)
        const connected = harness === 'lixpi'
            || entry?.connection === 'connected'
            || working

        if (
            !connected
            && !historicalHarnesses.has(harness)
        )
            continue

        const id = harnessKey(harness)
        harnesses.push({
            id,
            kind: 'harness',
            label: harnessLabels[harness],
            harness,
            connected,
            state: connected
                ? working
                    ? 'working'
                    : 'idle'
                : entry?.connection ?? 'unavailable',
            ...(entry && { detail: `Runner ${entry.runnerAvailability}` }),
        })

        if (
            harness !== 'lixpi'
            && connected
        ) {
            const from = harnessKey('lixpi')
            const label = entry?.connection === 'connected' ? 'Connected harness' : 'Active harness'
            owners.push({
                id: key(
                    from,
                    id,
                    label,
                ),
                from,
                to: id,
                label,
                lineage: true,
            })
        }
    }

    return {
        nodes: [...harnesses, ...workers],
        edges: [...result.edges, ...owners],
    }
}
