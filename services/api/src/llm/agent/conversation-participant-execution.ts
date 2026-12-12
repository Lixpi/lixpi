import {
    readWorkspaceAgentConfiguration,
    workspaceNativeRestartKey,
    workspaceNativeRestartClaimKey,
    workspaceNativeRestartIssuedKey,
    workspaceAgentInterruptFence,
    workspaceAgentAdmissionFence,
    workspaceAgentStartDeferred,
    workspaceAgentConfigurationKey,
    type WorkspaceNativeRestartIssued,
    type WorkspaceNativeRestartEvidence,
} from './workspace-agent-configuration.ts'
import { logAgentTurnTiming } from '@lixpi/agent-runtime/turn-timing'
import { createHash } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import {
    AGENT_OWNER_LEASE_MS,
    CONVERSATION_DEFAULT_PARTICIPANT_ID,
    CONVERSATION_NATIVE_REPLY_MAX_BYTES,
    isCustomerRunnerBillingAttribution,
    type AccountWorkContext,
    type AgentAttemptHeartbeat,
    type AgentRunnerBillingAttribution,
    type ConversationAttemptGrant,
    type ConversationAttemptIdentity,
    type ConversationEvent,
    type ConversationEventPayloads,
    type ConversationMessage,
    type ConversationNativeResultEvidence,
    type ConversationNativeQuotaExhaustion,
    type ConversationParticipant,
    type ConversationParticipantBinding,
    type ConversationNativeWorkerFunding,
    type ConversationParticipantExecution,
    type ConversationParticipantExecutionRequest,
    type ConversationSessionIntent,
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
    conversationDueKey,
    conversationDuePartition,
    conversationPartition,
    conversationWorkspacePartition,
    conversationSequenceKey,
    conversationSessionKeys,
    conversationSessionState,
    isConversationGenerationOpen,
    isConversationParticipantTreeOpen,
    nativeWorkerFundingCurrent,
    type ConversationDispatch,
    type ConversationDispatchResult,
    type ConversationMeta,
    type ConversationRepository,
    type ConversationStoredSessionIntent,
} from './conversation-repository.ts'
import {
    ConversationModelRouting,
    type ConversationModelProfileReader,
} from './conversation-model-routing.ts'
import {
    runnerBindingAdmissionFence,
    runnerSignInAllows,
    type BoundRunnerParticipant,
} from '../../services/agent-runner-bindings.ts'
import { ConversationDeliveryFailures } from './conversation-delivery-failures.ts'
import {
    nativeResponseMetadata,
    type ConversationResponseModelReader,
} from './conversation-response-models.ts'
import { ConversationSessionOutbox } from './conversation-session-outbox.ts'
import { ConversationNativeAgentObservations } from './conversation-native-agent-observations.ts'
import {
    correctedTaskDelivery,
    correctionEvent,
    isCorrectedAttempt,
    resumeCorrectedTask,
} from './conversation-task-correction.ts'
import {
    type ConversationAccess,
} from './conversation-service.ts'

// The conversation and the person whose authority the runner acts under.
// Notices the ledger creates carry this account so their delivery can resume
// under account admission.
export type ConversationExecutionScope = {
    organizationId: string
    conversationAssetId: string
    userId: string
    account?: AccountWorkContext
}

export type ConversationExecutionPorts = {
    modelProfile?: ConversationModelProfileReader
    responseModel?: ConversationResponseModelReader
    authorize: (
        workspaceId: string,
        userId: string,
        write: boolean,
    ) => Promise<ConversationAccess>
    publish: (event: ConversationEvent) => Promise<void>
    dispatchScheduled: (dueAt: number) => void
    heartbeat?: (
        meta: ConversationMeta,
        participantId: string,
        profile?: {
            runnerId: string
            profileId: string
        },
    ) => Promise<AgentAttemptHeartbeat>
    now: () => number
}

export type ConversationExecutionRejection = {
    code: string
    message: string
}

type Rejection = ConversationExecutionRejection

type SessionEvent = {
    [Kind in keyof ConversationEventPayloads]: {
        type: Kind
        payload: ConversationEventPayloads[Kind]
    }
}[keyof ConversationEventPayloads]

type PendingIntent = Pick<ConversationSessionIntent, 'kind' | 'participantId' | 'taskId' | 'attemptId' | 'commandId' | 'reportSeq' | 'predecessorAttemptId' | 'recoveryOrigin' | 'recoveryTierBand' | 'notBefore' | 'turnId'>

// Rows and events one ledger change commits besides the metadata update.
type Changes = {
    processingFailure?: Awaited<ReturnType<ConversationDeliveryFailures['prepareProcessingFailure']>>
    operations: TransactOperation[]
    events: SessionEvent[]
    intents: PendingIntent[]
    projection?: ConversationDispatch
    resumedTurn?: ConversationDispatch
    report?: ConversationTaskReport
    expiry?: ConversationDispatch
}

const ATTEMPTS = 5
const nativeResponseKey = (turn: ConversationTurn): string => `MESSAGE#${conversationSequenceKey(turn.commandSeq)}-1-response-00000`

// Work kinds become attempts. Signal kinds only need the runner to confirm
// it received them.
const workKinds = new Set<ConversationSessionIntent['kind']>([
    'deliver-message',
    'deliver-task',
])

const signalKinds = new Set<ConversationSessionIntent['kind']>([
    'steer',
    'interrupt',
    'notify-delegator',
])

const failure = (
    code: string,
    message: string,
): Rejection => ({
    code,
    message,
})

const providerQuotaPaused = (): Rejection => failure('CONVERSATION_PROVIDER_QUOTA_PAUSED', 'This participant is waiting for provider quota.')

export const isConversationExecutionRejection = (value: object): value is Rejection => 'code' in value && 'message' in value

export const conversationAttemptId = (intentSeq: number): string => `attempt-${intentSeq}`

export const conversationWorkId = (intent: Pick<ConversationSessionIntent, 'taskId' | 'turnId'>): string => intent.taskId ?? `turn-${intent.turnId}`

const recoveryEnding = (intent: Pick<ConversationSessionIntent, 'recoveryOrigin'>): string => intent.recoveryOrigin === 'heartbeat-recovery'
    ? 'was unexpectedly terminated'
    : intent.recoveryOrigin === 'provider-quota'
        ? 'ended at a provider quota limit'
        : 'ended after a correction was accepted'

// Prefixes resumed work with what the successor must verify before it
// continues. Work that is not a recovery keeps its original instruction.
export const conversationResumeInstruction = (
    work: string,
    intent: Pick<ConversationSessionIntent, 'recoveryOrigin' | 'predecessorAttemptId'>,
    instructions: string,
): string =>
    intent.recoveryOrigin
        ? `Resume ${work} after attempt ${intent.predecessorAttemptId} ${recoveryEnding(intent)}. Its entire result is provisional. Inspect the session history, durable effect receipts and resources you can access. Verify which actions took effect, preserve verified work and continue the remainder. Leave effects you cannot verify unresolved.\n\n${instructions}`
        : instructions

export const conversationTaskInstruction = (
    task: ConversationTask,
    intent: ConversationSessionIntent,
): string =>
    conversationResumeInstruction(
        `task ${task.taskId}`,
        intent,
        [
            task.instruction,
            ...(task.originalQuestion ? [`Original question: ${  task.originalQuestion}`] : []),
            ...(task.requiredReportTaskIds?.length ? [
                'Use the supplied report data to answer the original question. If hasMore is true, page list_workflow_inputs and use read_session_report for the remaining reports.',
            ] : []),
            ...(task.correction ? [`Apply these corrections to the original assignment:\n${  task.correction.instruction}`] : []),
        ].join('\n\n'),
    )

// The durable job that moves quota-stopped work to an eligible worker. It
// keeps retrying across restarts until a successor is admitted.
export const conversationQuotaRecoveryJobId = (
    sessionGeneration: number,
    attemptId: string,
): string => `quota-${sessionGeneration}-${attemptId}`

export const conversationQuotaProfileKey = (
    generation: number,
    profile: NonNullable<ConversationTaskAttempt['runnerProfile']>,
): string => `PROVIDER_QUOTA#${generation}#${profile.runnerId}#${profile.profileId}`

export const recoveryGrantsAvailable = (
    binding: BoundRunnerParticipant,
    previous: ConversationTaskAttempt,
    userId: string,
    account?: AccountWorkContext,
): boolean =>
    runnerSignInAllows(
        binding,
        userId,
        account,
    )
        && (previous.fileGrants ?? []).every(
            required => binding.fileGrants?.some(
                grant =>
                    grant.resourceId === required.resourceId && grant.revision === required.revision
                    && (grant.access === required.access || grant.access === 'read-write'),
            ),
        )

const runnerQuotaAdmissionFence = (
    repository: ConversationRepository,
    pk: string,
    quotaKey: string,
    now: number,
): TransactOperation => ({
    type: 'check',
    tableName: repository.tableName,
    key: {
        pk,
        sk: quotaKey,
    },
    conditionExpression: 'attribute_not_exists(#retry) OR #retry <= :now',
    expressionAttributeNames: { '#retry': 'retryAt' },
    expressionAttributeValues: { ':now': now },
})

export const runnerAdmissionFences = (
    repository: ConversationRepository,
    pk: string,
    binding: BoundRunnerParticipant,
    now: number,
): TransactOperation[] => [
    runnerBindingAdmissionFence(
        repository,
        pk,
        binding,
        now,
    ),
    runnerQuotaAdmissionFence(
        repository,
        pk,
        conversationQuotaProfileKey(binding.sessionGeneration, binding),
        now,
    ),
]

// Written once with the delivery that continues an ended turn-backed
// attempt, so a repeated recovery finds its successor instead of
// delivering the turn twice.
const turnSuccessorKey = (attempt: Pick<ConversationTaskAttempt, 'taskId' | 'attemptId'>): string =>
    `RECOVERY_SUCCESSOR#${attempt.taskId}#${attempt.attemptId}`

export type ConversationTurnRedelivery = 'redelivered' | 'superseded' | 'unavailable'

const strip = <T>(row: T & {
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

const isLive = (
    execution: ConversationParticipantExecution | undefined,
    now: number,
): boolean => Boolean(execution?.activeAttemptId) && (execution?.leaseExpiresAt ?? 0) > now

export const conversationAttemptOwned = (
    execution: ConversationParticipantExecution | undefined,
    identity: ConversationAttemptIdentity,
    now: number,
): execution is ConversationParticipantExecution =>
    isLive(execution, now)
        && execution!.sessionGeneration === identity.sessionGeneration
        && execution!.ownershipEpoch === identity.ownershipEpoch
        && execution!.ownerId === identity.ownerId
        && execution!.activeAttemptId === identity.attemptId

// Requires the execution row to still belong to this attempt: same session
// generation, ownership epoch, owner and attempt, with an unexpired lease.
const owned = (
    operation: TransactOperation,
    identity: ConversationAttemptIdentity,
    now: number,
    revision?: number,
): TransactOperation => ({
    ...operation,
    conditionExpression: `#generation = :generation AND #epoch = :epoch AND #owner = :owner AND #attempt = :attempt AND #expires > :now${revision === undefined ? '' : ' AND #revision = :revision'}`,
    expressionAttributeNames: {
        '#generation': 'sessionGeneration',
        '#epoch': 'ownershipEpoch',
        '#owner': 'ownerId',
        '#attempt': 'activeAttemptId',
        '#expires': 'leaseExpiresAt',
        ...(revision === undefined ? {} : { '#revision': 'revision' }),
    },
    expressionAttributeValues: {
        ':generation': identity.sessionGeneration,
        ':epoch': identity.ownershipEpoch,
        ':owner': identity.ownerId,
        ':attempt': identity.attemptId,
        ':now': now,
        ...(revision === undefined ? {} : { ':revision': revision }),
    },
})

// A transaction check that fails unless the attempt still owns its
// participant. Writers acting for a runner add it to their transaction.
export const conversationAttemptFence = (
    repository: ConversationRepository,
    pk: string,
    identity: ConversationAttemptIdentity,
    now: number,
): TransactOperation =>
    owned(
        {
            type: 'check',
            tableName: repository.tableName,
            key: {
                pk,
                sk: conversationSessionKeys.execution(identity.participantId),
            },
        },
        identity,
        now,
    )

// Clears the active attempt from the execution row, but only for its owner.
export const conversationExecutionRelease = (
    repository: ConversationRepository,
    pk: string,
    execution: ConversationParticipantExecution,
    identity: ConversationAttemptIdentity,
    now: number,
): TransactOperation => {
    const {
        ownerId: _ownerId,
        activeAttemptId: _activeAttemptId,
        activeTaskId: _activeTaskId,
        leaseExpiresAt: _leaseExpiresAt,
        ...kept
    } = strip(execution)

    return owned(
        repository.replace(
            pk,
            conversationSessionKeys.execution(execution.participantId),
            {
                ...kept,
                revision: execution.revision + 1,
                updatedAt: now,
            } satisfies ConversationParticipantExecution,
        ),
        identity,
        now,
    )
}

const attemptEvent = (attempt: ConversationTaskAttempt): SessionEvent => ({
    type: 'session.attempt.changed',
    payload: {
        taskId: attempt.taskId,
        attemptId: attempt.attemptId,
        participantId: attempt.participantId,
        state: attempt.state,
        ...(attempt.turnId ? { turnId: attempt.turnId } : {}),
        ...(attempt.terminationReason && { terminationReason: attempt.terminationReason }),
        ...(attempt.terminationRequestedAt !== undefined && { terminationRequestedAt: attempt.terminationRequestedAt }),
        ...(attempt.terminationConfirmedAt !== undefined && { terminationConfirmedAt: attempt.terminationConfirmedAt }),
        ...(attempt.predecessorAttemptId && { predecessorAttemptId: attempt.predecessorAttemptId }),
        ...(attempt.recoveryOrigin && { recoveryOrigin: attempt.recoveryOrigin }),
        ...(attempt.nativeTurnEndedAt !== undefined && { nativeTurnEndedAt: attempt.nativeTurnEndedAt }),
        ...(attempt.providerQuotaRetryAt !== undefined && { providerQuotaRetryAt: attempt.providerQuotaRetryAt }),
    },
})

// Records which attempt owns each participant. A runner accepts a delivery
// here before it opens a vendor turn, renews its lease while it works, and
// finishes or reports through the same fenced identity.
export class ConversationParticipantExecutionLedger {
    private readonly outbox: ConversationSessionOutbox
    private readonly nativeAgents: ConversationNativeAgentObservations

    constructor(
        private readonly repository: ConversationRepository,
        private readonly ports: ConversationExecutionPorts,
    ) {
        this.outbox = new ConversationSessionOutbox(repository)
        this.nativeAgents = new ConversationNativeAgentObservations(repository)
    }

    // Accepting the same delivery again with the same owner returns the
    // original grant, so a runner that lost the reply can continue.
    async accept(
        scope: ConversationExecutionScope,
        participantId: string,
        request: {
            intentSeq: number
            ownerId: string
            nativeThreadId?: string
            nativeReceiptVersion?: 1
            runnerBilling?: AgentRunnerBillingAttribution
            profile?: {
                runnerId: string
                profileId: string
                instanceId: string
            }
        },
    ): Promise<ConversationAttemptGrant | Rejection> {
        const pk = conversationPartition(scope.organizationId, scope.conversationAssetId)

        for (let attempt = 0; attempt < ATTEMPTS; attempt++) {
            const now = this.ports.now()
            const meta = await this.repository.read<ConversationMeta>(pk, 'META')
            const intent = await this.read<ConversationStoredSessionIntent>(
                pk,
                conversationSessionKeys.intent(request.intentSeq),
            )

            if (
                !meta
                || !intent
                || intent.participantId !== participantId
                || intent.actorUserId !== scope.userId
                || !workKinds.has(intent.kind)
                || participantId === CONVERSATION_DEFAULT_PARTICIPANT_ID
            )
                return this.deliveryUnavailable()

            const session = conversationSessionState(meta)
            const access = await this.access(scope, meta)

            if (
                !access
                || intent.sessionGeneration !== session.sessionGeneration
                || !(await this.isActive(
                    pk,
                    participantId,
                    session.sessionGeneration,
                ))
            )
                return this.deliveryUnavailable()

            const workspace = await readWorkspaceAgentConfiguration(this.repository, meta)

            if (workspaceAgentStartDeferred(workspace))
                return this.busy()

            const taskId = conversationWorkId(intent)
            const attemptId = conversationAttemptId(intent.intentSeq)
            const existing = await this.read<ConversationTaskAttempt>(
                pk,
                conversationSessionKeys.attempt(taskId, attemptId),
            )
            const execution = await this.read<ConversationParticipantExecution>(
                pk,
                conversationSessionKeys.execution(participantId),
            )

            if (existing) {
                const pinned = existing.runnerBilling

                if (
                    pinned?.authMode !== request.runnerBilling?.authMode
                    || pinned?.billingPrincipalId !== request.runnerBilling?.billingPrincipalId
                )
                    return failure('CONVERSATION_ATTEMPT_BILLING_MISMATCH', 'This attempt uses a different authentication and billing identity.')

                if (
                    existing.ownerId === request.ownerId
                    && existing.state === 'running'
                    && execution?.activeAttemptId === attemptId
                    && execution.sessionGeneration === session.sessionGeneration
                    && execution.ownerId === request.ownerId
                    && isLive(execution, now)
                )
                    return this.grant(
                        existing,
                        execution,
                        intent,
                        true,
                    )

                if (
                    existing.state === 'running'
                    && execution?.activeAttemptId === attemptId
                    && execution.sessionGeneration === session.sessionGeneration
                    && !isLive(execution, now)
                )
                    await this.reconcile(scope, participantId)

                return failure('CONVERSATION_ATTEMPT_CLOSED', 'This delivery was already accepted and is no longer open.')
            }

            if (
                intent.state !== 'offered'
                || (intent.notBefore ?? 0) > now
            )
                return this.deliveryUnavailable()

            if (!(await this.outbox.isFirst(pk, intent)))
                return this.busy()

            const currentExecution = execution?.sessionGeneration === session.sessionGeneration ? execution : undefined

            if (
                isLive(currentExecution, now)
                || (currentExecution?.activeAttemptId && currentExecution.recoveryUntil !== undefined)
            )
                return failure('CONVERSATION_PARTICIPANT_BUSY', 'This participant is already working on another delivery.')

            if (request.profile) {
                const quota = await this.read<{ retryAt: number }>(
                    pk,
                    conversationQuotaProfileKey(session.sessionGeneration, request.profile),
                )

                if ((quota?.retryAt ?? 0) > now)
                    return providerQuotaPaused()
            }

            if (
                currentExecution?.activeAttemptId
                && currentExecution.heartbeatIntervalMs !== undefined
            )
                return failure('CONVERSATION_TERMINATION_PENDING', 'The previous attempt must stop before this participant can accept work.')

            const task = intent.taskId ? await this.read<ConversationTask>(
                pk,
                conversationSessionKeys.task(intent.taskId),
            ) : undefined

            if (
                intent.taskId
                && (task?.assigneeParticipantId !== participantId || task.state !== 'accepted' || intent.intentSeq < (task.eligibleFromIntentSeq ?? 0))
            )
                return failure('CONVERSATION_TASK_UNAVAILABLE', 'That task is finished or belongs to another participant.')

            const tierFences: TransactOperation[] = []

            if (
                task
                && (!task.minTierId || !task.maxTierId)
            )
                return failure(
                    'CONVERSATION_TASK_CLASSIFICATION_REQUIRED',
                    'This task needs independent model-tier classification before it can run.',
                )

            const key = `PARTICIPANT_BINDING#${session.sessionGeneration}#${participantId}`
            const observed = await this.read<BoundRunnerParticipant>(pk, key)
            const binding = observed
                && request.profile
                && observed.leaseExpiresAt > now
                && observed.instanceId === request.profile.instanceId
                && observed.runnerId === request.profile.runnerId
                && observed.profileId === request.profile.profileId
                && isDeepStrictEqual(observed.billing, request.runnerBilling)
                && runnerSignInAllows(
                    observed,
                    scope.userId,
                    access.account,
                )
                ? observed
                : undefined

            if (
                (observed || request.profile)
                && !binding
            )
                return this.deliveryUnavailable()

            const tierBand = intent.recoveryTierBand ?? (task?.minTierId
                && task.maxTierId
                ? {
                    minTierId: task.minTierId,
                    maxTierId: task.maxTierId,
                    complexityRange: task.complexityRange,
                    allowedComplexityRange: task.allowedComplexityRange,
                }
                : undefined)

            const routing = await ConversationModelRouting.load(meta, this.ports.modelProfile)
            const profileParticipant = binding
                && !binding.harness
                && routing.profile
                ? await this.read<ConversationParticipant>(
                    pk,
                    conversationSessionKeys.participant(participantId),
                )
                : undefined
            const modelClass = routing.binding(binding, profileParticipant?.harness)

            if (
                tierBand
                && !routing.accepts(modelClass, tierBand)
            )
                return failure('CONVERSATION_TASK_TIER_INELIGIBLE', 'The executing model must be within this work’s verified tier range.')

            if (binding)
                tierFences.push(...runnerAdmissionFences(
                    this.repository,
                    pk,
                    binding,
                    now,
                ))

            if (
                (intent.recoveryOrigin === 'provider-quota' || intent.recoveryOrigin === 'heartbeat-recovery')
                && intent.predecessorAttemptId
            ) {
                const previous = await this.read<ConversationTaskAttempt>(
                    pk,
                    conversationSessionKeys.attempt(taskId, intent.predecessorAttemptId),
                )

                if (
                    !binding
                    || !previous
                    || !recoveryGrantsAvailable(
                        binding,
                        previous,
                        scope.userId,
                        access.account,
                    )
                )
                    return this.deliveryUnavailable()
            }

            const turn = intent.turnId ? await this.read<ConversationTurn>(pk, `TURN#${intent.turnId}`) : undefined

            if (
                intent.kind === 'deliver-message'
                && (turn?.state !== 'queued' || turn.recipientParticipantId !== participantId)
            )
                return this.deliveryUnavailable()

            const abandoned = currentExecution?.activeAttemptId ? await this.abandon(
                pk,
                currentExecution,
                now,
            ) : undefined
            const ownershipEpoch = (execution?.ownershipEpoch ?? 0) + 1
            const nativeThreadId = currentExecution?.nativeThreadId ?? request.nativeThreadId
            const heartbeat = request.profile
                && this.ports.heartbeat
                ? await this.ports.heartbeat(
                    meta,
                    participantId,
                    request.profile,
                )
                : undefined
            const leaseExpiresAt = now + (heartbeat ? heartbeat.intervalMs * heartbeat.missedThreshold : AGENT_OWNER_LEASE_MS)
            const responseMetadata = await nativeResponseMetadata(
                { runnerProfile: request.profile },
                profileParticipant ?? await this.read<ConversationParticipant>(
                    pk,
                    conversationSessionKeys.participant(participantId),
                ),
                binding,
                this.ports.responseModel,
            )
            const accepted: ConversationTaskAttempt = {
                ...(responseMetadata && { responseMetadata }),
                taskId,
                attemptId,
                participantId,
                sessionGeneration: session.sessionGeneration,
                state: 'running',
                ...(task ? { taskInstruction: conversationTaskInstruction(task, intent) } : {}),
                intentSeq: intent.intentSeq,
                ...(intent.turnId ? { turnId: intent.turnId } : {}),
                ownershipEpoch,
                ownerId: request.ownerId,
                ...(nativeThreadId ? { nativeThreadId } : {}),
                ...(request.nativeReceiptVersion && { nativeReceiptVersion: request.nativeReceiptVersion }),
                ...(request.runnerBilling && { runnerBilling: request.runnerBilling }),
                ...(modelClass && {
                    modelClass,
                    modelComplexity: routing.range({
                        minTierId: modelClass,
                        maxTierId: modelClass,
                    }),
                }),
                ...(binding?.fileGrants?.length && { fileGrants: binding.fileGrants }),
                ...(request.profile && { runnerProfile: {
                    runnerId: request.profile.runnerId,
                    profileId: request.profile.profileId,
                } }),
                ...(intent.predecessorAttemptId && { predecessorAttemptId: intent.predecessorAttemptId }),
                ...(intent.recoveryOrigin && { recoveryOrigin: intent.recoveryOrigin }),
                createdAt: now,
                updatedAt: now,
            }
            const nextExecution: ConversationParticipantExecution = {
                participantId,
                sessionGeneration: session.sessionGeneration,
                ownershipEpoch,
                revision: (execution?.revision ?? 0) + 1,
                ownerId: request.ownerId,
                activeAttemptId: attemptId,
                activeTaskId: taskId,
                leaseExpiresAt,
                ...(heartbeat && {
                    heartbeatIntervalMs: heartbeat.intervalMs,
                    heartbeatMissedThreshold: heartbeat.missedThreshold,
                }),
                ...(nativeThreadId ? { nativeThreadId } : {}),
                updatedAt: now,
            }
            const changes: Changes = {
                ...(heartbeat && { expiry: {
                    purpose: 'attempt-expiry',
                    jobId: `expiry-${session.sessionGeneration}-${attemptId}`,
                    organizationId: scope.organizationId,
                    workspaceId: meta.workspaceId,
                    conversationAssetId: scope.conversationAssetId,
                    userId: scope.userId,
                    participantId,
                    sessionGeneration: session.sessionGeneration,
                    attemptId,
                    taskId,
                    runnerId: request.profile?.runnerId,
                    runnerInstanceId: request.profile?.instanceId,
                    turnId: intent.turnId ?? '',
                    dueAt: leaseExpiresAt,
                    account: scope.account,
                } }),
                operations: [
                    ...tierFences,
                    ...access.fences,
                    workspaceAgentAdmissionFence(
                        this.repository,
                        meta,
                        workspace,
                    ),
                    // Abandonment replaces the same row, so its write is folded in here.
                    this.repository.put(
                        pk,
                        conversationSessionKeys.execution(participantId),
                        nextExecution,
                        execution?.revision,
                    ),
                    this.repository.put(
                        pk,
                        conversationSessionKeys.attempt(taskId, attemptId),
                        accepted,
                    ),
                    this.outbox.transition(
                        pk,
                        intent,
                        {
                            state: 'delivered',
                            ...(access.account ? { account: access.account } : {}),
                        },
                        now,
                    ).operation,
                    ...this.outbox.dequeue(pk, intent),
                    ...(turn ? [this.repository.replace(
                        pk,
                        `TURN#${turn.turnId}`,
                        {
                            ...turn,
                            state: 'running',
                        } satisfies ConversationTurn,
                    )] : []),
                    ...(task
                        ? [this.repository.replace(
                            pk,
                            conversationSessionKeys.task(task.taskId),
                            {
                                ...task,
                                state: 'running',
                                currentAttemptId: attemptId,
                                updatedAt: now,
                            } satisfies ConversationTask,
                        )]
                        : []),
                    ...abandoned?.operations ?? [],
                ],
                events: [
                    ...abandoned?.events ?? [],
                    attemptEvent(accepted),
                ],
                intents: abandoned?.intents ?? [],
            }

            if (!(await this.commit(
                scope,
                meta,
                changes,
                now,
            )))
                continue

            return this.grant(
                accepted,
                nextExecution,
                intent,
                false,
            )
        }

        return this.busy()
    }

    // Confirms that a runner received a steer, interrupt or completion
    // notice. Repeating the confirmation is harmless.
    async acknowledge(
        scope: ConversationExecutionScope,
        participantId: string,
        intentSeq: number,
    ): Promise<{ duplicate: boolean } | Rejection> {
        const pk = conversationPartition(scope.organizationId, scope.conversationAssetId)
        const meta = await this.repository.read<ConversationMeta>(pk, 'META')
        const intent = await this.read<ConversationStoredSessionIntent>(
            pk,
            conversationSessionKeys.intent(intentSeq),
        )
        const access = meta ? await this.access(scope, meta) : undefined

        if (
            !meta
            || !access
            || !intent
            || intent.actorUserId !== scope.userId
            || intent.sessionGeneration !== conversationSessionState(meta).sessionGeneration
            || intent.participantId !== participantId
            || !signalKinds.has(intent.kind)
            || (intent.state !== 'offered' && intent.state !== 'delivered')
            || !(await this.isActive(
                pk,
                participantId,
                intent.sessionGeneration,
            ))
        )
            return this.deliveryUnavailable()

        if (intent.state === 'delivered')
            return { duplicate: true }

        const update = this.outbox.transition(
            pk,
            intent,
            {
                state: 'delivered',
                ...(access.account ? { account: access.account } : {}),
            },
            this.ports.now(),
        )

        try {
            await this.repository.commit([
                ...access.fences,
                this.metaRevisionCheck(pk, meta),
                update.operation,
            ])
        } catch (error) {
            if (!isTransactionConditionalCheckFailure(error))
                throw error

            const current = await this.read<ConversationSessionIntent>(
                pk,
                conversationSessionKeys.intent(intentSeq),
            )

            return current?.state === 'delivered' ? { duplicate: true } : this.busy()
        }

        return { duplicate: false }
    }

    async renew(
        scope: ConversationExecutionScope,
        identity: ConversationAttemptIdentity,
        nativeThreadId?: string,
        progress?: {
            nativeStart?: true
            nativeTurnId?: string
        },
    ): Promise<{
        leaseExpiresAt: number
        nativeStartGranted?: true
    } | Rejection> {
        const pk = conversationPartition(scope.organizationId, scope.conversationAssetId)
        const now = this.ports.now()
        const meta = await this.repository.read<ConversationMeta>(pk, 'META')
        const access = meta ? await this.access(scope, meta) : undefined
        const execution = await this.read<ConversationParticipantExecution>(
            pk,
            conversationSessionKeys.execution(identity.participantId),
        )

        if (
            !meta
            || !access
            || conversationSessionState(meta).sessionGeneration !== identity.sessionGeneration
            || !(await this.isActive(
                pk,
                identity.participantId,
                identity.sessionGeneration,
            ))
        )
            return this.ownerLost()

        if (!conversationAttemptOwned(
            execution,
            identity,
            now,
        ))
            return this.ownerLost()

        if (
            nativeThreadId
            && execution.nativeThreadId
            && execution.nativeThreadId !== nativeThreadId
        )
            return failure('CONVERSATION_NATIVE_THREAD_MISMATCH', 'This participant already owns another native thread.')

        const thread = execution.nativeThreadId ?? nativeThreadId
        const heartbeatDuration = execution.heartbeatIntervalMs !== undefined
            && execution.heartbeatMissedThreshold !== undefined
            ? execution.heartbeatIntervalMs * execution.heartbeatMissedThreshold
            : AGENT_OWNER_LEASE_MS
        const attempt = thread
            && execution.activeTaskId
            ? await this.read<ConversationTaskAttempt>(
                pk,
                conversationSessionKeys.attempt(execution.activeTaskId, identity.attemptId),
            )
            : undefined

        const workspace = progress?.nativeStart ? await readWorkspaceAgentConfiguration(this.repository, meta) : undefined

        if (workspaceAgentStartDeferred(workspace))
            return this.busy()

        const advancesNative = Boolean(progress?.nativeStart || progress?.nativeTurnId)
        const leaseExpiresAt = advancesNative
            && execution.heartbeatIntervalMs !== undefined
            ? execution.leaseExpiresAt!
            : now + heartbeatDuration

        if (
            advancesNative
            && (attempt?.nativeReceiptVersion !== 1 || !attempt.nativeThreadId || (progress?.nativeTurnId && attempt.nativeStartGrantedAt === undefined) || (progress?.nativeTurnId && attempt.nativeTurnId && attempt.nativeTurnId !== progress.nativeTurnId))
        )
            return failure('CONVERSATION_NATIVE_RECEIPT_MISMATCH', 'This native turn does not match the original attempt.')

        const quotaKey = progress?.nativeStart
            && attempt?.runnerProfile
            ? conversationQuotaProfileKey(identity.sessionGeneration, attempt.runnerProfile)
            : undefined

        if (quotaKey) {
            const quota = await this.read<{ retryAt: number }>(pk, quotaKey)

            if ((quota?.retryAt ?? 0) > now)
                return providerQuotaPaused()
        }

        const updateAttempt = attempt
            && (
            (thread && !attempt.nativeThreadId)
            || (progress?.nativeStart && attempt.nativeStartGrantedAt === undefined)
            || (progress?.nativeTurnId && !attempt.nativeTurnId)
        )

        try {
            await this.repository.commit([...access.fences, this.metaRevisionCheck(pk, meta), ...(progress?.nativeStart ? [
                workspaceAgentAdmissionFence(
                    this.repository,
                    meta,
                    workspace,
                ),
            ] : []), ...(quotaKey
                ? [runnerQuotaAdmissionFence(
                    this.repository,
                    pk,
                    quotaKey,
                    now,
                )]
                : []), owned(
                    this.repository.replace(
                        pk,
                        conversationSessionKeys.execution(identity.participantId),
                        {
                            ...execution,
                            revision: execution.revision + 1,
                            leaseExpiresAt: Math.max(leaseExpiresAt, execution.leaseExpiresAt ?? 0),
                            ...(thread ? { nativeThreadId: thread } : {}),
                            updatedAt: now,
                        } satisfies ConversationParticipantExecution,
                    ),
                    identity,
                    now,
                    execution.revision,
                ), ...(updateAttempt
                    && attempt
                    ? [this.repository.replace(
                        pk,
                        conversationSessionKeys.attempt(attempt.taskId, attempt.attemptId),
                        {
                            ...attempt,
                            ...(thread ? { nativeThreadId: thread } : {}),
                            ...(progress?.nativeStart && { nativeStartGrantedAt: attempt.nativeStartGrantedAt ?? now }),
                            ...(progress?.nativeTurnId && { nativeTurnId: progress.nativeTurnId }),
                            updatedAt: now,
                        } satisfies ConversationTaskAttempt,
                    )]
                    : [])])
        } catch (error) {
            if (!isTransactionConditionalCheckFailure(error))
                throw error

            const current = await this.read<ConversationParticipantExecution>(
                pk,
                conversationSessionKeys.execution(identity.participantId),
            )

            return conversationAttemptOwned(
                current,
                identity,
                this.ports.now(),
            ) ? this.busy() : this.ownerLost()
        }

        return {
            leaseExpiresAt: Math.max(leaseExpiresAt, execution.leaseExpiresAt ?? 0),
            ...(progress?.nativeStart && { nativeStartGranted: true as const }),
        }
    }

    async observeNativeAgents(
        scope: ConversationExecutionScope,
        identity: ConversationAttemptIdentity & { taskId: string },
        reporter: ConversationParticipantBinding,
        input: Extract<ConversationParticipantExecutionRequest, { kind: 'native-agent-observations' }>,
    ): Promise<{ duplicate: boolean } | Rejection> {
        const pk = conversationPartition(scope.organizationId, scope.conversationAssetId)
        const bindingKey = `PARTICIPANT_BINDING#${identity.sessionGeneration}#${identity.participantId}`

        for (let retry = 0; retry < ATTEMPTS; retry++) {
            const now = this.ports.now()
            const [meta, attempt, execution, binding] = await Promise.all([
                this.repository.read<ConversationMeta>(pk, 'META'),
                this.read<ConversationTaskAttempt>(
                    pk,
                    conversationSessionKeys.attempt(identity.taskId, identity.attemptId),
                ),
                this.read<ConversationParticipantExecution>(
                    pk,
                    conversationSessionKeys.execution(identity.participantId),
                ),
                this.read<BoundRunnerParticipant>(pk, bindingKey),
            ])

            if (
                !meta
                || !isConversationGenerationOpen(meta, identity.sessionGeneration)
                || meta.sessionClearRequestedAt !== undefined
                || attempt?.participantId !== identity.participantId
                || attempt.sessionGeneration !== identity.sessionGeneration
                || attempt.ownershipEpoch !== identity.ownershipEpoch
                || attempt.ownerId !== identity.ownerId
                || attempt.intentSeq !== input.intentSeq
                || attempt.nativeReceiptVersion !== 1
                || attempt.nativeStartGrantedAt === undefined
                || attempt.nativeTurnId !== input.nativeTurnId
                || !attempt.nativeThreadId
            )
                return this.ownerLost()

            const afterCompletion = attempt.terminationRequestedAt === undefined
                && attempt.terminationConfirmedAt === undefined
                && attempt.lateResultHash === undefined
                && attempt.providerQuotaRetryAt === undefined
                && attempt.provisionalSummary === undefined
                && (attempt.state === 'completed' || (attempt.state === 'failed' && attempt.nativeObservationSealedAt !== undefined))
            const live = attempt.state === 'running' && conversationAttemptOwned(
                execution,
                identity,
                now,
            )
            const sameRuntime = execution?.sessionGeneration === identity.sessionGeneration
                && execution.nativeThreadId === attempt.nativeThreadId
                && execution.recoveryUntil === undefined

            if (
                !live
                && !(afterCompletion && sameRuntime)
            )
                return this.ownerLost()

            if (
                !binding?.harness
                || binding.harness === 'lixpi'
                || binding.runnerId !== reporter.runnerId
                || binding.instanceId !== reporter.instanceId
                || binding.organizationId !== scope.organizationId
                || binding.workspaceId !== meta.workspaceId
                || binding.conversationAssetId !== scope.conversationAssetId
                || binding.participantId !== identity.participantId
                || binding.sessionGeneration !== identity.sessionGeneration
                || binding.leaseExpiresAt <= now
                || binding.nativeDelegation?.effectiveMode !== 'native-allowed'
                || binding.nativeDelegation.observation !== 'supported'
            )
                return this.deliveryUnavailable()

            const [access, active, open] = await Promise.all([
                this.access(scope, meta),
                this.isActive(
                    pk,
                    identity.participantId,
                    identity.sessionGeneration,
                ),
                isConversationParticipantTreeOpen(
                    this.repository,
                    pk,
                    meta,
                    identity.participantId,
                ),
            ])

            if (
                !access
                || !active
                || !open
                || !runnerSignInAllows(
                    binding,
                    scope.userId,
                    access.account,
                )
            )
                return this.ownerLost()

            const write = await this.nativeAgents.prepare(
                pk,
                meta,
                {
                    parentParticipantId: identity.participantId,
                    parentAttemptId: identity.attemptId,
                    nativeThreadId: attempt.nativeThreadId,
                    sessionGeneration: identity.sessionGeneration,
                    intentSeq: input.intentSeq,
                    harness: binding.harness,
                    afterCompletion,
                },
                input.observations,
                now,
            )

            if (isConversationExecutionRejection(write))
                return write

            if (!write.operations.length)
                return { duplicate: true }

            const fenceAt = this.ports.now()

            if (await this.commit(
                scope,
                meta,
                {
                    operations: [...access.fences, ...(afterCompletion ? this.finishedNativeObservationFences(
                        pk,
                        identity,
                        attempt,
                    ) : [conversationAttemptFence(
                        this.repository,
                        pk,
                        identity,
                        fenceAt,
                    )]), runnerBindingAdmissionFence(
                        this.repository,
                        pk,
                        binding,
                        fenceAt,
                    ), ...write.operations],
                    events: write.summaries.map(
                        payload => ({
                            type: 'native.child.changed',
                            payload,
                        }),
                    ),
                    intents: [],
                },
                fenceAt,
            ))
                return { duplicate: false }
        }

        return this.busy()
    }

    private finishedNativeObservationFences(
        pk: string,
        identity: ConversationAttemptIdentity & { taskId: string },
        attempt: ConversationTaskAttempt,
    ): TransactOperation[] {
        return [
            {
                type: 'check',
                tableName: this.repository.tableName,
                key: {
                    pk,
                    sk: conversationSessionKeys.attempt(identity.taskId, identity.attemptId),
                },
                conditionExpression: `#generation = :generation AND #participant = :participant AND #owner = :owner`
                    + ` AND #epoch = :epoch AND #state = :state AND #thread = :thread AND #turn = :turn AND #intent = :intent`
                    + ` AND attribute_not_exists(#stopping) AND attribute_not_exists(#stopped) AND attribute_not_exists(#reconciled)`
                    + ` AND attribute_not_exists(#quota) AND attribute_not_exists(#corrected)${
                     attempt.state === 'failed' ? ' AND #seal = :sealedAt' : ''}`,
                expressionAttributeNames: {
                    '#generation': 'sessionGeneration',
                    '#participant': 'participantId',
                    '#owner': 'ownerId',
                    '#epoch': 'ownershipEpoch',
                    '#state': 'state',
                    '#thread': 'nativeThreadId',
                    '#turn': 'nativeTurnId',
                    '#intent': 'intentSeq',
                    '#stopping': 'terminationRequestedAt',
                    '#stopped': 'terminationConfirmedAt',
                    '#reconciled': 'lateResultHash',
                    '#quota': 'providerQuotaRetryAt',
                    '#corrected': 'provisionalSummary',
                    ...(attempt.state === 'failed' && { '#seal': 'nativeObservationSealedAt' }),
                },
                expressionAttributeValues: {
                    ':generation': identity.sessionGeneration,
                    ':participant': identity.participantId,
                    ':owner': identity.ownerId,
                    ':epoch': identity.ownershipEpoch,
                    ':state': attempt.state,
                    ':thread': attempt.nativeThreadId,
                    ':turn': attempt.nativeTurnId,
                    ':intent': attempt.intentSeq,
                    ...(attempt.state === 'failed' && { ':sealedAt': attempt.nativeObservationSealedAt }),
                },
            },
            {
                type: 'check',
                tableName: this.repository.tableName,
                key: {
                    pk,
                    sk: conversationSessionKeys.execution(identity.participantId),
                },
                conditionExpression: '#generation = :generation AND #thread = :thread AND attribute_not_exists(#recovery)',
                expressionAttributeNames: {
                    '#generation': 'sessionGeneration',
                    '#thread': 'nativeThreadId',
                    '#recovery': 'recoveryUntil',
                },
                expressionAttributeValues: {
                    ':generation': identity.sessionGeneration,
                    ':thread': attempt.nativeThreadId,
                },
            },
        ]
    }

    async appendNativeText(
        scope: ConversationExecutionScope,
        identity: ConversationAttemptIdentity & { taskId: string },
        input: {
            nativeTurnId: string
            byteOffset: number
            delta: string
        },
    ): Promise<{ duplicate: boolean } | Rejection> {
        const pk = conversationPartition(scope.organizationId, scope.conversationAssetId)
        const delta = Buffer.from(input.delta)
        const end = input.byteOffset + delta.byteLength

        if (end > CONVERSATION_NATIVE_REPLY_MAX_BYTES)
            return failure('CONVERSATION_NATIVE_TEXT_TOO_LARGE', 'The text exceeds the native reply limit.')

        for (let retry = 0; retry < ATTEMPTS; retry++) {
            const now = this.ports.now()
            const [meta, attempt, execution] = await Promise.all([
                this.repository.read<ConversationMeta>(pk, 'META'),
                this.read<ConversationTaskAttempt>(
                    pk,
                    conversationSessionKeys.attempt(identity.taskId, identity.attemptId),
                ),
                this.read<ConversationParticipantExecution>(
                    pk,
                    conversationSessionKeys.execution(identity.participantId),
                ),
            ])

            if (
                !meta
                || !isConversationGenerationOpen(meta, identity.sessionGeneration)
                || attempt?.state !== 'running'
                || !attempt.turnId
                || attempt.nativeStartGrantedAt === undefined
                || attempt.nativeTurnId !== input.nativeTurnId
                || !conversationAttemptOwned(
                    execution,
                    identity,
                    now,
                )
            )
                return this.ownerLost()

            const [turn, access, active] = await Promise.all([
                this.read<ConversationTurn>(pk, `TURN#${attempt.turnId}`),
                this.access(scope, meta),
                this.isActive(
                    pk,
                    identity.participantId,
                    identity.sessionGeneration,
                ),
            ])

            if (
                !access
                || !active
                || turn?.state !== 'running'
                || turn.recipientParticipantId !== identity.participantId
                || turn.userId !== scope.userId
            )
                return this.ownerLost()

            const key = nativeResponseKey(turn)
            const previous = await this.read<ConversationMessage>(pk, key)
            const partial = previous?.nativeResponseAttemptId === identity.attemptId ? previous : undefined
            const prefix = Buffer.from(partial?.text ?? '')

            if (
                previous
                && !partial
            )
                return failure('CONVERSATION_NATIVE_TEXT_CLOSED', 'This reply already belongs to another attempt.')

            if (input.byteOffset !== prefix.byteLength) {
                if (
                    end <= prefix.byteLength
                    && prefix.subarray(input.byteOffset, end).equals(delta)
                )
                    return { duplicate: true }

                return failure('CONVERSATION_NATIVE_TEXT_OUT_OF_ORDER', 'The text does not follow the accepted reply.')
            }

            const message = partial ?? (await this.response(
                pk,
                turn,
                attempt,
                '',
                now,
            ))
            const projection = this.nativeTextProjection(
                scope,
                meta,
                turn.turnId,
                attempt,
                now,
            )

            if (await this.commit(
                scope,
                meta,
                {
                    projection,
                    operations: [
                        ...access.fences,
                        conversationAttemptFence(
                            this.repository,
                            pk,
                            identity,
                            now,
                        ),
                        this.repository.replace(
                            pk,
                            key,
                            {
                                ...message,
                                text: message.text + input.delta,
                                complete: false,
                                nativeResponseAttemptId: identity.attemptId,
                            },
                        ),
                    ],
                    events: [],
                    intents: [],
                },
                now,
            ))
                return { duplicate: false }
        }

        return this.busy()
    }

    // Ends a message attempt, or a task attempt that failed. A completed task
    // reports through the complete command so its summary is recorded.
    // Finishing again with the same outcome reports a duplicate.
    async finish(
        scope: ConversationExecutionScope,
        identity: ConversationAttemptIdentity & { taskId: string },
        outcome: 'completed' | 'failed',
        assistantText?: string,
        providerQuota?: ConversationNativeQuotaExhaustion,
    ): Promise<{ duplicate: boolean } | Rejection> {
        const pk = conversationPartition(scope.organizationId, scope.conversationAssetId)
        const responseHash = assistantText === undefined ? undefined : createHash('sha256').update(assistantText).digest('hex')

        for (let attempt = 0; attempt < ATTEMPTS; attempt++) {
            const now = this.ports.now()
            const meta = await this.repository.read<ConversationMeta>(pk, 'META')
            const current = await this.read<ConversationTaskAttempt>(
                pk,
                conversationSessionKeys.attempt(identity.taskId, identity.attemptId),
            )

            if (
                !meta
                || !current
                || current.participantId !== identity.participantId
                || current.sessionGeneration !== identity.sessionGeneration
                || current.ownershipEpoch !== identity.ownershipEpoch
                || current.ownerId !== identity.ownerId
                || conversationSessionState(meta).sessionGeneration !== identity.sessionGeneration
            )
                return this.deliveryUnavailable()

            const access = await this.access(scope, meta)

            if (
                !access
                || !(await this.isActive(
                    pk,
                    identity.participantId,
                    identity.sessionGeneration,
                ))
            )
                return this.ownerLost()

            if (current.state === outcome)
                return current.responseHash === responseHash
                    && (current.providerQuotaRetryAt !== undefined) === (providerQuota !== undefined)
                    && current.providerQuotaResetsAt === providerQuota?.resetsAt
                    && (!providerQuota || providerQuota.nativeTurnId === current.nativeTurnId)
                    ? { duplicate: true }
                    : failure('CONVERSATION_IDEMPOTENCY_CONFLICT', 'This attempt already recorded a different response.')

            if (current.state !== 'running')
                return failure('CONVERSATION_ATTEMPT_CLOSED', 'This attempt already ended with another outcome.')

            const isMessage = current.turnId !== undefined

            if (
                assistantText !== undefined
                && !isMessage
            )
                return failure('CONVERSATION_REPORT_REQUIRED', 'Use a report to deliver a delegated task result.')

            if (
                !isMessage
                && outcome === 'completed'
            )
                return failure('CONVERSATION_REPORT_REQUIRED', 'Report a completed task with its summary.')

            const execution = await this.read<ConversationParticipantExecution>(
                pk,
                conversationSessionKeys.execution(identity.participantId),
            )

            if (!conversationAttemptOwned(
                execution,
                identity,
                now,
            ))
                return this.ownerLost()

            const task = isMessage ? undefined : await this.read<ConversationTask>(
                pk,
                conversationSessionKeys.task(identity.taskId),
            )
            const turn = current.turnId ? await this.read<ConversationTurn>(pk, `TURN#${current.turnId}`) : undefined
            const quotaWorkOpen = isMessage
                ? turn?.state === 'running' && turn.recipientParticipantId === current.participantId
                : task?.state === 'running' && task.currentAttemptId === current.attemptId

            if (
                providerQuota
                && (outcome !== 'failed' || !quotaWorkOpen || assistantText !== undefined || current.nativeStartGrantedAt === undefined || current.nativeTurnId !== providerQuota.nativeTurnId)
            )
                return failure('CONVERSATION_NATIVE_QUOTA_UNCONFIRMED', 'The quota signal did not match the confirmed native turn.')

            // The terminal receipt confirms the exhausted native turn stopped.
            // Keep the affected runner profile out of replacement selection
            // during its cooldown while other eligible profiles can run now.
            const deferrals = task?.providerQuotaDeferrals ?? 0
            const quotaRetryAt = providerQuota
                ? Math.max(providerQuota.resetsAt ?? 0, now + Math.min(60_000 * 2 ** Math.min(deferrals, 4), 15 * 60_000))
                : undefined
            const quotaProfileKey = quotaRetryAt !== undefined
                && current.runnerProfile
                ? conversationQuotaProfileKey(current.sessionGeneration, current.runnerProfile)
                : undefined
            const previousQuota = quotaProfileKey ? await this.read<{ retryAt: number }>(pk, quotaProfileKey) : undefined
            const cleanNativeFinish = !providerQuota
                && quotaWorkOpen
                && current.nativeReceiptVersion === 1
                && current.nativeStartGrantedAt !== undefined
                && current.nativeTurnId
                && current.terminationRequestedAt === undefined
            const ended: ConversationTaskAttempt = {
                ...current,
                state: outcome,
                ...(responseHash ? { responseHash } : {}),
                ...(cleanNativeFinish && { nativeObservationSealedAt: now }),
                ...(quotaRetryAt !== undefined && {
                    nativeTurnEndedAt: now,
                    providerQuotaRetryAt: quotaRetryAt,
                    ...(providerQuota?.resetsAt !== undefined && { providerQuotaResetsAt: providerQuota.resetsAt }),
                }),
                updatedAt: now,
            }
            const correction = isCorrectedAttempt(task, ended.attemptId) ? task : undefined
            const resumed = correction
                && quotaRetryAt === undefined
                ? correctedTaskDelivery(correction, ended.attemptId)
                : undefined
            const quotaRecovery: ConversationDispatch | undefined = quotaRetryAt !== undefined
                ? {
                    purpose: 'attempt-expiry',
                    jobId: conversationQuotaRecoveryJobId(current.sessionGeneration, current.attemptId),
                    organizationId: scope.organizationId,
                    workspaceId: meta.workspaceId,
                    conversationAssetId: scope.conversationAssetId,
                    userId: scope.userId,
                    participantId: current.participantId,
                    sessionGeneration: current.sessionGeneration,
                    attemptId: current.attemptId,
                    taskId: current.taskId,
                    turnId: current.turnId ?? '',
                    dueAt: now,
                    ...(scope.account ? { account: scope.account } : {}),
                }
                : undefined
            const response = assistantText !== undefined
                && turn
                ? await this.response(
                    pk,
                    turn,
                    current,
                    assistantText,
                    now,
                )
                : undefined
            const projection: ConversationDispatch | undefined = response
                && turn
                ? {
                    jobId: `projection-${turn.turnId}-${current.attemptId}`,
                    purpose: 'projection',
                    organizationId: scope.organizationId,
                    workspaceId: meta.workspaceId,
                    conversationAssetId: scope.conversationAssetId,
                    userId: scope.userId,
                    turnId: turn.turnId,
                    dueAt: now,
                    ...(scope.account ? { account: scope.account } : {}),
                }
                : undefined

            if (
                isMessage
                && !turn
            )
                return this.deliveryUnavailable()

            const processingFailure = outcome === 'failed'
                && turn
                && !quotaRecovery
                ? await new ConversationDeliveryFailures(this.repository).prepareProcessingFailure(
                    pk,
                    meta,
                    turn,
                    'CONVERSATION_NATIVE_TURN_FAILED',
                    now,
                    {
                        intentSeq: current.intentSeq,
                        attemptId: current.attemptId,
                    },
                )
                : undefined
            const changes: Changes = {
                ...(processingFailure ? { processingFailure } : {}),
                ...(projection ? { projection } : {}),
                ...(quotaRecovery ? { expiry: quotaRecovery } : {}),
                operations: [
                    ...access.fences,
                    ...(quotaProfileKey
                        && quotaRetryAt !== undefined
                        ? [this.repository.replace(
                            pk,
                            quotaProfileKey,
                            { retryAt: Math.max(quotaRetryAt, previousQuota?.retryAt ?? 0) },
                        )]
                        : []),
                    ...(response ? [await this.completeResponse(
                        pk,
                        current,
                        response,
                    )] : []),
                    conversationExecutionRelease(
                        this.repository,
                        pk,
                        execution,
                        identity,
                        now,
                    ),
                    this.repository.replace(
                        pk,
                        conversationSessionKeys.attempt(ended.taskId, ended.attemptId),
                        ended,
                    ),
                    ...(turn
                        ? [this.repository.replace(
                            pk,
                            `TURN#${turn.turnId}`,
                            {
                                ...turn,
                                state: outcome,
                            } satisfies ConversationTurn,
                        )]
                        : []),
                    ...(task
                        ? [this.repository.replace(
                            pk,
                            conversationSessionKeys.task(task.taskId),
                            {
                                ...(correction ? resumeCorrectedTask(correction, now) : task),
                                state: resumed ? 'accepted' : 'failed',
                                ...(quotaRetryAt !== undefined && { providerQuotaDeferrals: deferrals + 1 }),
                                updatedAt: now,
                            } satisfies ConversationTask,
                        )]
                        : []),
                ],
                events: [attemptEvent(ended), ...(correction
                    && resumed
                    ? [correctionEvent(correction, 'continuation-queued')]
                    : []), ...(response ? [{
                        type: 'message.completed' as const,
                        payload: response,
                    }] : [])],
                // Quota-stopped work continues through its recovery job, so the
                // delegator is told only when the work has really ended.
                intents: resumed
                    ? [{
                        ...resumed,
                        ...(quotaRetryAt !== undefined && { notBefore: quotaRetryAt }),
                    }]
                    : task
                        && !quotaRecovery
                        ? [{
                            kind: 'notify-delegator',
                            participantId: task.delegatorParticipantId,
                            taskId: task.taskId,
                            attemptId: ended.attemptId,
                            commandId: task.commandId,
                        }]
                        : [],
            }

            if (await this.commit(
                scope,
                meta,
                changes,
                now,
            )) {
                if (
                    turn
                    && response
                )
                    logAgentTurnTiming(
                        'native-reply-settled',
                        { turnId: turn.turnId },
                        this.ports.now() - turn.createdAt,
                    )

                return { duplicate: false }
            }
        }

        return this.busy()
    }

    // Records evidence about an abandoned attempt without touching the
    // participant's current execution or any separate tool-effect receipt.
    async reconcileNativeResult(
        scope: ConversationExecutionScope,
        identity: ConversationAttemptIdentity & { taskId: string },
        evidence: ConversationNativeResultEvidence,
        binding: ConversationParticipantBinding & { billing?: AgentRunnerBillingAttribution },
    ): Promise<{ duplicate: boolean } | Rejection> {
        const { billing } = binding
        const pk = conversationPartition(scope.organizationId, scope.conversationAssetId)
        const key = conversationSessionKeys.attempt(identity.taskId, identity.attemptId)
        const hash = createHash('sha256').update(
            JSON.stringify(
                evidence.kind === 'completed'
                    ? [evidence.kind, evidence.nativeThreadId, evidence.nativeTurnId, evidence.text ?? null]
                    : [evidence.kind],
            ),
        ).digest('hex')

        for (let retry = 0; retry < ATTEMPTS; retry++) {
            const now = this.ports.now()
            const meta = await this.repository.read<ConversationMeta>(pk, 'META')
            const attempt = await this.read<ConversationTaskAttempt>(pk, key)

            if (
                !meta
                || !attempt
                || !isConversationGenerationOpen(meta, identity.sessionGeneration)
                || attempt.sessionGeneration !== identity.sessionGeneration
                || attempt.participantId !== identity.participantId
                || attempt.ownerId !== identity.ownerId
                || attempt.ownershipEpoch !== identity.ownershipEpoch
                || !isCustomerRunnerBillingAttribution(billing)
                || attempt.runnerBilling?.billingPrincipalId !== billing.billingPrincipalId
                || attempt.runnerBilling.authMode !== billing.authMode
            )
                return this.deliveryUnavailable()

            const access = await this.access(scope, meta)

            if (
                !access
                || !(await this.isActive(
                    pk,
                    identity.participantId,
                    identity.sessionGeneration,
                ))
            )
                return this.deliveryUnavailable()

            if (attempt.lateResultHash)
                return attempt.lateResultHash === hash
                    ? { duplicate: true }
                    : failure('CONVERSATION_IDEMPOTENCY_CONFLICT', 'The attempt already has a different reconciliation receipt.')

            if (attempt.state !== 'outcome-unknown')
                return failure('CONVERSATION_LATE_RESULT_UNAVAILABLE', 'There is no abandoned outcome to reconcile for this attempt.')

            if (
                attempt.nativeReceiptVersion !== 1
                || (evidence.kind === 'not-started' ? attempt.nativeStartGrantedAt !== undefined || attempt.nativeTurnId !== undefined : attempt.nativeStartGrantedAt === undefined || attempt.nativeThreadId !== evidence.nativeThreadId || attempt.nativeTurnId !== evidence.nativeTurnId)
            )
                return failure('CONVERSATION_LATE_RESULT_UNPROVEN', 'The supplied receipt does not prove the original native outcome.')

            const text = evidence.kind === 'completed' ? evidence.text : undefined
            const ended: ConversationTaskAttempt = {
                ...attempt,
                state: evidence.kind === 'completed' ? 'completed' : 'failed',
                lateResultHash: hash,
                updatedAt: now,
            }
            const bindingFence: TransactOperation = {
                type: 'check',
                tableName: this.repository.tableName,
                key: {
                    pk,
                    sk: `PARTICIPANT_BINDING#${identity.sessionGeneration}#${identity.participantId}`,
                },
                conditionExpression: '#runner = :runner AND #instance = :instance AND #expires > :now AND #billing.#mode = :mode AND #billing.#principal = :principal',
                expressionAttributeNames: {
                    '#runner': 'runnerId',
                    '#instance': 'instanceId',
                    '#expires': 'leaseExpiresAt',
                    '#billing': 'billing',
                    '#mode': 'authMode',
                    '#principal': 'billingPrincipalId',
                },
                expressionAttributeValues: {
                    ':runner': binding.runnerId,
                    ':instance': binding.instanceId,
                    ':now': now,
                    ':mode': billing.authMode,
                    ':principal': billing.billingPrincipalId,
                },
            }
            const changes: Changes = {
                operations: [...access.fences, bindingFence, this.repository.replace(
                    pk,
                    key,
                    ended,
                )],
                events: [attemptEvent(ended)],
                intents: [],
            }

            if (attempt.turnId) {
                const turnKey = `TURN#${attempt.turnId}`
                const turn = await this.read<ConversationTurn>(pk, turnKey)

                if (
                    !turn
                    || turn.state !== 'failed'
                    || turn.recipientParticipantId !== identity.participantId
                    || turn.userId !== scope.userId
                )
                    return this.deliveryUnavailable()

                changes.operations.push(
                    this.repository.replace(
                        pk,
                        turnKey,
                        {
                            ...turn,
                            state: ended.state,
                        },
                    ),
                )

                if (text) {
                    const response = await this.response(
                        pk,
                        turn,
                        ended,
                        text,
                        now,
                    )
                    changes.operations.push(await this.completeResponse(
                        pk,
                        ended,
                        response,
                    ))
                    changes.events.push({
                        type: 'message.completed',
                        payload: response,
                    })
                    changes.projection = {
                        jobId: `projection-${turn.turnId}-${ended.attemptId}`,
                        purpose: 'projection',
                        organizationId: scope.organizationId,
                        workspaceId: meta.workspaceId,
                        conversationAssetId: scope.conversationAssetId,
                        userId: scope.userId,
                        turnId: turn.turnId,
                        dueAt: now,
                        ...(scope.account ? { account: scope.account } : {}),
                    }
                }
            } else {
                const taskKey = conversationSessionKeys.task(identity.taskId)
                const task = await this.read<ConversationTask>(pk, taskKey)

                if (
                    !task
                    || task.state !== 'outcome-unknown'
                    || task.currentAttemptId !== identity.attemptId
                    || task.assigneeParticipantId !== identity.participantId
                    || task.sessionGeneration !== identity.sessionGeneration
                )
                    return this.deliveryUnavailable()

                const reportSeq = ended.state === 'completed' ? conversationSessionState(meta).sessionReportSeq + 1 : undefined
                changes.operations.push(
                    this.repository.replace(
                        pk,
                        taskKey,
                        {
                            ...task,
                            state: ended.state,
                            ...(reportSeq === undefined ? {} : { reportSeq }),
                            updatedAt: now,
                        },
                    ),
                )

                if (reportSeq !== undefined) {
                    const report = {
                        reportSeq,
                        taskId: task.taskId,
                        attemptId: ended.attemptId,
                        reporterParticipantId: identity.participantId,
                        delegatorParticipantId: task.delegatorParticipantId,
                        summary: text ?? 'The native turn completed without a text result.',
                        commandId: task.commandId,
                        createdAt: now,
                    } satisfies ConversationTaskReport
                    changes.report = report
                    changes.events.push({
                        type: 'session.report.completed',
                        payload: {
                            reportSeq,
                            taskId: report.taskId,
                            attemptId: report.attemptId,
                            reporterParticipantId: report.reporterParticipantId,
                            delegatorParticipantId: report.delegatorParticipantId,
                        },
                    })
                    changes.intents.push({
                        kind: 'notify-delegator',
                        participantId: report.delegatorParticipantId,
                        taskId: report.taskId,
                        attemptId: report.attemptId,
                        reportSeq,
                        commandId: report.commandId,
                    })
                }
            }

            if (await this.commit(
                scope,
                meta,
                changes,
                now,
            ))
                return { duplicate: false }
        }

        return this.busy()
    }

    async protectWorkspaceRestart(
        scope: ConversationExecutionScope,
        binding: BoundRunnerParticipant,
        control: {
            changeId: string
            epoch: number
            consent: number
            attemptIds: string[]
        },
    ): Promise<boolean> {
        const pk = conversationPartition(scope.organizationId, scope.conversationAssetId)
        const generation = binding.sessionGeneration
        const meta = await this.repository.read<ConversationMeta>(pk, 'META')

        if (
            !meta
            || meta.ownerUserId !== scope.userId
            || binding.userId !== scope.userId
            || binding.workspaceId !== meta.workspaceId
            || !binding.nativeResumeHandle
            || !isConversationGenerationOpen(meta, generation)
        )
            return false

        const access = await this.access(scope, meta)

        if (!access)
            return false

        const executionKey = conversationSessionKeys.execution(binding.participantId)
        const execution = await this.read<ConversationParticipantExecution>(pk, executionKey)
        const ops: TransactOperation[] = [
            ...access.fences,
            this.repository.revisionFence(pk, meta.revision),
            workspaceAgentInterruptFence(
                this.repository,
                meta,
                {
                    ...control,
                    userId: scope.userId,
                },
            ),
        ]

        if (
            execution?.sessionGeneration === generation
            && execution.activeAttemptId
            && execution.activeTaskId
        ) {
            if (!control.attemptIds.includes(execution.activeAttemptId))
                return false

            ops.push({
                type: 'check',
                tableName: this.repository.tableName,
                key: {
                    pk,
                    sk: conversationSessionKeys.attempt(execution.activeTaskId, execution.activeAttemptId),
                },
                conditionExpression: '#state = :running',
                expressionAttributeNames: { '#state': 'state' },
                expressionAttributeValues: { ':running': 'running' },
            })
        }

        const issuedKey = workspaceNativeRestartIssuedKey(generation, binding.participantId)
        const issued = await this.repository.read<WorkspaceNativeRestartIssued>(pk, issuedKey)
        const attemptIds = [...new Set([
            ...control.attemptIds,
            ...(issued?.restartEpoch === control.epoch ? issued.attemptIds : []),
        ])]

        if (attemptIds.length > 40)
            return false

        ops.push(
            this.repository.put(
                pk,
                issuedKey,
                {
                    revision: (issued?.revision ?? 0) + 1,
                    instanceId: binding.instanceId,
                    runnerId: binding.runnerId,
                    nativeResumeHandle: binding.nativeResumeHandle,
                    restartEpoch: control.epoch,
                    attemptIds,
                } satisfies WorkspaceNativeRestartIssued,
                issued?.revision,
            ),
        )

        for (const attemptId of attemptIds)
            ops.push(
                this.repository.replace(
                    pk,
                    workspaceNativeRestartClaimKey(
                        generation,
                        binding.participantId,
                        attemptId,
                    ),
                    {
                        instanceId: binding.instanceId,
                        restartEpoch: control.epoch,
                        changeId: control.changeId,
                    },
                ),
            )

        try {
            await this.repository.commit(ops)
        } catch (error) {
            if (isTransactionConditionalCheckFailure(error))
                return false

            throw error
        }

        return true
    }

    // The caller verifies the authenticated runner's exact restart receipt
    // before retiring any of the acknowledged attempts.
    async confirmWorkspaceRestart(
        scope: ConversationExecutionScope,
        binding: BoundRunnerParticipant,
        control: {
            changeId: string
            epoch: number
            attemptIds: string[]
        },
    ): Promise<boolean> {
        const pk = conversationPartition(scope.organizationId, scope.conversationAssetId)
        const generation = binding.sessionGeneration
        const meta = await this.repository.read<ConversationMeta>(pk, 'META')
        const resume = binding.nativeResumeHandle

        if (
            !meta
            || !resume
            || meta.ownerUserId !== scope.userId
            || binding.userId !== scope.userId
            || binding.workspaceId !== meta.workspaceId
            || binding.conversationAssetId !== meta.conversationAssetId
            || !isConversationGenerationOpen(meta, generation)
        )
            return false

        const access = await this.access(scope, meta)

        if (!access)
            return false

        const issuedKey = workspaceNativeRestartIssuedKey(generation, binding.participantId)
        const issued = await this.repository.read<WorkspaceNativeRestartIssued>(pk, issuedKey)

        if (
            !issued
            || issued.restartEpoch !== control.epoch
            || issued.instanceId !== binding.instanceId
            || issued.runnerId !== binding.runnerId
            || issued.nativeResumeHandle !== resume
        )
            return false

        const now = this.ports.now()
        const executionKey = conversationSessionKeys.execution(binding.participantId)
        const execution = await this.read<ConversationParticipantExecution>(pk, executionKey)
        const active = execution?.sessionGeneration === generation
            && execution.activeAttemptId
            ? execution
            : undefined

        if (
            active?.activeAttemptId
            && !issued.attemptIds.includes(active.activeAttemptId)
        )
            return false

        const evidence: WorkspaceNativeRestartEvidence = {
            instanceId: binding.instanceId,
            runnerId: binding.runnerId,
            nativeResumeHandle: resume,
            restartEpoch: control.epoch,
            confirmedAt: now,
        }
        const operations: TransactOperation[] = [
            ...access.fences,
            this.workspaceRestartFence(meta, control),
            {
                type: 'check',
                tableName: this.repository.tableName,
                key: {
                    pk,
                    sk: issuedKey,
                },
                conditionExpression: '#revision = :revision',
                expressionAttributeNames: { '#revision': 'revision' },
                expressionAttributeValues: { ':revision': issued.revision },
            },
            {
                type: 'check',
                tableName: this.repository.tableName,
                key: {
                    pk,
                    sk: `PARTICIPANT_BINDING#${generation}#${binding.participantId}`,
                },
                conditionExpression: '#instance = :instance AND #runner = :runner AND #resume = :resume',
                expressionAttributeNames: {
                    '#instance': 'instanceId',
                    '#runner': 'runnerId',
                    '#resume': 'nativeResumeHandle',
                },
                expressionAttributeValues: {
                    ':instance': binding.instanceId,
                    ':runner': binding.runnerId,
                    ':resume': resume,
                },
            },
            ...[undefined, ...issued.attemptIds].map(
                attemptId => this.repository.replace(
                    pk,
                    workspaceNativeRestartKey(
                        generation,
                        binding.participantId,
                        attemptId,
                    ),
                    evidence,
                ),
            ),
            ...issued.attemptIds.map(
                attemptId => this.repository.remove(
                    pk,
                    workspaceNativeRestartClaimKey(
                        generation,
                        binding.participantId,
                        attemptId,
                    ),
                ),
            ),
        ]
        const events: SessionEvent[] = []

        if (
            active?.activeAttemptId
            && active.activeTaskId
        ) {
            const attemptKey = conversationSessionKeys.attempt(active.activeTaskId, active.activeAttemptId)
            const attempt = await this.read<ConversationTaskAttempt>(pk, attemptKey)

            if (
                attempt?.participantId !== binding.participantId
                || attempt.sessionGeneration !== generation
            )
                return false

            const ended: ConversationTaskAttempt = {
                ...attempt,
                state: 'failed',
                terminationConfirmedAt: now,
                updatedAt: now,
            }
            operations.push(
                this.repository.put(
                    pk,
                    executionKey,
                    {
                        participantId: active.participantId,
                        sessionGeneration: generation,
                        ownershipEpoch: active.ownershipEpoch,
                        revision: active.revision + 1,
                        updatedAt: now,
                    } satisfies ConversationParticipantExecution,
                    active.revision,
                ),
                this.repository.replace(
                    pk,
                    attemptKey,
                    ended,
                ),
            )
            events.push(
                attemptEvent(ended),
            )

            if (attempt.turnId) {
                const key = `TURN#${attempt.turnId}`
                const turn = await this.read<ConversationTurn>(pk, key)

                if (turn?.state === 'running')
                    operations.push(
                        this.repository.replace(
                            pk,
                            key,
                            {
                                ...turn,
                                state: 'stopped',
                            },
                        ),
                    )
            } else {
                const key = conversationSessionKeys.task(attempt.taskId)
                const task = await this.read<ConversationTask>(pk, key)

                if (
                    task?.currentAttemptId === attempt.attemptId
                    && ['running', 'outcome-unknown'].includes(task.state)
                )
                    operations.push(
                        this.repository.replace(
                            pk,
                            key,
                            {
                                ...task,
                                state: 'cancelled',
                                updatedAt: now,
                            },
                        ),
                    )
            }
        }

        return await this.commit(
            scope,
            meta,
            {
                operations,
                events,
                intents: [],
            },
            now,
        )
    }

    async cancelWorkspaceQueuedWork(
        scope: ConversationExecutionScope,
        control: {
            changeId: string
            epoch: number
            consent: number
            taskId?: string
            intentSeq?: number
        },
    ): Promise<boolean> {
        const pk = conversationPartition(scope.organizationId, scope.conversationAssetId)
        const meta = await this.repository.read<ConversationMeta>(pk, 'META')

        if (
            !meta
            || meta.ownerUserId !== scope.userId
        )
            return false

        const access = await this.access(scope, meta)

        if (!access)
            return false

        const generation = conversationSessionState(meta).sessionGeneration
        const intent = control.intentSeq !== undefined
            ? await this.read<ConversationStoredSessionIntent>(
                pk,
                conversationSessionKeys.intent(control.intentSeq),
            )
            : undefined

        if (
            control.intentSeq !== undefined
            && (!intent || intent.sessionGeneration !== generation || !['pending', 'offered', 'waiting'].includes(intent.state) || !['deliver-message', 'deliver-task'].includes(intent.kind))
        )
            return false

        const taskId = control.taskId ?? intent?.taskId
        const task = taskId ? await this.read<ConversationTask>(
            pk,
            conversationSessionKeys.task(taskId),
        ) : undefined
        const turn = intent?.turnId ? await this.read<ConversationTurn>(pk, `TURN#${intent.turnId}`) : undefined

        if (
            (turn && turn.state !== 'queued' && turn.state !== 'stopped')
            || (task && (task.sessionGeneration !== generation || !['accepted', 'awaiting-review', 'cancelled', 'failed'].includes(task.state)))
            || (!task && !turn)
        )
            return false

        const now = this.ports.now()
        const operations = [
            ...access.fences,
            workspaceAgentInterruptFence(
                this.repository,
                meta,
                {
                    ...control,
                    userId: scope.userId,
                },
            ),
            ...(task
                && task.state !== 'cancelled'
                && task.state !== 'failed'
                ? [this.repository.replace(
                    pk,
                    conversationSessionKeys.task(task.taskId),
                    {
                        ...task,
                        state: 'cancelled',
                        updatedAt: now,
                    },
                )]
                : []),
            ...(turn?.state === 'queued' ? [
                this.repository.replace(
                    pk,
                    `TURN#${turn.turnId}`,
                    {
                        ...turn,
                        state: 'stopped',
                    },
                ),
                this.repository.remove(pk, `QUEUED#${conversationSequenceKey(turn.commandSeq)}`),
            ] : []),
            ...(intent ? [
                this.outbox.transition(
                    pk,
                    intent,
                    {
                        state: 'cancelled',
                        reason: 'WORKSPACE_AGENT_CONFIGURATION_INTERRUPTED',
                    },
                    now,
                ).operation,
                ...this.outbox.dequeue(pk, intent),
            ] : []),
        ]

        return await this.commit(
            scope,
            meta,
            {
                operations,
                events: [],
                intents: [],
            },
            now,
        )
    }

    private workspaceRestartFence(
        meta: ConversationMeta,
        control: {
            changeId: string
            epoch: number
        },
    ): TransactOperation {
        return {
            type: 'check',
            tableName: this.repository.tableName,
            key: {
                pk: conversationWorkspacePartition(meta.organizationId, meta.workspaceId),
                sk: workspaceAgentConfigurationKey,
            },
            conditionExpression: '#fence = :change AND #pending.#epoch = :epoch',
            expressionAttributeNames: {
                '#fence': 'admissionFence',
                '#pending': 'pending',
                '#epoch': 'applicationEpoch',
            },
            expressionAttributeValues: {
                ':change': control.changeId,
                ':epoch': control.epoch,
            },
        }
    }

    async executeExpiry(
        job: ConversationDispatch,
        stop: (job: ConversationDispatch) => Promise<boolean>,
        recover: (
            job: ConversationDispatch,
            attempt: ConversationTaskAttempt,
        ) => Promise<ConversationDispatchResult>,
    ): Promise<ConversationDispatchResult> {
        const {
            participantId,
            taskId,
            attemptId,
            sessionGeneration,
        } = job

        if (
            !participantId
            || !taskId
            || !attemptId
            || sessionGeneration === undefined
        )
            return 'done'

        const pk = conversationPartition(job.organizationId, job.conversationAssetId)
        const attemptKey = conversationSessionKeys.attempt(taskId, attemptId)
        const executionKey = conversationSessionKeys.execution(participantId)
        const claimKey = workspaceNativeRestartClaimKey(
            sessionGeneration,
            participantId,
            attemptId,
        )

        if (await this.repository.read(pk, claimKey))
            return 'defer'

        const [meta, execution, attempt] = await Promise.all([
            this.repository.read<ConversationMeta>(pk, 'META'),
            this.read<ConversationParticipantExecution>(pk, executionKey),
            this.read<ConversationTaskAttempt>(pk, attemptKey),
        ])

        if (
            !meta
            || !isConversationGenerationOpen(meta, sessionGeneration)
            || attempt?.participantId !== participantId
            || attempt.sessionGeneration !== sessionGeneration
        )
            return 'done'

        if (attempt.state === 'unexpectedly-terminated')
            return recover(job, attempt)

        // Only the quota job moves quota-stopped work. The attempt's own
        // heartbeat expiry job ends once the runner has released it.
        if (
            attempt.state === 'failed'
            && attempt.providerQuotaRetryAt !== undefined
        )
            return job.jobId === conversationQuotaRecoveryJobId(sessionGeneration, attemptId) ? recover(job, attempt) : 'done'

        if (
            execution?.activeAttemptId !== attemptId
            || execution.sessionGeneration !== sessionGeneration
        )
            return 'done'

        const now = this.ports.now()

        if (attempt.state === 'running') {
            if (isLive(execution, now))
                return { retryAt: execution.leaseExpiresAt! }

            const pending: ConversationTaskAttempt = {
                ...attempt,
                state: 'termination-requested',
                terminationReason: 'heartbeat-expired',
                ...(conversationSessionState(meta).leadParticipantId === participantId && { leadAtTermination: true }),
                terminationRequestedAt: now,
                updatedAt: now,
            }
            const committed = await this.commit(
                job,
                meta,
                {
                    operations: [
                        {
                            type: 'check',
                            tableName: this.repository.tableName,
                            key: {
                                pk,
                                sk: claimKey,
                            },
                            conditionExpression: 'attribute_not_exists(#pk)',
                            expressionAttributeNames: { '#pk': 'pk' },
                        },
                        this.repository.put(
                            pk,
                            executionKey,
                            {
                                ...execution,
                                revision: execution.revision + 1,
                                leaseExpiresAt: now,
                                updatedAt: now,
                            },
                            execution.revision,
                        ),
                        this.repository.replace(
                            pk,
                            attemptKey,
                            pending,
                        ),
                    ],
                    events: [attemptEvent(pending)],
                    intents: [],
                },
                now,
            )

            return committed ? this.executeExpiry(
                job,
                stop,
                recover,
            ) : 'defer'
        }

        if (attempt.state !== 'termination-requested')
            return 'done'

        if (!(await stop(job)))
            return 'defer'

        const confirmedAt = this.ports.now()
        const ended: ConversationTaskAttempt = {
            ...attempt,
            state: 'unexpectedly-terminated',
            terminationConfirmedAt: confirmedAt,
            updatedAt: confirmedAt,
        }
        const task = attempt.turnId ? undefined : await this.read<ConversationTask>(
            pk,
            conversationSessionKeys.task(taskId),
        )
        const turn = attempt.turnId ? await this.read<ConversationTurn>(pk, `TURN#${attempt.turnId}`) : undefined
        const participant = await this.read<ConversationParticipant>(
            pk,
            conversationSessionKeys.participant(participantId),
        )
        const operations: TransactOperation[] = [
            this.repository.put(
                pk,
                executionKey,
                {
                    participantId,
                    sessionGeneration,
                    ownershipEpoch: execution.ownershipEpoch,
                    revision: execution.revision + 1,
                    updatedAt: confirmedAt,
                } satisfies ConversationParticipantExecution,
                execution.revision,
            ),
            this.repository.replace(
                pk,
                attemptKey,
                ended,
            ),
        ]
        const events: SessionEvent[] = [attemptEvent(ended)]

        if (
            task?.currentAttemptId === attemptId
            && task.state === 'running'
        )
            operations.push(
                this.repository.replace(
                    pk,
                    conversationSessionKeys.task(taskId),
                    {
                        ...task,
                        state: 'failed',
                        updatedAt: confirmedAt,
                    } satisfies ConversationTask,
                ),
            )

        if (turn?.state === 'running')
            operations.push(
                this.repository.replace(
                    pk,
                    `TURN#${turn.turnId}`,
                    {
                        ...turn,
                        state: 'failed',
                    } satisfies ConversationTurn,
                ),
            )

        if (participant?.state === 'available') {
            const disconnected: ConversationParticipant = {
                ...participant,
                state: 'disconnected',
                updatedAt: confirmedAt,
            }
            operations.push(
                this.repository.replace(
                    pk,
                    conversationSessionKeys.participant(participantId),
                    disconnected,
                ),
            )
            events.push({
                type: 'session.participant.changed',
                payload: disconnected,
            })
        }

        const committed = await this.commit(
            job,
            meta,
            {
                operations,
                events,
                intents: [],
            },
            confirmedAt,
        )

        return committed ? recover(job, ended) : 'defer'
    }

    // Continues an ended turn-backed attempt, such as a peer message, report
    // pickup or top-level message, on the chosen participant. The turn is
    // queued again for that recipient with a delivery linked to the ended
    // attempt. The successor marker is written in the same transaction, so a
    // repeated recovery reports the earlier redelivery instead of a second one.
    async redeliverTurn(
        scope: ConversationExecutionScope,
        ended: ConversationTaskAttempt,
        participantId: string,
        tierBand: ConversationSessionIntent['recoveryTierBand'],
        builtInTier?: string,
        funding?: ConversationNativeWorkerFunding,
        fundingFence?: TransactOperation,
    ): Promise<ConversationTurnRedelivery> {
        const pk = conversationPartition(scope.organizationId, scope.conversationAssetId)
        const builtIn = participantId === CONVERSATION_DEFAULT_PARTICIPANT_ID

        if (!ended.turnId)
            return 'superseded'

        for (let retry = 0; retry < ATTEMPTS; retry++) {
            const now = this.ports.now()
            const meta = await this.repository.read<ConversationMeta>(pk, 'META')
            const successor = await this.read(
                pk,
                turnSuccessorKey(ended),
            )

            if (successor)
                return 'redelivered'

            const [attempt, turn] = await Promise.all([
                this.read<ConversationTaskAttempt>(
                    pk,
                    conversationSessionKeys.attempt(ended.taskId, ended.attemptId),
                ),
                this.read<ConversationTurn>(pk, `TURN#${ended.turnId}`),
            ])

            if (
                !meta
                || !attempt
                || !turn
                || !isConversationGenerationOpen(meta, ended.sessionGeneration)
                || attempt.sessionGeneration !== ended.sessionGeneration
                || attempt.turnId !== turn.turnId
                || !((attempt.state === 'unexpectedly-terminated' && attempt.terminationConfirmedAt !== undefined) || (attempt.state === 'failed' && attempt.providerQuotaRetryAt !== undefined && attempt.nativeTurnEndedAt !== undefined))
                || turn.state !== 'failed'
                || turn.recipientParticipantId !== attempt.participantId
                || turn.userId !== scope.userId
            )
                return 'superseded'

            const access = await this.access(scope, meta)

            if (!access)
                return 'unavailable'

            if (
                !(await this.isActive(
                    pk,
                    participantId,
                    ended.sessionGeneration,
                ))
                || !(await isConversationParticipantTreeOpen(
                    this.repository,
                    pk,
                    meta,
                    participantId,
                ))
            )
                return 'unavailable'

            const recipient = builtIn ? undefined : await this.read<ConversationParticipant>(
                pk,
                conversationSessionKeys.participant(participantId),
            )
            const nativeRecipient = builtIn || recipient?.harness === 'lixpi'

            if (
                (recipient?.nativeWorkerFunding && recipient.nativeWorkerFunding.userId !== scope.userId)
                || (funding && (!nativeRecipient || funding.userId !== scope.userId || (funding.conversationAssetId ? !fundingFence : !nativeWorkerFundingCurrent(
                    meta,
                    funding,
                ))))
            )
                return 'unavailable'

            const bindingKey = `PARTICIPANT_BINDING#${ended.sessionGeneration}#${participantId}`
            const binding = nativeRecipient ? undefined : await this.read<BoundRunnerParticipant>(pk, bindingKey)
            const routing = await ConversationModelRouting.load(meta, this.ports.modelProfile)

            if (
                (nativeRecipient && (meta.nativeParticipantRevoked || !builtInTier || (tierBand && !routing.accepts(builtInTier, tierBand))))
                || (!nativeRecipient &&
                    (!binding || binding.leaseExpiresAt <= now || !recoveryGrantsAvailable(
                        binding,
                        attempt,
                        scope.userId,
                        access.account,
                    ) || (tierBand && !routing.accepts(
                        routing.binding(binding, recipient?.harness),
                        tierBand,
                    )) || (turn.sessionReportPickup && !binding.supportedOperations.includes('mcp'))))
            )
                return 'unavailable'

            const recoveryOrigin = attempt.providerQuotaRetryAt === undefined ? 'heartbeat-recovery' : 'provider-quota'
            const resumedTurn: ConversationDispatch | undefined = builtIn ? {
                jobId: `recover-${attempt.attemptId}`,
                organizationId: scope.organizationId,
                workspaceId: meta.workspaceId,
                conversationAssetId: scope.conversationAssetId,
                userId: scope.userId,
                turnId: turn.turnId,
                dueAt: now,
                ...(scope.account && { account: scope.account }),
            } : undefined
            const successorAttempt = resumedTurn ? {
                attemptId: resumedTurn.jobId,
                predecessorAttemptId: attempt.attemptId,
                recoveryOrigin,
                ...(tierBand && { recoveryTierBand: tierBand }),
            } satisfies NonNullable<ConversationTurn['sessionRecoveryAttempt']> : undefined
            const resumedAttempt: ConversationTaskAttempt | undefined = successorAttempt ? {
                ...successorAttempt,
                taskId: attempt.taskId,
                participantId,
                sessionGeneration: attempt.sessionGeneration,
                state: 'accepted',
                turnId: turn.turnId,
                createdAt: now,
                updatedAt: now,
            } : undefined
            const changes: Changes = {
                ...(resumedTurn && { resumedTurn }),
                operations: [
                    ...access.fences,
                    ...(fundingFence ? [fundingFence] : []),
                    ...(binding ? runnerAdmissionFences(
                        this.repository,
                        pk,
                        binding,
                        now,
                    ) : []),
                    ...(resumedAttempt ? [
                        this.repository.put(
                            pk,
                            `QUEUED#${conversationSequenceKey(turn.commandSeq)}`,
                            {
                                turnId: turn.turnId,
                                commandSeq: turn.commandSeq,
                            },
                        ),
                        this.repository.put(
                            pk,
                            conversationSessionKeys.attempt(resumedAttempt.taskId, resumedAttempt.attemptId),
                            resumedAttempt,
                        ),
                    ] : []),
                    this.repository.put(
                        pk,
                        turnSuccessorKey(ended),
                        {
                            participantId,
                            ...(successorAttempt
                                ? { attemptId: successorAttempt.attemptId }
                                : { intentSeq: conversationSessionState(meta).sessionIntentSeq + 1 }),
                            createdAt: now,
                        },
                    ),
                    this.repository.replace(
                        pk,
                        `TURN#${turn.turnId}`,
                        {
                            ...turn,
                            recipientParticipantId: participantId,
                            ...(successorAttempt && { sessionRecoveryAttempt: successorAttempt }),
                            state: 'queued',
                        } satisfies ConversationTurn,
                    ),
                ],
                events: resumedAttempt ? [attemptEvent(resumedAttempt)] : [],
                intents: builtIn ? [] : [{
                    kind: 'deliver-message',
                    participantId,
                    turnId: turn.turnId,
                    commandId: turn.clientMessageId,
                    predecessorAttemptId: attempt.attemptId,
                    recoveryOrigin,
                    ...(tierBand && { recoveryTierBand: tierBand }),
                }],
            }

            if (await this.commit(
                scope,
                meta,
                changes,
                now,
            ))
                return 'redelivered'
        }

        return 'unavailable'
    }

    // Closes a legacy attempt whose lease expired. Nobody can tell whether its
    // effects happened, so the attempt and its task become outcome-unknown
    // and nothing is replayed until someone retries the task explicitly.
    async reconcile(
        scope: ConversationExecutionScope,
        participantId: string,
    ): Promise<{ abandonedAttemptId?: string }> {
        const pk = conversationPartition(scope.organizationId, scope.conversationAssetId)

        for (let attempt = 0; attempt < ATTEMPTS; attempt++) {
            const now = this.ports.now()
            const meta = await this.repository.read<ConversationMeta>(pk, 'META')
            const execution = await this.read<ConversationParticipantExecution>(
                pk,
                conversationSessionKeys.execution(participantId),
            )

            if (
                !meta
                || !execution?.activeAttemptId
                || execution.heartbeatIntervalMs !== undefined
                || execution.sessionGeneration !== conversationSessionState(meta).sessionGeneration
                || isLive(execution, now)
                || execution.recoveryUntil !== undefined
            )
                return {}

            const access = await this.access(scope, meta)

            if (!access)
                return {}

            const abandoned = await this.abandon(
                pk,
                execution,
                now,
            )
            const {
                ownerId: _ownerId,
                activeAttemptId: _activeAttemptId,
                activeTaskId: _activeTaskId,
                leaseExpiresAt: _leaseExpiresAt,
                ...released
            } = execution

            if (await this.commit(
                scope,
                meta,
                {
                    ...abandoned,
                    operations: [
                        ...access.fences,
                        this.repository.put(
                            pk,
                            conversationSessionKeys.execution(participantId),
                            {
                                ...released,
                                revision: execution.revision + 1,
                                updatedAt: now,
                            } satisfies ConversationParticipantExecution,
                            execution.revision,
                        ),
                        ...abandoned.operations,
                    ],
                },
                now,
            ))
                return { abandonedAttemptId: execution.activeAttemptId }
        }

        return {}
    }

    // Lets a runner that lost a reply find its attempt and native thread.
    async lookup(
        scope: ConversationExecutionScope,
        participantId: string,
        taskId: string,
        attemptId: string,
    ): Promise<{
        attempt?: ConversationTaskAttempt
        execution?: ConversationParticipantExecution
    }> {
        const pk = conversationPartition(scope.organizationId, scope.conversationAssetId)
        const meta = await this.repository.read<ConversationMeta>(pk, 'META')
        const access = meta ? await this.access(scope, meta) : undefined

        if (
            !meta
            || !access
        )
            return {}

        const generation = conversationSessionState(meta).sessionGeneration

        if (!(await this.isActive(
            pk,
            participantId,
            generation,
        )))
            return {}

        await this.reconcile(scope, participantId)
        const attempt = await this.read<ConversationTaskAttempt>(
            pk,
            conversationSessionKeys.attempt(taskId, attemptId),
        )
        const execution = await this.read<ConversationParticipantExecution>(
            pk,
            conversationSessionKeys.execution(participantId),
        )

        return attempt?.participantId === participantId
            && attempt.sessionGeneration === generation
            ? {
                attempt,
                ...(execution ? { execution } : {}),
            }
            : {}
    }

    // Marks the expired attempt and its task outcome-unknown and tells the
    // delegator. The caller writes the execution row itself.
    private async abandon(
        pk: string,
        execution: ConversationParticipantExecution,
        now: number,
    ): Promise<Changes> {
        const changes: Changes = {
            operations: [],
            events: [],
            intents: [],
        }
        const current = await this.read<ConversationTaskAttempt>(
            pk,
            conversationSessionKeys.attempt(execution.activeTaskId!, execution.activeAttemptId!),
        )

        if (current?.state !== 'running')
            return changes

        const unknown: ConversationTaskAttempt = {
            ...current,
            state: 'outcome-unknown',
            updatedAt: now,
        }
        changes.operations.push(
            this.repository.replace(
                pk,
                conversationSessionKeys.attempt(unknown.taskId, unknown.attemptId),
                unknown,
            ),
        )
        changes.events.push(
            attemptEvent(unknown),
        )

        if (unknown.turnId) {
            const turn = await this.read<ConversationTurn>(pk, `TURN#${unknown.turnId}`)

            if (turn?.state === 'running')
                changes.operations.push(
                    this.repository.replace(
                        pk,
                        `TURN#${turn.turnId}`,
                        {
                            ...turn,
                            state: 'failed',
                        } satisfies ConversationTurn,
                    ),
                )

            return changes
        }

        const task = await this.read<ConversationTask>(
            pk,
            conversationSessionKeys.task(unknown.taskId),
        )

        if (task?.currentAttemptId === unknown.attemptId) {
            changes.operations.push(
                this.repository.replace(
                    pk,
                    conversationSessionKeys.task(task.taskId),
                    {
                        ...task,
                        state: 'outcome-unknown',
                        updatedAt: now,
                    } satisfies ConversationTask,
                ),
            )
            changes.intents.push({
                kind: 'notify-delegator',
                participantId: task.delegatorParticipantId,
                taskId: task.taskId,
                attemptId: unknown.attemptId,
                commandId: task.commandId,
            })
        }

        return changes
    }

    // Commits the changes with a revision-conditioned metadata write that
    // orders them against session commands. Returns false on a conflict so
    // the caller reloads and decides again.
    private async commit(
        scope: ConversationExecutionScope,
        meta: ConversationMeta,
        changes: Changes,
        now: number,
    ): Promise<boolean> {
        await this.discardAbandonedNativeText(
            scope,
            meta,
            changes,
            now,
        )
        const session = conversationSessionState(meta)
        const intentSeq = changes.processingFailure?.intentSeq ?? session.sessionIntentSeq
        const eventSeq = changes.processingFailure?.event.eventSeq ?? meta.eventSeq
        const next: ConversationMeta = {
            ...meta,
            sessionGeneration: session.sessionGeneration,
            queueRevision: meta.queueRevision + (changes.resumedTurn ? 1 : 0),
            sessionIntentSeq: intentSeq + changes.intents.length,
            ...(changes.report && { sessionReportSeq: changes.report.reportSeq }),
            eventSeq: eventSeq + changes.events.length,
            revision: meta.revision + 1,
            updatedAt: now,
        }
        const events = changes.events.map(
            (event, index) => ({
                protocolVersion: 1 as const,
                workspaceId: meta.workspaceId,
                conversationAssetId: meta.conversationAssetId,
                turnId: event.type === 'session.attempt.changed'
                    || event.type === 'message.completed'
                    ? event.payload.turnId ?? null
                    : null,
                runId: null,
                epoch: meta.epoch,
                eventSeq: eventSeq + index + 1,
                createdAt: now,
                ...event,
            }) as ConversationEvent,
        )
        const pk = conversationPartition(scope.organizationId, scope.conversationAssetId)

        try {
            await this.repository.commit([
                this.repository.put(
                    pk,
                    'META',
                    next,
                    meta.revision,
                ),
                ...(changes.processingFailure?.operations ?? []),
                ...[...(changes.processingFailure ? [changes.processingFailure.event] : []), ...events].map(
                    event => this.repository.put(
                        pk,
                        `EVENT#${conversationSequenceKey(event.eventSeq)}`,
                        event,
                    ),
                ),
                ...changes.intents.flatMap(
                    (intent, index) => this.outbox.write(
                        {
                            organizationId: scope.organizationId,
                            workspaceId: meta.workspaceId,
                            conversationAssetId: scope.conversationAssetId,
                            account: scope.account,
                        },
                        {
                            ...intent,
                            intentSeq: intentSeq + index + 1,
                            sessionGeneration: session.sessionGeneration,
                            actorUserId: scope.userId,
                            state: 'pending',
                            createdAt: now,
                        },
                        intent.notBefore ?? now,
                    ),
                ),
                ...[changes.projection, changes.expiry, changes.resumedTurn].flatMap(
                    job => {
                        if (!job)
                            return []

                        const write = job.projectionRevision === undefined ? this.repository.put.bind(this.repository) : this.repository.replace.bind(this.repository)

                        return [write(
                            pk,
                            `DISPATCH#${job.jobId}`,
                            job,
                        ), write(
                            conversationDuePartition(scope.conversationAssetId),
                            conversationDueKey(job),
                            job,
                        )]
                    },
                ),
                ...(changes.report ? [this.repository.put(
                    pk,
                    conversationSessionKeys.report(changes.report.reportSeq),
                    changes.report,
                )] : []),
                ...changes.operations,
            ])
        } catch (error) {
            if (isTransactionConditionalCheckFailure(error))
                return false

            throw error
        }

        if (
            changes.projection
            || changes.processingFailure
            || changes.resumedTurn
        )
            this.ports.dispatchScheduled(now)

        for (const intent of changes.intents)
            this.ports.dispatchScheduled(intent.notBefore ?? now)

        if (changes.expiry)
            this.ports.dispatchScheduled(changes.expiry.dueAt)

        if (changes.processingFailure)
            await this.ports.publish(changes.processingFailure.event)

        for (const event of events)
            await this.ports.publish(event)

        return true
    }

    private async discardAbandonedNativeText(
        scope: ConversationExecutionScope,
        meta: ConversationMeta,
        changes: Changes,
        now: number,
    ): Promise<void> {
        const pk = conversationPartition(scope.organizationId, scope.conversationAssetId)

        for (const event of changes.events) {
            if (
                event.type !== 'session.attempt.changed'
                || event.payload.state === 'running'
                || !event.payload.turnId
            )
                continue

            const {
                turnId,
                attemptId,
                taskId,
            } = event.payload

            if (changes.events.some(change => change.type === 'message.completed' && change.payload.turnId === turnId))
                continue

            const turn = await this.read<ConversationTurn>(pk, `TURN#${turnId}`)

            if (!turn)
                continue

            const key = nativeResponseKey(turn)
            const partial = await this.read<ConversationMessage>(pk, key)

            if (
                partial?.complete === false
                && partial.nativeResponseAttemptId === attemptId
            ) {
                changes.operations.push(
                    this.repository.remove(pk, key),
                )
                const attempt = await this.read<ConversationTaskAttempt>(
                    pk,
                    conversationSessionKeys.attempt(taskId, attemptId),
                )

                if (attempt)
                    changes.projection ??= this.nativeTextProjection(
                        scope,
                        meta,
                        turnId,
                        attempt,
                        now,
                    )
            }
        }
    }

    private nativeTextProjection(
        scope: ConversationExecutionScope,
        meta: ConversationMeta,
        turnId: string,
        attempt: ConversationTaskAttempt,
        now: number,
    ): ConversationDispatch {
        return {
            jobId: `native-text-${turnId}-${attempt.attemptId}`,
            purpose: 'projection',
            projectionRevision: meta.revision + 1,
            organizationId: scope.organizationId,
            workspaceId: meta.workspaceId,
            conversationAssetId: scope.conversationAssetId,
            userId: scope.userId,
            turnId,
            dueAt: attempt.nativeStartGrantedAt ?? now,
            ...(scope.account ? { account: scope.account } : {}),
        }
    }

    private async completeResponse(
        pk: string,
        attempt: ConversationTaskAttempt,
        response: ConversationMessage,
    ): Promise<TransactOperation> {
        const key = `MESSAGE#${response.messageId}`
        const prior = await this.read<ConversationMessage>(pk, key)

        return prior?.complete === false
            && prior.nativeResponseAttemptId === attempt.attemptId
            ? this.repository.replace(
                pk,
                key,
                response,
            )
            : this.repository.put(
                pk,
                key,
                response,
            )
    }

    private async response(
        pk: string,
        turn: ConversationTurn,
        attempt: ConversationTaskAttempt,
        text: string,
        now: number,
    ): Promise<ConversationMessage> {
        const participant = await this.read<ConversationParticipant>(
            pk,
            conversationSessionKeys.participant(attempt.participantId),
        )
        // Attribution belongs to the admitted attempt, not a later binding
        // of the same participant or runner profile.
        const responseMetadata = attempt.responseMetadata

        return {
            messageId: nativeResponseKey(turn).slice('MESSAGE#'.length),
            turnId: turn.turnId,
            role: 'assistant',
            text,
            authorLabel: participant?.displayName ?? attempt.participantId,
            participantId: attempt.participantId,
            ...(responseMetadata && { responseMetadata }),
            complete: true,
            createdAt: now,
        }
    }

    private grant(
        attempt: ConversationTaskAttempt,
        execution: ConversationParticipantExecution,
        intent: ConversationSessionIntent,
        duplicate: boolean,
    ): ConversationAttemptGrant {
        return {
            participantId: attempt.participantId,
            attemptId: attempt.attemptId,
            sessionGeneration: attempt.sessionGeneration,
            ownershipEpoch: execution.ownershipEpoch,
            ownerId: execution.ownerId!,
            taskId: attempt.taskId,
            ...(attempt.turnId ? { turnId: attempt.turnId } : {}),
            intentSeq: intent.intentSeq,
            leaseExpiresAt: execution.leaseExpiresAt!,
            ...(execution.heartbeatIntervalMs !== undefined && { heartbeatIntervalMs: execution.heartbeatIntervalMs }),
            ...(execution.nativeThreadId ? { nativeThreadId: execution.nativeThreadId } : {}),
            duplicate,
        }
    }

    private metaRevisionCheck(
        pk: string,
        meta: ConversationMeta,
    ): TransactOperation {
        return {
            type: 'check',
            tableName: this.repository.tableName,
            key: {
                pk,
                sk: 'META',
            },
            conditionExpression: '#revision = :revision',
            expressionAttributeNames: { '#revision': 'revision' },
            expressionAttributeValues: { ':revision': meta.revision },
        }
    }

    private async access(
        scope: ConversationExecutionScope,
        meta: ConversationMeta,
    ): Promise<ConversationAccess | undefined> {
        if (!isConversationGenerationOpen(meta, conversationSessionState(meta).sessionGeneration))
            return undefined

        const access = await this.ports.authorize(
            meta.workspaceId,
            scope.userId,
            true,
        )

        return access.organizationId === scope.organizationId
            && access.workspaceId === meta.workspaceId
            && access.userId === scope.userId
            ? access
            : undefined
    }

    private async isActive(
        pk: string,
        participantId: string,
        sessionGeneration: number,
    ): Promise<boolean> {
        if (participantId === CONVERSATION_DEFAULT_PARTICIPANT_ID)
            return true

        const participant = await this.read<ConversationParticipant>(
            pk,
            conversationSessionKeys.participant(participantId),
        )

        return participant !== undefined
            && participant.state === 'available'
            && participant.sessionGeneration === sessionGeneration
    }

    private async read<T>(
        pk: string,
        sk: string,
    ): Promise<T | undefined> {
        const row = await this.repository.read<T & {
            pk?: string
            sk?: string
        }>(pk, sk)

        return row ? strip(row) : undefined
    }

    private deliveryUnavailable(): Rejection {
        return failure('CONVERSATION_DELIVERY_UNAVAILABLE', 'This delivery is not open for this participant.')
    }

    private ownerLost(): Rejection {
        return failure('CONVERSATION_ATTEMPT_OWNER_LOST', 'This attempt no longer owns its participant. Look up the attempt before continuing.')
    }

    private busy(): Rejection {
        return failure('CONVERSATION_BUSY', 'Another change reached this conversation first. Retry.')
    }
}
