import {
    CONVERSATION_DEFAULT_PARTICIPANT_ID,
    CONVERSATION_PARTICIPANT_ONLY_COMMANDS,
    CONVERSATION_RESPONSE_MAX_BYTES,
    CONVERSATION_SESSION_PAGE_LIMIT,
    CONVERSATION_USER_ONLY_COMMANDS,
    type AccountWorkContext,
    type AgentOrchestrationSessionScope,
    type ConversationActivityPage,
    type ConversationActivityReadRequest,
    type ConversationActivityReadResult,
    type ConversationNativeAgentActivity,
    type ConversationNativeAgentSummary,
    type ConversationAttemptIdentity,
    type ConversationCommandBase,
    type ConversationEvent,
    type ConversationEventPayloads,
    type ConversationLaunchChoice,
    type ConversationNativeWorkerFunding,
    type ConversationParticipant,
    type ConversationParticipantExecution,
    type ConversationParticipantsPage,
    type ConversationPeerMessage,
    type ConversationReportsPage,
    type ConversationSessionAcknowledgement,
    type ConversationSessionActor,
    type ConversationSessionCommand,
    type ConversationSessionCommandRecord,
    type ConversationSessionCommandRequest,
    type ConversationSessionIntent,
    type ConversationSessionReadRequest,
    type ConversationTask,
    type ConversationTaskAttempt,
    type ConversationTaskReport,
    type ConversationTurn,
} from '@lixpi/constants'
import {
    isTransactionConditionalCheckFailure,
    type TransactOperation,
} from '@lixpi/dynamodb-service'
import {
    conversationParticipantForViewer,
    conversationPayloadHash,
} from './conversation-protocol.ts'
import {
    conversationDueKey,
    conversationDuePartition,
    conversationPartition,
    conversationPeerMessageId,
    conversationSequenceKey,
    conversationSessionLifecycle,
    fundedNativeWorkerTasks,
    isConversationGenerationOpen,
    isConversationParticipantTreeOpen,
    conversationSessionKeys,
    conversationSessionState,
    nativeWorkerFundingCurrent,
    nativeWorkerSession,
    pendingConversationLead,
    type ConversationDispatch,
    type ConversationMeta,
    type ConversationStoredSessionIntent,
    type ConversationRepository,
    type ConversationSessionState,
} from './conversation-repository.ts'
import {
    ConversationModelRouting,
    type ConversationModelProfileReader,
} from './conversation-model-routing.ts'
import { ConversationSessionOutbox } from './conversation-session-outbox.ts'
import {
    readWorkspaceAgentConfiguration,
    workspaceAgentAdmissionFence,
} from './workspace-agent-configuration.ts'
import {
    nativeAgentActivityPrefix,
    nativeAgentCursorKey,
    nativeAgentCursorScope,
    nativeAgentSummariesForViewer,
    nativeAgentSummaryPrefix,
} from './conversation-native-agent-observations.ts'
import { mergeConversationTransactionOperations } from './conversation-transaction-operations.ts'
import {
    correctedTaskDelivery,
    correctionEvent,
    isCorrectedAttempt,
    resumeCorrectedTask,
} from './conversation-task-correction.ts'
import {
    type ConversationOwner,
} from './conversation-owner.ts'
import {
    runnerBindingAdmissionFence,
    runnerSignInAllows,
    type BoundRunnerParticipant,
} from '../../services/agent-runner-bindings.ts'
import {
    conversationAttemptFence,
    conversationAttemptId,
    conversationExecutionRelease,
    recoveryGrantsAvailable,
    runnerAdmissionFences,
} from './conversation-participant-execution.ts'

export type ConversationSessionLoad = {
    meta: ConversationMeta
    pk: string
    fences: TransactOperation[]
    account?: AccountWorkContext
}

export type ConversationSessionPorts = {
    connectedLeadChoices?: (
        scope: AgentOrchestrationSessionScope,
        userId: string,
        harness: Extract<ConversationSessionCommand, { kind: 'make-connected-lead' }>['harness'],
    ) => Promise<ConversationLaunchChoice[]>
    modelProfileExists?: (
        userId: string,
        profileId: string,
    ) => Promise<boolean>
    modelProfile?: ConversationModelProfileReader
    clarificationRecipient?: (
        meta: ConversationMeta,
        participantId: string,
    ) => Promise<'assigner' | 'lead' | undefined>
    // Checks workspace access for the authenticated user and loads the
    // conversation metadata. Every command asks for write access.
    load: (
        request: ConversationCommandBase,
        userId: string,
        write: boolean,
    ) => Promise<ConversationSessionLoad>
    publish: (event: ConversationEvent) => Promise<void>
    // Wakes the local outbox sweep after an intent commits.
    dispatchScheduled: (dueAt: number) => void
    now: () => number
}

type SessionEvent = {
    [Kind in keyof ConversationEventPayloads]: {
        type: Kind
        payload: ConversationEventPayloads[Kind]
    }
}[keyof ConversationEventPayloads]

type PendingIntent = Omit<ConversationSessionIntent, 'intentSeq' | 'commandId' | 'sessionGeneration' | 'state' | 'createdAt'> & {
    deliveryAccount?: AccountWorkContext
}

// What one admitted command changes besides the command record, receipt and
// acceptance event that every command writes.
type Admission = {
    meta?: Partial<ConversationMeta>
    operations?: (pk: string) => TransactOperation[]
    events?: SessionEvent[]
    intents?: PendingIntent[]
    report?: Omit<ConversationTaskReport, 'reportSeq' | 'commandId' | 'createdAt'>
    // Set when operations schedule existing intents for delivery again.
    republished?: boolean
    systemOrigin?: ConversationSessionCommandRecord['systemOrigin']
}

export type ConversationSessionRejection = {
    code: string
    message: string
}

type Rejection = ConversationSessionRejection

type AttemptRecovery = {
    predecessorAttemptId: string
    assigneeParticipantId: string
    origin: 'heartbeat-recovery' | 'provider-quota'
    tierBand: NonNullable<ConversationSessionIntent['recoveryTierBand']>
    builtInTier?: string
    funding?: ConversationNativeWorkerFunding
}

type SessionCommandOptions = {
    owner?: ConversationAttemptIdentity
    takeover?: NonNullable<ConversationSessionIntent['takeoverLaunch']>
    native?: {
        owner: ConversationOwner
        continuationEpoch: number
        verifiedNativeModelId?: string
    }
    takeoverClaim?: (now: number) => TransactOperation
    recovery?: AttemptRecovery
    recoveryLaunch?: ConversationSessionIntent['recoveryLaunch']
    inheritedCommandId?: string
    workspaceInterruptFence?: TransactOperation
}

type AdmissionContext = {
    pk: string
    account?: AccountWorkContext
    meta: ConversationMeta
    session: ConversationSessionState
    actor: ConversationSessionActor
    commandId: string
    routing: ConversationModelRouting
    takeover?: NonNullable<ConversationSessionIntent['takeoverLaunch']>
    recovery?: AttemptRecovery
    recoveryLaunch?: ConversationSessionIntent['recoveryLaunch']
    nativeTurn?: ConversationTurn
    nativeWorkerFunding?: ConversationNativeWorkerFunding
    // The private backing conversation a built-in worker runs in, read under
    // that worker's own lease. Absent for every other actor.
    nativeSource?: {
        pk: string
        meta: ConversationMeta
    }
    // Partitions whose metadata row this transaction already writes or checks.
    fencedMetaPartitions?: ReadonlySet<string>
    verifiedNativeModelId?: string
    origin?: {
        owner: ConversationAttemptIdentity
        taskId: string
    }
    now: number
}

type AcceptedAcknowledgement = Extract<ConversationSessionAcknowledgement, { status: 'accepted' }>

type StoredReceipt = {
    payloadHash: string
    acknowledgement: AcceptedAcknowledgement
}

export type ConversationRecipient = {
    recipientParticipantId: string
    leadRevision: number
}

const ATTEMPTS = 5
const modelRoutingCommands = new Set([
    'request-child',
    'delegate',
    'claim-task',
    'resolve-tier-review',
    'retry',
])

// Each re-offered intent writes three rows, and DynamoDB caps a transaction
// at 100 operations.
const REOFFER_LIMIT = 20

const openTaskStates = new Set<ConversationTask['state'] | undefined>([
    'accepted',
    'running',
])

const retryableTaskStates = new Set<ConversationTask['state'] | undefined>(['failed'])

// Attempt states that prove the previous attempt stopped producing effects.
// An unexpected termination counts only once its exit is confirmed.
const endedAttemptStates = new Set<ConversationTaskAttempt['state'] | undefined>([
    'failed',
    'abandoned',
    'unexpectedly-terminated',
])

// The commands the built-in agent's peer tools send for the default
// participant. The runner endpoint admits the same kinds for bound runners.
const nativePeerKinds = new Set<ConversationSessionCommand['kind']>([
    'peer-message',
    'claim-task',
    'request-tier-review',
    'resolve-tier-review',
    'request-child',
    'delegate',
    'steer',
    'interrupt',
    'retry',
])

const openAttemptStates = new Set<ConversationTaskAttempt['state'] | undefined>([
    'accepted',
    'running',
])

const rejection = (
    code: string,
    message: string,
): Rejection => ({
    code,
    message,
})

export const isConversationSessionRejection = (value: object): value is Rejection => 'code' in value && 'message' in value

const actorKey = (actor: ConversationSessionActor): string => (actor.kind === 'user' ? `user:${actor.userId}` : `participant:${actor.participantId}`)

const withoutKeys = <T>(row: T & {
    pk?: string
    sk?: string
}): T => {
    const {
        pk: _pk,
        sk: _sk,
        ...value
    } = row

    return value as T
}

const fundingUnavailable = (): Rejection => rejection(
    'CONVERSATION_NATIVE_WORKER_FUNDING_UNAVAILABLE',
    'This Lixpi worker’s parent allocation is no longer active for this requester.',
)

const sameWorkerFunding = (
    left: ConversationNativeWorkerFunding,
    right: ConversationNativeWorkerFunding,
): boolean =>
    left.conversationAssetId === right.conversationAssetId
        && left.userId === right.userId
        && left.turnId === right.turnId
        && left.runId === right.runId
        && left.budgetAllocationId === right.budgetAllocationId
        && left.continuationEpoch === right.continuationEpoch

// Partitions whose metadata row one of these operations writes or checks. A
// transaction may touch each row only once.
const metaPartitions = (
    tableName: string,
    operations: TransactOperation[],
): string[] =>
    operations.flatMap(operation => {
        const key = 'key' in operation ? operation.key : operation.item

        return operation.tableName === tableName
            && key.sk === 'META'
            && typeof key.pk === 'string'
            ? [key.pk]
            : []
    })

export type ConversationNativeWorkerFundingSource = {
    pk: string
    meta: ConversationMeta
    turn: ConversationTurn
    activity: TransactOperation[]
    parentParticipantId?: string
}

type NativeWorkerRequestOrigin = {
    taskId: string
    owner: ConversationAttemptIdentity
    privateParent?: ConversationNativeWorkerFunding
}

type NativeWorkerRequest = {
    userId: string
    account?: AccountWorkContext
    origin?: NativeWorkerRequestOrigin
    sourceConversationAssetId?: string
    retryCommandId?: string
}

type StoredNativeWorkerDelegation = {
    funding: ConversationNativeWorkerFunding
    privateParent: ConversationNativeWorkerFunding
}

// Proves which run pays for a Lixpi worker. Funding without a conversation ID
// belongs to the session's own run. Funding that names one belongs to the
// backing run of a private built-in parent. That funding is current only
// while the parent still works on an open attempt in the same session
// generation, workspace and organization for the same person, and its run
// still holds the same allocation.
export class ConversationNativeWorkerFundingLineage {
    constructor(private readonly repository: ConversationRepository) {}

    async source(
        pk: string,
        meta: ConversationMeta,
        funding: ConversationNativeWorkerFunding,
        userId: string,
    ): Promise<ConversationNativeWorkerFundingSource | undefined> {
        if (funding.userId !== userId)
            return undefined

        if (!funding.conversationAssetId) {
            if (!nativeWorkerFundingCurrent(meta, funding))
                return undefined

            const turn = await this.repository.read<ConversationTurn>(pk, `TURN#${funding.turnId}`)

            return turn?.userId === userId
                && (turn.recipientParticipantId ?? CONVERSATION_DEFAULT_PARTICIPANT_ID) === CONVERSATION_DEFAULT_PARTICIPANT_ID
                ? {
                    pk,
                    meta,
                    turn,
                    activity: [],
                }
                : undefined
        }

        const sourcePk = conversationPartition(meta.organizationId, funding.conversationAssetId)

        if (sourcePk === pk)
            return undefined

        const parent = await this.repository.read<ConversationMeta>(sourcePk, 'META')
        const worker = parent?.nativeSessionWorker

        if (
            !parent
            || !worker
            || parent.organizationId !== meta.organizationId
            || parent.workspaceId !== meta.workspaceId
            || parent.conversationAssetId !== funding.conversationAssetId
            || parent.ownerUserId !== userId
            || parent.nativeParticipantRevoked
            || worker.conversationAssetId !== meta.conversationAssetId
            || !isConversationGenerationOpen(meta, worker.sessionGeneration)
            || !nativeWorkerFundingCurrent(parent, funding)
        )
            return undefined

        const [turn, shared] = await Promise.all([
            this.repository.read<ConversationTurn>(sourcePk, `TURN#${funding.turnId}`),
            nativeWorkerSession(
                this.repository,
                meta.organizationId,
                worker,
            ),
        ])
        const workId = turn?.sessionTask?.taskId ?? (worker.sourceTurnId ? `turn-${worker.sourceTurnId}` : undefined)
        const attemptId = turn?.sessionTask?.attemptId
            ?? worker.attemptId
            ?? conversationAttemptId(worker.intentSeq)

        if (
            turn?.userId !== userId
            || shared?.pk !== pk
            || !workId
        )
            return undefined

        const [attempt, task] = await Promise.all([
            this.repository.read<ConversationTaskAttempt>(
                pk,
                conversationSessionKeys.attempt(workId, attemptId),
            ),
            turn.sessionTask ? this.repository.read<ConversationTask>(
                pk,
                conversationSessionKeys.task(workId),
            ) : undefined,
        ])

        if (
            attempt?.participantId !== worker.participantId
            || attempt.sessionGeneration !== worker.sessionGeneration
            || !openAttemptStates.has(attempt.state)
            || (turn.sessionTask && (task?.assigneeParticipantId !== worker.participantId || task.sessionGeneration !== worker.sessionGeneration || task.currentAttemptId !== attemptId || !openTaskStates.has(task.state)))
        )
            return undefined

        return {
            pk: sourcePk,
            meta: parent,
            turn,
            parentParticipantId: worker.participantId,
            activity: this.activity(
                pk,
                attempt,
                task,
            ),
        }
    }

    private activity(
        pk: string,
        attempt: ConversationTaskAttempt,
        task?: ConversationTask,
    ): TransactOperation[] {
        const identityNames = {
            '#generation': 'sessionGeneration',
            '#state': 'state',
            '#participant': 'participantId',
        }
        const openValues = {
            ':generation': attempt.sessionGeneration,
            ':accepted': 'accepted',
            ':running': 'running',
            ':participant': attempt.participantId,
        }

        return [{
            type: 'check',
            tableName: this.repository.tableName,
            key: {
                pk,
                sk: conversationSessionKeys.attempt(attempt.taskId, attempt.attemptId),
            },
            conditionExpression: '#generation = :generation AND #participant = :participant AND #state IN (:accepted, :running)',
            expressionAttributeNames: identityNames,
            expressionAttributeValues: openValues,
        }, ...(task ? [{
            type: 'check' as const,
            tableName: this.repository.tableName,
            key: {
                pk,
                sk: conversationSessionKeys.task(task.taskId),
            },
            conditionExpression: '#generation = :generation AND #participant = :participant AND #attempt = :attempt AND #state IN (:accepted, :running)',
            expressionAttributeNames: {
                ...identityNames,
                '#participant': 'assigneeParticipantId',
                '#attempt': 'currentAttemptId',
            },
            expressionAttributeValues: {
                ...openValues,
                ':attempt': attempt.attemptId,
            },
        }] : [])]
    }

    // Keeps a private parent's run on the same allocation until the admitting
    // transaction commits. The session's own run needs no separate check
    // because every admission writes the session metadata row.
    fence(
        source: ConversationNativeWorkerFundingSource,
        funding: ConversationNativeWorkerFunding,
    ): TransactOperation {
        const allocated = source.meta.run?.budgetAllocationId !== undefined

        return {
            type: 'check',
            tableName: this.repository.tableName,
            key: {
                pk: source.pk,
                sk: 'META',
            },
            conditionExpression: `#run.#runId = :fundingRun AND #run.#turn = :fundingTurn AND #run.#continuation = :fundingContinuation AND #run.#state IN (:fundingRunning, :fundingWaiting) AND ${allocated ? '#run.#allocation = :fundingAllocation' : 'attribute_not_exists(#run.#allocation)'}`,
            expressionAttributeNames: {
                '#run': 'run',
                '#runId': 'runId',
                '#turn': 'turnId',
                '#continuation': 'continuationEpoch',
                '#state': 'state',
                '#allocation': 'budgetAllocationId',
            },
            expressionAttributeValues: {
                ':fundingRun': funding.runId,
                ':fundingTurn': funding.turnId,
                ':fundingContinuation': funding.continuationEpoch,
                ':fundingRunning': 'running',
                ':fundingWaiting': 'waiting-tools',
                ...(allocated ? { ':fundingAllocation': funding.budgetAllocationId } : {}),
            },
        }
    }

    // The lineage a private built-in parent recorded when it delegated this
    // task to an external participant.
    async delegated(
        pk: string,
        taskId: string,
    ): Promise<ConversationNativeWorkerFunding | undefined> {
        return (await this.delegatedSource(pk, taskId))?.funding
    }

    async delegatedSource(
        pk: string,
        taskId: string,
    ): Promise<StoredNativeWorkerDelegation | undefined> {
        const row = await this.repository.read<StoredNativeWorkerDelegation | ConversationNativeWorkerFunding>(
            pk,
            this.key(taskId),
        )

        if (row)
            return 'funding' in row ? withoutKeys(row) : {
                funding: withoutKeys(row),
                privateParent: withoutKeys(row),
            }
    }

    record(
        pk: string,
        taskId: string,
        funding: StoredNativeWorkerDelegation,
    ): TransactOperation {
        return this.repository.put(
            pk,
            this.key(taskId),
            funding,
        )
    }

    request(
        pk: string,
        kind: 'participant' | 'task',
        id: string,
    ): Promise<NativeWorkerRequest | undefined> {
        return this.repository.read(pk, `NATIVE_WORKER_REQUEST#${kind}#${id}`)
    }

    recordRequest(
        pk: string,
        kind: 'participant' | 'task',
        id: string,
        request: NativeWorkerRequest,
    ): TransactOperation {
        const key = `NATIVE_WORKER_REQUEST#${kind}#${id}`

        return request.retryCommandId ? this.repository.replace(
            pk,
            key,
            request,
        ) : this.repository.put(
            pk,
            key,
            request,
        )
    }

    async requestFences(
        pk: string,
        meta: ConversationMeta,
        origin: NativeWorkerRequestOrigin,
        userId: string,
        now: number,
    ): Promise<TransactOperation[] | undefined> {
        const {
            owner,
            taskId,
            privateParent,
        } = origin
        const [attempt, task, execution, parent] = await Promise.all([
            this.repository.read<ConversationTaskAttempt>(
                pk,
                conversationSessionKeys.attempt(taskId, owner.attemptId),
            ),
            this.repository.read<ConversationTask>(
                pk,
                conversationSessionKeys.task(taskId),
            ),
            this.repository.read<ConversationParticipantExecution>(
                pk,
                conversationSessionKeys.execution(owner.participantId),
            ),
            privateParent ? this.source(
                pk,
                meta,
                privateParent,
                userId,
            ) : undefined,
        ])

        if (
            !isConversationGenerationOpen(meta, owner.sessionGeneration)
            || !task
            || task.currentAttemptId !== owner.attemptId
            || task.assigneeParticipantId !== owner.participantId
            || task.sessionGeneration !== owner.sessionGeneration
            || task.state !== 'running'
            || attempt?.state !== 'running'
            || attempt.ownershipEpoch !== owner.ownershipEpoch
            || attempt.ownerId !== owner.ownerId
            || attempt.participantId !== owner.participantId
            || attempt.sessionGeneration !== owner.sessionGeneration
            || execution?.activeTaskId !== taskId
            || execution.activeAttemptId !== owner.attemptId
            || execution.ownershipEpoch !== owner.ownershipEpoch
            || execution.ownerId !== owner.ownerId
            || (execution.leaseExpiresAt ?? 0) <= now
            || (privateParent && (!parent || task.sourceTurnId !== privateParent.turnId || task.delegatorParticipantId !== parent.parentParticipantId))
        )
            return undefined

        return [
            conversationAttemptFence(
                this.repository,
                pk,
                owner,
                now,
            ),
            ...this.activity(
                pk,
                attempt,
                task,
            ),
            ...(parent
                && privateParent
                ? [this.fence(parent, privateParent), ...parent.activity]
                : []),
        ]
    }

    private key(taskId: string): string {
        return `NATIVE_WORKER_FUNDING_LINEAGE#${taskId}`
    }
}

export class ConversationSessionService {
    private readonly outbox: ConversationSessionOutbox
    private readonly fundingLineage: ConversationNativeWorkerFundingLineage

    constructor(
        private readonly repository: ConversationRepository,
        private readonly ports: ConversationSessionPorts,
    ) {
        this.outbox = new ConversationSessionOutbox(repository)
        this.fundingLineage = new ConversationNativeWorkerFundingLineage(repository)
    }

    async nativePeerCommand(
        request: ConversationSessionCommandRequest,
        owner: ConversationOwner,
        continuationEpoch: number,
        verifiedNativeModelId?: string,
    ): Promise<ConversationSessionAcknowledgement> {
        if (!nativePeerKinds.has(request.command.kind))
            return this.reject(
                request,
                this.actorMismatch(),
            )

        try {
            return await this.command(
                request,
                {
                    kind: 'participant',
                    participantId: owner.nativeSessionWorker?.participantId ?? CONVERSATION_DEFAULT_PARTICIPANT_ID,
                    userId: owner.job.userId,
                    ownerId: owner.ownerId,
                },
                undefined,
                undefined,
                {
                    owner,
                    continuationEpoch,
                    verifiedNativeModelId,
                },
            )
        } catch (error) {
            if (
                error instanceof Error
                && ['CONVERSATION_OWNER_LOST', 'CONVERSATION_CONTINUATION_STOPPED', 'CONVERSATION_WORKSPACE_ACCESS_DENIED', 'ACCOUNT_ADMISSION_DENIED'].includes(error.message)
            )
                return this.reject(
                    request,
                    this.unavailable(),
                )

            throw error
        }
    }

    async command(
        request: ConversationSessionCommandRequest,
        actor: ConversationSessionActor,
        owner?: ConversationAttemptIdentity,
        takeover?: NonNullable<ConversationSessionIntent['takeoverLaunch']>,
        native?: SessionCommandOptions['native'],
        takeoverClaim?: SessionCommandOptions['takeoverClaim'],
        recovery?: AttemptRecovery,
        recoveryLaunch?: ConversationSessionIntent['recoveryLaunch'],
    ): Promise<ConversationSessionAcknowledgement> {
        return await this.executeCommand(
            request,
            actor,
            {
                owner,
                takeover,
                native,
                takeoverClaim,
                recovery,
                recoveryLaunch,
            },
        )
    }

    async inheritedLeadCommand(
        request: ConversationSessionCommandRequest,
        actor: ConversationSessionActor,
        inheritedCommandId: string,
    ): Promise<ConversationSessionAcknowledgement> {
        return await this.executeCommand(
            request,
            actor,
            { inheritedCommandId },
        )
    }

    async workspaceInterrupt(
        request: ConversationSessionCommandRequest,
        userId: string,
        fence: TransactOperation,
    ): Promise<ConversationSessionAcknowledgement> {
        if (request.command.kind !== 'interrupt')
            throw new Error('INVALID_CONVERSATION_SESSION_COMMAND')

        return await this.executeCommand(
            request,
            {
                kind: 'user',
                userId,
            },
            { workspaceInterruptFence: fence },
        )
    }

    private async executeCommand(
        request: ConversationSessionCommandRequest,
        actor: ConversationSessionActor,
        {
            owner,
            takeover,
            native,
            takeoverClaim,
            recovery,
            recoveryLaunch,
            inheritedCommandId,
            workspaceInterruptFence,
        }: SessionCommandOptions,
    ): Promise<ConversationSessionAcknowledgement> {
        const kind = request.command.kind

        if (
            actor.kind === 'user'
            && CONVERSATION_PARTICIPANT_ONLY_COMMANDS.includes(kind)
        )
            return this.reject(
                request,
                rejection('CONVERSATION_SESSION_PARTICIPANT_REQUIRED', 'Only the participant running this work can report it.'),
            )

        if (
            actor.kind === 'participant'
            && CONVERSATION_USER_ONLY_COMMANDS.includes(kind)
        )
            return this.reject(
                request,
                rejection('CONVERSATION_SESSION_USER_REQUIRED', 'Only a person in this workspace can make this change.'),
            )

        const payloadHash = conversationPayloadHash(request)
        const receiptActor = inheritedCommandId
            ? `inheritance:${actorKey(actor)}`
            : takeover
                ? `takeover:${actorKey(actor)}`
                : recovery
                    || recoveryLaunch
                    ? `recovery:${actorKey(actor)}`
                    : actorKey(actor)
        const receiptKey = conversationSessionKeys.receipt(receiptActor, request.commandId)

        for (let attempt = 0; attempt < ATTEMPTS; attempt++) {
            const {
                meta,
                pk,
                fences,
                account,
            } = await this.ports.load(
                request,
                actor.userId,
                true,
            )

            if (meta.sessionClearedAt !== undefined)
                return this.reject(
                    request,
                    rejection('CONVERSATION_SESSION_CLEARED', 'This conversation history was cleared.'),
                )

            let nativeTurn: ConversationTurn | undefined
            let nativeSource: AdmissionContext['nativeSource']
            const nativeFences: TransactOperation[] = []

            if (native) {
                const worker = native.owner.nativeSessionWorker
                const executionMeta = worker ? await native.owner.read() : meta
                const run = executionMeta.run

                if (
                    owner
                    || takeover
                    || request.workspaceId !== native.owner.job.workspaceId
                    || request.conversationAssetId !== (worker?.conversationAssetId ?? native.owner.job.conversationAssetId)
                    || pk !== native.owner.sessionPartition
                    || actor.kind !== 'participant'
                    || actor.participantId !== (worker?.participantId ?? CONVERSATION_DEFAULT_PARTICIPANT_ID)
                    || (worker && worker.sessionGeneration !== request.sessionGeneration)
                    || request.sessionGeneration !== conversationSessionState(meta).sessionGeneration
                    || meta.sessionClearRequestedAt !== undefined
                    || executionMeta.leaseOwner !== native.owner.ownerId
                    || executionMeta.epoch !== native.owner.epoch
                    || (executionMeta.leaseExpiresAt ?? 0) <= this.ports.now()
                    || run?.epoch !== native.owner.epoch
                    || run.continuationEpoch !== native.continuationEpoch
                    || run.state !== 'running'
                )
                    return this.reject(
                        request,
                        this.unavailable(),
                    )

                nativeTurn = await this.repository.read<ConversationTurn>(native.owner.partition, `TURN#${run.turnId}`)

                if (
                    nativeTurn?.userId !== actor.userId
                    || (nativeTurn.recipientParticipantId ?? CONVERSATION_DEFAULT_PARTICIPANT_ID) !== CONVERSATION_DEFAULT_PARTICIPANT_ID
                )
                    return this.reject(
                        request,
                        this.unavailable(),
                    )

                nativeFences.push(
                    ...(await native.owner.fences(native.continuationEpoch)).filter(operation => operation.tableName === this.repository.tableName),
                )

                // A private worker's source conversation is the one its own
                // lease was just checked against, never one a command names.
                if (worker)
                    nativeSource = {
                        pk: native.owner.partition,
                        meta: executionMeta,
                    }
            }

            const receipt = await this.repository.read<StoredReceipt>(pk, receiptKey)

            if (receipt) {
                if (receipt.payloadHash !== payloadHash)
                    return this.reject(
                        request,
                        rejection('CONVERSATION_IDEMPOTENCY_CONFLICT', 'This command ID was already used for a different command.'),
                    )

                return {
                    ...receipt.acknowledgement,
                    status: 'duplicate',
                }
            }

            if (meta.sessionClearRequestedAt !== undefined)
                return this.reject(
                    request,
                    rejection('CONVERSATION_SESSION_CLEARING', 'This conversation history is being cleared.'),
                )

            const session = conversationSessionState(meta)
            const pending = pendingConversationLead(meta)
            const change = meta.pendingLeadChange
            const superseded = change
                && (change.expectedLeadRevision !== session.leadRevision || change.sessionGeneration !== session.sessionGeneration)

            if (
                inheritedCommandId
                && (pending?.commandId !== inheritedCommandId || pending.failedReason || superseded || actor.kind !== 'user' || actor.userId !== meta.ownerUserId)
            )
                return this.reject(
                    request,
                    rejection('CONVERSATION_INHERITED_LEAD_SUPERSEDED', 'This lead change is no longer pending.'),
                )

            if (request.sessionGeneration !== session.sessionGeneration)
                return {
                    status: 'rejected',
                    commandId: request.commandId,
                    error: {
                        code: 'STALE_CONVERSATION_SESSION',
                        message: 'This conversation session was restarted. Review it before sending again.',
                        recoverable: true,
                        currentRevision: session.sessionGeneration,
                    },
                }

            if (
                !isConversationGenerationOpen(meta, request.sessionGeneration)
                && kind !== 'clear'
            )
                return this.reject(
                    request,
                    rejection('CONVERSATION_SESSION_CLOSED', 'This conversation session is closed.'),
                )

            if (
                takeover
                && (actor.kind !== 'user' || actor.userId !== meta.ownerUserId || kind !== 'request-child' || takeover.leadRevision !== session.leadRevision || meta.sessionRecovery?.participantId !== session.leadParticipantId || !['waiting-for-candidate', 'launching'].includes(meta.sessionRecovery.state))
            )
                return this.reject(
                    request,
                    rejection('CONVERSATION_TAKEOVER_SUPERSEDED', 'The recovery request is no longer current.'),
                )

            const guardedStart = actor.kind === 'user'
                && !inheritedCommandId
                && !takeover
                && ['request-child', 'delegate'].includes(kind)
            const workspace = guardedStart ? await readWorkspaceAgentConfiguration(this.repository, meta) : undefined

            if (workspace?.admissionFence)
                return this.reject(
                    request,
                    rejection('WORKSPACE_AGENT_CONFIGURATION_PENDING', 'New participant work can start after the workspace configuration change.'),
                )

            const now = this.ports.now()

            if (
                actor.kind === 'participant'
                && !(await isConversationParticipantTreeOpen(
                    this.repository,
                    pk,
                    meta,
                    actor.participantId,
                ))
            )
                return this.reject(
                    request,
                    this.unavailable(),
                )

            let origin: AdmissionContext['origin']

            if (owner) {
                const execution = await this.repository.read<ConversationParticipantExecution>(
                    pk,
                    conversationSessionKeys.execution(owner.participantId),
                )

                if (
                    actor.kind !== 'participant'
                    || actor.participantId !== owner.participantId
                    || actor.ownerId !== owner.ownerId
                    || owner.sessionGeneration !== session.sessionGeneration
                    || execution?.activeAttemptId !== owner.attemptId
                    || execution.ownershipEpoch !== owner.ownershipEpoch
                    || execution.ownerId !== owner.ownerId
                    || (execution.leaseExpiresAt ?? 0) <= now
                )
                    return this.reject(
                        request,
                        rejection('CONVERSATION_ATTEMPT_OWNER_LOST', 'This attempt no longer owns its participant.'),
                    )

                if (execution.activeTaskId)
                    origin = {
                        owner,
                        taskId: execution.activeTaskId,
                    }
            }

            const admission = await this.admit(
                request.command,
                {
                    pk,
                    account,
                    meta,
                    session,
                    actor,
                    commandId: request.commandId,
                    routing: await ConversationModelRouting.load(
                        meta,
                        modelRoutingCommands.has(request.command.kind) ? this.ports.modelProfile : undefined,
                    ),
                    takeover,
                    recovery,
                    recoveryLaunch,
                    origin,
                    nativeTurn,
                    nativeWorkerFunding: native?.owner.nativeSessionWorker?.funding,
                    nativeSource,
                    fencedMetaPartitions: new Set([
                        pk,
                        ...metaPartitions(
                            this.repository.tableName,
                            [
                                ...fences,
                                ...nativeFences,
                            ],
                        ),
                    ]),
                    verifiedNativeModelId: native?.verifiedNativeModelId,
                    now,
                },
            )

            if (isConversationSessionRejection(admission))
                return this.reject(request, admission)

            const accepted = this.accept(
                request,
                actor,
                {
                    meta,
                    session,
                    admission,
                    now,
                    account,
                },
            )

            const operations = accepted.operations(pk)
            const nativeMeta = nativeFences.find(operation => operation.type === 'check' && operation.key.pk === pk && operation.key.sk === 'META')
            const first = operations[0]

            if (
                native
                && (!nativeMeta || first.type !== 'put' || first.item.sk !== 'META')
            )
                return this.reject(
                    request,
                    this.unavailable(),
                )

            if (
                nativeMeta
                && first.type === 'put'
            )
                operations[0] = mergeConversationTransactionOperations([first, nativeMeta])[0]

            try {
                await this.repository.commit([
                    ...fences,
                    ...(owner ? [conversationAttemptFence(
                        this.repository,
                        pk,
                        owner,
                        now,
                    )] : []),
                    ...(takeoverClaim ? [takeoverClaim(now)] : []),
                    ...nativeFences.filter(operation => operation !== nativeMeta),
                    ...(workspaceInterruptFence ? [workspaceInterruptFence] : []),
                    ...(guardedStart ? [workspaceAgentAdmissionFence(
                        this.repository,
                        meta,
                        workspace,
                    )] : []),
                    ...operations,
                    this.repository.put(
                        pk,
                        receiptKey,
                        {
                            payloadHash,
                            acknowledgement: accepted.acknowledgement,
                        } satisfies StoredReceipt,
                    ),
                    ...admission.operations?.(pk) ?? [],
                ])
            } catch (error) {
                if (isTransactionConditionalCheckFailure(error))
                    continue

                throw error
            }

            if (accepted.scheduled)
                this.ports.dispatchScheduled(now)

            for (const event of accepted.events)
                await this.ports.publish(event)

            return accepted.acknowledgement
        }

        return this.reject(
            request,
            rejection('CONVERSATION_BUSY', 'Another change reached this conversation first. Retry this command.'),
        )
    }

    // Resolves who receives a submitted message. An unaddressed message goes
    // to the lead read from the same metadata row the submission commits
    // against, so a concurrent promotion forces a reload instead of a
    // message accepted for a former lead.
    async resolveRecipient(
        pk: string,
        meta: ConversationMeta,
        requested: string | undefined,
        userId: string,
        account?: AccountWorkContext,
    ): Promise<ConversationRecipient | Rejection> {
        const session = conversationSessionState(meta)
        const recipientParticipantId = requested ?? session.leadParticipantId

        if (!isConversationGenerationOpen(meta, session.sessionGeneration))
            return rejection('CONVERSATION_SESSION_CLOSED', 'This conversation session is closed.')

        const participant = await this.participant(
            pk,
            meta,
            recipientParticipantId,
        )

        if (
            !this.isActive(participant, session)
            || !(await isConversationParticipantTreeOpen(
                this.repository,
                pk,
                meta,
                recipientParticipantId,
            ))
        )
            return this.unavailable()

        const binding = participant.harness === 'lixpi' ? undefined : await this.repository.read<BoundRunnerParticipant>(
            pk,
            `PARTICIPANT_BINDING#${session.sessionGeneration}#${recipientParticipantId}`,
        )

        if (
            binding
            && !runnerSignInAllows(
                binding,
                userId,
                account,
            )
        )
            return this.unavailable()

        return {
            recipientParticipantId,
            leadRevision: session.leadRevision,
        }
    }

    // Writes a pending delivery for a message accepted for a participant other
    // than the built-in agent. The caller commits it with the message.
    deliveryIntent(
        meta: ConversationMeta,
        options: {
            commandId: string
            participantId: string
            turnId: string
            userId: string
            account?: AccountWorkContext
            now: number
        },
    ): {
        operations: TransactOperation[]
        sessionIntentSeq: number
    } {
        const session = conversationSessionState(meta)
        const intentSeq = session.sessionIntentSeq + 1
        const intent: ConversationSessionIntent = {
            intentSeq,
            kind: 'deliver-message',
            commandId: options.commandId,
            sessionGeneration: session.sessionGeneration,
            participantId: options.participantId,
            turnId: options.turnId,
            actorUserId: options.userId,
            state: 'pending',
            createdAt: options.now,
        }

        return {
            operations: this.outbox.write(
                {
                    organizationId: meta.organizationId,
                    workspaceId: meta.workspaceId,
                    conversationAssetId: meta.conversationAssetId,
                    account: options.account,
                },
                intent,
                options.now,
            ),
            sessionIntentSeq: intentSeq,
        }
    }

    async participants(
        request: ConversationSessionReadRequest,
        userId: string,
    ): Promise<ConversationParticipantsPage> {
        const {
            meta,
            pk,
        } = await this.ports.load(
            request,
            userId,
            false,
        )
        const session = conversationSessionState(meta)
        const page = await this.page<ConversationParticipant>(
            pk,
            'PARTICIPANT#',
            request,
        )

        // The default participant has no row until a session write needs one.
        // It is listed first on the first page, outside the stored key order,
        // so cursors stay stable.
        if (
            !request.cursor
            && !(await this.repository.read(
                pk,
                conversationSessionKeys.participant(CONVERSATION_DEFAULT_PARTICIPANT_ID),
            ))
        )
            page.items.unshift(
                this.defaultParticipant(meta),
            )

        const participants = await Promise.all(
            page.items.map(
                participant => this.describeParticipant(
                    pk,
                    conversationParticipantForViewer(participant),
                    meta,
                ),
            ),
        )

        return {
            sessionGeneration: session.sessionGeneration,
            leadParticipantId: session.leadParticipantId,
            leadRevision: session.leadRevision,
            participants,
            ...(page.cursor ? { cursor: page.cursor } : {}),
        }
    }

    private async describeParticipant(
        pk: string,
        participant: ConversationParticipant,
        meta: ConversationMeta,
    ): Promise<ConversationParticipant> {
        const session = conversationSessionState(meta)

        if (
            participant.state === 'requested'
            && participant.spawnedBy?.launchIntentSeq
            && isConversationGenerationOpen(meta, participant.sessionGeneration)
        ) {
            const intent = await this.repository.read<ConversationStoredSessionIntent>(
                pk,
                conversationSessionKeys.intent(participant.spawnedBy.launchIntentSeq),
            )

            if (
                intent?.kind === 'launch-child'
                && intent.participantId === participant.participantId
                && intent.state === 'waiting'
                && intent.reason
            ) {
                const launchReason = /^CONVERSATION_[A-Z_]{1,80}$/.test(intent.reason) ? intent.reason : 'CONVERSATION_LAUNCH_UNCONFIRMED'

                return {
                    ...participant,
                    launchReason,
                }
            }
        }

        if (
            participant.state !== 'available'
            || !isConversationGenerationOpen(meta, participant.sessionGeneration)
        )
            return participant

        if (participant.participantId === CONVERSATION_DEFAULT_PARTICIPANT_ID)
            return {
                ...participant,
                supportedOperations: ['steer', 'interrupt'],
            }

        const [binding, execution] = await Promise.all([
            this.repository.read<BoundRunnerParticipant>(pk, `PARTICIPANT_BINDING#${session.sessionGeneration}#${participant.participantId}`),
            this.repository.read<ConversationParticipantExecution>(
                pk,
                conversationSessionKeys.execution(participant.participantId),
            ),
        ])

        return {
            ...participant,
            ...(binding
                && binding.leaseExpiresAt > this.ports.now()
                ? {
                    supportedOperations: binding.supportedOperations ?? [],
                    ...(binding.nativeDelegation && { nativeDelegation: binding.nativeDelegation }),
                }
                : {}),
            ...(execution?.sessionGeneration === participant.sessionGeneration
                && execution.activeAttemptId
                ? {
                    execution: {
                        activeAttemptId: execution.activeAttemptId,
                        ...(execution.activeTaskId ? { activeTaskId: execution.activeTaskId } : {}),
                    },
                }
                : {}),
        }
    }

    async activity(
        request: ConversationSessionReadRequest & { view?: never },
        userId: string,
    ): Promise<ConversationActivityPage>

    async activity(
        request: ConversationActivityReadRequest,
        userId: string,
    ): Promise<ConversationActivityReadResult>

    async activity(
        request: ConversationActivityReadRequest,
        userId: string,
    ): Promise<ConversationActivityReadResult> {
        const {
            pk,
            meta,
        } = await this.ports.load(
            request,
            userId,
            false,
        )

        if (request.view) {
            const {
                sessionGeneration,
                view,
            } = request

            if (conversationSessionState(meta).sessionGeneration !== sessionGeneration)
                throw new Error('STALE_CONVERSATION_SESSION')

            const summaryPrefix = nativeAgentSummaryPrefix(sessionGeneration)

            if (view === 'native-agent-activity') {
                const { observationId } = request

                if (!(await this.repository.read(pk, summaryPrefix + observationId)))
                    throw new Error('CONVERSATION_NATIVE_AGENT_NOT_FOUND')

                const prefix = nativeAgentActivityPrefix(sessionGeneration, observationId)
                const scope = nativeAgentCursorScope(pk, prefix)
                const page = await this.page<ConversationNativeAgentActivity>(
                    pk,
                    prefix,
                    {
                        ...request,
                        cursor: nativeAgentCursorKey(
                            request.cursor,
                            scope,
                            true,
                        ),
                    },
                )
                await this.recheckNativeActivity(
                    request,
                    userId,
                    pk,
                )

                return {
                    view,
                    sessionGeneration,
                    observationId,
                    items: page.items,
                    ...(page.cursor && { cursor: scope + page.cursor }),
                }
            }

            const scope = nativeAgentCursorScope(pk, summaryPrefix)
            const page = await this.page<{ summary: ConversationNativeAgentSummary }>(
                pk,
                summaryPrefix,
                {
                    ...request,
                    cursor: nativeAgentCursorKey(
                        request.cursor,
                        scope,
                        false,
                    ),
                },
            )
            const items = await nativeAgentSummariesForViewer(
                this.repository,
                pk,
                meta,
                page.items.map(row => row.summary),
                this.ports.now(),
            )
            await this.recheckNativeActivity(
                request,
                userId,
                pk,
            )

            return {
                view,
                sessionGeneration,
                items,
                ...(page.cursor && { cursor: scope + page.cursor }),
            }
        }

        const page = await this.page<ConversationSessionCommandRecord>(
            pk,
            'SESSION_COMMAND#',
            request,
        )

        return {
            commands: page.items,
            ...(page.cursor ? { cursor: page.cursor } : {}),
        }
    }

    private async recheckNativeActivity(
        request: ConversationSessionReadRequest & { sessionGeneration: number },
        userId: string,
        pk: string,
    ): Promise<void> {
        const current = await this.ports.load(
            request,
            userId,
            false,
        )

        if (current.pk !== pk)
            throw new Error('CONVERSATION_NOT_FOUND')

        if (conversationSessionState(current.meta).sessionGeneration !== request.sessionGeneration)
            throw new Error('STALE_CONVERSATION_SESSION')
    }

    async reports(
        request: ConversationSessionReadRequest,
        userId: string,
    ): Promise<ConversationReportsPage> {
        const { pk } = await this.ports.load(
            request,
            userId,
            false,
        )
        const page = await this.page<ConversationTaskReport>(
            pk,
            'REPORT#',
            request,
        )

        return {
            reports: page.items,
            ...(page.cursor ? { cursor: page.cursor } : {}),
        }
    }

    // Builds the rows every accepted command writes: the metadata update, the
    // ordered command record, its events, pending intents and any report.
    private accept(
        request: ConversationSessionCommandRequest,
        actor: ConversationSessionActor,
        options: {
            meta: ConversationMeta
            session: ConversationSessionState
            admission: Admission
            now: number
            account?: AccountWorkContext
        },
    ): {
        acknowledgement: AcceptedAcknowledgement
        events: ConversationEvent[]
        operations: (pk: string) => TransactOperation[]
        scheduled: boolean
    } {
        const {
            meta,
            session,
            admission,
            now,
            account,
        } = options
        const sessionCommandSeq = session.sessionCommandSeq + 1
        const leadParticipantId = admission.meta?.leadParticipantId ?? session.leadParticipantId
        const leadRevision = admission.meta?.leadRevision ?? session.leadRevision
        const reportSeq = admission.report ? session.sessionReportSeq + 1 : session.sessionReportSeq
        const intents = admission.intents ?? []
        const sessionEvents: SessionEvent[] = [
            {
                type: 'session.command.accepted',
                payload: {
                    commandId: request.commandId,
                    kind: request.command.kind,
                    sessionCommandSeq,
                    sessionGeneration: session.sessionGeneration,
                },
            },
            ...admission.events ?? [],
            ...(admission.report
                ? [{
                    type: 'session.report.completed' as const,
                    payload: {
                        reportSeq,
                        taskId: admission.report.taskId,
                        attemptId: admission.report.attemptId,
                        reporterParticipantId: admission.report.reporterParticipantId,
                        delegatorParticipantId: admission.report.delegatorParticipantId,
                    },
                }]
                : []),
        ]
        const next: ConversationMeta = {
            ...meta,
            ...admission.meta,
            ...(actor.kind === 'user'
                && actor.userId === meta.ownerUserId
                && account
                ? { ownerAccount: account }
                : {}),
            sessionGeneration: session.sessionGeneration,
            leadParticipantId,
            leadRevision,
            sessionCommandSeq,
            sessionReportSeq: reportSeq,
            sessionIntentSeq: session.sessionIntentSeq + intents.length,
            eventSeq: meta.eventSeq + sessionEvents.length,
            revision: meta.revision + 1,
            updatedAt: now,
        }

        if (next.sessionClosedAt !== undefined)
            delete next.expiresAt

        const events = sessionEvents.map(
            (event, index) => ({
                protocolVersion: 1 as const,
                workspaceId: meta.workspaceId,
                conversationAssetId: meta.conversationAssetId,
                turnId: meta.run?.turnId ?? null,
                runId: meta.run?.runId ?? null,
                epoch: meta.epoch,
                eventSeq: meta.eventSeq + index + 1,
                createdAt: now,
                ...event,
            }) as ConversationEvent,
        )
        const record: ConversationSessionCommandRecord = {
            commandId: request.commandId,
            sessionCommandSeq,
            sessionGeneration: session.sessionGeneration,
            actor: actor.kind === 'participant' ? {
                kind: actor.kind,
                userId: actor.userId,
                participantId: actor.participantId,
            } : actor,
            ...(admission.systemOrigin && { systemOrigin: admission.systemOrigin }),
            command: request.command,
            leadParticipantId,
            leadRevision,
            acceptedAt: now,
        }

        return {
            scheduled: intents.length > 0 || admission.republished === true,
            acknowledgement: {
                status: 'accepted',
                commandId: request.commandId,
                kind: request.command.kind,
                sessionCommandSeq,
                sessionGeneration: session.sessionGeneration,
                leadParticipantId,
                leadRevision,
                eventSeq: next.eventSeq,
            },
            events,
            operations: pk => [
                this.repository.put(
                    pk,
                    'META',
                    next,
                    meta.revision,
                ),
                this.repository.put(
                    pk,
                    conversationSessionKeys.command(sessionCommandSeq),
                    record,
                ),
                ...events.map(
                    event => this.repository.put(
                        pk,
                        `EVENT#${conversationSequenceKey(event.eventSeq)}`,
                        event,
                    ),
                ),
                ...intents.flatMap(
                    (
                        {
                            deliveryAccount,
                            ...intent
                        },
                        index,
                    ) => this.outbox.write(
                        {
                            organizationId: meta.organizationId,
                            workspaceId: meta.workspaceId,
                            conversationAssetId: meta.conversationAssetId,
                            account: deliveryAccount ?? (intent.actorUserId
                                && intent.actorUserId !== actor.userId
                                ? undefined
                                : account),
                        },
                        {
                            ...intent,
                            intentSeq: session.sessionIntentSeq + index + 1,
                            commandId: request.commandId,
                            sessionGeneration: session.sessionGeneration,
                            actorUserId: intent.actorUserId ?? actor.userId,
                            sessionCommandSeq,
                            state: 'pending',
                            createdAt: now,
                        },
                        now,
                    ),
                ),
                ...(admission.report
                    ? [this.repository.put(
                        pk,
                        conversationSessionKeys.report(reportSeq),
                        {
                            ...admission.report,
                            reportSeq,
                            commandId: request.commandId,
                            createdAt: now,
                        } satisfies ConversationTaskReport,
                    )]
                    : []),
            ],
        }
    }

    private async admit(
        command: ConversationSessionCommand,
        context: AdmissionContext,
    ): Promise<Admission | Rejection> {
        switch (command.kind) {
            case 'claim-task':
                return await this.claimTask(context, command.taskId)
            case 'request-tier-review': {
                const task = await this.task(context, command.taskId)

                return task ? await this.requestTierReview(
                    context,
                    task,
                    command.evaluatorId,
                    command.reason,
                ) : this.taskUnavailable()
            }
            case 'resolve-tier-review':
                return await this.resolveTierReview(context, command)
            case 'peer-message':
                return await this.peerMessage(command, context)
            case 'promote':
                return await this.promote(command, context)
            case 'make-connected-lead':
            case 'select-model-configuration':
                return rejection('CONVERSATION_SETTING_OWNED_BY_WORKSPACE', 'Change the workspace agent configuration on the Agents canvas.')
            case 'steer':
                return await this.steer(command, context)
            case 'request-child':
                return await this.requestChild(command, context)
            case 'delegate':
                return await this.delegate(command, context)
            case 'interrupt':
                return await this.interrupt(command, context)
            case 'complete':
                return await this.complete(command, context)
            case 'disconnect':
                return await this.changeAvailability(
                    command.participantId,
                    'disconnected',
                    context,
                )
            case 'reconnect':
                return await this.reconnect(command, context)
            case 'terminate':
                return await this.terminate(command, context)
            case 'clear':
                return this.close(context, true)
            case 'retry':
                return await this.retry(command, context)
        }
    }

    private async peerMessage(
        command: Extract<ConversationSessionCommand, { kind: 'peer-message' }>,
        context: AdmissionContext,
    ): Promise<Admission | Rejection> {
        if (context.actor.kind !== 'participant')
            return this.actorMismatch()

        const senderParticipantId = context.actor.participantId
        const taskId = context.origin?.taskId ?? context.nativeTurn?.sessionTask?.taskId
        const sourceTask = taskId ? await this.task(context, taskId) : undefined
        const assignerParticipantId = sourceTask?.delegatorParticipantId
        let participantId = command.participantId

        if (
            !participantId
            && command.messageType === 'question'
        ) {
            const choice = await this.ports.clarificationRecipient?.(context.meta, senderParticipantId)
            participantId = (choice === 'lead' ? undefined : assignerParticipantId) ?? context.session.leadParticipantId
        }

        if (
            !participantId
            || senderParticipantId === participantId
        )
            return this.actorMismatch()

        const target = await this.participant(
            context.pk,
            context.meta,
            participantId,
        )

        if (
            !(await this.actsInSession(context))
            || !this.isActive(target, context.session)
        )
            return this.unavailable()

        const previous = command.replyTo ? await this.repository.read<ConversationPeerMessage>(
            context.pk,
            conversationSessionKeys.peerMessage(command.replyTo),
        ) : undefined

        if (
            command.replyTo
            && previous?.sessionGeneration !== context.session.sessionGeneration
        )
            return rejection('CONVERSATION_PEER_MESSAGE_UNAVAILABLE', 'The referenced message belongs to another exchange or session.')

        const nativeAnswer = command.messageType === 'answer' && previous?.nativeQuestion === true

        if (nativeAnswer) {
            if (
                previous.participantId !== senderParticipantId
                || previous.senderParticipantId !== participantId
            )
                return this.actorMismatch()

            if (await this.repository.read(
                context.pk,
                conversationSessionKeys.peerAnswer(previous.messageId),
            ))
                return rejection('CONVERSATION_PEER_ANSWER_EXISTS', 'This clarification already has an answer.')
        }

        const {
            kind: _kind,
            text,
            participantId: _recipient,
            ...content
        } = command
        const { sessionGeneration } = context.session
        const messageId = conversationPeerMessageId(
            sessionGeneration,
            senderParticipantId,
            context.commandId,
        )
        const attemptId = context.origin?.owner.attemptId ?? context.nativeTurn?.sessionTask?.attemptId
        const sourceTurnId = await this.delegationSourceTurn(context)
        const metadata = {
            ...content,
            messageId,
            participantId,
            sessionGeneration,
            senderParticipantId,
            state: 'accepted' as const,
            createdAt: context.now,
            updatedAt: context.now,
            ...(taskId ? { taskId } : {}),
            ...(attemptId ? { attemptId } : {}),
            ...(sourceTurnId ? { sourceTurnId } : {}),
            ...(assignerParticipantId ? { assignerParticipantId } : {}),
            ...(nativeAnswer ? { nativeAnswer: true } : {}),
        }

        return {
            operations: pk => [
                this.repository.put(
                    pk,
                    conversationSessionKeys.peerMessage(messageId),
                    {
                        ...metadata,
                        text,
                    } satisfies ConversationPeerMessage,
                ),
                ...(nativeAnswer ? [this.repository.put(
                    pk,
                    conversationSessionKeys.peerAnswer(previous.messageId),
                    { messageId },
                )] : []),
            ],
            events: [{
                type: 'session.peer-message.changed',
                payload: metadata,
            }],
            intents: [{
                kind: 'deliver-peer-message',
                participantId,
                peerMessageId: messageId,
            }],
        }
    }

    private async retry(
        command: Extract<ConversationSessionCommand, { kind: 'retry' }>,
        context: AdmissionContext,
    ): Promise<Admission | Rejection> {
        const task = await this.task(context, command.taskId)

        if (task?.state === 'outcome-unknown')
            return rejection('CONVERSATION_EFFECT_OUTCOME_UNKNOWN', 'Reconcile the previous attempt before retrying this task.')

        if (
            !task
            || !retryableTaskStates.has(task.state)
            || (context.recovery && task.currentAttemptId !== context.recovery.predecessorAttemptId)
        )
            return this.taskUnavailable()

        // Any participant in the session may start the next attempt. The
        // command record keeps who did, and its sequence is on the new
        // delivery intent the next attempt is created from.
        if (!(await this.actsInSession(context)))
            return this.unavailable()

        const assignee = await this.participant(
            context.pk,
            context.meta,
            context.recovery?.assigneeParticipantId ?? task.assigneeParticipantId,
        )

        if (!this.isActive(assignee, context.session))
            return this.unavailable()

        const bindingKey = `PARTICIPANT_BINDING#${context.session.sessionGeneration}#${assignee.participantId}`
        const builtIn = assignee.harness === 'lixpi'
        const binding = builtIn ? undefined : await this.repository.read<BoundRunnerParticipant>(context.pk, bindingKey)

        if (
            binding
            && !runnerSignInAllows(
                binding,
                context.actor.userId,
                context.account,
            )
        )
            return this.unavailable()

        if (
            binding
            && context.recovery
        ) {
            const previous = await this.repository.read<ConversationTaskAttempt>(
                context.pk,
                conversationSessionKeys.attempt(task.taskId, context.recovery.predecessorAttemptId),
            )

            if (
                !previous
                || !recoveryGrantsAvailable(
                    binding,
                    previous,
                    context.actor.userId,
                    context.account,
                )
            )
                return this.unavailable()
        }

        const modelClass = builtIn ? context.recovery?.builtInTier : context.routing.binding(binding, assignee.harness)
        let funding = builtIn ? context.recovery?.funding : undefined
        let requestOrigin: NativeWorkerRequestOrigin | undefined

        if (
            builtIn
            && context.actor.kind === 'participant'
            && !context.nativeTurn
        ) {
            const requester = await this.participant(
                context.pk,
                context.meta,
                context.actor.participantId,
            )
            const existing = task.nativeWorkerFunding ?? assignee.nativeWorkerFunding

            if (
                !requester
                || !existing
                || assignee.participantId === CONVERSATION_DEFAULT_PARTICIPANT_ID
            )
                return fundingUnavailable()

            const allocation = await this.nativeWorkerFunding(context, requester)

            if (
                !allocation
                || 'code' in allocation
                || !sameWorkerFunding(existing, allocation)
            )
                return fundingUnavailable()

            funding = allocation
            requestOrigin = await this.workerRequestOrigin(
                context,
                requester,
                funding,
            )
        }

        const fundingChecks = funding ? await this.fundingFences(
            context,
            funding,
            requestOrigin?.privateParent,
        ) : []

        if (!Array.isArray(fundingChecks))
            return fundingChecks

        if (
            context.recovery
            && ((!builtIn && (!binding || binding.leaseExpiresAt <= context.now)) ||
                (builtIn && (context.meta.nativeParticipantRevoked || (assignee.nativeWorkerFunding && assignee.nativeWorkerFunding.userId !== context.actor.userId))) ||
                !task.minTierId ||
                !task.maxTierId ||
                !context.routing.accepts(
                    modelClass,
                    {
                        minTierId: task.minTierId,
                        maxTierId: task.maxTierId,
                        complexityRange: task.complexityRange,
                        allowedComplexityRange: task.allowedComplexityRange,
                    },
                ) ||
                !context.routing.accepts(modelClass, context.recovery.tierBand) ||
                !(await isConversationParticipantTreeOpen(
                    this.repository,
                    context.pk,
                    context.meta,
                    assignee.participantId,
                )))
        )
            return this.unavailable()

        const ended = await this.endedAttemptFences(context, task)

        if (isConversationSessionRejection(ended))
            return ended

        const {
            claimedByParticipantId: _priorClaim,
            currentAttemptId: _currentAttemptId,
            ...rest
        } = task
        const taskKey = conversationSessionKeys.task(task.taskId)
        const priorRequest = requestOrigin ? await this.fundingLineage.request(
            context.pk,
            'task',
            task.taskId,
        ) : undefined

        return {
            ...(context.recovery && { systemOrigin: context.recovery.origin }),
            // The task must still be the failed row read here, so a
            // concurrent retry or reconciliation forces a reload.
            operations: pk => [{
                type: 'put',
                tableName: this.repository.tableName,
                item: {
                    ...({
                        ...rest,
                        assigneeParticipantId: assignee.participantId,
                        state: 'accepted',
                        updatedAt: context.now,
                    } satisfies ConversationTask),
                    pk,
                    sk: taskKey,
                },
                conditionExpression: task.currentAttemptId
                    ? '#state = :state AND #updated = :updated AND #attempt = :attempt'
                    : '#state = :state AND #updated = :updated AND attribute_not_exists(#attempt)',
                expressionAttributeNames: {
                    '#state': 'state',
                    '#updated': 'updatedAt',
                    '#attempt': 'currentAttemptId',
                },
                expressionAttributeValues: {
                    ':state': task.state,
                    ':updated': task.updatedAt,
                    ...(task.currentAttemptId ? { ':attempt': task.currentAttemptId } : {}),
                },
            }, ...ended.map(fence => fence(pk)), ...fundingChecks, ...(requestOrigin ? [this.fundingLineage.recordRequest(
                pk,
                'task',
                task.taskId,
                {
                    userId: context.actor.userId,
                    account: context.account,
                    origin: requestOrigin,
                    sourceConversationAssetId: priorRequest?.sourceConversationAssetId,
                    retryCommandId: context.commandId,
                },
            )] : []), ...(binding
                && context.recovery
                ? runnerAdmissionFences(
                    this.repository,
                    pk,
                    binding,
                    context.now,
                )
                : [])],
            intents: [{
                kind: 'deliver-task',
                participantId: assignee.participantId,
                taskId: task.taskId,
                ...(task.currentAttemptId && { predecessorAttemptId: task.currentAttemptId }),
                ...(context.recovery && {
                    recoveryOrigin: context.recovery.origin,
                    recoveryTierBand: context.recovery.tierBand,
                }),
            }],
        }
    }

    private async promote(
        command: Extract<ConversationSessionCommand, { kind: 'promote' }>,
        context: AdmissionContext,
    ): Promise<Admission | Rejection> {
        if (command.expectedLeadRevision !== context.session.leadRevision)
            return rejection('STALE_CONVERSATION_LEAD', 'The lead changed while you were choosing. Review the current lead and try again.')

        const participant = await this.participant(
            context.pk,
            context.meta,
            command.participantId,
        )

        if (
            !this.isActive(participant, context.session)
            || participant.state !== 'available'
        )
            return this.unavailable()

        const primary = participant.participantId === CONVERSATION_DEFAULT_PARTICIPANT_ID
        const nativeSibling = !primary && participant.harness === 'lixpi'
        const ownerPromotion = nativeSibling
            && context.actor.kind === 'user'
            && context.actor.userId === context.meta.ownerUserId

        if (
            primary
            && context.meta.nativeParticipantRevoked
        )
            return this.unavailable()

        if (nativeSibling) {
            const launchSeq = participant.spawnedBy?.launchIntentSeq
            const launch = launchSeq === undefined ? undefined : await this.repository.read<ConversationStoredSessionIntent>(
                context.pk,
                conversationSessionKeys.intent(launchSeq),
            )

            if (
                (participant.nativeWorkerFunding && !ownerPromotion)
                || launch?.kind !== 'launch-child'
                || launch.state !== 'delivered'
                || launch.participantId !== participant.participantId
                || launch.sessionGeneration !== context.session.sessionGeneration
                || !(await isConversationParticipantTreeOpen(
                    this.repository,
                    context.pk,
                    context.meta,
                    participant.participantId,
                ))
            )
                return this.unavailable()
        }

        const key = `PARTICIPANT_BINDING#${context.session.sessionGeneration}#${participant.participantId}`
        const binding = primary
            || nativeSibling
            ? undefined
            : await this.repository.read<BoundRunnerParticipant>(context.pk, key)

        if (
            !primary
            && !nativeSibling
            && (!binding || !binding.modelId || binding.leaseExpiresAt <= context.now)
        )
            return rejection('CONVERSATION_PARTICIPANT_UNAVAILABLE', 'The participant needs a current, verified runner binding before promotion.')

        if (
            binding
            && !runnerSignInAllows(
                binding,
                context.actor.userId,
                context.account,
            )
        )
            return this.unavailable()

        const sameLead = command.participantId === context.session.leadParticipantId
        const leadRevision = context.session.leadRevision + Number(!sameLead)
        const nativeUserLead = ownerPromotion ? {
            participantId: participant.participantId,
            sessionGeneration: context.session.sessionGeneration,
            leadRevision,
        } : undefined
        // An owner promotion also settles a pending lead change, even if
        // the owner chooses the participant that already leads this chat.
        const settled = context.actor.kind === 'user'
            && context.actor.userId === context.meta.ownerUserId
            ? {
                inheritedLead: undefined,
                pendingLeadChange: undefined,
            }
            : {}

        if (sameLead)
            return { meta: {
                ...(nativeUserLead && { nativeUserLead }),
                ...settled,
            } }

        const prior = context.meta.sessionRecovery
        const wake: ConversationDispatch | undefined = prior?.participantId === context.session.leadParticipantId
            && prior.dueAt !== undefined
            ? {
                purpose: 'session-recovery',
                jobId: `recovery-${context.session.sessionGeneration}-${prior.participantId}-${prior.missingAt}-promote-${leadRevision}`,
                organizationId: context.meta.organizationId,
                workspaceId: context.meta.workspaceId,
                conversationAssetId: context.meta.conversationAssetId,
                userId: context.meta.ownerUserId,
                participantId: prior.participantId,
                sessionGeneration: context.session.sessionGeneration,
                turnId: '',
                dueAt: prior.dueAt,
            }
            : undefined
        const due = wake && {
            ...wake,
            dueAt: Math.max(wake.dueAt, context.now),
        }

        return {
            meta: {
                leadParticipantId: command.participantId,
                leadRevision,
                nativeUserLead,
                sessionRecovery: undefined,
                ...settled,
            },
            republished: Boolean(wake),
            operations: pk => [
                ...(prior
                    && wake
                    && due
                    ? [
                        {
                            type: 'update' as const,
                            tableName: this.repository.tableName,
                            key: {
                                pk,
                                sk: `RECOVERY#${context.session.sessionGeneration}#${wake.participantId}`,
                            },
                            conditionExpression: '#missing = :missing AND #due = :due',
                            updateExpression: 'SET #promotedAt = :now, #promotedTo = :promotedTo REMOVE #token, #until',
                            expressionAttributeNames: {
                                '#missing': 'missingAt',
                                '#due': 'dueAt',
                                '#promotedAt': 'promotedAt',
                                '#promotedTo': 'promotedTo',
                                '#token': 'claimToken',
                                '#until': 'claimUntil',
                            },
                            expressionAttributeValues: {
                                ':missing': prior.missingAt,
                                ':due': wake.dueAt,
                                ':now': context.now,
                                ':promotedTo': command.participantId,
                            },
                        },
                        this.repository.put(
                            pk,
                            `DISPATCH#${wake.jobId}`,
                            wake,
                        ),
                        this.repository.put(
                            conversationDuePartition(wake.conversationAssetId),
                            conversationDueKey(due),
                            due,
                        ),
                    ]
                    : []),
                ...(binding ? [runnerBindingAdmissionFence(
                    this.repository,
                    pk,
                    binding,
                    context.now,
                )] : []),
            ],
            events: [{
                type: 'session.lead.changed',
                payload: {
                    leadParticipantId: command.participantId,
                    leadRevision,
                    sessionGeneration: context.session.sessionGeneration,
                },
            }],
        }
    }

    private async steer(
        command: Extract<ConversationSessionCommand, { kind: 'steer' }>,
        context: AdmissionContext,
    ): Promise<Admission | Rejection> {
        const participant = await this.participant(
            context.pk,
            context.meta,
            command.participantId,
        )

        if (!this.isActive(participant, context.session))
            return this.unavailable()

        const task = command.taskId ? await this.task(context, command.taskId) : undefined

        if (
            command.taskId
            && !this.isOpenFor(task, command.participantId)
        )
            return this.taskUnavailable()

        // The participant that assigned an open task may correct it while it
        // runs, even when it does not lead. Anything else needs the lead or a
        // person.
        const assignedByActor = context.actor.kind === 'participant'
            && task?.delegatorParticipantId === context.actor.participantId

        if (
            !this.actsAsUserOrLead(context)
            && !assignedByActor
        )
            return this.leadRequired()

        if (!(await this.actsInSession(context)))
            return this.unavailable()

        if (task) {
            const predecessorAttemptId = task.currentAttemptId
            const correction = {
                commandId: context.commandId,
                instruction: [task.correction?.instruction, command.instruction].filter(Boolean).join('\n\n').slice(-32_000),
                acceptedAt: context.now,
                ...(predecessorAttemptId ? { predecessorAttemptId } : {}),
                ...(context.actor.kind === 'participant' ? { requestedByParticipantId: context.actor.participantId } : {}),
            }
            const revised = {
                ...task,
                correction,
                updatedAt: context.now,
            }

            return {
                operations: pk => [this.repository.replace(
                    pk,
                    conversationSessionKeys.task(task.taskId),
                    revised,
                )],
                events: [correctionEvent(revised, predecessorAttemptId ? 'interrupt-requested' : 'accepted')],
                intents: predecessorAttemptId ? [{
                    kind: 'interrupt',
                    participantId: command.participantId,
                    taskId: task.taskId,
                    attemptId: predecessorAttemptId,
                    correction: true,
                }] : [],
            }
        }

        return {
            intents: [{
                kind: 'steer',
                participantId: command.participantId,
                ...(command.taskId ? { taskId: command.taskId } : {}),
            }],
        }
    }

    private async nativeWorkerFunding(
        context: AdmissionContext,
        requester: ConversationParticipant,
    ): Promise<ConversationNativeWorkerFunding | Rejection | undefined> {
        if (context.actor.kind === 'user')
            return undefined

        if (requester.harness === 'lixpi')
            return context.nativeWorkerFunding

        const failure = rejection(
            'CONVERSATION_NATIVE_WORKER_FUNDING_UNAVAILABLE',
            'This Lixpi worker requires an active built-in parent allocation from the same requester.',
        )
        const origin = context.origin

        if (!origin)
            return failure

        const [task, lineage] = await Promise.all([
            this.task(context, origin.taskId),
            this.fundingLineage.delegatedSource(context.pk, origin.taskId),
        ])

        // Work a private built-in parent delegated is paid from that parent's
        // run, proven by the lineage recorded with the task.
        if (lineage) {
            if (
                task?.state !== 'running'
                || task.currentAttemptId !== origin.owner.attemptId
                || task.assigneeParticipantId !== requester.participantId
                || task.sourceTurnId !== lineage.privateParent.turnId
            )
                return failure

            const source = await this.fundingLineage.source(
                context.pk,
                context.meta,
                lineage.privateParent,
                context.actor.userId,
            )

            return source?.parentParticipantId !== undefined
                && source.parentParticipantId === task.delegatorParticipantId
                ? lineage.funding
                : failure
        }

        const run = context.meta.run

        if (!run)
            return failure

        const turn = await this.repository.read<ConversationTurn>(context.pk, `TURN#${run.turnId}`)
        const funding: ConversationNativeWorkerFunding = {
            userId: context.actor.userId,
            turnId: run.turnId,
            runId: run.runId,
            budgetAllocationId: run.budgetAllocationId ?? run.runId,
            continuationEpoch: run.continuationEpoch,
        }

        return task?.state === 'running'
            && task.currentAttemptId === origin.owner.attemptId
            && task.assigneeParticipantId === requester.participantId
            && task.sourceTurnId === run.turnId
            && turn?.userId === funding.userId
            && (turn.recipientParticipantId ?? CONVERSATION_DEFAULT_PARTICIPANT_ID) === CONVERSATION_DEFAULT_PARTICIPANT_ID
            && nativeWorkerFundingCurrent(context.meta, funding)
            ? funding
            : failure
    }

    // Confirms the run paying for a Lixpi worker is still current for this
    // requester. A private parent's run also gets a check that keeps it on
    // the same allocation until this admission commits.
    private async fundingFences(
        context: AdmissionContext,
        funding: ConversationNativeWorkerFunding,
        privateParent?: ConversationNativeWorkerFunding,
    ): Promise<TransactOperation[] | Rejection> {
        const sources = privateParent
            && !sameWorkerFunding(funding, privateParent)
            ? [funding, privateParent]
            : [funding]
        const proved = await Promise.all(
            sources.map(
                allocation => this.fundingLineage.source(
                    context.pk,
                    context.meta,
                    allocation,
                    context.actor.userId,
                ),
            ),
        )

        if (
            proved.some(source => !source)
            || new Set(
                proved.map(source => source?.pk),
            ).size !== proved.length
        )
            return fundingUnavailable()

        return proved.flatMap(
            (source, index) => source
                && source.pk !== context.pk
                && !context.fencedMetaPartitions?.has(source.pk)
                ? [this.fundingLineage.fence(source, sources[index])]
                : [],
        )
    }

    private async workerRequestOrigin(
        context: AdmissionContext,
        requester: ConversationParticipant,
        funding?: ConversationNativeWorkerFunding,
    ): Promise<NativeWorkerRequestOrigin | undefined> {
        if (
            requester.harness === 'lixpi'
            || !context.origin
            || !funding
        )
            return undefined

        const lineage = await this.fundingLineage.delegatedSource(context.pk, context.origin.taskId)

        return {
            ...context.origin,
            ...(lineage && { privateParent: lineage.privateParent }),
        }
    }

    // A private built-in parent that delegates to an external participant
    // hands over its run's existing allocation as lineage, so the assignee can
    // later fund Lixpi workers from it. Nothing new is allocated. The source
    // is the backing conversation authenticated by the parent's own lease.
    private async delegatedLineage(
        context: AdmissionContext,
        delegator: ConversationParticipant,
        assignee: ConversationParticipant,
        sourceTurnId: string | undefined,
    ): Promise<StoredNativeWorkerDelegation | undefined> {
        const source = context.nativeSource
        const run = source?.meta.run

        if (
            !source
            || !run
            || context.actor.kind !== 'participant'
            || context.actor.participantId !== delegator.participantId
            || delegator.harness !== 'lixpi'
            || assignee.harness === 'lixpi'
            || source.meta.nativeSessionWorker?.participantId !== delegator.participantId
            || sourceTurnId !== run.turnId
        )
            return undefined

        const lineage: ConversationNativeWorkerFunding = {
            conversationAssetId: source.meta.conversationAssetId,
            userId: context.actor.userId,
            turnId: run.turnId,
            runId: run.runId,
            budgetAllocationId: run.budgetAllocationId ?? run.runId,
            continuationEpoch: run.continuationEpoch,
        }
        const proven = await this.fundingLineage.source(
            context.pk,
            context.meta,
            lineage,
            context.actor.userId,
        )

        return proven?.pk === source.pk
            ? {
                funding: context.nativeWorkerFunding ?? lineage,
                privateParent: lineage,
            }
            : undefined
    }

    private async requestChild(
        command: Extract<ConversationSessionCommand, { kind: 'request-child' }>,
        context: AdmissionContext,
    ): Promise<Admission | Rejection> {
        if (
            context.actor.kind === 'participant'
            && context.actor.participantId !== command.parentParticipantId
        )
            return this.actorMismatch()

        if (
            context.takeover
            && (command.parentParticipantId !== context.session.leadParticipantId || !command.runnerId || !command.profileId)
        )
            return rejection('CONVERSATION_TAKEOVER_SUPERSEDED', 'The recovery request is no longer current.')

        const parent = await this.participant(
            context.pk,
            context.meta,
            command.parentParticipantId,
        )

        if (!this.isActive(parent, context.session))
            return this.unavailable()

        const funding = command.harness === 'lixpi' ? await this.nativeWorkerFunding(context, parent) : undefined

        if (
            funding
            && 'code' in funding
        )
            return funding

        const requestOrigin = await this.workerRequestOrigin(
            context,
            parent,
            funding,
        )
        const fundingChecks = funding ? await this.fundingFences(
            context,
            funding,
            requestOrigin?.privateParent,
        ) : []

        if (!Array.isArray(fundingChecks))
            return fundingChecks

        const recovery = context.recoveryLaunch
        const launchTierBand = command.tierBand && (recovery
            && command.tierBand.complexityRange
            ? command.tierBand
            : context.routing.normalize(command.tierBand))

        if (
            command.tierBand
            && !launchTierBand
        )
            return rejection('CONVERSATION_TASK_CLASSIFICATION_INVALID', 'Provide an ordered model tier range.')

        if (recovery) {
            const attempt = await this.repository.read<ConversationTaskAttempt>(
                context.pk,
                conversationSessionKeys.attempt(recovery.taskId, recovery.attemptId),
            )
            const turn = recovery.turnId
                ? await this.repository.read<ConversationTurn>(context.pk, `TURN#${recovery.turnId}`)
                : undefined
            const task = recovery.turnId ? undefined : await this.task(context, recovery.taskId)

            if (
                context.actor.kind !== 'user'
                || (!command.tierBand && (!recovery.turnId || attempt?.providerQuotaRetryAt !== undefined))
                || !command.runnerId
                || !command.profileId
                || attempt?.sessionGeneration !== context.session.sessionGeneration
                || attempt.turnId !== recovery.turnId
                || (attempt.terminationConfirmedAt === undefined && attempt.nativeTurnEndedAt === undefined)
                || (recovery.turnId ? turn?.state !== 'failed' || turn.recipientParticipantId !== attempt.participantId : task?.state !== 'failed' || task.currentAttemptId !== attempt.attemptId)
            )
                return this.unavailable()
        }

        if (
            command.childParticipantId === CONVERSATION_DEFAULT_PARTICIPANT_ID
            || (await this.repository.read(
                context.pk,
                conversationSessionKeys.participant(command.childParticipantId),
            ))
        )
            return rejection('CONVERSATION_PARTICIPANT_EXISTS', 'A participant with this ID is already part of the conversation.')

        if (
            command.taskId
            && !this.isOpenFor(await this.task(context, command.taskId), command.parentParticipantId)
        )
            return this.taskUnavailable()

        const child: ConversationParticipant = {
            participantId: command.childParticipantId,
            harness: command.harness,
            displayName: command.displayName,
            state: 'requested',
            sessionGeneration: context.session.sessionGeneration,
            ...(funding && { nativeWorkerFunding: funding }),
            spawnedBy: {
                launchIntentSeq: context.session.sessionIntentSeq + 1,
                participantId: command.parentParticipantId,
                commandId: context.commandId,
                ...(command.taskId ? { taskId: command.taskId } : {}),
            },
            createdAt: context.now,
            updatedAt: context.now,
        }

        return {
            // The put fails if a concurrent request created the same child.
            operations: pk => [this.repository.put(
                pk,
                conversationSessionKeys.participant(child.participantId),
                child,
            ), ...(context.takeover ? [this.repository.put(
                pk,
                conversationSessionKeys.takeover(child.participantId),
                {
                    intentSeq: context.session.sessionIntentSeq + 1,
                },
            )] : []), ...fundingChecks, ...(requestOrigin ? [
                this.fundingLineage.recordRequest(
                    pk,
                    'participant',
                    child.participantId,
                    {
                        userId: context.actor.userId,
                        account: context.account,
                        origin: requestOrigin,
                    },
                ),
            ] : [])],
            events: [{
                type: 'session.participant.changed',
                payload: child,
            }],
            intents: [{
                kind: 'launch-child',
                participantId: child.participantId,
                ...(launchTierBand ? { launchTierBand } : {}),
                ...(context.takeover ? { takeoverLaunch: context.takeover } : {}),
                ...(recovery ? { recoveryLaunch: recovery } : {}),
                ...(command.taskId ? { taskId: command.taskId } : {}),
            }],
        }
    }

    private async delegate(
        command: Extract<ConversationSessionCommand, { kind: 'delegate' }>,
        context: AdmissionContext,
    ): Promise<Admission | Rejection> {
        const target = await this.participant(
            context.pk,
            context.meta,
            command.assigneeParticipantId,
        )

        if (!this.isActive(target, context.session))
            return this.assignTask(command, context)

        // An external participant uses its current parent's allocation. It
        // cannot create a new metered turn on the primary conversation.
        const externalPrimary = target.participantId === CONVERSATION_DEFAULT_PARTICIPANT_ID
            && context.actor.kind === 'participant'
            && !context.nativeTurn

        if (
            !command.independent
            && !externalPrimary
        )
            return this.assignTask(command, context)

        const [queue, execution] = await Promise.all([
            this.repository.query(
                context.pk,
                `PARTICIPANT_QUEUE#${  target.participantId  }#`,
                { limit: 1 },
            ),
            this.repository.read<ConversationParticipantExecution>(
                context.pk,
                conversationSessionKeys.execution(target.participantId),
            ),
        ])
        const busy = queue.items.length > 0
            || Boolean(execution?.activeAttemptId)
            || (target.participantId === CONVERSATION_DEFAULT_PARTICIPANT_ID
                && context.meta.run !== undefined
                && !['completed', 'failed', 'stopped'].includes(context.meta.run.state))

        if (
            !busy
            && !externalPrimary
        )
            return this.assignTask(command, context)

        const childId = `parallel_${context.session.sessionGeneration}_${context.session.sessionIntentSeq + 1}`
        const selection: Extract<ConversationSessionCommand, { kind: 'request-child' }> = {
            kind: 'request-child',
            childParticipantId: childId,
            parentParticipantId: command.delegatorParticipantId,
            harness: target.harness,
            displayName: target.displayName,
            ...(command.parentTaskId && { taskId: command.parentTaskId }),
            ...(command.tierBand && { tierBand: command.tierBand }),
        }

        if (target.harness === 'custom') {
            const binding = await this.repository.read<BoundRunnerParticipant>(
                context.pk,
                `PARTICIPANT_BINDING#${context.session.sessionGeneration}#${target.participantId}`,
            )

            if (
                !binding
                || binding.leaseExpiresAt <= context.now
            )
                return this.unavailable()

            selection.profileId = binding.profileId
            selection.runnerId = binding.runnerId
        }

        const launch = await this.requestChild(selection, context)

        if ('code' in launch)
            return launch

        const assignment = await this.assignTask(
            {
                ...command,
                assigneeParticipantId: childId,
            },
            {
                ...context,
                session: {
                    ...context.session,
                    sessionIntentSeq: context.session.sessionIntentSeq + 1,
                },
                fencedMetaPartitions: new Set([
                    ...(context.fencedMetaPartitions ?? []),
                    ...metaPartitions(this.repository.tableName, launch.operations?.(context.pk) ?? []),
                ]),
            },
            {
                participantId: childId,
                harness: target.harness,
                displayName: target.displayName,
                state: 'requested',
                sessionGeneration: context.session.sessionGeneration,
                createdAt: context.now,
                updatedAt: context.now,
            },
        )

        if ('code' in assignment)
            return assignment

        return {
            ...assignment,
            operations: pk => [...launch.operations?.(pk) ?? [], ...assignment.operations?.(pk) ?? []],
            events: [...launch.events ?? [], ...assignment.events ?? [], {
                type: 'session.task.parallel-assignment',
                payload: {
                    taskId: command.taskId,
                    requestedParticipantId: target.participantId,
                    assigneeParticipantId: childId,
                },
            }],
            intents: [
                ...(launch.intents ?? []).map(
                    intent => ({
                        ...intent,
                        parallelLaunch: selection,
                    }),
                ),
                ...assignment.intents ?? [],
            ],
        }
    }

    private async assignTask(
        command: Extract<ConversationSessionCommand, { kind: 'delegate' }>,
        context: AdmissionContext,
        newParticipant?: ConversationParticipant,
    ): Promise<Admission | Rejection> {
        if (command.delegatorParticipantId === command.assigneeParticipantId)
            return rejection('CONVERSATION_DELEGATION_INVALID', 'A participant cannot delegate work to itself.')

        if (
            context.actor.kind === 'participant'
            && context.actor.participantId !== command.delegatorParticipantId
        )
            return this.actorMismatch()

        const delegator = await this.participant(
            context.pk,
            context.meta,
            command.delegatorParticipantId,
        )
        const assignee = newParticipant ?? await this.participant(
            context.pk,
            context.meta,
            command.assigneeParticipantId,
        )

        if (
            !this.isActive(delegator, context.session)
            || !this.isActive(assignee, context.session)
        )
            return this.unavailable()

        if (
            assignee.participantId === CONVERSATION_DEFAULT_PARTICIPANT_ID
            && context.actor.kind === 'participant'
            && !context.nativeTurn
        )
            return fundingUnavailable()

        const derivedFunding = assignee.harness === 'lixpi'
            && assignee.participantId !== CONVERSATION_DEFAULT_PARTICIPANT_ID
            ? await this.nativeWorkerFunding(context, delegator)
            : undefined

        if (
            derivedFunding
            && 'code' in derivedFunding
        )
            return derivedFunding

        const existingFunding = assignee.nativeWorkerFunding

        if (
            existingFunding
            && derivedFunding
            && !sameWorkerFunding(existingFunding, derivedFunding)
        )
            return fundingUnavailable()

        const funding = existingFunding ?? derivedFunding
        const requestOrigin = await this.workerRequestOrigin(
            context,
            delegator,
            derivedFunding,
        )
        const fundingChecks = funding ? await this.fundingFences(
            context,
            funding,
            requestOrigin?.privateParent,
        ) : []

        if (!Array.isArray(fundingChecks))
            return fundingChecks

        if (await this.repository.read(
            context.pk,
            conversationSessionKeys.task(command.taskId),
        ))
            return rejection('CONVERSATION_TASK_EXISTS', 'A task with this ID already exists in the conversation.')

        // Any participant may split up work it was assigned. Assigning new
        // top-level work needs the lead or a person.
        if (command.parentTaskId) {
            const parent = await this.task(context, command.parentTaskId)

            if (!this.isOpenFor(parent, command.delegatorParticipantId))
                return this.taskUnavailable()
        } else if (!this.actsAsUserOrLead(context))
            return this.leadRequired()

        const assigneeBinding = assignee.harness === 'lixpi' ? undefined : await this.repository.read<BoundRunnerParticipant>(
            context.pk,
            `PARTICIPANT_BINDING#${context.session.sessionGeneration}#${assignee.participantId}`,
        )

        if (
            assigneeBinding
            && !runnerSignInAllows(
                assigneeBinding,
                context.actor.userId,
                context.account,
            )
        )
            return this.unavailable()

        const band = command.tierBand ? context.routing.normalize(command.tierBand) : undefined

        if (
            command.tierBand
            && !band
        )
            return rejection('CONVERSATION_TASK_CLASSIFICATION_INVALID', 'Provide an ordered model tier range and its reason.')

        if (band !== undefined) {
            if (
                !command.classificationReason?.trim()
                || command.classificationReason.length > 1024
            )
                return rejection('CONVERSATION_TASK_CLASSIFICATION_INVALID', 'Provide an ordered model tier range and its reason.')

            if (
                !command.evaluatorId
                && assignee.participantId !== CONVERSATION_DEFAULT_PARTICIPANT_ID
            ) {
                if (
                    assigneeBinding
                    && (assigneeBinding.leaseExpiresAt <= context.now || !context.routing.accepts(
                        context.routing.binding(assigneeBinding, assignee.harness),
                        band,
                    ))
                )
                    return rejection(
                        'CONVERSATION_TASK_TIER_INELIGIBLE',
                        'This participant has no current binding in the requested model tier range.',
                    )
            }
        }

        if ((command.requiredReportTaskIds !== undefined) !== Boolean(command.originalQuestion?.trim()))
            return rejection('CONVERSATION_TASK_INPUT_UNAVAILABLE', 'Provide the original question together with the prerequisite tasks.')

        // Requiring existing tasks also prevents dependency cycles.
        for (const inputId of command.requiredReportTaskIds ?? []) {
            const input = await this.task(context, inputId)

            if (
                !input
                || input.delegatorParticipantId !== command.delegatorParticipantId
            )
                return rejection('CONVERSATION_TASK_INPUT_UNAVAILABLE', 'A required report must belong to a task assigned by this delegator.')
        }

        const sourceTurnId = await this.delegationSourceTurn(context, command.parentTaskId)
        const task: ConversationTask = {
            ...(funding && { nativeWorkerFunding: funding }),
            ...(command.requiredReportTaskIds && {
                requiredReportTaskIds: command.requiredReportTaskIds,
                originalQuestion: command.originalQuestion,
            }),
            taskId: command.taskId,
            sessionGeneration: context.session.sessionGeneration,
            ...(band && {
                ...band,
                classificationReason: command.classificationReason,
            }),
            ...(band
                && !command.evaluatorId
                ? { assignmentIntentSeq: context.session.sessionIntentSeq + 1 }
                : {}),
            assigneeParticipantId: command.assigneeParticipantId,
            delegatorParticipantId: command.delegatorParticipantId,
            ...(command.parentTaskId ? { parentTaskId: command.parentTaskId } : {}),
            ...(sourceTurnId ? { sourceTurnId } : {}),
            commandId: context.commandId,
            instruction: command.instruction,
            state: 'accepted',
            createdAt: context.now,
            updatedAt: context.now,
        }
        const lineage = await this.delegatedLineage(
            context,
            delegator,
            assignee,
            sourceTurnId,
        )
        const sourceConversationAssetId = sourceTurnId
            && context.nativeSource?.meta.run?.turnId === sourceTurnId
            ? context.nativeSource.meta.conversationAssetId
            : requestOrigin?.privateParent?.conversationAssetId
        const assigned = (pk: string): TransactOperation[] => [
            ...fundingChecks,
            ...(lineage ? [this.fundingLineage.record(
                pk,
                task.taskId,
                lineage,
            )] : []),
            ...(assignee.harness === 'lixpi'
                && (funding || sourceConversationAssetId)
                ? [
                    this.fundingLineage.recordRequest(
                        pk,
                        'task',
                        task.taskId,
                        {
                            userId: context.actor.userId,
                            account: context.account,
                            origin: requestOrigin,
                            sourceConversationAssetId,
                        },
                    ),
                ]
                : []),
        ]

        if (
            command.evaluatorId
            || !band
        ) {
            const review = await this.requestTierReview(
                context,
                task,
                command.evaluatorId,
                command.classificationReason ?? 'The assigning command supplied no verified tier range.',
                true,
            )

            if (isConversationSessionRejection(review))
                return review

            return {
                ...review,
                operations: pk => [
                    ...(review.operations?.(pk) ?? []),
                    ...assigned(pk),
                ],
            }
        }

        return {
            operations: pk => [this.repository.put(
                pk,
                conversationSessionKeys.task(task.taskId),
                task,
            ), ...(funding ? [this.repository.put(
                pk,
                `${fundedNativeWorkerTasks(funding.runId)}${task.taskId}`,
                { taskId: task.taskId },
            )] : []), ...assigned(pk)],
            intents: [{
                kind: 'deliver-task',
                participantId: task.assigneeParticipantId,
                taskId: task.taskId,
            }],
        }
    }

    private async claimTask(
        context: AdmissionContext,
        taskId: string,
    ): Promise<Admission | Rejection> {
        const task = await this.task(context, taskId)

        if (
            !task
            || task.state !== 'accepted'
            || task.currentAttemptId
            || context.actor.kind !== 'participant'
            || !(await this.actsInSession(context))
        )
            return this.taskUnavailable()

        const participantId = context.actor.participantId
        const verified = await this.verifiedTaskTier(context, participantId)

        if (
            !task.minTierId
            || !task.maxTierId
            || !context.routing.accepts(
                verified.tierId,
                {
                    minTierId: task.minTierId,
                    maxTierId: task.maxTierId,
                    complexityRange: task.complexityRange,
                    allowedComplexityRange: task.allowedComplexityRange,
                },
            )
        )
            return rejection('CONVERSATION_TASK_TIER_INELIGIBLE', 'Direct pickup requires a verified model in the task’s inclusive tier range.')

        const exclusionKey = conversationSessionKeys.tierReviewClaimExclusion(
            task.sessionGeneration,
            taskId,
            participantId,
        )

        if (await this.repository.read(context.pk, exclusionKey))
            return rejection('CONVERSATION_TASK_TIER_INELIGIBLE', 'The independent reviewer could not claim this task under its earlier tier range.')

        if (task.claimedByParticipantId)
            return task.claimedByParticipantId === participantId ? {} : this.taskUnavailable()

        const nextIntent = context.session.sessionIntentSeq + 1

        return {
            operations: pk => [
                ...(verified.fence ? [verified.fence] : []),
                this.repository.replace(
                    pk,
                    conversationSessionKeys.task(taskId),
                    {
                        ...task,
                        eligibleFromIntentSeq: nextIntent,
                        claimedByParticipantId: participantId,
                        assigneeParticipantId: participantId,
                        updatedAt: context.now,
                    } satisfies ConversationTask,
                ),
            ],
            intents: [{
                kind: 'deliver-task',
                participantId,
                taskId,
            }],
        }
    }

    private async verifiedTaskTier(
        context: AdmissionContext,
        participantId: string,
    ): Promise<{
        tierId?: string
        fence?: TransactOperation
    }> {
        if (
            context.nativeTurn
            && context.actor.kind === 'participant'
            && context.actor.participantId === participantId
        )
            return { tierId: context.verifiedNativeModelId ? context.routing.native(context.verifiedNativeModelId) : undefined }

        const sk = `PARTICIPANT_BINDING#${context.session.sessionGeneration}#${participantId}`
        const binding = await this.repository.read<BoundRunnerParticipant>(context.pk, sk)

        const participant = await this.participant(
            context.pk,
            context.meta,
            participantId,
        )
        const tierId = context.routing.binding(binding, participant?.harness)

        if (
            !binding
            || !tierId
            || binding.leaseExpiresAt <= context.now
            || context.actor.kind !== 'participant'
            || binding.userId !== context.actor.userId
            || !runnerSignInAllows(
                binding,
                context.actor.userId,
                context.account,
            )
        )
            return {}

        return {
            tierId,
            fence: runnerBindingAdmissionFence(
                this.repository,
                context.pk,
                binding,
                context.now,
            ),
        }
    }

    private async requestTierReview(
        context: AdmissionContext,
        task: ConversationTask,
        requestedEvaluatorId: string | undefined,
        reason: string,
        newTask = false,
    ): Promise<Admission | Rejection> {
        const requesterId = context.actor.kind === 'participant' ? context.actor.participantId : task.delegatorParticipantId
        const excluded = new Set([
            requesterId,
            task.delegatorParticipantId,
            task.assigneeParticipantId,
        ])
        const unassignedReview = task.state === 'awaiting-review'
            && task.tierReview
            && !task.tierReview.evaluatorId

        if (
            !reason.trim()
            || reason.length > 1024
            || (task.state !== 'accepted' && task.state !== 'failed' && !unassignedReview)
            || (task.tierReview && !unassignedReview)
            || (requestedEvaluatorId && excluded.has(requestedEvaluatorId))
            || !(await this.actsInSession(context))
        )
            return rejection('CONVERSATION_TIER_REVIEW_INVALID', 'Choose a separate evaluator and give task-specific evidence for review.')

        const evaluatorId = requestedEvaluatorId ?? (await this.independentTierEvaluator(context, excluded))
        const noticeContext: AdmissionContext = context.actor.kind === 'participant' ? context : {
            ...context,
            actor: {
                kind: 'participant',
                participantId: requesterId,
                userId: context.actor.userId,
            },
        }
        const notice: Admission | Rejection = evaluatorId ? await this.peerMessage(
            {
                kind: 'peer-message',
                participantId: evaluatorId,
                messageType: 'message',
                text: [
                    'Evaluate the task independently before it runs. Use resolve_task_tier_review with the task and review references.',
                    `Task: ${  task.taskId}`,
                    `Review: ${  context.commandId}`,
                    `Instruction: ${  task.instruction}`,
                    `Proposed tier range: ${  task.minTierId ?? 'unclassified'  } through ${  task.maxTierId ?? 'unclassified'}`,
                    `Evidence: ${  reason}`,
                ].join('\n'),
            },
            noticeContext,
        ) : {}

        if (isConversationSessionRejection(notice))
            return notice

        const legacy = task.currentAttemptId
            && task.state === 'accepted'
            ? await this.repository.read<ConversationTaskAttempt>(
                context.pk,
                conversationSessionKeys.attempt(task.taskId, task.currentAttemptId),
            )
            : undefined
        const queuedTurn = legacy?.turnId
            && legacy.state === 'accepted'
            ? await this.repository.read<ConversationTurn>(context.pk, `TURN#${legacy.turnId}`)
            : undefined

        if (
            legacy?.state === 'accepted'
            && queuedTurn?.state !== 'queued'
        )
            return this.taskUnavailable()

        const {
            currentAttemptId,
            ...prior
        } = task

        const reviewed: ConversationTask = {
            ...prior,
            ...(currentAttemptId
                && !queuedTurn
                ? { currentAttemptId }
                : {}),
            state: 'awaiting-review',
            tierReview: {
                ...(evaluatorId ? { evaluatorId } : {}),
                requestedBy: requesterId,
                commandId: context.commandId,
                reason,
                priorState: task.tierReview?.priorState ?? (task.state === 'failed' ? 'failed' : 'accepted'),
                ...(queuedTurn
                    && legacy
                    ? { predecessorAttemptId: legacy.attemptId }
                    : task.tierReview?.predecessorAttemptId
                        ? { predecessorAttemptId: task.tierReview.predecessorAttemptId }
                        : {}),
            },
            updatedAt: context.now,
        }

        return {
            ...notice,
            ...(queuedTurn ? {
                meta: { queueRevision: context.meta.queueRevision + 1 },
                events: [...notice.events ?? [], {
                    type: 'session.attempt.changed',
                    payload: {
                        taskId: task.taskId,
                        attemptId: legacy!.attemptId,
                        participantId: legacy!.participantId,
                        turnId: queuedTurn.turnId,
                        state: 'abandoned',
                    },
                }],
            } : {}),
            operations: pk => [
                ...(notice.operations?.(pk) ?? []),
                newTask ? this.repository.put(
                    pk,
                    conversationSessionKeys.task(task.taskId),
                    reviewed,
                ) :
                    this.repository.replace(
                        pk,
                        conversationSessionKeys.task(task.taskId),
                        reviewed,
                    ),
                ...(newTask
                    && task.nativeWorkerFunding
                    ? [this.repository.put(
                        pk,
                        `${fundedNativeWorkerTasks(task.nativeWorkerFunding.runId)}${task.taskId}`,
                        { taskId: task.taskId },
                    )]
                    : []),
                ...(queuedTurn ? [
                    this.repository.replace(
                        pk,
                        conversationSessionKeys.attempt(task.taskId, legacy!.attemptId),
                        {
                            ...legacy,
                            state: 'abandoned',
                            updatedAt: context.now,
                        },
                    ),
                    this.repository.replace(
                        pk,
                        `TURN#${queuedTurn.turnId}`,
                        {
                            ...queuedTurn,
                            state: 'stopped',
                        },
                    ),
                    this.repository.remove(pk, `QUEUED#${conversationSequenceKey(queuedTurn.commandSeq)}`),
                ] : []),
            ],
        }
    }

    private async independentTierEvaluator(
        context: AdmissionContext,
        excluded: ReadonlySet<string>,
    ): Promise<string | undefined> {
        if (
            !excluded.has(CONVERSATION_DEFAULT_PARTICIPANT_ID)
            && !context.meta.nativeParticipantRevoked
        )
            return CONVERSATION_DEFAULT_PARTICIPANT_ID

        const { items } = await this.repository.query<BoundRunnerParticipant>(
            context.pk,
            `PARTICIPANT_BINDING#${context.session.sessionGeneration}#`,
            { limit: 50 },
        )
        const candidates = await Promise.all(
            items.filter(
                binding => !excluded.has(binding.participantId)
                    && binding.workspaceId === context.meta.workspaceId
                    && binding.organizationId === context.meta.organizationId
                    && binding.conversationAssetId === context.meta.conversationAssetId
                    && binding.sessionGeneration === context.session.sessionGeneration
                    && binding.leaseExpiresAt > context.now
                    && binding.modelClass
                    && binding.supportedOperations?.includes('mcp'),
            ).map(
                binding => this.participant(
                    context.pk,
                    context.meta,
                    binding.participantId,
                ),
            ),
        )

        return candidates.find(candidate => candidate?.state === 'available' && this.isActive(candidate, context.session))?.participantId
    }

    private async resolveTierReview(
        context: AdmissionContext,
        command: Extract<ConversationSessionCommand, { kind: 'resolve-tier-review' }>,
    ): Promise<Admission | Rejection> {
        const task = await this.task(context, command.taskId)
        const band = context.routing.normalize(command.tierBand)

        if (
            context.actor.kind !== 'participant'
            || task?.state !== 'awaiting-review'
            || !task.tierReview
            || task.tierReview.evaluatorId !== context.actor.participantId
            || [task.delegatorParticipantId, task.assigneeParticipantId].includes(context.actor.participantId)
            || task.tierReview.commandId !== command.reviewCommandId
            || !command.reason.trim()
            || command.reason.length > 1024
            || !band
            || !(await this.actsInSession(context))
        )
            return rejection('CONVERSATION_TIER_REVIEW_INVALID', 'Only the independent evaluator may resolve this pending review.')

        const {
            tierReview,
            ...rest
        } = task
        const queued = tierReview.priorState === 'accepted'
        const evaluatorId = context.actor.participantId
        const verified = await this.verifiedTaskTier(context, evaluatorId)
        const previouslyEligible = !!task.minTierId
            && !!task.maxTierId
            && context.routing.accepts(
                verified.tierId,
                {
                    minTierId: task.minTierId,
                    maxTierId: task.maxTierId,
                    complexityRange: task.complexityRange,
                    allowedComplexityRange: task.allowedComplexityRange,
                },
            )
        const exclusionKey = conversationSessionKeys.tierReviewClaimExclusion(
            task.sessionGeneration,
            task.taskId,
            evaluatorId,
        )
        const fundedRequest = queued
            && task.nativeWorkerFunding
            ? await this.fundingLineage.request(
                context.pk,
                'task',
                task.taskId,
            )
            : undefined
        const revised: ConversationTask = {
            ...rest,
            ...band,
            complexityRange: band.complexityRange,
            allowedComplexityRange: band.allowedComplexityRange,
            classificationReason: command.reason,
            state: tierReview.priorState,
            updatedAt: context.now,
            ...(queued && {
                eligibleFromIntentSeq: context.session.sessionIntentSeq + 1,
                assignmentIntentSeq: context.session.sessionIntentSeq + 1,
            }),
        }

        return {
            operations: pk => [
                this.repository.replace(
                    pk,
                    conversationSessionKeys.task(task.taskId),
                    revised,
                ),
                ...(previouslyEligible
                    && verified.fence
                    ? [verified.fence]
                    : []),
                ...(!previouslyEligible ? [this.repository.replace(
                    pk,
                    exclusionKey,
                    { reviewCommandId: tierReview.commandId },
                )] : []),
            ],
            intents: queued ? [{
                kind: 'deliver-task',
                participantId: task.assigneeParticipantId,
                taskId: task.taskId,
                ...(fundedRequest && {
                    actorUserId: fundedRequest.userId,
                    deliveryAccount: fundedRequest.account,
                }),
                ...(tierReview.predecessorAttemptId ? { predecessorAttemptId: tierReview.predecessorAttemptId } : {}),
            }] : [],
        }
    }

    private async delegationSourceTurn(
        context: AdmissionContext,
        parentTaskId?: string,
    ): Promise<string | undefined> {
        if (
            context.nativeTurn
            && (!parentTaskId || parentTaskId === context.nativeTurn.sessionTask?.taskId)
        )
            return context.nativeTurn.turnId

        const origin = context.origin

        if (
            !origin
            || (parentTaskId && parentTaskId !== origin.taskId)
        )
            return undefined

        const attempt = await this.repository.read<ConversationTaskAttempt>(
            context.pk,
            conversationSessionKeys.attempt(origin.taskId, origin.owner.attemptId),
        )
        const owner = origin.owner

        if (
            !attempt
            || attempt.state !== 'running'
            || attempt.participantId !== owner.participantId
            || attempt.ownerId !== owner.ownerId
            || attempt.sessionGeneration !== owner.sessionGeneration
            || attempt.ownershipEpoch !== owner.ownershipEpoch
        )
            return undefined

        if (attempt.turnId) {
            const turn = await this.repository.read<ConversationTurn>(context.pk, `TURN#${attempt.turnId}`)

            return turn?.recipientParticipantId === owner.participantId ? turn.turnId : undefined
        }

        const task = await this.task(context, origin.taskId)

        return task?.currentAttemptId === owner.attemptId
            && task.assigneeParticipantId === owner.participantId
            ? task.sourceTurnId
            : undefined
    }

    private async interrupt(
        command: Extract<ConversationSessionCommand, { kind: 'interrupt' }>,
        context: AdmissionContext,
    ): Promise<Admission | Rejection> {
        const participant = await this.participant(
            context.pk,
            context.meta,
            command.participantId,
        )

        if (!this.isActive(participant, context.session))
            return this.unavailable()

        const task = command.taskId ? await this.task(context, command.taskId) : undefined

        if (
            command.taskId
            && !this.isOpenFor(task, command.participantId)
        )
            return this.taskUnavailable()

        // Any participant in the session may stop a named open task, whoever
        // assigned it. Interrupting a participant without naming its task
        // needs the lead or a person.
        if (
            !this.actsAsUserOrLead(context)
            && !task
        )
            return this.leadRequired()

        if (!(await this.actsInSession(context)))
            return this.unavailable()

        return {
            intents: [{
                kind: 'interrupt',
                participantId: command.participantId,
                ...(command.taskId ? { taskId: command.taskId } : {}),
            }],
        }
    }

    private async complete(
        command: Extract<ConversationSessionCommand, { kind: 'complete' }>,
        context: AdmissionContext,
    ): Promise<Admission | Rejection> {
        if (context.actor.kind !== 'participant')
            return this.taskUnavailable()

        const reporterParticipantId = context.actor.participantId
        const task = await this.task(context, command.taskId)
        const attempt = await this.repository.read<ConversationTaskAttempt>(
            context.pk,
            conversationSessionKeys.attempt(command.taskId, command.attemptId),
        )

        if (
            !task
            || !attempt
            || !this.isOpenFor(task, reporterParticipantId)
            || attempt.participantId !== reporterParticipantId
            || task.currentAttemptId !== command.attemptId
            || !openAttemptStates.has(attempt.state)
        )
            return this.taskUnavailable()

        // The report is fenced by the execution owner the attempt was granted,
        // so a runner whose lease expired cannot complete the task.
        const execution = await this.repository.read<ConversationParticipantExecution>(
            context.pk,
            conversationSessionKeys.execution(reporterParticipantId),
        )
        const identity = {
            participantId: reporterParticipantId,
            attemptId: attempt.attemptId,
            sessionGeneration: context.session.sessionGeneration,
            ownershipEpoch: command.ownershipEpoch,
            ownerId: context.actor.ownerId ?? '',
        }

        if (
            execution?.activeAttemptId !== attempt.attemptId
            || !identity.ownerId
            || execution.ownerId !== identity.ownerId
            || execution.ownershipEpoch !== command.ownershipEpoch
            || execution.sessionGeneration !== context.session.sessionGeneration
            || (execution.leaseExpiresAt ?? 0) <= context.now
        )
            return rejection('CONVERSATION_ATTEMPT_OWNER_LOST', 'This attempt no longer owns its participant. Look up the attempt before continuing.')

        if (isCorrectedAttempt(task, attempt.attemptId)) {
            const completed = {
                ...withoutKeys(attempt),
                state: 'completed',
                provisionalSummary: command.summary,
                updatedAt: context.now,
            } satisfies ConversationTaskAttempt

            return {
                operations: pk => [
                    conversationExecutionRelease(
                        this.repository,
                        pk,
                        execution,
                        identity,
                        context.now,
                    ),
                    this.repository.replace(
                        pk,
                        conversationSessionKeys.task(task.taskId),
                        resumeCorrectedTask(task, context.now),
                    ),
                    this.repository.replace(
                        pk,
                        conversationSessionKeys.attempt(task.taskId, attempt.attemptId),
                        completed,
                    ),
                ],
                events: [{
                    type: 'session.attempt.changed',
                    payload: {
                        taskId: completed.taskId,
                        attemptId: completed.attemptId,
                        participantId: completed.participantId,
                        state: completed.state,
                    },
                }, correctionEvent(task, 'continuation-queued')],
                intents: [correctedTaskDelivery(task, attempt.attemptId)],
            }
        }

        const reportSeq = context.session.sessionReportSeq + 1

        return {
            operations: pk => [
                conversationExecutionRelease(
                    this.repository,
                    pk,
                    execution,
                    identity,
                    context.now,
                ),
                this.repository.replace(
                    pk,
                    conversationSessionKeys.task(task.taskId),
                    {
                        ...task,
                        state: 'completed',
                        reportSeq,
                        updatedAt: context.now,
                    } satisfies ConversationTask,
                ),
                this.repository.replace(
                    pk,
                    conversationSessionKeys.attempt(task.taskId, attempt.attemptId),
                    {
                        ...withoutKeys(attempt),
                        state: 'completed',
                        updatedAt: context.now,
                    } satisfies ConversationTaskAttempt,
                ),
            ],
            events: [{
                type: 'session.attempt.changed',
                payload: {
                    taskId: task.taskId,
                    attemptId: attempt.attemptId,
                    participantId: reporterParticipantId,
                    state: 'completed',
                },
            }],
            report: {
                taskId: task.taskId,
                attemptId: attempt.attemptId,
                reporterParticipantId,
                delegatorParticipantId: task.delegatorParticipantId,
                summary: command.summary,
            },
            // Only the delegator is told. It fetches the report on demand.
            intents: [{
                kind: 'notify-delegator',
                participantId: task.delegatorParticipantId,
                taskId: task.taskId,
                attemptId: attempt.attemptId,
                reportSeq,
            }],
        }
    }

    private async reconnect(
        command: Extract<ConversationSessionCommand, { kind: 'reconnect' }>,
        context: AdmissionContext,
    ): Promise<Admission | Rejection> {
        if (Boolean(command.taskId) !== Boolean(command.attemptId))
            return this.taskUnavailable()

        if (command.taskId) {
            const attempt = await this.repository.read<ConversationTaskAttempt>(
                context.pk,
                conversationSessionKeys.attempt(command.taskId, command.attemptId!),
            )

            if (
                attempt?.participantId !== command.participantId
                || attempt.sessionGeneration !== context.session.sessionGeneration
            )
                return this.taskUnavailable()
        }

        const availability = await this.changeAvailability(
            command.participantId,
            'available',
            context,
        )

        if (isConversationSessionRejection(availability))
            return availability

        // Deliveries that found the participant unreachable, or were offered
        // to a runner that never accepted them, are offered again.
        const undelivered = await this.undeliveredIntents(context, command.participantId)

        if (!undelivered.length)
            return availability

        const scope = {
            organizationId: context.meta.organizationId,
            workspaceId: context.meta.workspaceId,
            conversationAssetId: context.meta.conversationAssetId,
        }

        return {
            ...availability,
            operations: pk => [
                ...availability.operations?.(pk) ?? [],
                ...undelivered.flatMap(intent => {
                    const delivery = this.outbox.transition(
                        pk,
                        intent,
                        { state: 'pending' },
                        context.now,
                    )

                    return [
                        delivery.operation,
                        ...this.outbox.publish(
                            scope,
                            delivery.next,
                            context.now,
                        ),
                    ]
                }),
            ],
            republished: true,
        }
    }

    // Bounded so one reconnect stays inside a single transaction; the oldest
    // undelivered intents go first and the rest follow on the next reconnect.
    private async undeliveredIntents(
        context: AdmissionContext,
        participantId: string,
    ): Promise<ConversationStoredSessionIntent[]> {
        const found: ConversationStoredSessionIntent[] = []
        let after: string | undefined

        do {
            const page = await this.repository.query<ConversationStoredSessionIntent>(
                context.pk,
                'SESSION_INTENT#',
                {
                    after,
                    limit: CONVERSATION_SESSION_PAGE_LIMIT,
                },
            )

            for (const intent of page.items) {
                if (
                    intent.participantId === participantId
                    && (intent.state === 'waiting' || intent.state === 'offered')
                    && intent.sessionGeneration === context.session.sessionGeneration
                )
                    found.push(
                        withoutKeys(intent),
                    )

                if (found.length === REOFFER_LIMIT)
                    return found
            }

            after = page.cursor
        } while (after)

        return found
    }

    private async terminate(
        command: Extract<ConversationSessionCommand, { kind: 'terminate' }>,
        context: AdmissionContext,
    ): Promise<Admission | Rejection> {
        if (!command.participantId)
            return this.close(context, false)

        const participant = await this.participant(
            context.pk,
            context.meta,
            command.participantId,
        )

        if (!this.isActive(participant, context.session))
            return this.unavailable()

        const changed: ConversationParticipant = {
            ...participant,
            state: 'terminating',
            updatedAt: context.now,
        }
        const key = conversationSessionKeys.execution(participant.participantId)
        const execution = await this.repository.read<ConversationParticipantExecution>(context.pk, key)

        return {
            meta: {
                ...(participant.participantId === CONVERSATION_DEFAULT_PARTICIPANT_ID ? { nativeParticipantRevoked: true } : {}),
                sessionTerminatingRoots: [...(context.meta.sessionTerminatingRoots ?? []), participant.participantId],
            },
            operations: pk => [
                this.repository.replace(
                    pk,
                    conversationSessionKeys.participant(participant.participantId),
                    changed,
                ),
                ...(execution ? [this.repository.put(
                    pk,
                    key,
                    {
                        ...execution,
                        revision: execution.revision + 1,
                        leaseExpiresAt: context.now,
                        updatedAt: context.now,
                    },
                    execution.revision,
                )] : []),
            ],
            events: [{
                type: 'session.participant.changed',
                payload: changed,
            }],
            intents: [{
                kind: 'terminate',
                participantId: participant.participantId,
            }],
        }
    }

    private close(
        context: AdmissionContext,
        clear: boolean,
    ): Admission {
        if (
            clear
            && context.meta.sessionClearRequestedAt !== undefined
        )
            return {}

        const meta: Partial<ConversationMeta> = {
            sessionClosedAt: context.meta.sessionClosedAt ?? context.now,
            pendingLeadChange: undefined,
            ...(clear ? { sessionClearRequestedAt: context.now } : {}),
            queuePaused: true,
            queueRevision: context.meta.queueRevision + 1,
        }

        return {
            meta,
            operations: pk => [this.repository.replace(
                pk,
                `SESSION_CANCELLATION#${context.session.sessionGeneration}`,
                {
                    sessionGeneration: context.session.sessionGeneration,
                    cancelledAt: meta.sessionClosedAt,
                    clearRequested: clear,
                },
            )],
            events: [{
                type: 'session.lifecycle.changed',
                payload: {
                    state: conversationSessionLifecycle({
                        ...context.meta,
                        ...meta,
                    }),
                    sessionGeneration: context.session.sessionGeneration,
                },
            }],
            intents: [{ kind: clear ? 'clear' : 'terminate' }],
        }
    }

    private async changeAvailability(
        participantId: string,
        state: 'available' | 'disconnected',
        context: AdmissionContext,
    ): Promise<Admission | Rejection> {
        if (
            context.actor.kind !== 'participant'
            || context.actor.participantId !== participantId
        )
            return this.actorMismatch()

        const participant = await this.participant(
            context.pk,
            context.meta,
            participantId,
        )

        if (!this.isActive(participant, context.session))
            return this.unavailable()

        if (participant.state === state)
            return {}

        const changed: ConversationParticipant = {
            ...participant,
            state,
            updatedAt: context.now,
        }

        return {
            operations: pk => [this.repository.replace(
                pk,
                conversationSessionKeys.participant(participantId),
                changed,
            )],
            events: [{
                type: 'session.participant.changed',
                payload: changed,
            }],
        }
    }

    private async participant(
        pk: string,
        meta: ConversationMeta,
        participantId: string,
    ): Promise<ConversationParticipant | undefined> {
        const stored = await this.repository.read<ConversationParticipant>(
            pk,
            conversationSessionKeys.participant(participantId),
        )

        if (stored)
            return withoutKeys(stored)

        return participantId === CONVERSATION_DEFAULT_PARTICIPANT_ID ? this.defaultParticipant(meta) : undefined
    }

    private defaultParticipant(meta: ConversationMeta): ConversationParticipant {
        return {
            participantId: CONVERSATION_DEFAULT_PARTICIPANT_ID,
            harness: 'lixpi',
            displayName: 'Lixpi',
            state: 'available',
            sessionGeneration: conversationSessionState(meta).sessionGeneration,
            createdAt: meta.createdAt,
            updatedAt: meta.createdAt,
        }
    }

    private isActive(
        participant: ConversationParticipant | undefined,
        session: ConversationSessionState,
    ): participant is ConversationParticipant {
        return participant !== undefined
            && participant.state !== 'terminated'
            && participant.state !== 'terminating'
            && participant.sessionGeneration === session.sessionGeneration
    }

    private async task(
        context: AdmissionContext,
        taskId: string,
    ): Promise<ConversationTask | undefined> {
        const task = await this.repository.read<ConversationTask>(
            context.pk,
            conversationSessionKeys.task(taskId),
        )

        return task?.sessionGeneration === context.session.sessionGeneration ? withoutKeys(task) : undefined
    }

    private isOpenFor(
        task: ConversationTask | undefined,
        participantId: string,
    ): task is ConversationTask {
        return task?.assigneeParticipantId === participantId
            && openTaskStates.has(task.state)
    }

    private actsAsUserOrLead(context: AdmissionContext): boolean {
        return context.actor.kind === 'user'
            || context.actor.participantId === context.session.leadParticipantId
    }

    // A participant acts only while it belongs to the current generation. Its
    // identity is the authenticated actor, never a value from the command.
    private async actsInSession(context: AdmissionContext): Promise<boolean> {
        if (context.actor.kind === 'user')
            return true

        return this.isActive(
            await this.participant(
                context.pk,
                context.meta,
                context.actor.participantId,
            ),
            context.session,
        )
    }

    // Confirms the task's previous attempt has ended and nothing still runs
    // it, and returns fences that keep both true until the retry commits.
    private async endedAttemptFences(
        context: AdmissionContext,
        task: ConversationTask,
    ): Promise<((pk: string) => TransactOperation)[] | Rejection> {
        const execution = await this.repository.read<ConversationParticipantExecution>(
            context.pk,
            conversationSessionKeys.execution(task.assigneeParticipantId),
        )

        if (execution?.activeTaskId === task.taskId)
            return rejection('CONVERSATION_ATTEMPT_STILL_RUNNING', 'The previous attempt has not ended yet.')

        const idle = (pk: string): TransactOperation => ({
            type: 'check',
            tableName: this.repository.tableName,
            key: {
                pk,
                sk: conversationSessionKeys.execution(task.assigneeParticipantId),
            },
            conditionExpression: '(attribute_not_exists(#task) OR #task <> :task)',
            expressionAttributeNames: { '#task': 'activeTaskId' },
            expressionAttributeValues: { ':task': task.taskId },
        })

        if (!task.currentAttemptId)
            return [idle]

        const attemptKey = conversationSessionKeys.attempt(task.taskId, task.currentAttemptId)
        const attempt = await this.repository.read<ConversationTaskAttempt>(context.pk, attemptKey)

        if (attempt?.state === 'outcome-unknown')
            return rejection('CONVERSATION_EFFECT_OUTCOME_UNKNOWN', 'Reconcile the previous attempt before retrying this task.')

        if (
            !attempt
            || !endedAttemptStates.has(attempt.state)
            || (attempt.state === 'unexpectedly-terminated' && attempt.terminationConfirmedAt === undefined)
        )
            return rejection('CONVERSATION_ATTEMPT_STILL_RUNNING', 'The previous attempt has not ended yet.')

        return [idle, pk => ({
            type: 'check',
            tableName: this.repository.tableName,
            key: {
                pk,
                sk: attemptKey,
            },
            conditionExpression: '#state = :state AND #updated = :updated',
            expressionAttributeNames: {
                '#state': 'state',
                '#updated': 'updatedAt',
            },
            expressionAttributeValues: {
                ':state': attempt.state,
                ':updated': attempt.updatedAt,
            },
        })]
    }

    private actorMismatch(): Rejection {
        return rejection('CONVERSATION_SESSION_ACTOR_MISMATCH', 'A participant can only act for itself.')
    }

    private unavailable(): Rejection {
        return rejection('CONVERSATION_PARTICIPANT_UNAVAILABLE', 'That participant is not part of this conversation anymore.')
    }

    private taskUnavailable(): Rejection {
        return rejection('CONVERSATION_TASK_UNAVAILABLE', 'That task is finished or belongs to another participant.')
    }

    private leadRequired(): Rejection {
        return rejection('CONVERSATION_LEAD_REQUIRED', 'Only the session lead or a person can direct this work.')
    }

    // Reads one page in sort-key order and stops early when the serialized
    // response would exceed the transport limit. The cursor is the last key
    // returned, without its record prefix.
    private async page<T>(
        pk: string,
        prefix: string,
        request: ConversationSessionReadRequest,
    ): Promise<{
        items: T[]
        cursor?: string
    }> {
        const result = await this.repository.query<T & {
            pk?: string
            sk?: string
        }>(
            pk,
            prefix,
            {
                limit: request.limit ?? CONVERSATION_SESSION_PAGE_LIMIT,
                ...(request.cursor ? { after: `${prefix}${request.cursor}` } : {}),
            },
        )
        const items: T[] = []
        let bytes = 1024

        for (const row of result.items) {
            const item = withoutKeys(row)
            const size = Buffer.byteLength(
                JSON.stringify(item),
            ) + 1

            if (bytes + size > CONVERSATION_RESPONSE_MAX_BYTES) {
                if (!items.length)
                    throw new Error('CONVERSATION_RECORD_TOO_LARGE')

                return {
                    items,
                    cursor: String(result.items[items.length - 1].sk).slice(prefix.length),
                }
            }

            bytes += size
            items.push(item)
        }

        return {
            items,
            ...(result.cursor ? { cursor: result.cursor.slice(prefix.length) } : {}),
        }
    }

    private reject(
        request: ConversationSessionCommandRequest,
        failure: Rejection,
    ): ConversationSessionAcknowledgement {
        return {
            status: 'rejected',
            commandId: request.commandId,
            error: {
                ...failure,
                recoverable: true,
            },
        }
    }
}
