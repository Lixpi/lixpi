import { randomUUID } from 'node:crypto'
import {
    AGENT_OWNER_LEASE_MS,
    CONVERSATION_DEFAULT_PARTICIPANT_ID,
    DEFAULT_AGENT_ATTEMPT_HEARTBEAT,
    getDynamoDbTableStageName,
    resolveAccountAgentOrchestration,
    type AccountAgentOrchestration,
    type AccountWorkContext,
    type AgentTierBand,
    type AgentOrchestrationRecovery,
    type AgentOrchestrationSessionScope,
    type ConversationEvent,
    type ConversationParticipant,
    type ConversationParticipantBindingScope,
    type ConversationParticipantExecution,
    type ConversationSessionIntent,
    type ConversationSessionRecovery,
    type ConversationTask,
    type ConversationTaskAttempt,
    type ConversationTurn,
} from '@lixpi/constants'
import {
    isTransactionConditionalCheckFailure,
    type TransactOperation,
} from '@lixpi/dynamodb-service'
import {
    runnerBindingAdmissionFence,
    runnerSignInAllows,
    type BoundRunnerParticipant,
} from '../../services/agent-runner-bindings.ts'
import {
    conversationDueKey,
    conversationDuePartition,
    conversationPartition,
    conversationSequenceKey,
    conversationSessionKeys,
    conversationSessionState,
    conversationWorkspacePartition,
    isConversationGenerationOpen,
    isConversationParticipantTreeOpen,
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
import { ConversationSessionOutbox } from './conversation-session-outbox.ts'
import { AgentStateMaintenance } from './agent-state-maintenance.ts'
import { conversationQuotaProfileKey } from './conversation-participant-execution.ts'

type StopOutcome = {
    status: 'delivered' | 'waiting' | 'unknown'
    reason?: string
}

export type TakeoverPolicy = Extract<AgentOrchestrationRecovery, { onLeadLoss: 'takeover' }>

export type TakeoverLaunchOutcome = {
    status: 'launched' | 'waiting' | 'unknown'
    reason?: string
    // A launched takeover participant is available, so recovery runs
    // candidate selection again in the same pass instead of waiting.
    readyParticipantId?: string
}

export type ConversationNativeLeadCandidate = {
    participantId: string
    modelId: string
    provider: string
    fundingFence?: TransactOperation
}

export type ConversationSessionMaintenancePorts = {
    preferences: (userId: string) => Promise<AccountAgentOrchestration | undefined>
    modelProfile?: ConversationModelProfileReader
    nativeCandidates?: (
        meta: ConversationMeta,
        lost: BoundRunnerParticipant,
    ) => Promise<ConversationNativeLeadCandidate[]>
    resolveBinding: (scope: ConversationParticipantBindingScope) => Promise<BoundRunnerParticipant | undefined>
    stopInstance: (
        scope: ConversationParticipantBindingScope,
        clearState: boolean,
        expected?: {
            runnerId: string
            instanceId: string
        },
    ) => Promise<StopOutcome>
    launchTakeover?: (
        meta: ConversationMeta,
        lost: BoundRunnerParticipant,
        claimFence: (now: number) => TransactOperation,
    ) => Promise<TakeoverLaunchOutcome>
    launchReplacement?: (
        meta: ConversationMeta,
        job: ConversationDispatch,
        attempt: ConversationTaskAttempt,
        tierBand: AgentTierBand | undefined,
        parentParticipantId: string,
    ) => Promise<void>
    blankProjection: (meta: ConversationMeta) => Promise<number | undefined>
    deleteHistory?: (
        meta: ConversationMeta,
        keep: ReadonlySet<string>,
    ) => Promise<void>
    publish: (event: ConversationEvent) => Promise<void>
    dispatchScheduled: (dueAt: number) => void
    now: () => number
}

type RecoveryRecord = {
    binding: BoundRunnerParticipant
    missingAt: number
    dueAt?: number
    state: 'missing' | 'expired'
    retryAt?: number
    retryCount?: number
    claimToken?: string
    claimUntil?: number
    promotedTo?: string
    promotedAt?: number
    promotionWakeCursor?: string
    promotionWakeCompleted?: true
    legacyExitAttemptId?: string
}

type ClaimedRecovery = RecoveryRecord & { claimToken: string }

type ClaimCondition = {
    conditionExpression: string
    expressionAttributeNames: Record<string, string>
    expressionAttributeValues: Record<string, unknown>
}

type StoredDispatch = ConversationDispatch & {
    pk?: string
    sk?: string
}

// A running attempt without heartbeats whose owner went missing. Expiry
// records the exact owner, epoch and runner instance it belonged to. The
// attempt stays outcome-unknown until that instance confirms it stopped.
type LegacyAttemptExit = {
    participantId: string
    sessionGeneration: number
    taskId: string
    attemptId: string
    turnId?: string
    ownerId: string
    ownershipEpoch: number
    runnerId: string
    instanceId: string
    leadAtTermination?: true
    userId: string
    account?: ConversationDispatch['account']
    retryCount?: number
    retryAt?: number
    stopRequestedAt?: number
    stopConfirmedAt?: number
    claimToken?: string
    claimUntil?: number
    createdAt: number
}

const takeoverRetryMs = 2_000
const maxTakeoverRetryMs = 60_000

// Each promotion wake transaction stays below DynamoDB's operation limit.
const promotionWakeLimit = 50

const recoveryKey = (scope: ConversationParticipantBindingScope): string => `RECOVERY#${scope.sessionGeneration}#${scope.participantId}`

const legacyExitPrefix = (
    generation: number,
    participantId: string,
): string => `LEGACY_ATTEMPT_EXIT#${generation}#${participantId}#`

const legacyExitKey = (exit: Pick<LegacyAttemptExit, 'sessionGeneration' | 'participantId' | 'attemptId'>): string => `${legacyExitPrefix(
    exit.sessionGeneration,
    exit.participantId,
)}${exit.attemptId}`

const expiryJobId = (
    generation: number,
    attemptId: string,
): string => `expiry-${generation}-${attemptId}`

const retryDelay = (count: number): number => Math.min(takeoverRetryMs * 2 ** Math.min(count, 5), maxTakeoverRetryMs)

const stopKey = (
    generation: number,
    participantId: string,
    clearState: boolean,
): string => `SESSION_STOP#${generation}#${clearState ? 'clear' : 'close'}#${participantId}`

const cancellationKey = (generation: number): string => `SESSION_CANCELLATION#${generation}`

const bindingKey = (scope: ConversationParticipantBindingScope): string => `PARTICIPANT_BINDING#${scope.sessionGeneration}#${scope.participantId}`

const scopeFor = (
    meta: ConversationMeta,
    participantId: string,
): ConversationParticipantBindingScope => ({
    organizationId: meta.organizationId,
    workspaceId: meta.workspaceId,
    conversationAssetId: meta.conversationAssetId,
    sessionGeneration: conversationSessionState(meta).sessionGeneration,
    participantId,
})

const eligible = (
    harness: ConversationParticipant['harness'],
    modelClass: string | undefined,
    policy: TakeoverPolicy,
): boolean => (!policy.eligibleHarnesses?.length || policy.eligibleHarnesses.includes(harness))
    && (!policy.eligibleTierIds?.length || Boolean(modelClass && policy.eligibleTierIds.includes(modelClass)))

const stopPending = (reason: string): StopOutcome => ({
    status: 'unknown',
    reason,
})

export class ConversationSessionMaintenance {
    private readonly outbox: ConversationSessionOutbox
    private readonly stateMaintenance: AgentStateMaintenance

    constructor(
        private readonly repository: ConversationRepository,
        private readonly ports: ConversationSessionMaintenancePorts,
    ) {
        this.outbox = new ConversationSessionOutbox(repository)
        this.stateMaintenance = new AgentStateMaintenance(repository)
    }

    readonly isGenerationOpen = async (scope: AgentOrchestrationSessionScope & { participantId?: string }): Promise<boolean> => {
        const pk = conversationPartition(scope.organizationId, scope.conversationAssetId)
        const meta = await this.repository.read<ConversationMeta>(pk, 'META')

        if (
            !meta
            || meta.workspaceId !== scope.workspaceId
            || !isConversationGenerationOpen(meta, scope.sessionGeneration)
        )
            return false

        return scope.participantId === undefined || (await isConversationParticipantTreeOpen(
            this.repository,
            pk,
            meta,
            scope.participantId,
        ))
    }

    readonly observe = async (
        binding: BoundRunnerParticipant,
        state: 'missing' | 'recovered',
    ): Promise<void> => {
        const pk = conversationPartition(binding.organizationId, binding.conversationAssetId)

        for (let retry = 0; retry < 5; retry++) {
            const meta = await this.repository.read<ConversationMeta>(pk, 'META')
            const current = await this.repository.read<BoundRunnerParticipant>(
                pk,
                bindingKey(binding),
            )

            if (
                !meta
                || meta.workspaceId !== binding.workspaceId
                || !isConversationGenerationOpen(meta, binding.sessionGeneration)
                || current?.instanceId !== binding.instanceId
                || current.runnerId !== binding.runnerId
            )
                return

            const participant = await this.repository.read<ConversationParticipant>(
                pk,
                conversationSessionKeys.participant(binding.participantId),
            )

            if (
                !participant
                || ['terminated', 'terminating'].includes(participant.state)
            )
                return

            const recovery = await this.repository.read<RecoveryRecord>(
                pk,
                recoveryKey(binding),
            )

            try {
                if (recovery?.state === 'expired')
                    await this.restoreRecoveryDispatch(
                        pk,
                        meta,
                        recovery,
                    )

                if (state === 'missing') {
                    if (!recovery)
                        await this.missing(
                            pk,
                            meta,
                            participant,
                            binding,
                        )

                    return
                }

                const now = this.ports.now()

                if (
                    recovery
                    && recovery.binding.runnerId === current.runnerId
                    && recovery.binding.instanceId === current.instanceId
                    && current.leaseExpiresAt > now
                ) {
                    if (
                        recovery.state === 'missing'
                        && recovery.dueAt !== undefined
                        && recovery.dueAt <= now
                    ) {
                        await this.expire(
                            pk,
                            meta,
                            recovery,
                        )

                        continue
                    }

                    await this.recovered(
                        pk,
                        meta,
                        participant,
                        recovery,
                    )
                }

                return
            } catch (error) {
                if (!isTransactionConditionalCheckFailure(error))
                    throw error
            }
        }
    }

    async executeRecovery(job: ConversationDispatch): Promise<ConversationDispatchResult> {
        if (
            job.purpose !== 'session-recovery'
            || !job.participantId
            || job.sessionGeneration === undefined
        )
            return 'done'

        const pk = conversationPartition(job.organizationId, job.conversationAssetId)
        const meta = await this.repository.read<ConversationMeta>(pk, 'META')

        if (
            !meta
            || !isConversationGenerationOpen(meta, job.sessionGeneration)
            || meta.workspaceId !== job.workspaceId
        )
            return 'done'

        const scope = scopeFor(meta, job.participantId)
        const recovery = await this.repository.read<RecoveryRecord>(
            pk,
            recoveryKey(scope),
        )

        if (
            recovery?.dueAt === undefined
            || recovery.dueAt !== job.dueAt
            || recovery.binding.organizationId !== job.organizationId
            || recovery.binding.workspaceId !== job.workspaceId
            || recovery.binding.conversationAssetId !== job.conversationAssetId
            || recovery.binding.sessionGeneration !== job.sessionGeneration
            || recovery.binding.participantId !== job.participantId
        )
            return 'done'

        if (recovery.dueAt > this.ports.now())
            return 'defer'

        const binding = await this.repository.read<BoundRunnerParticipant>(
            pk,
            bindingKey(scope),
        )

        if (
            binding
            && (binding.instanceId !== recovery.binding.instanceId || binding.runnerId !== recovery.binding.runnerId)
        ) {
            const legacy = await this.recoverLegacyAttempts(
                pk,
                recovery,
                false,
            )

            return legacy.retryAt === undefined ? 'done' : { retryAt: legacy.retryAt }
        }

        if (recovery.state === 'missing') {
            try {
                await this.expire(
                    pk,
                    meta,
                    recovery,
                )
            } catch (error) {
                if (!isTransactionConditionalCheckFailure(error))
                    throw error
            }

            return 'defer'
        }

        const session = conversationSessionState(meta)
        const isLead = session.leadParticipantId === job.participantId
        const {
            policy,
            revision: preferenceRevision,
        } = await this.policy(meta, recovery.binding)

        // Pause blocks new stops for a missing lead. A stop the runner
        // already confirmed still needs to settle its original attempt.
        const legacy = await this.recoverLegacyAttempts(
            pk,
            recovery,
            !isLead || policy?.onLeadLoss === 'takeover',
        )

        if (!isLead) {
            if (recovery.promotedAt !== undefined) {
                const wake = await this.wakePromotedWork(
                    pk,
                    meta,
                    recovery,
                )

                if (wake === 'defer')
                    return wake
            }

            return legacy.retryAt === undefined ? 'done' : { retryAt: legacy.retryAt }
        }

        // A confirmed exit changed the metadata this pass read.
        if (legacy.changed)
            return 'defer'

        const nextCheck = Math.max(recovery.retryAt ?? 0, recovery.claimUntil ?? 0)

        if (nextCheck > this.ports.now())
            return { retryAt: legacy.retryAt === undefined ? nextCheck : Math.min(nextCheck, legacy.retryAt) }

        if (policy?.onLeadLoss !== 'takeover') {
            if (['waiting-for-candidate', 'launching'].some(state => state === meta.sessionRecovery?.state))
                await this.writeRecovery(
                    pk,
                    meta,
                    this.publicRecovery(
                        recovery,
                        'paused',
                        'CONVERSATION_RECOVERY_PAUSED',
                    ),
                    [this.preferenceRevisionFence(meta.ownerUserId, preferenceRevision)],
                )

            return 'done'
        }

        const claimed = await this.claimRecovery(pk, recovery)

        if (!claimed)
            return 'defer'

        const claimCondition = (now: number): ClaimCondition => ({
            conditionExpression: '#token = :token AND #until > :now',
            expressionAttributeNames: {
                '#token': 'claimToken',
                '#until': 'claimUntil',
            },
            expressionAttributeValues: {
                ':token': claimed.claimToken,
                ':now': now,
            },
        })
        const claimFence = (now: number): TransactOperation => ({
            type: 'check',
            tableName: this.repository.tableName,
            key: {
                pk,
                sk: recoveryKey(claimed.binding),
            },
            ...claimCondition(now),
        })
        const candidate = await this.candidate(
            pk,
            meta,
            recovery.binding,
            policy,
        )

        if (candidate)
            return await this.promoteAndRecover(
                pk,
                meta,
                claimed,
                candidate,
                preferenceRevision,
                claimCondition,
            )

        const launch = await this.ports.launchTakeover?.(
            meta,
            recovery.binding,
            claimFence,
        )
        const current = await this.repository.read<ConversationMeta>(pk, 'META')

        if (
            !current
            || !isConversationGenerationOpen(current, session.sessionGeneration)
            || conversationSessionState(current).leadRevision !== session.leadRevision
            || current.sessionRecovery?.missingAt !== recovery.missingAt
        )
            return 'done'

        const currentPolicy = await this.policy(current, recovery.binding)

        if (currentPolicy.policy?.onLeadLoss !== 'takeover')
            return 'defer'

        // A launched participant became available after the first selection,
        // so select again now instead of waiting for the next check.
        const ready = launch?.readyParticipantId
            ? await this.candidate(
                pk,
                current,
                recovery.binding,
                currentPolicy.policy,
            )
            : undefined

        if (ready)
            return await this.promoteAndRecover(
                pk,
                current,
                claimed,
                ready,
                currentPolicy.revision,
                claimCondition,
            )

        const reason = launch?.reason ?? (launch?.status === 'launched' ? undefined : 'CONVERSATION_TAKEOVER_CANDIDATE_UNAVAILABLE')
        const state = launch?.status === 'waiting'
            || !launch
            ? 'waiting-for-candidate'
            : 'launching'
        const now = this.ports.now()
        const retryCount = Math.min(claimed.retryCount ?? 0, 5)
        const retryAt = now + Math.min(takeoverRetryMs * 2 ** retryCount, maxTakeoverRetryMs)
        const {
            claimToken: _claimToken,
            claimUntil: _claimUntil,
            ...pending
        } = claimed
        const retry: TransactOperation = {
            ...this.repository.replace(
                pk,
                recoveryKey(pending.binding),
                {
                    ...pending,
                    retryAt,
                    retryCount: retryCount + 1,
                },
            ),
            ...claimCondition(now),
        }

        if (
            current.sessionRecovery.state !== state
            || current.sessionRecovery.reason !== reason
        )
            await this.writeRecovery(
                pk,
                current,
                this.publicRecovery(
                    pending,
                    state,
                    reason,
                ),
                [retry],
            )
        else
            await this.repository.commit([retry])

        return { retryAt }
    }

    // Promotion commits a distinct dispatch for the former lead's jobs.
    // A stale delivery of the original recovery job cannot remove it.
    private async promoteAndRecover(
        pk: string,
        meta: ConversationMeta,
        claimed: ClaimedRecovery,
        candidate: {
            participantId: string
            binding?: BoundRunnerParticipant
            fundingFence?: TransactOperation
        },
        preferenceRevision: number | undefined,
        claimCondition: (now: number) => ClaimCondition,
    ): Promise<ConversationDispatchResult> {
        const session = conversationSessionState(meta)
        const now = this.ports.now()
        const recovery = this.recoveryDispatch(meta, claimed)

        if (!recovery)
            return 'defer'

        const wake = {
            ...recovery,
            jobId: `${recovery.jobId}-promote-${session.leadRevision + 1}`,
        }
        const due = {
            ...wake,
            dueAt: now,
        }
        const event = this.event(
            meta,
            'session.lead.changed',
            {
                leadParticipantId: candidate.participantId,
                leadRevision: session.leadRevision + 1,
                sessionGeneration: session.sessionGeneration,
            },
        )
        const {
            sessionRecovery: _recovery,
            ...kept
        } = meta
        const {
            claimToken: _claimToken,
            claimUntil: _claimUntil,
            ...released
        } = claimed

        try {
            await this.commitEvent(
                pk,
                meta,
                {
                    ...kept,
                    leadParticipantId: candidate.participantId,
                    leadRevision: session.leadRevision + 1,
                },
                event,
                [
                    this.preferenceRevisionFence(meta.ownerUserId, preferenceRevision),
                    {
                        ...this.repository.replace(
                            pk,
                            recoveryKey(released.binding),
                            {
                                ...released,
                                promotedTo: candidate.participantId,
                                promotedAt: now,
                            } satisfies RecoveryRecord,
                        ),
                        ...claimCondition(now),
                    },
                    ...(candidate.fundingFence ? [candidate.fundingFence] : []),
                    ...(candidate.binding ? [runnerBindingAdmissionFence(
                        this.repository,
                        pk,
                        candidate.binding,
                        now,
                    )] : []),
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
                ],
            )
        } catch (error) {
            if (!isTransactionConditionalCheckFailure(error))
                throw error

            return 'defer'
        }

        this.ports.dispatchScheduled(now)

        return 'done'
    }

    private async wakePromotedWork(
        pk: string,
        meta: ConversationMeta,
        recovery: RecoveryRecord,
    ): Promise<'done' | 'defer'> {
        if (recovery.promotionWakeCompleted)
            return 'done'

        const { binding } = recovery
        const after = recovery.promotionWakeCursor
        const now = this.ports.now()
        const page = await this.repository.query<StoredDispatch>(
            pk,
            `DISPATCH#expiry-${binding.sessionGeneration}-`,
            {
                after,
                limit: promotionWakeLimit,
            },
        )
        const wakes = page.items.flatMap(stored => {
            const {
                pk: _pk,
                sk: _sk,
                ...job
            } = stored

            if (
                job.purpose !== 'attempt-expiry'
                || job.participantId !== binding.participantId
                || job.sessionGeneration !== binding.sessionGeneration
            )
                return []

            const due = {
                ...job,
                dueAt: now,
            }

            return [this.repository.replace(
                conversationDuePartition(job.conversationAssetId),
                conversationDueKey(due),
                due,
            )]
        })
        const {
            promotionWakeCursor: _cursor,
            ...record
        } = recovery
        const write = this.repository.replace(
            pk,
            recoveryKey(binding),
            {
                ...record,
                promotedAt: record.promotedAt ?? now,
                promotedTo: record.promotedTo ?? conversationSessionState(meta).leadParticipantId,
                ...(page.cursor ? { promotionWakeCursor: page.cursor } : { promotionWakeCompleted: true }),
            } satisfies RecoveryRecord,
        )

        try {
            await this.repository.commit([
                this.repository.revisionFence(pk, meta.revision),
                {
                    ...write,
                    conditionExpression: `#missing = :missing AND #state = :state AND attribute_not_exists(#completed) AND ${after === undefined ? 'attribute_not_exists(#cursor)' : '#cursor = :cursor'}`,
                    expressionAttributeNames: {
                        '#missing': 'missingAt',
                        '#state': 'state',
                        '#completed': 'promotionWakeCompleted',
                        '#cursor': 'promotionWakeCursor',
                    },
                    expressionAttributeValues: {
                        ':missing': recovery.missingAt,
                        ':state': 'expired',
                        ...(after === undefined ? {} : { ':cursor': after }),
                    },
                },
                ...wakes,
            ])
        } catch (error) {
            if (!isTransactionConditionalCheckFailure(error))
                throw error

            return 'defer'
        }

        if (wakes.length)
            this.ports.dispatchScheduled(now)

        return page.cursor ? 'defer' : 'done'
    }

    // Confirms the exit of each legacy attempt the participant owned when it
    // went missing. Returns when to check again for any exit that is still
    // unconfirmed, and whether a confirmation changed the metadata.
    private async recoverLegacyAttempts(
        pk: string,
        recovery: RecoveryRecord,
        allowNewStop: boolean,
    ): Promise<{
        retryAt?: number
        changed: boolean
    }> {
        const exit = await this.legacyExit(pk, recovery)
        const result = exit
            && (allowNewStop || exit.stopConfirmedAt !== undefined)
            ? await this.recoverLegacyAttempt(
                pk,
                recovery,
                exit,
            )
            : undefined

        return {
            ...(typeof result === 'number' && { retryAt: result }),
            changed: result === 'recovered',
        }
    }

    private async legacyExit(
        pk: string,
        recovery: RecoveryRecord,
    ): Promise<LegacyAttemptExit | undefined> {
        const {
            binding,
            legacyExitAttemptId,
        } = recovery

        if (!legacyExitAttemptId)
            return undefined

        return await this.repository.read<LegacyAttemptExit>(
            pk,
            legacyExitKey({
                sessionGeneration: binding.sessionGeneration,
                participantId: binding.participantId,
                attemptId: legacyExitAttemptId,
            }),
        )
    }

    // Recovers one legacy attempt after its runner instance confirms it
    // stopped. The attempt must still carry the owner, epoch and generation
    // recorded at expiry. Without that proof it keeps its unknown outcome.
    private async recoverLegacyAttempt(
        pk: string,
        recovery: RecoveryRecord,
        exit: LegacyAttemptExit,
    ): Promise<'recovered' | number | undefined> {
        const { binding } = recovery
        const now = this.ports.now()
        const nextCheck = Math.max(exit.retryAt ?? 0, exit.claimUntil ?? 0)

        if (
            exit.stopConfirmedAt === undefined
            && nextCheck > now
        )
            return nextCheck

        const key = legacyExitKey(exit)
        const attemptKey = conversationSessionKeys.attempt(exit.taskId, exit.attemptId)
        const [meta, attempt, participant] = await Promise.all([
            this.repository.read<ConversationMeta>(pk, 'META'),
            this.repository.read<ConversationTaskAttempt>(pk, attemptKey),
            this.repository.read<ConversationParticipant>(
                pk,
                conversationSessionKeys.participant(exit.participantId),
            ),
        ])

        // A closed generation stops its whole tree through session cleanup.
        if (
            !meta
            || !isConversationGenerationOpen(meta, exit.sessionGeneration)
        )
            return undefined

        // A participant that reconnected, a changed instance or an attempt
        // that moved on leaves no exit to prove.
        if (
            exit.runnerId !== binding.runnerId
            || exit.instanceId !== binding.instanceId
            || exit.sessionGeneration !== binding.sessionGeneration
            || exit.participantId !== binding.participantId
            || (attempt?.runnerProfile && attempt.runnerProfile.runnerId !== binding.runnerId)
            || (participant?.state === 'available' && exit.stopConfirmedAt === undefined)
            || attempt?.state !== 'outcome-unknown'
            || attempt.participantId !== exit.participantId
            || attempt.sessionGeneration !== exit.sessionGeneration
            || attempt.ownerId !== exit.ownerId
            || attempt.ownershipEpoch !== exit.ownershipEpoch
        ) {
            await this.repository.commit([this.repository.remove(pk, key)])

            return undefined
        }

        const confirmed = exit.stopConfirmedAt === undefined ? await this.stopLegacyAttempt(
            pk,
            meta,
            recovery,
            exit,
        ) : exit

        if (typeof confirmed === 'number')
            return confirmed

        const confirmedAt = confirmed?.stopConfirmedAt

        if (confirmedAt === undefined)
            return undefined

        const current = await this.repository.read<ConversationMeta>(pk, 'META')

        if (
            !current
            || !isConversationGenerationOpen(current, exit.sessionGeneration)
        )
            return undefined

        const task = attempt.turnId ? undefined : await this.repository.read<ConversationTask>(
            pk,
            conversationSessionKeys.task(attempt.taskId),
        )
        const ended: ConversationTaskAttempt = {
            ...attempt,
            state: 'unexpectedly-terminated',
            terminationReason: 'heartbeat-expired',
            terminationRequestedAt: attempt.terminationRequestedAt ?? exit.createdAt,
            terminationConfirmedAt: confirmedAt,
            ...(exit.leadAtTermination && { leadAtTermination: true }),
            updatedAt: confirmedAt,
        }
        const job: ConversationDispatch = {
            purpose: 'attempt-expiry',
            jobId: expiryJobId(exit.sessionGeneration, exit.attemptId),
            organizationId: meta.organizationId,
            workspaceId: meta.workspaceId,
            conversationAssetId: meta.conversationAssetId,
            userId: exit.userId,
            participantId: exit.participantId,
            sessionGeneration: exit.sessionGeneration,
            attemptId: exit.attemptId,
            taskId: exit.taskId,
            runnerId: exit.runnerId,
            runnerInstanceId: exit.instanceId,
            turnId: exit.turnId ?? '',
            dueAt: confirmedAt,
            ...(exit.account && { account: exit.account }),
        }

        try {
            await this.commitEvent(
                pk,
                current,
                current,
                this.event(
                    current,
                    'session.attempt.changed',
                    {
                        taskId: ended.taskId,
                        attemptId: ended.attemptId,
                        participantId: ended.participantId,
                        state: 'unexpectedly-terminated',
                        ...(ended.turnId ? { turnId: ended.turnId } : {}),
                    },
                ),
                [
                    {
                        ...this.repository.remove(pk, key),
                        conditionExpression: '#created = :created AND #confirmed = :confirmed',
                        expressionAttributeNames: {
                            '#created': 'createdAt',
                            '#confirmed': 'stopConfirmedAt',
                        },
                        expressionAttributeValues: {
                            ':created': exit.createdAt,
                            ':confirmed': confirmedAt,
                        },
                    },
                    {
                        ...this.repository.replace(
                            pk,
                            attemptKey,
                            ended,
                        ),
                        conditionExpression: '#state = :state AND #owner = :owner AND #epoch = :epoch',
                        expressionAttributeNames: {
                            '#state': 'state',
                            '#owner': 'ownerId',
                            '#epoch': 'ownershipEpoch',
                        },
                        expressionAttributeValues: {
                            ':state': 'outcome-unknown',
                            ':owner': exit.ownerId,
                            ':epoch': exit.ownershipEpoch,
                        },
                    },
                    ...(task?.currentAttemptId === attempt.attemptId
                        && task.state === 'outcome-unknown'
                        ? [this.repository.replace(
                            pk,
                            conversationSessionKeys.task(task.taskId),
                            {
                                ...task,
                                state: 'failed',
                                updatedAt: confirmedAt,
                            } satisfies ConversationTask,
                        )]
                        : []),
                    this.repository.replace(
                        pk,
                        `DISPATCH#${job.jobId}`,
                        job,
                    ),
                    this.repository.replace(
                        conversationDuePartition(job.conversationAssetId),
                        conversationDueKey(job),
                        job,
                    ),
                ],
            )
        } catch (error) {
            if (!isTransactionConditionalCheckFailure(error))
                throw error

            return now + takeoverRetryMs
        }

        this.ports.dispatchScheduled(confirmedAt)

        return 'recovered'
    }

    private async stopLegacyAttempt(
        pk: string,
        meta: ConversationMeta,
        recovery: RecoveryRecord,
        exit: LegacyAttemptExit,
    ): Promise<LegacyAttemptExit | number | undefined> {
        const now = this.ports.now()
        const { binding } = recovery
        const isLead = conversationSessionState(meta).leadParticipantId === exit.participantId
        const decision = isLead ? await this.policy(meta, binding) : undefined

        if (
            isLead
            && decision?.policy?.onLeadLoss !== 'takeover'
        )
            return now + takeoverRetryMs

        const wake = this.recoveryDispatch(meta, recovery)

        if (!wake)
            return undefined

        const key = legacyExitKey(exit)
        const {
            claimToken: _token,
            claimUntil: _until,
            ...unclaimed
        } = exit
        const claimed = {
            ...unclaimed,
            stopRequestedAt: exit.stopRequestedAt ?? now,
            claimToken: randomUUID(),
            claimUntil: now + AGENT_OWNER_LEASE_MS,
        }

        try {
            await this.repository.commit([
                this.repository.revisionFence(pk, meta.revision),
                ...(decision ? [this.preferenceRevisionFence(meta.ownerUserId, decision.revision)] : []),
                {
                    ...this.repository.replace(
                        pk,
                        key,
                        claimed,
                    ),
                    conditionExpression: '#created = :created AND attribute_not_exists(#confirmed) AND (attribute_not_exists(#until) OR #until <= :now) AND (attribute_not_exists(#retry) OR #retry <= :now)',
                    expressionAttributeNames: {
                        '#created': 'createdAt',
                        '#confirmed': 'stopConfirmedAt',
                        '#until': 'claimUntil',
                        '#retry': 'retryAt',
                    },
                    expressionAttributeValues: {
                        ':created': exit.createdAt,
                        ':now': now,
                    },
                },
            ])
        } catch (error) {
            if (!isTransactionConditionalCheckFailure(error))
                throw error

            return now + takeoverRetryMs
        }

        const stopped = await this.ports.stopInstance(
            scopeFor(meta, exit.participantId),
            false,
            {
                runnerId: exit.runnerId,
                instanceId: exit.instanceId,
            },
        )

        if (stopped.status !== 'delivered') {
            const retryAt = now + retryDelay(exit.retryCount ?? 0)

            try {
                await this.repository.commit([{
                    ...this.repository.replace(
                        pk,
                        key,
                        {
                            ...unclaimed,
                            stopRequestedAt: claimed.stopRequestedAt,
                            retryCount: (exit.retryCount ?? 0) + 1,
                            retryAt,
                        } satisfies LegacyAttemptExit,
                    ),
                    conditionExpression: '#token = :token',
                    expressionAttributeNames: { '#token': 'claimToken' },
                    expressionAttributeValues: { ':token': claimed.claimToken },
                }])
            } catch (error) {
                if (!isTransactionConditionalCheckFailure(error))
                    throw error

                return undefined
            }

            return retryAt
        }

        // Keep the stop receipt even if the lead or recovery policy changes
        // during the runner call. A distinct job settles that receipt without
        // issuing another stop, including when the first recovery job ended.
        const stopConfirmedAt = this.ports.now()
        const completion = {
            ...wake,
            jobId: `${wake.jobId}-confirm-${exit.attemptId}`,
        }
        const due = {
            ...completion,
            dueAt: stopConfirmedAt,
        }

        try {
            await this.repository.commit([
                {
                    type: 'update',
                    tableName: this.repository.tableName,
                    key: {
                        pk,
                        sk: key,
                    },
                    conditionExpression: '#created = :created AND #instance = :instance AND attribute_not_exists(#confirmed)',
                    updateExpression: 'SET #confirmed = :confirmed REMOVE #token, #until, #retry',
                    expressionAttributeNames: {
                        '#created': 'createdAt',
                        '#instance': 'instanceId',
                        '#confirmed': 'stopConfirmedAt',
                        '#token': 'claimToken',
                        '#until': 'claimUntil',
                        '#retry': 'retryAt',
                    },
                    expressionAttributeValues: {
                        ':created': exit.createdAt,
                        ':instance': exit.instanceId,
                        ':confirmed': stopConfirmedAt,
                    },
                },
                this.repository.put(
                    pk,
                    `DISPATCH#${completion.jobId}`,
                    completion,
                ),
                this.repository.put(
                    conversationDuePartition(completion.conversationAssetId),
                    conversationDueKey(due),
                    due,
                ),
            ])
        } catch (error) {
            if (!isTransactionConditionalCheckFailure(error))
                throw error

            return await this.repository.read<LegacyAttemptExit>(pk, key)
        }

        this.ports.dispatchScheduled(stopConfirmedAt)

        return {
            ...unclaimed,
            stopRequestedAt: claimed.stopRequestedAt,
            stopConfirmedAt,
        }
    }

    private async claimRecovery(
        pk: string,
        record: RecoveryRecord,
    ): Promise<ClaimedRecovery | undefined> {
        const now = this.ports.now()
        const claimed = {
            ...record,
            claimToken: randomUUID(),
            claimUntil: now + AGENT_OWNER_LEASE_MS,
        }

        try {
            await this.repository.commit([{
                ...this.repository.replace(
                    pk,
                    recoveryKey(record.binding),
                    claimed,
                ),
                conditionExpression: `#missing = :missing AND #state = :expired AND (attribute_not_exists(#until) OR #until <= :now) AND ${record.retryAt === undefined ? 'attribute_not_exists(#retry)' : '#retry = :retry'}`,
                expressionAttributeNames: {
                    '#missing': 'missingAt',
                    '#state': 'state',
                    '#until': 'claimUntil',
                    '#retry': 'retryAt',
                },
                expressionAttributeValues: {
                    ':missing': record.missingAt,
                    ':expired': 'expired',
                    ':now': now,
                    ...(record.retryAt === undefined ? {} : { ':retry': record.retryAt }),
                },
            }])
        } catch (error) {
            if (isTransactionConditionalCheckFailure(error))
                return undefined

            throw error
        }

        return claimed
    }

    private recoveryDispatch(
        meta: ConversationMeta,
        recovery: RecoveryRecord,
    ): ConversationDispatch | undefined {
        if (recovery.dueAt === undefined)
            return undefined

        const scope = scopeFor(meta, recovery.binding.participantId)

        return {
            purpose: 'session-recovery',
            jobId: `recovery-${scope.sessionGeneration}-${scope.participantId}-${recovery.missingAt}`,
            ...scope,
            userId: meta.ownerUserId,
            turnId: '',
            dueAt: recovery.dueAt,
        }
    }

    private async restoreRecoveryDispatch(
        pk: string,
        meta: ConversationMeta,
        recovery: RecoveryRecord,
    ): Promise<void> {
        if (
            meta.sessionRecovery?.participantId !== recovery.binding.participantId
            || meta.sessionRecovery.missingAt !== recovery.missingAt
            || (meta.sessionRecovery.state !== 'waiting-for-candidate' && meta.sessionRecovery.state !== 'launching')
            || conversationSessionState(meta).leadParticipantId !== recovery.binding.participantId
        )
            return

        const job = this.recoveryDispatch(meta, recovery)

        if (
            !job
            || (await this.repository.read(pk, `DISPATCH#${job.jobId}`))
        )
            return

        await this.repository.commit([
            {
                type: 'check',
                tableName: this.repository.tableName,
                key: {
                    pk,
                    sk: 'META',
                },
                conditionExpression: '#revision = :revision',
                expressionAttributeNames: { '#revision': 'revision' },
                expressionAttributeValues: { ':revision': meta.revision },
            },
            ...this.recoveryDispatchRows(pk, job),
        ])
        this.ports.dispatchScheduled(job.dueAt)
    }

    private recoveryDispatchRows(
        pk: string,
        job: ConversationDispatch,
    ): TransactOperation[] {
        return [
            this.repository.put(
                pk,
                `DISPATCH#${job.jobId}`,
                job,
            ),
            this.repository.put(
                conversationDuePartition(job.conversationAssetId),
                conversationDueKey(job),
                job,
            ),
        ]
    }

    readonly terminate = async (
        meta: ConversationMeta,
        intent: ConversationSessionIntent,
    ): Promise<StopOutcome> => {
        const pk = conversationPartition(meta.organizationId, meta.conversationAssetId)
        const generation = conversationSessionState(meta).sessionGeneration

        if (intent.sessionGeneration !== generation)
            return { status: 'delivered' }

        const clear = intent.kind === 'clear'

        if (
            (clear && meta.sessionClearedAt !== undefined)
            || (!clear && !intent.participantId && meta.sessionStoppedAt !== undefined)
        )
            return { status: 'delivered' }

        if (
            (!intent.participantId && meta.sessionClosedAt === undefined)
            || (clear && meta.sessionClearRequestedAt === undefined)
        )
            return stopPending('CONVERSATION_STOP_SCOPE_UNCONFIRMED')

        // Once fenced, blank the saved document even if a disconnected runner
        // still has state to erase. The same cleanup job keeps retrying stops.
        const blankVersion = clear ? await this.ports.blankProjection(meta) : undefined
        const participants = await this.roster(pk, generation)
        const ids = new Set(
            intent.participantId ? [intent.participantId] : [
                CONVERSATION_DEFAULT_PARTICIPANT_ID,
                ...participants.map(participant => participant.participantId),
            ],
        )

        for (let size = 0; size !== ids.size;) {
            size = ids.size

            for (const participant of participants)
                if (
                    participant.spawnedBy
                    && ids.has(participant.spawnedBy.participantId)
                )
                    ids.add(participant.participantId)
        }

        let pending: string | undefined

        for (const id of ids) {
            const key = stopKey(
                generation,
                id,
                clear,
            )

            if (await this.repository.read(pk, key))
                continue

            const participant = participants.find(row => row.participantId === id)

            if (
                participant
                && !['terminating', 'terminated'].includes(participant.state)
            )
                await this.revoke(
                    pk,
                    meta,
                    participant,
                )

            const stopped = await this.ports.stopInstance(
                scopeFor(meta, id),
                clear,
            )

            if (stopped.status !== 'delivered') {
                pending ??= stopped.reason ?? 'CONVERSATION_STOP_UNCONFIRMED'

                continue
            }

            const now = this.ports.now()
            await this.repository.commit([
                this.repository.replace(
                    pk,
                    key,
                    {
                        participantId: id,
                        stoppedAt: now,
                    },
                ),
                ...(participant
                    && participant.state !== 'terminated'
                    ? [this.repository.replace(
                        pk,
                        conversationSessionKeys.participant(id),
                        {
                            ...participant,
                            state: 'terminated',
                            updatedAt: now,
                        } satisfies ConversationParticipant,
                    )]
                    : []),
            ])
        }

        if (pending)
            return stopPending(pending)

        if (clear)
            await this.clearHistory(
                pk,
                meta,
                intent,
                blankVersion,
            )
        else if (!intent.participantId)
            await this.finishClose(pk, meta)

        return { status: 'delivered' }
    }

    private async revoke(
        pk: string,
        meta: ConversationMeta,
        participant: ConversationParticipant,
    ): Promise<void> {
        const current = await this.repository.read<ConversationMeta>(pk, 'META')
        const generation = participant.sessionGeneration

        if (
            !current
            || conversationSessionState(current).sessionGeneration !== generation
        )
            throw new Error('STALE_CONVERSATION_SESSION')

        const now = this.ports.now()
        const changed = {
            ...participant,
            state: 'terminating',
            updatedAt: now,
        } satisfies ConversationParticipant
        const key = conversationSessionKeys.execution(participant.participantId)
        const execution = await this.repository.read<ConversationParticipantExecution>(pk, key)
        await this.commitEvent(
            pk,
            current,
            current,
            this.event(
                current,
                'session.participant.changed',
                changed,
            ),
            [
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
                        leaseExpiresAt: now,
                        updatedAt: now,
                    },
                    execution.revision,
                )] : []),
            ],
        )
    }

    private async finishClose(
        pk: string,
        meta: ConversationMeta,
    ): Promise<void> {
        const current = await this.repository.read<ConversationMeta>(pk, 'META')

        if (
            !current
            || current.sessionStoppedAt !== undefined
            || current.sessionClearRequestedAt !== undefined
        )
            return

        const now = this.ports.now()
        const run = current.run
            && !['completed', 'failed', 'stopped'].includes(current.run.state)
            ? {
                ...current.run,
                state: 'stopped' as const,
                updatedAt: now,
            }
            : undefined
        const turn = run ? await this.repository.read<ConversationTurn>(pk, `TURN#${run.turnId}`) : undefined
        await this.commitEvent(
            pk,
            current,
            {
                ...current,
                sessionStoppedAt: now,
                ...(run ? { run } : {}),
            },
            this.event(
                current,
                'session.lifecycle.changed',
                {
                    state: 'closed',
                    sessionGeneration: conversationSessionState(meta).sessionGeneration,
                },
            ),
            [
                ...(run ? [this.repository.replace(
                    pk,
                    `RUN#${run.runId}`,
                    run,
                )] : []),
                ...(turn ? [this.repository.replace(
                    pk,
                    `TURN#${turn.turnId}`,
                    {
                        ...turn,
                        state: 'stopped',
                    } satisfies ConversationTurn,
                )] : []),
            ],
        )
    }

    private async missing(
        pk: string,
        meta: ConversationMeta,
        participant: ConversationParticipant,
        binding: BoundRunnerParticipant,
    ): Promise<void> {
        const now = this.ports.now()
        const { policy } = await this.policy(meta, binding)
        const dueAt = policy ? now + policy.graceMs : undefined
        const record: RecoveryRecord = {
            binding,
            missingAt: now,
            ...(dueAt === undefined ? {} : { dueAt }),
            state: 'missing',
        }
        const scope = scopeFor(meta, participant.participantId)
        const executionKey = conversationSessionKeys.execution(participant.participantId)
        const execution = await this.repository.read<ConversationParticipantExecution>(pk, executionKey)
        const currentLead = conversationSessionState(meta).leadParticipantId === participant.participantId
        const recovery = this.publicRecovery(
            record,
            dueAt === undefined ? 'paused' : 'grace',
            dueAt === undefined ? 'CONVERSATION_RECOVERY_PREFERENCES_REQUIRED' : undefined,
        )
        const changed = {
            ...participant,
            state: 'disconnected',
            updatedAt: now,
        } satisfies ConversationParticipant
        const event = this.event(
            meta,
            'session.participant.changed',
            changed,
        )
        const job = this.recoveryDispatch(meta, record)
        const operations = [
            this.repository.put(
                pk,
                recoveryKey(scope),
                record,
            ),
            this.repository.replace(
                pk,
                conversationSessionKeys.participant(participant.participantId),
                changed,
            ),
            ...(execution?.activeAttemptId
                && execution.heartbeatIntervalMs === undefined
                ? [this.repository.put(
                    pk,
                    executionKey,
                    {
                        ...execution,
                        revision: execution.revision + 1,
                        leaseExpiresAt: now,
                        recoveryUntil: dueAt ?? null,
                        updatedAt: now,
                    } satisfies ConversationParticipantExecution,
                    execution.revision,
                )]
                : []),
            ...(job ? this.recoveryDispatchRows(pk, job) : []),
        ]
        await this.commitEvent(
            pk,
            meta,
            {
                ...meta,
                ...(currentLead ? { sessionRecovery: recovery } : {}),
            },
            event,
            operations,
        )

        if (job)
            this.ports.dispatchScheduled(job.dueAt)
    }

    private async recovered(
        pk: string,
        meta: ConversationMeta,
        participant: ConversationParticipant,
        recovery: RecoveryRecord,
    ): Promise<void> {
        const now = this.ports.now()
        const key = conversationSessionKeys.execution(participant.participantId)
        const execution = await this.repository.read<ConversationParticipantExecution>(pk, key)
        const withinGrace = recovery.dueAt === undefined || recovery.dueAt > now
        const exit = await this.legacyExit(pk, recovery)

        // A remote stop could still complete after the request timed out.
        // Keep the instance out of service until that stop is reconciled.
        if (exit?.stopRequestedAt !== undefined)
            return

        const stopFence: TransactOperation | undefined = exit && {
            type: 'check',
            tableName: this.repository.tableName,
            key: {
                pk,
                sk: legacyExitKey(exit),
            },
            conditionExpression: 'attribute_not_exists(#stop)',
            expressionAttributeNames: { '#stop': 'stopRequestedAt' },
        }

        const affectedLead = conversationSessionState(meta).leadParticipantId === participant.participantId
        const policy = affectedLead
            && recovery.state === 'expired'
            ? (await this.policy(meta, recovery.binding)).policy
            : undefined
        const continueTakeover = policy?.onLeadLoss === 'takeover'
        const retainHandoff = !withinGrace
            && recovery.promotedAt !== undefined
            && !recovery.promotionWakeCompleted

        if (
            continueTakeover
            || (participant.state === 'available' && retainHandoff)
        )
            return

        const changed = {
            ...participant,
            state: 'available',
            updatedAt: now,
        } satisfies ConversationParticipant
        const {
            sessionRecovery,
            ...kept
        } = meta
        const currentRecovery = sessionRecovery?.participantId === participant.participantId
        const release = execution
            && withinGrace
            && execution.heartbeatIntervalMs === undefined
            ? this.repository.put(
                pk,
                key,
                {
                    ...execution,
                    revision: execution.revision + 1,
                    leaseExpiresAt: execution.activeAttemptId ? now + AGENT_OWNER_LEASE_MS : now,
                    recoveryUntil: undefined,
                    updatedAt: now,
                } satisfies ConversationParticipantExecution,
                execution.revision,
            )
            : undefined

        await this.commitEvent(
            pk,
            meta,
            {
                ...kept,
                ...(sessionRecovery
                    && !currentRecovery
                    ? { sessionRecovery }
                    : {}),
            },
            this.event(
                meta,
                'session.participant.changed',
                changed,
            ),
            [
                this.repository.replace(
                    pk,
                    conversationSessionKeys.participant(participant.participantId),
                    changed,
                ),
                ...(retainHandoff ? [] : [this.repository.remove(
                    pk,
                    recoveryKey(recovery.binding),
                )]),
                ...(release ? [release] : []),
                ...(stopFence ? [stopFence] : []),
            ],
        )
    }

    private async expire(
        pk: string,
        meta: ConversationMeta,
        recovery: RecoveryRecord,
    ): Promise<void> {
        const now = this.ports.now()
        const scope = recovery.binding
        const key = conversationSessionKeys.execution(scope.participantId)
        const execution = await this.repository.read<ConversationParticipantExecution>(pk, key)
        const hasHeartbeat = execution?.heartbeatIntervalMs !== undefined
        const recordedAttempt = !hasHeartbeat
            && execution?.activeTaskId
            && execution.activeAttemptId
            ? await this.repository.read<ConversationTaskAttempt>(
                pk,
                conversationSessionKeys.attempt(execution.activeTaskId, execution.activeAttemptId),
            )
            : undefined
        const active = recordedAttempt?.ownerId
            && recordedAttempt.ownerId === execution?.ownerId
            && recordedAttempt.ownershipEpoch !== undefined
            && recordedAttempt.ownershipEpoch === execution.ownershipEpoch
            && recordedAttempt.sessionGeneration === scope.sessionGeneration
            && recordedAttempt.participantId === scope.participantId
            && (!recordedAttempt.runnerProfile || recordedAttempt.runnerProfile.runnerId === scope.runnerId)
            ? recordedAttempt
            : undefined
        const task = active
            && !active.turnId
            ? await this.repository.read<ConversationTask>(
                pk,
                conversationSessionKeys.task(active.taskId),
            )
            : undefined
        const session = conversationSessionState(meta)
        const { policy } = await this.policy(meta, scope)
        const next = this.publicRecovery(
            recovery,
            policy?.onLeadLoss === 'takeover' ? 'waiting-for-candidate' : 'paused',
            policy?.onLeadLoss === 'takeover' ? undefined : 'CONVERSATION_RECOVERY_PAUSED',
        )
        const isLead = session.leadParticipantId === scope.participantId
        const events: ConversationEvent[] = []
        const operations: TransactOperation[] = [{
            type: 'check',
            tableName: this.repository.tableName,
            key: {
                pk,
                sk: bindingKey(scope),
            },
            conditionExpression: 'attribute_not_exists(#instance) OR (#instance = :instance AND #runner = :runner)',
            expressionAttributeNames: {
                '#instance': 'instanceId',
                '#runner': 'runnerId',
            },
            expressionAttributeValues: {
                ':instance': scope.instanceId,
                ':runner': scope.runnerId,
            },
        }]
        let legacyExitAttemptId: string | undefined

        if (isLead)
            events.push(
                this.event(
                    meta,
                    'session.recovery.changed',
                    {
                        recovery: next,
                        sessionGeneration: scope.sessionGeneration,
                    },
                ),
            )

        if (
            execution
            && !hasHeartbeat
        ) {
            const {
                activeAttemptId: _attempt,
                activeTaskId: _task,
                ownerId: _owner,
                recoveryUntil: _until,
                ...kept
            } = execution
            operations.push(
                this.repository.put(
                    pk,
                    key,
                    {
                        ...kept,
                        revision: execution.revision + 1,
                        leaseExpiresAt: now,
                        updatedAt: now,
                    },
                    execution.revision,
                ),
            )
        }

        if (active?.state === 'running') {
            operations.push(
                this.repository.replace(
                    pk,
                    conversationSessionKeys.attempt(active.taskId, active.attemptId),
                    {
                        ...active,
                        state: 'outcome-unknown',
                        updatedAt: now,
                    } satisfies ConversationTaskAttempt,
                ),
            )
            events.push(
                this.event(
                    {
                        ...meta,
                        eventSeq: meta.eventSeq + events.length,
                    },
                    'session.attempt.changed',
                    {
                        taskId: active.taskId,
                        attemptId: active.attemptId,
                        participantId: scope.participantId,
                        state: 'outcome-unknown',
                        ...(active.turnId ? { turnId: active.turnId } : {}),
                    },
                ),
            )
        }

        const turn = active?.turnId ? await this.repository.read<ConversationTurn>(pk, `TURN#${active.turnId}`) : undefined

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

        const original = active?.intentSeq === undefined ? undefined : await this.repository.read<ConversationStoredSessionIntent>(
            pk,
            conversationSessionKeys.intent(active.intentSeq),
        )
        const recoveryUserId = turn?.userId ?? original?.actorUserId

        if (
            active?.state === 'running'
            && active.ownerId
            && active.ownershipEpoch !== undefined
            && execution?.ownerId === active.ownerId
            && execution.ownershipEpoch === active.ownershipEpoch
            && recoveryUserId
        ) {
            const exit: LegacyAttemptExit = {
                participantId: active.participantId,
                sessionGeneration: active.sessionGeneration,
                taskId: active.taskId,
                attemptId: active.attemptId,
                ...(active.turnId && { turnId: active.turnId }),
                ownerId: active.ownerId,
                ownershipEpoch: active.ownershipEpoch,
                runnerId: scope.runnerId,
                instanceId: scope.instanceId,
                ...(isLead && { leadAtTermination: true }),
                userId: recoveryUserId,
                ...(original?.account && { account: original.account }),
                createdAt: now,
            }
            operations.push(
                this.repository.put(
                    pk,
                    legacyExitKey(exit),
                    exit,
                ),
            )
            legacyExitAttemptId = exit.attemptId
        }

        operations.push(
            this.repository.replace(
                pk,
                recoveryKey(scope),
                {
                    ...recovery,
                    state: 'expired',
                    ...(legacyExitAttemptId && { legacyExitAttemptId }),
                } satisfies RecoveryRecord,
            ),
        )

        const notify = active
            && task
            && original?.actorUserId
            ? {
                intentSeq: session.sessionIntentSeq + 1,
                kind: 'notify-delegator',
                participantId: task.delegatorParticipantId,
                taskId: task.taskId,
                attemptId: active.attemptId,
                commandId: task.commandId,
                actorUserId: original.actorUserId,
                state: 'pending',
                sessionGeneration: session.sessionGeneration,
                createdAt: now,
            } satisfies ConversationSessionIntent
            : undefined

        if (notify)
            operations.push(...this.outbox.write(
                {
                    ...scope,
                    account: original?.account,
                },
                notify,
                now,
            ))

        if (
            task?.currentAttemptId === active?.attemptId
            && task
        )
            operations.push(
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

        await this.repository.commit([
            this.repository.put(
                pk,
                'META',
                {
                    ...meta,
                    ...(isLead ? { sessionRecovery: next } : {}),
                    eventSeq: meta.eventSeq + events.length,
                    sessionIntentSeq: session.sessionIntentSeq + (notify ? 1 : 0),
                    revision: meta.revision + 1,
                    updatedAt: now,
                },
                meta.revision,
            ),
            ...events.map(
                event => this.repository.put(
                    pk,
                    `EVENT#${conversationSequenceKey(event.eventSeq)}`,
                    event,
                ),
            ),
            ...operations,
        ])

        if (notify)
            this.ports.dispatchScheduled(now)

        for (const event of events)
            await this.ports.publish(event)
    }

    private async clearHistory(
        pk: string,
        meta: ConversationMeta,
        intent: ConversationSessionIntent,
        blankVersion: number | undefined,
    ): Promise<void> {
        const session = conversationSessionState(meta)
        const keep = new Set([
            'META',
            cancellationKey(session.sessionGeneration),
            conversationSessionKeys.intent(intent.intentSeq),
            `DISPATCH#intent-${intent.intentSeq}`,
        ])
        const deleteHistory = this.ports.deleteHistory ?? ((current, retained) => this.stateMaintenance.clearConversation(current, retained))
        await deleteHistory(meta, keep)
        const current = await this.repository.read<ConversationMeta>(pk, 'META')

        if (
            !current
            || current.sessionClearedAt !== undefined
        )
            return

        const dispatch = await this.repository.read<ConversationDispatch>(pk, `DISPATCH#intent-${intent.intentSeq}`)
        const now = this.ports.now()
        const event = this.event(
            current,
            'session.lifecycle.changed',
            {
                state: 'cleared',
                sessionGeneration: session.sessionGeneration,
            },
        )
        const {
            run: _run,
            delegatedBy: _delegation,
            ownerAccount: _ownerAccount,
            sessionRecovery: _recovery,
            leaseOwner: _owner,
            leaseExpiresAt: _lease,
            ...kept
        } = current
        await this.repository.commit([
            this.repository.put(
                pk,
                'META',
                {
                    ...kept,
                    title: 'Conversation',
                    leadParticipantId: CONVERSATION_DEFAULT_PARTICIPANT_ID,
                    sessionClosedAt: current.sessionClosedAt ?? now,
                    sessionClearedAt: now,
                    ...(blankVersion === undefined ? {} : { sessionBlankDocumentVersion: blankVersion }),
                    revision: current.revision + 1,
                    eventSeq: event.eventSeq,
                    updatedAt: now,
                } satisfies ConversationMeta,
                current.revision,
            ),
            this.repository.replace(
                pk,
                cancellationKey(session.sessionGeneration),
                {
                    sessionGeneration: session.sessionGeneration,
                    cancelledAt: current.sessionClosedAt ?? now,
                    clearedAt: now,
                },
            ),
            this.repository.remove(
                pk,
                conversationSessionKeys.intent(intent.intentSeq),
            ),
            this.repository.remove(pk, `DISPATCH#intent-${intent.intentSeq}`),
            ...(dispatch ? [this.repository.remove(
                conversationDuePartition(meta.conversationAssetId),
                conversationDueKey(dispatch),
            )] : []),
            this.repository.remove(
                conversationWorkspacePartition(meta.organizationId, meta.workspaceId),
                `CONVERSATION#${meta.conversationAssetId}`,
            ),
        ])
        await this.ports.publish(event)
    }

    private async roster(
        pk: string,
        generation: number,
    ): Promise<ConversationParticipant[]> {
        const participants: ConversationParticipant[] = []
        let after: string | undefined

        do {
            const page = await this.repository.query<ConversationParticipant>(
                pk,
                'PARTICIPANT#',
                { after },
            )
            participants.push(...page.items.filter(row => row.sessionGeneration === generation))
            after = page.cursor
        } while (after)

        return participants
    }

    private async candidate(
        pk: string,
        meta: ConversationMeta,
        lost: BoundRunnerParticipant,
        policy: TakeoverPolicy,
    ): Promise<{
        participantId: string
        binding?: BoundRunnerParticipant
        fundingFence?: TransactOperation
    } | undefined> {
        const session = conversationSessionState(meta)
        const participants = await this.roster(pk, session.sessionGeneration)
        const routing = await ConversationModelRouting.load(meta, this.ports.modelProfile)
        const eligibleCandidates: Array<{
            participantId: string
            binding?: BoundRunnerParticipant
            priority: number
            fundingFence?: TransactOperation
        }> = []

        for (const participant of participants) {
            if (
                participant.state !== 'available'
                || participant.participantId === lost.participantId
                || !(await isConversationParticipantTreeOpen(
                    this.repository,
                    pk,
                    meta,
                    participant.participantId,
                ))
            )
                continue

            const binding = await this.ports.resolveBinding(
                scopeFor(meta, participant.participantId),
            )

            if (
                !binding
                || binding.leaseExpiresAt <= this.ports.now()
                || !runnerSignInAllows(
                    binding,
                    meta.ownerUserId,
                    meta.ownerAccount,
                )
            )
                continue

            const quota = await this.repository.read<{ retryAt: number }>(
                pk,
                conversationQuotaProfileKey(session.sessionGeneration, binding),
            )

            if ((quota?.retryAt ?? 0) > this.ports.now())
                continue

            if (
                (binding.modelId || (participant.harness === 'custom' && binding.customProtocolVersion === 1))
                && eligible(
                    participant.harness,
                    routing.binding(binding, participant.harness),
                    policy,
                )
            )
                eligibleCandidates.push({
                    participantId: participant.participantId,
                    binding,
                    priority: routing.rankBinding(binding, participant.harness),
                })
        }

        if (!meta.nativeParticipantRevoked) {
            const candidates = await this.ports.nativeCandidates?.(meta, lost)

            for (const candidate of candidates ?? []) {
                if (eligible(
                    'lixpi',
                    routing.native(candidate.modelId),
                    policy,
                ))
                    eligibleCandidates.push({
                        ...candidate,
                        priority: routing.rank({
                            ...candidate,
                            harness: 'lixpi',
                            authMode: 'lixpi-metered',
                        }),
                    })
            }

            if (
                !this.ports.nativeCandidates
                && lost.participantId !== CONVERSATION_DEFAULT_PARTICIPANT_ID
                && eligible(
                    'lixpi',
                    undefined,
                    policy,
                )
            )
                eligibleCandidates.push({
                    participantId: CONVERSATION_DEFAULT_PARTICIPANT_ID,
                    priority: routing.rank({
                        harness: 'lixpi',
                        authMode: 'lixpi-metered',
                    }),
                })
        }

        return eligibleCandidates.sort((first, second) => first.priority - second.priority)[0]
    }

    private async policy(
        meta: ConversationMeta,
        binding: BoundRunnerParticipant,
    ): Promise<{
        policy?: AgentOrchestrationRecovery
        revision?: number
    }> {
        const preferences = await this.ports.preferences(meta.ownerUserId)

        return {
            policy: resolveAccountAgentOrchestration(preferences, binding).recovery,
            revision: preferences?.revision,
        }
    }

    private preferenceRevisionFence(
        userId: string,
        revision?: number,
    ): TransactOperation {
        return {
            type: 'check',
            tableName: getDynamoDbTableStageName(
                'USERS',
                process.env.ORG_NAME!,
                process.env.STAGE!,
            ),
            key: { userId },
            conditionExpression: revision === undefined ? 'attribute_not_exists(#prefs.#rev)' : '#prefs.#rev = :rev',
            expressionAttributeNames: {
                '#prefs': 'agentOrchestrationPreferences',
                '#rev': 'revision',
            },
            ...(revision !== undefined && { expressionAttributeValues: { ':rev': revision } }),
        }
    }

    private publicRecovery(
        record: RecoveryRecord,
        state: ConversationSessionRecovery['state'],
        reason?: string,
    ): ConversationSessionRecovery {
        return {
            participantId: record.binding.participantId,
            state,
            missingAt: record.missingAt,
            ...(record.dueAt === undefined ? {} : { dueAt: record.dueAt }),
            ...(reason ? { reason } : {}),
        }
    }

    private async writeRecovery(
        pk: string,
        meta: ConversationMeta,
        recovery: ConversationSessionRecovery,
        operations: TransactOperation[],
    ): Promise<void> {
        const event = this.event(
            meta,
            'session.recovery.changed',
            {
                recovery,
                sessionGeneration: conversationSessionState(meta).sessionGeneration,
            },
        )
        await this.commitEvent(
            pk,
            meta,
            {
                ...meta,
                sessionRecovery: recovery,
            },
            event,
            operations,
        )
    }

    private event<Kind extends ConversationEvent['type']>(
        meta: ConversationMeta,
        type: Kind,
        payload: Extract<ConversationEvent, { type: Kind }>['payload'],
    ): ConversationEvent {
        return {
            protocolVersion: 1,
            workspaceId: meta.workspaceId,
            conversationAssetId: meta.conversationAssetId,
            turnId: null,
            runId: null,
            epoch: meta.epoch,
            eventSeq: meta.eventSeq + 1,
            createdAt: this.ports.now(),
            type,
            payload,
        } as ConversationEvent
    }

    private async commitEvent(
        pk: string,
        meta: ConversationMeta,
        patch: ConversationMeta,
        event: ConversationEvent,
        operations: TransactOperation[] = [],
    ): Promise<void> {
        await this.repository.commit([
            this.repository.put(
                pk,
                'META',
                {
                    ...patch,
                    eventSeq: event.eventSeq,
                    revision: meta.revision + 1,
                    updatedAt: event.createdAt,
                } satisfies ConversationMeta,
                meta.revision,
            ),
            this.repository.put(
                pk,
                `EVENT#${conversationSequenceKey(event.eventSeq)}`,
                event,
            ),
            ...operations,
        ])
        await this.ports.publish(event)
    }

    readonly heartbeat = async (
        meta: ConversationMeta,
        participantId: string,
        profile?: {
            runnerId: string
            profileId: string
        },
    ) =>
        resolveAccountAgentOrchestration(
            await this.ports.preferences(meta.ownerUserId),
            {
                ...scopeFor(meta, participantId),
                ...profile,
            },
        ).attemptHeartbeat ?? DEFAULT_AGENT_ATTEMPT_HEARTBEAT

    readonly stopExpiredAttempt = async (job: ConversationDispatch): Promise<boolean> => {
        const {
            participantId,
            sessionGeneration,
            runnerId,
            runnerInstanceId,
        } = job

        if (
            !participantId
            || sessionGeneration === undefined
            || !runnerId
            || !runnerInstanceId
        )
            return false

        const scope: ConversationParticipantBindingScope = {
            organizationId: job.organizationId,
            workspaceId: job.workspaceId,
            conversationAssetId: job.conversationAssetId,
            sessionGeneration,
            participantId,
        }
        const binding = await this.ports.resolveBinding(scope)

        if (
            binding?.runnerId === runnerId
            && binding.instanceId === runnerInstanceId
        )
            await this.observe(binding, 'missing')

        return (
            (await this.ports.stopInstance(
                scope,
                false,
                {
                    runnerId,
                    instanceId: runnerInstanceId,
                },
            )).status === 'delivered'
        )
    }

    readonly replacementFor = async (
        pk: string,
        meta: ConversationMeta,
        attempt: Pick<ConversationTaskAttempt, 'participantId' | 'fileGrants' | 'providerQuotaRetryAt' | 'runnerBilling'>,
        tierBand: AgentTierBand | undefined,
        userId: string,
        requireMcp: boolean,
        originalAfterQuotaReset = false,
        account?: AccountWorkContext,
    ): Promise<BoundRunnerParticipant | undefined> => {
        const {
            sessionGeneration,
            leadParticipantId,
        } = conversationSessionState(meta)
        const roster = await this.roster(pk, sessionGeneration)
        const routing = await ConversationModelRouting.load(meta, this.ports.modelProfile)
        const oldHarness = roster.find(participant => participant.participantId === attempt.participantId)?.harness

        if (
            originalAfterQuotaReset
            && (attempt.providerQuotaRetryAt === undefined || attempt.providerQuotaRetryAt > this.ports.now())
        )
            return

        const candidates = roster.filter(
            participant => (participant.participantId === attempt.participantId) === originalAfterQuotaReset && participant.state === 'available',
        )
        const bindings = await Promise.all(
            candidates.map(async participant => {
                const binding = await this.ports.resolveBinding(
                    scopeFor(meta, participant.participantId),
                )

                if (
                    !binding
                    || binding.leaseExpiresAt <= this.ports.now()
                    || !runnerSignInAllows(
                        binding,
                        userId,
                        account,
                    )
                    || (tierBand && !routing.accepts(
                        routing.binding(binding, participant.harness),
                        tierBand,
                    ))
                    || ((attempt.providerQuotaRetryAt ?? 0) > this.ports.now()
                        && participant.harness === oldHarness
                        && attempt.runnerBilling
                        && binding.billing?.billingPrincipalId === attempt.runnerBilling.billingPrincipalId)
                    || (requireMcp && !binding.supportedOperations.includes('mcp'))
                    || (attempt.fileGrants?.some(
                        grant => !binding.fileGrants?.some(
                            candidate =>
                                candidate.resourceId === grant.resourceId
                                && candidate.revision === grant.revision
                                && (candidate.access === grant.access || candidate.access === 'read-write'),
                        ),
                    ))
                    || !(await isConversationParticipantTreeOpen(
                        this.repository,
                        pk,
                        meta,
                        participant.participantId,
                    ))
                )
                    return

                const [
                    execution,
                    quota,
                ] = await Promise.all([
                    this.repository.read<ConversationParticipantExecution>(
                        pk,
                        conversationSessionKeys.execution(participant.participantId),
                    ),
                    this.repository.read<{ retryAt: number }>(
                        pk,
                        conversationQuotaProfileKey(sessionGeneration, binding),
                    ),
                ])

                if (
                    (execution?.sessionGeneration === sessionGeneration && execution.activeAttemptId)
                    || (quota?.retryAt ?? 0) > this.ports.now()
                )
                    return

                return binding
            }),
        )

        return bindings.flatMap(
            (binding, index) => binding ? [{
                binding,
                rank: routing.rankBinding(binding, candidates[index].harness),
            }] : [],
        )
            .sort(
                (first, second) => first.rank - second.rank
                    || Number(second.binding.participantId === leadParticipantId) - Number(first.binding.participantId === leadParticipantId),
            )[0]?.binding
    }

    readonly launchReplacement = async (
        meta: ConversationMeta,
        job: ConversationDispatch,
        attempt: ConversationTaskAttempt,
        tierBand: AgentTierBand | undefined,
        parentParticipantId: string,
    ): Promise<void> => {
        await this.ports.launchReplacement?.(
            meta,
            job,
            attempt,
            tierBand,
            parentParticipantId,
        )
    }
}
