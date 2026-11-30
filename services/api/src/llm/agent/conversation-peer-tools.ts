import { createHash } from 'node:crypto'
import {
    validateJsonSchemaValue,
    type CapabilityAgentTool,
} from '@lixpi/capability-system/backend'
import {
    AGENT_MODEL_COMPLEXITY_LIMIT,
    isAgentModelComplexity,
    type ConversationFileLocksPage,
    type ConversationParticipant,
    type ConversationParticipantPeerCommand,
    type ConversationPeerMessage,
    type ConversationReportDeliveryFailure,
    type ConversationSessionAcknowledgement,
    type AgentModelClass,
    type AgentTierBand,
    type ConversationTask,
    type ConversationTaskReport,
    type ConversationTaskState,
} from '@lixpi/constants'
import {
    conversationPeerMessageId,
    conversationSessionKeys,
    type ConversationRepository,
    type ConversationStoredSessionIntent,
} from './conversation-repository.ts'
import { ConversationReportReferences } from './conversation-report-delivery.ts'
import {
    inspectConversationSessionGraph,
    sessionGraphKinds,
    type SessionGraphKind,
} from './conversation-session-graph.ts'
import {
    type ConversationFileLockMutation,
} from './conversation-file-locks.ts'

import { readWorkflowInputs } from './conversation-workflow-inputs.ts'

export const SESSION_ORCHESTRATION_FAMILY = 'session-orchestration'

// The authenticated scope of the calling participant. Every value comes from
// the caller's fenced execution, never from tool arguments.
type PeerScope = {
    partition: string
    sessionGeneration: number
    participantId: string
    origin: string
    parentTaskId?: string
    recoveredReportPickupRef?: number
}
type PeerTool = Omit<CapabilityAgentTool, 'execute'> & {
    kind: 'tool'
    execute: (input: Readonly<Record<string, unknown>>) => Promise<Record<string, unknown>>
}

// The session generation is the one the tool read its scope under, so a
// command cannot land in a generation the caller never observed.
export type PeerCommandPort = (
    commandId: string,
    command: ConversationParticipantPeerCommand,
    sessionGeneration: number,
) => Promise<ConversationSessionAcknowledgement>

type PeerToolsPorts = {
    current: () => Promise<PeerScope>
    callId: () => string
    modelClasses?: () => Promise<AgentModelClass[]>
    command: PeerCommandPort
    approvals?: {
        inspect: (approvalId?: string) => Promise<Record<string, unknown>>
        respond: (
            approvalId: string,
            decision: 'allow' | 'deny',
        ) => Promise<Record<string, unknown>>
    }
    fileLocks?: {
        list: (scope: PeerScope) => Promise<ConversationFileLocksPage>
        mutate?: (
            scope: PeerScope,
            mutation: ConversationFileLockMutation,
        ) => Promise<Record<string, unknown>>
    }
}

type TaskFilter = {
    query?: string
    state?: ConversationTaskState
    participantRef?: string
    delegatorRef?: string
}

type StoredTask = ConversationTask & { sk?: string }

const TASK_PREFIX = 'TASK#'
const TASK_PAGE_DEFAULT = 10
const TASK_PAGE_MAX = 25
const TASK_SCAN_PAGE = 50
// Bounds the rows one search reads, so a narrow query over a long session
// returns a cursor instead of scanning the whole partition in one call.
const TASK_SCAN_LIMIT = 250
const PARTICIPANT_LIMIT = 100
const INSTRUCTION_PREVIEW = 280
const REPORT_PAGE_DEFAULT = 25
const REPORT_PAGE_MAX = 100

const taskStates: ConversationTaskState[] = [
    'awaiting-review',
    'accepted',
    'running',
    'completed',
    'failed',
    'cancelled',
    'outcome-unknown',
]

const reference = {
    type: 'string',
    pattern: '^[A-Za-z0-9_-]{1,128}$',
}
const sequenceReference = {
    type: 'integer',
    minimum: 1,
    maximum: Number.MAX_SAFE_INTEGER,
}
const instruction = {
    type: 'string',
    minLength: 1,
    maxLength: 8000,
}
const lockRequestId = {
    type: 'string',
    pattern: '^[A-Za-z0-9][A-Za-z0-9_.:@-]{0,127}$',
}
const lockFields = {
    resourceId: lockRequestId,
    path: {
        type: 'string',
        maxLength: 4095,
    },
    requestId: lockRequestId,
}
const schema = (
    properties: Record<string, unknown>,
    optional: string[] = [],
) => ({
    type: 'object',
    required: Object.keys(properties).filter(key => !optional.includes(key)),
    properties,
    additionalProperties: false,
})

const tierId = {
    type: 'string',
    pattern: '^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$',
}
const tierBandSchema = schema(
    {
        minTierId: tierId,
        maxTierId: tierId,
        complexity: {
            type: 'number',
            minimum: -AGENT_MODEL_COMPLEXITY_LIMIT,
            maximum: AGENT_MODEL_COMPLEXITY_LIMIT,
        },
    },
    ['complexity'],
)
const isConfiguredTierBand = (value: unknown): value is AgentTierBand => {
    if (!validateJsonSchemaValue(tierBandSchema, value).valid)
        return false

    const { complexity } = value as AgentTierBand

    return complexity === undefined || isAgentModelComplexity(complexity)
}

const stableId = (
    scope: PeerScope,
    callId: string,
): string =>
    createHash('sha256').update(
        JSON.stringify([scope.partition, scope.sessionGeneration, scope.participantId, scope.origin, callId]),
    ).digest('hex').slice(0, 32)

const preview = (text: string): string => (text.length > INSTRUCTION_PREVIEW ? `${text.slice(0, INSTRUCTION_PREVIEW)}...` : text)

const matches = (
    task: ConversationTask,
    filter: TaskFilter,
): boolean => {
    if (
        filter.state
        && task.state !== filter.state
    )
        return false

    if (
        filter.participantRef
        && task.assigneeParticipantId !== filter.participantRef
    )
        return false

    if (
        filter.delegatorRef
        && task.delegatorParticipantId !== filter.delegatorRef
    )
        return false

    if (!filter.query)
        return true

    const query = filter.query.toLowerCase()

    return task.taskId.toLowerCase().includes(query)
        || task.instruction.toLowerCase().includes(query)
}

const sessionParticipants = async (
    repository: ConversationRepository,
    scope: PeerScope,
) => {
    const items: ConversationParticipant[] = []
    let after: string | undefined

    do {
        const page = await repository.query<ConversationParticipant>(
            scope.partition,
            'PARTICIPANT#',
            {
                after,
                limit: PARTICIPANT_LIMIT - items.length,
            },
        )
        items.push(
            ...page.items.filter(row => row.sessionGeneration === scope.sessionGeneration && !['terminating', 'terminated'].includes(row.state)),
        )
        after = page.cursor
    } while (
        after
        && items.length < PARTICIPANT_LIMIT
    )

    return {
        items,
        cursor: after,
    }
}

export const createConversationPeerTools = (
    repository: ConversationRepository,
    ports: PeerToolsPorts,
): PeerTool[] => {
    const reportReferences = new ConversationReportReferences(repository)

    // Reads a task the caller may act on. A task from another generation is
    // treated as absent, so a reference from a cleared session cannot reach
    // its replacement.
    const sessionTask = async (
        scope: PeerScope,
        taskRef: string,
    ): Promise<ConversationTask | undefined> => {
        const task = await repository.read<ConversationTask>(
            scope.partition,
            conversationSessionKeys.task(taskRef),
        )

        return task?.sessionGeneration === scope.sessionGeneration ? task : undefined
    }

    // Reads a report pickup addressed to the caller in this generation. The
    // session lead reaches inherited reports only through such a pickup.
    const reportPickup = async (
        scope: PeerScope,
        pickupRef: unknown,
    ): Promise<ConversationStoredSessionIntent | undefined> => {
        if (!Number.isSafeInteger(pickupRef))
            return undefined

        const wake = await repository.read<ConversationStoredSessionIntent>(
            scope.partition,
            conversationSessionKeys.intent(pickupRef as number),
        )

        return wake?.kind === 'wake-delegator'
            && (wake.participantId === scope.participantId || wake.intentSeq === scope.recoveredReportPickupRef)
            && wake.sessionGeneration === scope.sessionGeneration
            ? wake
            : undefined
    }

    // Admission rechecks the task, the target and the caller's authority in
    // the committing transaction. The task read here only names the target.
    const taskCommand = async (
        input: Readonly<Record<string, unknown>>,
        build: (task: ConversationTask) => ConversationParticipantPeerCommand,
    ): Promise<Record<string, unknown>> => {
        const scope = await ports.current()
        const task = await sessionTask(
            scope,
            String(input.taskRef),
        )

        if (!task)
            return { status: 'unavailable' }

        const id = stableId(
            scope,
            ports.callId(),
        )
        const result = await ports.command(
            `peer_${id}`,
            build(task),
            scope.sessionGeneration,
        )

        return result.status === 'rejected' ? result : {
            status: 'requested',
            taskRef: task.taskId,
            participantRef: task.assigneeParticipantId,
        }
    }

    const searchTasks = async (
        scope: PeerScope,
        filter: TaskFilter,
        limit: number,
        cursor: string | undefined,
    ): Promise<{
        tasks: Record<string, unknown>[]
        cursor?: string
    }> => {
        const tasks: Record<string, unknown>[] = []
        let after = cursor ? `${TASK_PREFIX}${cursor}` : undefined
        let scanned = 0

        while (scanned < TASK_SCAN_LIMIT) {
            const page = await repository.query<StoredTask>(
                scope.partition,
                TASK_PREFIX,
                {
                    limit: Math.min(TASK_SCAN_PAGE, TASK_SCAN_LIMIT - scanned),
                    ...(after ? { after } : {}),
                },
            )

            for (const row of page.items) {
                scanned++
                after = String(row.sk ?? `${TASK_PREFIX}${row.taskId}`)

                if (
                    row.sessionGeneration !== scope.sessionGeneration
                    || !matches(row, filter)
                )
                    continue

                tasks.push({
                    taskRef: row.taskId,
                    participantRef: row.assigneeParticipantId,
                    delegatorRef: row.delegatorParticipantId,
                    ...(row.parentTaskId ? { parentTaskRef: row.parentTaskId } : {}),
                    state: row.state,
                    ...(row.currentAttemptId ? { attemptRef: row.currentAttemptId } : {}),
                    instruction: preview(row.instruction),
                    ...(row.tierReview && { tierReview: row.tierReview }),
                    ...(row.minTierId && row.maxTierId && {
                        tierBand: {
                            minTierId: row.minTierId,
                            maxTierId: row.maxTierId,
                            ...(row.allowedComplexityRange
                                && row.complexityRange
                                ? { complexity: row.complexityRange.min }
                                : {}),
                        },
                        classificationReason: row.classificationReason,
                    }),
                    reportAvailable: row.reportSeq !== undefined,
                    delegatedByYou: row.delegatorParticipantId === scope.participantId,
                    assignedToYou: row.assigneeParticipantId === scope.participantId,
                    updatedAt: row.updatedAt,
                })

                if (tasks.length === limit)
                    return {
                        tasks,
                        cursor: after.slice(TASK_PREFIX.length),
                    }
            }

            if (!page.cursor)
                return { tasks }

            after = page.cursor
        }

        return {
            tasks,
            ...(after ? { cursor: after.slice(TASK_PREFIX.length) } : {}),
        }
    }

    const reviewTools: PeerTool[] = [
        {
            kind: 'tool',
            name: 'request_task_tier_review',
            description: 'Ask an independent session evaluator to review the proposed range for a queued or failed task. Explain the new evidence about complexity. An idle model is not evidence.',
            intent: 'execute',
            operationFamilies: [SESSION_ORCHESTRATION_FAMILY],
            schema: schema({
                taskRef: reference,
                evaluatorId: reference,
                reason: {
                    type: 'string',
                    minLength: 1,
                    maxLength: 1024,
                },
            }),
            execute: async input => await taskCommand(
                input,
                task => ({
                    kind: 'request-tier-review',
                    taskId: task.taskId,
                    evaluatorId: String(input.evaluatorId),
                    reason: String(input.reason),
                }),
            ),
        },
        {
            kind: 'tool',
            name: 'resolve_task_tier_review',
            description: 'As the named independent evaluator, set the inclusive range supported by the task evidence. Use the review reference from your message or from list_session_work.',
            intent: 'execute',
            operationFamilies: [SESSION_ORCHESTRATION_FAMILY],
            schema: schema({
                taskRef: reference,
                reviewCommandId: reference,
                tierBand: tierBandSchema,
                reason: {
                    type: 'string',
                    minLength: 1,
                    maxLength: 1024,
                },
            }),
            execute: async input => {
                const band = input.tierBand

                if (!isConfiguredTierBand(band))
                    throw new Error('CONVERSATION_TASK_CLASSIFICATION_INVALID')

                return await taskCommand(
                    input,
                    task => ({
                        kind: 'resolve-tier-review',
                        taskId: task.taskId,
                        tierBand: band,
                        reviewCommandId: String(input.reviewCommandId),
                        reason: String(input.reason),
                    }),
                )
            },
        },
    ]

    const definitions: PeerTool[] = [
        ...reviewTools,
        {
            kind: 'tool',
            name: 'claim_session_task',
            description: 'Claim an unstarted task using the current participant’s verified model tier. You may inspect all tasks even when you cannot claim them.',
            intent: 'execute',
            operationFamilies: [SESSION_ORCHESTRATION_FAMILY],
            schema: schema({ taskRef: reference }),
            execute: async input => {
                const scope = await ports.current()
                const id = stableId(
                    scope,
                    ports.callId(),
                )

                return await ports.command(
                    `peer_${  id}`,
                    {
                        kind: 'claim-task',
                        taskId: String(input.taskRef),
                    },
                    scope.sessionGeneration,
                )
            },
        },
        {
            kind: 'tool',
            name: 'send_session_message',
            description: 'Send a message to any other participant in this session. Use replyTo to link a substantive reply to an earlier exchange. For a receipt that should not wake the recipient, use messageType acknowledgement. Skip unnecessary acknowledgements.',
            intent: 'execute',
            operationFamilies: [SESSION_ORCHESTRATION_FAMILY],
            schema: schema(
                {
                    participantRef: reference,
                    text: {
                        type: 'string',
                        minLength: 1,
                        maxLength: 4096,
                    },
                    replyTo: reference,
                    messageType: {
                        type: 'string',
                        enum: ['message', 'question', 'answer', 'acknowledgement'],
                    },
                },
                ['replyTo', 'messageType'],
            ),
            execute: async input => {
                const scope = await ports.current()
                const commandId = `peer_${stableId(
                    scope,
                    ports.callId(),
                )}`
                const messageType = (input.messageType ?? 'message') as 'message' | 'question' | 'answer' | 'acknowledgement'
                const result = await ports.command(
                    commandId,
                    {
                        kind: 'peer-message',
                        participantId: String(input.participantRef),
                        messageType,
                        text: String(input.text).trim(),
                        ...(typeof input.replyTo === 'string' ? { replyTo: input.replyTo } : {}),
                    },
                    scope.sessionGeneration,
                )

                return result.status === 'rejected' ? result : {
                    status: 'accepted',
                    messageRef: conversationPeerMessageId(
                        scope.sessionGeneration,
                        scope.participantId,
                        commandId,
                    ),
                }
            },
        },
        {
            kind: 'tool',
            name: 'inspect_session_graph',
            description: 'Read the interaction graph for this session, including peer exchanges you did not take part in. Choose a record type and optionally provide a linked task, attempt, participant, message, report, command, intent, or lock reference. Continue from the returned cursor.',
            intent: 'inspect',
            operationFamilies: [],
            retainResults: true,
            schema: schema(
                {
                    kind: {
                        type: 'string',
                        enum: sessionGraphKinds,
                    },
                    reference,
                    cursor: {
                        type: 'string',
                        minLength: 1,
                        maxLength: 512,
                    },
                    limit: {
                        type: 'integer',
                        minimum: 1,
                        maximum: 25,
                    },
                },
                ['reference', 'cursor', 'limit'],
            ),
            execute: async input => await inspectConversationSessionGraph(
                repository,
                await ports.current(),
                {
                    kind: input.kind as SessionGraphKind,
                    ...(typeof input.reference === 'string' ? { reference: input.reference } : {}),
                    ...(typeof input.cursor === 'string' ? { cursor: input.cursor } : {}),
                    limit: typeof input.limit === 'number' ? input.limit : 10,
                },
            ),
        },
        {
            kind: 'tool',
            name: 'ask_session_question',
            description: 'Ask for clarification about your task. The session routes the question to your assigner or the lead according to the owner’s preference. Check the linked peer exchange for an answer.',
            intent: 'execute',
            operationFamilies: [SESSION_ORCHESTRATION_FAMILY],
            schema: schema({ text: {
                type: 'string',
                minLength: 1,
                maxLength: 4096,
            } }),
            execute: async input => {
                const scope = await ports.current()
                const commandId = `peer_${stableId(
                    scope,
                    ports.callId(),
                )}`
                const result = await ports.command(
                    commandId,
                    {
                        kind: 'peer-message',
                        messageType: 'question',
                        text: String(input.text).trim(),
                    },
                    scope.sessionGeneration,
                )

                return result.status === 'rejected' ? result : {
                    status: 'accepted',
                    messageRef: conversationPeerMessageId(
                        scope.sessionGeneration,
                        scope.participantId,
                        commandId,
                    ),
                }
            },
        },
        {
            kind: 'tool',
            name: 'request_session_child',
            description: 'Request a child participant in this conversation using an existing approved launch allowance. Returns a participant reference. A request does not confirm startup.',
            intent: 'execute',
            operationFamilies: [SESSION_ORCHESTRATION_FAMILY],
            schema: schema(
                {
                    harness: {
                        type: 'string',
                        enum: ['lixpi', 'codex', 'claude-code', 'custom'],
                    },
                    displayName: {
                        type: 'string',
                        minLength: 1,
                        maxLength: 80,
                    },
                    profileId: reference,
                    runnerId: reference,
                    tierBand: tierBandSchema,
                },
                ['profileId', 'runnerId', 'tierBand'],
            ),
            execute: async input => {
                const scope = await ports.current()
                const {
                    harness,
                    displayName,
                } = input as {
                    harness: 'lixpi' | 'codex' | 'claude-code' | 'custom'
                    displayName: string
                }
                const id = stableId(
                    scope,
                    ports.callId(),
                )
                const participantRef = `child_${id}`
                const result = await ports.command(
                    `peer_${id}`,
                    {
                        kind: 'request-child',
                        parentParticipantId: scope.participantId,
                        childParticipantId: participantRef,
                        harness,
                        displayName: displayName.trim(),
                        ...(typeof input.runnerId === 'string' && { runnerId: input.runnerId }),
                        ...(typeof input.profileId === 'string' && { profileId: input.profileId }),
                        ...(isConfiguredTierBand(input.tierBand) && { tierBand: input.tierBand }),
                        ...(scope.parentTaskId && { taskId: scope.parentTaskId }),
                    },
                    scope.sessionGeneration,
                )

                return result.status === 'rejected' ? result : {
                    status: 'requested',
                    participantRef,
                }
            },
        },
        {
            kind: 'tool',
            name: 'delegate_session_task',
            description: 'Assign a specific task to a participant reference returned by request_session_child or list_session_work. Propose the lowest sufficient and highest appropriate tiers and explain the range. Luna handles prescribed steps, Terra handles bounded changes, Sol handles substantive implementation and diagnosis, and Astra handles architecture and consequential uncertainty. If classification is uncertain, name a separate evaluatorId to review the task before execution.',
            intent: 'execute',
            operationFamilies: [SESSION_ORCHESTRATION_FAMILY],
            schema: schema(
                {
                    participantRef: reference,
                    originalQuestion: {
                        ...instruction,
                        description: 'The original user question to give the writer together with the required reports. Supply with requiredReportTaskIds.',
                    },
                    independent: {
                        type: 'boolean',
                        description: 'Set true for independent parallel assignments. If the named worker is busy, request another authorized instance of its harness for this task.',
                    },
                    requiredReportTaskIds: {
                        type: 'array',
                        items: reference,
                        minItems: 1,
                        uniqueItems: true,
                        description: 'For work that must wait, name every prerequisite taskRef and include the original question in the instruction.',
                    },
                    tierBand: tierBandSchema,
                    evaluatorId: reference,
                    classificationReason: {
                        type: 'string',
                        minLength: 1,
                        maxLength: 1024,
                    },
                    instruction,
                },
                ['evaluatorId', 'requiredReportTaskIds', 'originalQuestion', 'independent'],
            ),
            execute: async input => {
                const scope = await ports.current()
                const id = stableId(
                    scope,
                    ports.callId(),
                )
                const taskRef = `task_${id}`
                const result = await ports.command(
                    `peer_${id}`,
                    {
                        kind: 'delegate',
                        delegatorParticipantId: scope.participantId,
                        assigneeParticipantId: String(input.participantRef),
                        ...(typeof input.originalQuestion === 'string' && { originalQuestion: input.originalQuestion }),
                        ...(input.independent === true && { independent: true }),
                        ...(Array.isArray(input.requiredReportTaskIds) && { requiredReportTaskIds: input.requiredReportTaskIds as string[] }),
                        ...(isConfiguredTierBand(input.tierBand) && { tierBand: input.tierBand }),
                        classificationReason: String(input.classificationReason),
                        ...(typeof input.evaluatorId === 'string' && { evaluatorId: input.evaluatorId }),
                        taskId: taskRef,
                        instruction: String(input.instruction).trim(),
                        ...(scope.parentTaskId && { parentTaskId: scope.parentTaskId }),
                    },
                    scope.sessionGeneration,
                )

                return result.status === 'rejected' ? result : {
                    status: 'queued',
                    taskRef,
                }
            },
        },
        {
            kind: 'tool',
            name: 'list_session_work',
            description: 'List and search every ongoing and completed task in this conversation session, whoever assigned it. Filter by text, state, assignee or assigner, and pass the returned cursor to read the next page. The first page lists participants, current model classes with their complexity ranges, and recent failures delivering messages or reports from your work. Use read_session_report for reports from tasks you delegated.',
            intent: 'inspect',
            operationFamilies: [],
            schema: schema(
                {
                    query: {
                        type: 'string',
                        minLength: 1,
                        maxLength: 200,
                    },
                    state: {
                        type: 'string',
                        enum: taskStates,
                    },
                    participantRef: reference,
                    delegatorRef: reference,
                    cursor: {
                        type: 'string',
                        minLength: 1,
                        maxLength: 256,
                    },
                    limit: {
                        type: 'integer',
                        minimum: 1,
                        maximum: TASK_PAGE_MAX,
                    },
                },
                [
                    'query',
                    'state',
                    'participantRef',
                    'delegatorRef',
                    'cursor',
                    'limit',
                ],
            ),
            execute: async input => {
                const scope = await ports.current()
                const cursor = typeof input.cursor === 'string' ? input.cursor : undefined
                const filter: TaskFilter = {
                    ...(typeof input.query === 'string'
                        && input.query.trim()
                        ? { query: input.query.trim() }
                        : {}),
                    ...(typeof input.state === 'string' ? { state: input.state as ConversationTaskState } : {}),
                    ...(typeof input.participantRef === 'string' ? { participantRef: input.participantRef } : {}),
                    ...(typeof input.delegatorRef === 'string' ? { delegatorRef: input.delegatorRef } : {}),
                }
                const limit = typeof input.limit === 'number' ? input.limit : TASK_PAGE_DEFAULT
                const [participants, page, failures, peerFailures, modelClasses] = await Promise.all([
                    cursor ? undefined : sessionParticipants(repository, scope),
                    searchTasks(
                        scope,
                        filter,
                        limit,
                        cursor,
                    ),
                    cursor ? undefined : repository.query<ConversationReportDeliveryFailure & {
                        pk?: string
                        sk?: string
                        sessionGeneration: number
                        createdAt: number
                    }>(
                        scope.partition,
                        conversationSessionKeys.reportFailures(scope.participantId),
                        {
                            limit: 10,
                            descending: true,
                        },
                    ),
                    cursor ? undefined : repository.query<Omit<ConversationPeerMessage, 'text'> & {
                        pk?: string
                        sk?: string
                    }>(
                        scope.partition,
                        conversationSessionKeys.peerFailures(scope.participantId),
                        {
                            limit: 10,
                            descending: true,
                        },
                    ),
                    cursor ? undefined : ports.modelClasses?.(),
                ])
                const reportDeliveryFailures = failures?.items.filter(row => row.sessionGeneration === scope.sessionGeneration).map(
                    ({
                        pk: _pk,
                        sk: _sk,
                        sessionGeneration: _generation,
                        ...failure
                    }) => failure,
                ) ?? []
                const peerDeliveryFailures = peerFailures?.items.filter(row => row.sessionGeneration === scope.sessionGeneration).map(
                    ({
                        pk: _pk,
                        sk: _sk,
                        ...failure
                    }) => failure,
                ) ?? []

                return {
                    ...(participants ? {
                        participants: participants.items.map(
                            row => ({
                                participantRef: row.participantId,
                                displayName: row.displayName,
                                state: row.state,
                                you: row.participantId === scope.participantId,
                            }),
                        ),
                        ...(participants.cursor ? { moreParticipants: true } : {}),
                    } : {}),
                    tasks: page.tasks,
                    ...(modelClasses ? { modelClasses } : {}),
                    ...(reportDeliveryFailures.length ? { reportDeliveryFailures } : {}),
                    ...(peerDeliveryFailures.length ? { peerDeliveryFailures } : {}),
                    ...(page.cursor ? { cursor: page.cursor } : {}),
                }
            },
        },
        {
            kind: 'tool',
            name: 'list_workflow_inputs',
            description: 'Page the immutable reports supplied to your current synthesis task. Read each remaining report with read_session_report, using its taskRef and reportSeq.',
            intent: 'inspect',
            operationFamilies: [],
            schema: schema(
                { offset: {
                    type: 'integer',
                    minimum: 0,
                } },
                ['offset'],
            ),
            execute: async input => {
                const scope = await ports.current()
                const inputs = scope.parentTaskId
                    ? await readWorkflowInputs(
                        repository,
                        scope.partition,
                        scope.sessionGeneration,
                        scope.parentTaskId,
                    )
                    : undefined

                if (!inputs)
                    return { status: 'unavailable' }

                const offset = typeof input.offset === 'number' ? input.offset : 0
                const page = inputs.reports.slice(offset, offset + REPORT_PAGE_DEFAULT)

                return {
                    reports: page.map(
                        entry => ({
                            taskRef: entry.taskId,
                            reportSeq: entry.reportSeq,
                        }),
                    ),
                    ...(offset + page.length < inputs.reports.length && { nextOffset: offset + page.length }),
                }
            },
        },
        {
            kind: 'tool',
            name: 'list_session_reports',
            description: 'List the reports a session report notification delivered to you. Pass the pickupRef it names, or a wakeIntentSeq from a report failure in list_session_work, and pass the returned cursor to read the next page. Use read_session_report with each entry\'s taskRef and reportSeq and the same pickupRef.',
            intent: 'inspect',
            operationFamilies: [],
            schema: schema(
                {
                    pickupRef: sequenceReference,
                    cursor: {
                        type: 'string',
                        minLength: 1,
                        maxLength: 256,
                    },
                    limit: {
                        type: 'integer',
                        minimum: 1,
                        maximum: REPORT_PAGE_MAX,
                    },
                },
                [
                    'cursor',
                    'limit',
                ],
            ),
            execute: async input => {
                const scope = await ports.current()
                const wake = await reportPickup(scope, input.pickupRef)

                if (!wake)
                    return { status: 'unavailable' }

                const page = await reportReferences.page(
                    scope.partition,
                    wake,
                    {
                        ...(typeof input.cursor === 'string' ? { cursor: input.cursor } : {}),
                        limit: typeof input.limit === 'number' ? input.limit : REPORT_PAGE_DEFAULT,
                    },
                )

                return {
                    pickupRef: wake.intentSeq,
                    ...(wake.inheritedFromParticipantId ? { inheritedFromParticipantRef: wake.inheritedFromParticipantId } : {}),
                    reports: page.references.map(
                        entry => ({
                            taskRef: entry.taskId,
                            reportSeq: entry.reportSeq,
                            attemptRef: entry.attemptId,
                            reporterParticipantRef: entry.reporterParticipantId,
                            delegatorParticipantRef: entry.delegatorParticipantId,
                        }),
                    ),
                    ...(page.cursor ? { cursor: page.cursor } : {}),
                }
            },
        },
        {
            kind: 'tool',
            name: 'read_session_report',
            description: 'Read a completed report for a task you delegated. Specify reportSeq when a session report notification names it. For a report the notification delivered on behalf of a participant that left the session, also pass its pickupRef.',
            intent: 'inspect',
            operationFamilies: [],
            retainResults: true,
            schema: schema(
                {
                    taskRef: reference,
                    reportSeq: sequenceReference,
                    pickupRef: sequenceReference,
                },
                [
                    'reportSeq',
                    'pickupRef',
                ],
            ),
            execute: async input => {
                const scope = await ports.current()
                const task = await sessionTask(
                    scope,
                    String(input.taskRef),
                )
                const workflow = scope.parentTaskId
                    && task
                    ? await readWorkflowInputs(
                        repository,
                        scope.partition,
                        scope.sessionGeneration,
                        scope.parentTaskId,
                    )
                    : undefined
                const prerequisite = workflow?.reports.find(entry => entry.taskId === input.taskRef)
                const selectedReport = (input.reportSeq as number | undefined) ?? prerequisite?.reportSeq
                const supplied = prerequisite !== undefined && prerequisite.reportSeq === selectedReport
                const wake = input.pickupRef === undefined
                    || selectedReport === undefined
                    ? undefined
                    : await reportPickup(scope, input.pickupRef)
                const delivered = wake
                    && selectedReport !== undefined
                    ? await reportReferences.includes(
                        scope.partition,
                        wake,
                        selectedReport,
                    )
                    : false

                if (
                    !task
                    || (task.delegatorParticipantId !== scope.participantId && !delivered && !supplied)
                )
                    return { status: 'unavailable' }

                const reportSeq = selectedReport ?? task.reportSeq

                if (reportSeq === undefined)
                    return { status: task.state }

                const report = await repository.read<ConversationTaskReport>(
                    scope.partition,
                    conversationSessionKeys.report(reportSeq),
                )

                return report?.taskId === task.taskId
                    && (selectedReport !== undefined || report.attemptId === task.currentAttemptId)
                    && (report.delegatorParticipantId === scope.participantId || delivered || supplied)
                    ? {
                        status: 'completed',
                        taskRef: task.taskId,
                        summary: report.summary,
                    }
                    : { status: 'unavailable' }
            },
        },
        {
            kind: 'tool',
            name: 'steer_session_task',
            description: 'Correct the instructions for a task you assigned while its participant is still working on it. The session lead may steer any open task. Acceptance means the correction is queued for delivery, not that the participant has acted on it.',
            intent: 'execute',
            operationFamilies: [SESSION_ORCHESTRATION_FAMILY],
            schema: schema({
                taskRef: reference,
                instruction,
            }),
            execute: async input =>
                await taskCommand(
                    input,
                    task => ({
                        kind: 'steer',
                        participantId: task.assigneeParticipantId,
                        taskId: task.taskId,
                        instruction: String(input.instruction).trim(),
                    }),
                ),
        },
        {
            kind: 'tool',
            name: 'interrupt_session_task',
            description: 'Stop a task that is still open in this session, whoever assigned it. Acceptance means the stop request is queued; list_session_work shows when the task has stopped.',
            intent: 'execute',
            operationFamilies: [SESSION_ORCHESTRATION_FAMILY],
            schema: schema({ taskRef: reference }),
            execute: async input =>
                await taskCommand(
                    input,
                    task => ({
                        kind: 'interrupt',
                        participantId: task.assigneeParticipantId,
                        taskId: task.taskId,
                    }),
                ),
        },
        {
            kind: 'tool',
            name: 'retry_session_task',
            description: 'Start the next attempt of a failed task in this session, whoever assigned it. Lixpi accepts the retry only after it has confirmed that the previous attempt ended; a task whose outcome is unknown must be reconciled first. You are recorded as the participant who started the new attempt.',
            intent: 'execute',
            operationFamilies: [SESSION_ORCHESTRATION_FAMILY],
            schema: schema({ taskRef: reference }),
            execute: async input =>
                await taskCommand(
                    input,
                    task => ({
                        kind: 'retry',
                        taskId: task.taskId,
                    }),
                ),
        },
    ]

    const approvals = ports.approvals

    if (approvals)
        definitions.push(
            {
                kind: 'tool',
                name: 'inspect_session_approval',
                description: 'Inspect a pending native operation approval for a task you assigned. Omit approvalRef to list your pending approvals.',
                intent: 'inspect',
                operationFamilies: [],
                schema: schema({ approvalRef: reference }, ['approvalRef']),
                execute: async input => await approvals.inspect(typeof input.approvalRef === 'string' ? input.approvalRef : undefined),
            },
            {
                kind: 'tool',
                name: 'respond_session_approval',
                description: 'Allow or deny the pending native operation you reviewed with inspect_session_approval.',
                intent: 'execute',
                operationFamilies: [SESSION_ORCHESTRATION_FAMILY],
                schema: schema({
                    approvalRef: reference,
                    decision: {
                        type: 'string',
                        enum: ['allow', 'deny'],
                    },
                }),
                execute: async input => await approvals.respond(
                    String(input.approvalRef),
                    input.decision === 'allow' ? 'allow' : 'deny',
                ),
            },
        )

    if (ports.fileLocks) {
        const {
            list,
            mutate,
        } = ports.fileLocks
        definitions.push({
            kind: 'tool',
            name: 'list_session_file_locks',
            description: 'Inspect held, waiting and recently released file locks across this conversation session. A runner marked unavailable may have newer information.',
            intent: 'inspect',
            operationFamilies: [],
            schema: schema({}),
            execute: async () => await list(await ports.current()),
        })

        if (mutate) {
            for (const action of ['acquire', 'release'] as const)
                definitions.push({
                    kind: 'tool',
                    name: `${action}_session_file_lock`,
                    description: action === 'acquire'
                                        ? 'Request the file lock for a selected writable resource in your sandbox. Use a relative file path or an empty path for a single-file grant. Choose a requestId and reuse it when retrying or checking a waiting request. Write only after it is held.'
                                        : 'Release your held file lock or cancel your waiting request, using the same resourceId, path and requestId from acquisition. Complete all writes before releasing.',
                    intent: 'execute',
                    operationFamilies: [SESSION_ORCHESTRATION_FAMILY],
                    schema: schema(lockFields),
                    execute: async input => {
                        const scope = await ports.current()

                        return await mutate(
                            scope,
                            {
                                action,
                                resourceId: String(input.resourceId),
                                path: String(input.path),
                                requestId: String(input.requestId),
                            },
                        )
                    },
                })
        }
    }

    return definitions.map(
        tool => ({
            ...tool,
            execute: async input => {
                if (
                    tool.name === 'request_session_child'
                    && (input.runnerId === undefined) !== (input.profileId === undefined)
                )
                    throw new Error('CONVERSATION_PEER_TOOL_ARGUMENTS_INVALID')

                if (
                    !validateJsonSchemaValue(tool.schema, input).valid
                    || (input.tierBand !== undefined && !isConfiguredTierBand(input.tierBand))
                )
                    throw new Error('CONVERSATION_PEER_TOOL_ARGUMENTS_INVALID')

                return await tool.execute(input)
            },
        }),
    )
}
