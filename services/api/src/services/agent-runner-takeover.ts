import { createHash } from 'node:crypto'
import {
    type TransactOperation,
} from '@lixpi/dynamodb-service'
import {
    resolveAccountAgentOrchestration,
    sameAgentOrchestrationSession,
    type AccountAgentOrchestration,
    type AgentHelperLaunchGrant,
    type AgentTierBand,
    type ConversationParticipant,
    type ConversationParticipantHarness,
    type ConversationSessionIntent,
    type ConversationTaskAttempt,
} from '@lixpi/constants'
import {
    ConversationModelRouting,
    type ConversationModelProfileReader,
} from '../llm/agent/conversation-model-routing.ts'
import {
    conversationPartition,
    conversationSessionKeys,
    conversationSessionState,
    isConversationGenerationOpen,
    type ConversationDispatch,
    type ConversationMeta,
    type ConversationRepository,
} from '../llm/agent/conversation-repository.ts'
import {
    type TakeoverLaunchOutcome,
    type TakeoverPolicy,
} from '../llm/agent/conversation-session-maintenance.ts'
import {
    type ConversationSessionService,
} from '../llm/agent/conversation-session.ts'
import { conversationQuotaProfileKey } from '../llm/agent/conversation-participant-execution.ts'
import { AccountRequestContext } from './account-request-context.ts'
import { RunnerAccountIdentity } from './runner-account-identity.ts'
import { getAgentRunnerCustomerId } from './account-orchestration-options.ts'
import {
    type BoundRunnerParticipant,
} from './agent-runner-bindings.ts'
import {
    type AgentRunnerDirectory,
} from './agent-runner-directory.ts'

type InventoryLookup = (runnerId: string) => ReturnType<AgentRunnerDirectory['inventory']>

const pendingReasons = new Set([
    'CONVERSATION_LAUNCH_OUTCOME_UNKNOWN',
    'CONVERSATION_NATIVE_BINDING_PENDING',
    'CONVERSATION_TAKEOVER_STOP_UNCONFIRMED',
    'CONVERSATION_HOSTED_RUNNER_CAPACITY_UNAVAILABLE',
    'CONVERSATION_RUNNER_CAPACITY_UNAVAILABLE',
    'CONVERSATION_RUNNER_PROFILE_UNAVAILABLE',
    'CONVERSATION_LAUNCH_ALLOWANCE_EXHAUSTED',
    'CONVERSATION_HELPER_LAUNCH_LIMIT_REACHED',
    'CONVERSATION_HELPER_DEPTH_EXCEEDED',
])

const waiting = (reason: string): TakeoverLaunchOutcome => ({
    status: 'waiting',
    reason,
})

export class AgentRunnerTakeover {
    constructor(
        private readonly repository: ConversationRepository,
        private readonly directory: Pick<AgentRunnerDirectory, 'inventory'>,
        private readonly sessions: Pick<ConversationSessionService, 'command'>,
        private readonly preferences: (userId: string) => Promise<AccountAgentOrchestration | undefined>,
        private readonly modelProfile?: ConversationModelProfileReader,
    ) {}

    readonly launch = async (
        meta: ConversationMeta,
        lost: BoundRunnerParticipant,
        claimFence?: (now: number) => TransactOperation,
    ): Promise<TakeoverLaunchOutcome> => {
        const pk = conversationPartition(meta.organizationId, meta.conversationAssetId)
        const current = await this.repository.read<ConversationMeta>(pk, 'META')

        if (
            !current
            || !sameAgentOrchestrationSession(
                lost,
                {
                    organizationId: current.organizationId,
                    workspaceId: current.workspaceId,
                    conversationAssetId: current.conversationAssetId,
                    sessionGeneration: conversationSessionState(current).sessionGeneration,
                },
            )
        )
            return waiting('CONVERSATION_TAKEOVER_SUPERSEDED')

        const session = conversationSessionState(current)
        const recovery = current.sessionRecovery

        if (
            !isConversationGenerationOpen(current, lost.sessionGeneration)
            || session.leadParticipantId !== lost.participantId
            || recovery?.participantId !== lost.participantId
            || !['waiting-for-candidate', 'launching'].includes(recovery.state)
        )
            return waiting('CONVERSATION_TAKEOVER_SUPERSEDED')

        const account = current.ownerAccount ?? (current.ownerUserId === lost.userId ? lost.account : undefined)

        if (
            process.env.ACCOUNT_ADMISSION_ENABLED === 'true'
            && account
            && account.tokenExpiresAt <= Date.now()
        )
            return waiting('CONVERSATION_TAKEOVER_OWNER_REAUTHENTICATION_REQUIRED')

        try {
            return await AccountRequestContext.resumeWork(
                account,
                async () => {
                    const identity = RunnerAccountIdentity.current(current.ownerUserId)

                    if (identity?.subject !== current.ownerUserId)
                        return waiting('CONVERSATION_TAKEOVER_OWNER_REAUTHENTICATION_REQUIRED')

                    const preferences = await this.preferences(current.ownerUserId)
                    const policy = resolveAccountAgentOrchestration(preferences, lost).recovery

                    if (policy?.onLeadLoss !== 'takeover')
                        return waiting('CONVERSATION_RECOVERY_PAUSED')

                    const grants = preferences?.launchGrants.filter(
                        grant =>
                            grant.purpose === 'takeover'
                            && grant.parentParticipantId === lost.participantId
                            && sameAgentOrchestrationSession(grant, lost),
                    ) ?? []

                    if (!grants.length)
                        return waiting('CONVERSATION_TAKEOVER_LAUNCH_GRANT_REQUIRED')

                    const inventory = this.inventoryFor(
                        getAgentRunnerCustomerId(identity.identityKey),
                    )
                    let reason = 'CONVERSATION_TAKEOVER_RUNNER_UNAVAILABLE'
                    let ready: string | undefined
    
                    const ordered = await this.prioritizedTargets(
                        current,
                        preferences,
                        inventory,
                        grants,
                        async grant => {
                            const participantId = `takeover-${this.takeoverRequestId(
                                current,
                                recovery.missingAt,
                                grant.grantId,
                            ).slice(0, 32)}`
                            const marker = await this.repository.read<{ intentSeq: number }>(
                                pk,
                                conversationSessionKeys.takeover(participantId),
                            )
                            const intent = marker ? await this.repository.read<ConversationSessionIntent>(
                                pk,
                                conversationSessionKeys.intent(marker.intentSeq),
                            ) : undefined

                            return intent?.state === 'pending' || intent?.state === 'offered'
                                || (intent?.state === 'waiting' && pendingReasons.has(intent.reason ?? ''))
                        },
                    )

                    for (const grant of ordered) {
                        const result = await this.offer(
                            pk,
                            current,
                            lost,
                            policy,
                            grant,
                            inventory,
                            recovery.missingAt,
                            claimFence,
                        )
                        ready ??= result.readyParticipantId

                        if (result.status !== 'waiting')
                            return {
                                ...result,
                                ...(ready && { readyParticipantId: ready }),
                            }

                        reason = result.reason ?? reason
                    }

                    return {
                        ...waiting(reason),
                        ...(ready && { readyParticipantId: ready }),
                    }
                },
                current.ownerUserId,
            )
        } catch (error) {
            if (
                error instanceof Error
                && error.message === 'ACCOUNT_ADMISSION_DENIED'
            )
                return waiting('CONVERSATION_TAKEOVER_OWNER_REAUTHENTICATION_REQUIRED')

            throw error
        }
    }

    readonly launchReplacement = async (
        meta: ConversationMeta,
        job: ConversationDispatch,
        attempt: ConversationTaskAttempt,
        tierBand: AgentTierBand | undefined,
        parentParticipantId: string,
    ): Promise<void> => {
        const account = job.account ?? (meta.ownerUserId === job.userId ? meta.ownerAccount : undefined)

        await AccountRequestContext.resumeWork(
            account,
            async () => {
                const identity = RunnerAccountIdentity.current(job.userId)

                if (identity?.subject !== job.userId)
                    return

                const preferences = await this.preferences(job.userId)
                const inventory = this.inventoryFor(
                    getAgentRunnerCustomerId(identity.identityKey),
                )
                const pk = conversationPartition(job.organizationId, job.conversationAssetId)
                const scope = {
                    organizationId: job.organizationId,
                    workspaceId: job.workspaceId,
                    conversationAssetId: job.conversationAssetId,
                    sessionGeneration: attempt.sessionGeneration,
                }
                const grants = preferences?.launchGrants.filter(
                    grant =>
                        grant.purpose === 'delegate'
                        && grant.parentParticipantId === parentParticipantId
                        && sameAgentOrchestrationSession(grant, scope),
                ) ?? []
                const profiles = [
                    ...(preferences?.helperLaunch?.authorizedProfiles ?? []),
                    ...grants,
                ]
    
                const requestFor = (target: typeof profiles[number]): string => createHash('sha256').update(
                    JSON.stringify([scope, attempt.attemptId, target.runnerId, target.profileId]),
                ).digest('hex')
                const exhaustedProfile = (target: typeof profiles[number]): boolean =>
                    attempt.providerQuotaRetryAt !== undefined
                    && attempt.runnerProfile?.runnerId === target.runnerId
                    && attempt.runnerProfile.profileId === target.profileId
                const candidates = (attempt.providerQuotaRetryAt ?? 0) > Date.now()
                    ? profiles.filter(target => !exhaustedProfile(target))
                    : profiles
                const ordered = await this.prioritizedTargets(
                    meta,
                    preferences,
                    inventory,
                    candidates,
                    async target => {
                        const participantId = `replacement-${requestFor(target).slice(0, 32)}`
                        const participant = await this.repository.read<ConversationParticipant>(
                            pk,
                            conversationSessionKeys.participant(participantId),
                        )
                        const sequence = participant?.spawnedBy?.launchIntentSeq
                        const intent = sequence === undefined ? undefined : await this.repository.read<ConversationSessionIntent>(
                            pk,
                            conversationSessionKeys.intent(sequence),
                        )

                        return intent?.state === 'pending' || intent?.state === 'offered'
                            || (intent?.state === 'waiting' && pendingReasons.has(intent.reason ?? ''))
                    },
                    exhaustedProfile,
                )

                for (const target of ordered) {
                    const requestId = requestFor(target)
                    const participantId = `replacement-${requestId.slice(0, 32)}`
                    const child = await this.repository.read<ConversationParticipant>(
                        pk,
                        conversationSessionKeys.participant(participantId),
                    )

                    if (child?.spawnedBy) {
                        const intent = await this.repository.read<ConversationSessionIntent>(
                            pk,
                            conversationSessionKeys.intent(child.spawnedBy.launchIntentSeq),
                        )

                        if (
                            intent?.state === 'pending'
                            || intent?.state === 'offered'
                            || (intent?.state === 'waiting' && pendingReasons.has(intent.reason ?? ''))
                        )
                            return

                        continue
                    }

                    const quota = await this.repository.read<{ retryAt: number }>(
                        pk,
                        conversationQuotaProfileKey(scope.sessionGeneration, target),
                    )

                    if ((quota?.retryAt ?? 0) > Date.now())
                        continue

                    const advertised = await inventory(target.runnerId)
                    const profile = advertised?.profiles.find(candidate => candidate.profileId === target.profileId)

                    if (
                        !profile
                        || !advertised?.accepting
                        || !advertised.freeSlots
                    )
                        continue

                    const accepted = await this.sessions.command(
                        {
                            ...scope,
                            protocolVersion: 1,
                            commandId: `replacement-${requestId}`,
                            command: {
                                kind: 'request-child',
                                parentParticipantId,
                                childParticipantId: participantId,
                                harness: profile.harness,
                                displayName: 'Recovery participant',
                                runnerId: target.runnerId,
                                profileId: target.profileId,
                                ...(tierBand && { tierBand }),
                                ...(attempt.fileGrants?.length && { fileGrants: attempt.fileGrants }),
                            },
                        },
                        {
                            kind: 'user',
                            userId: job.userId,
                        },
                        undefined,
                        undefined,
                        undefined,
                        undefined,
                        undefined,
                        {
                            taskId: attempt.taskId,
                            attemptId: attempt.attemptId,
                            ...(attempt.turnId && { turnId: attempt.turnId }),
                        },
                    )

                    if (accepted.status === 'accepted')
                        return
                }
            },
            job.userId,
        )
    }

    // Ranking and admission use the same inventory observation in one pass.
    // Later recovery passes and the launch consumer check availability again.
    private inventoryFor(customerId: string): InventoryLookup {
        const snapshots = new Map<string, ReturnType<InventoryLookup>>()

        return runnerId => {
            const existing = snapshots.get(runnerId)

            if (existing)
                return existing

            const pending = this.directory.inventory(runnerId, customerId)
            snapshots.set(runnerId, pending)

            return pending
        }
    }

    private async prioritizedTargets<T extends {
        runnerId: string
        profileId: string
    }>(
        meta: ConversationMeta,
        preferences: AccountAgentOrchestration | undefined,
        inventory: InventoryLookup,
        targets: T[],
        pending?: (target: T) => Promise<boolean>,
        fallback?: (target: T) => boolean,
    ): Promise<T[]> {
        const routing = await ConversationModelRouting.load(meta, this.modelProfile)
        const ranked = await Promise.all(
            targets.map(async target => {
                if (await pending?.(target))
                    return {
                        target,
                        priority: -1,
                        fallback: false,
                    }

                const advertised = await inventory(target.runnerId)
                const profile = advertised?.profiles.find(profile => profile.profileId === target.profileId)

                return {
                    target,
                    fallback: fallback?.(target) ?? false,
                    priority: profile ? routing.rank({
                        ...target,
                        harness: profile.harness,
                        authMode: resolveAccountAgentOrchestration(
                            preferences,
                            {
                                ...target,
                                organizationId: meta.organizationId,
                                workspaceId: meta.workspaceId,
                                conversationAssetId: meta.conversationAssetId,
                                sessionGeneration: conversationSessionState(meta).sessionGeneration,
                            },
                        ).authMode,
                    }) : Number.POSITIVE_INFINITY,
                }
            }),
        )

        return ranked.sort((first, second) => Number(first.fallback) - Number(second.fallback) || first.priority - second.priority).map(
            entry => entry.target,
        )
    }

    private takeoverRequestId(
        meta: ConversationMeta,
        missingAt: number,
        grantId: string,
    ): string {
        const session = conversationSessionState(meta)

        return createHash('sha256').update(
            JSON.stringify([
                meta.organizationId,
                meta.workspaceId,
                meta.conversationAssetId,
                session.sessionGeneration,
                session.leadRevision,
                missingAt,
                grantId,
            ]),
        ).digest('hex')
    }

    // A delivered launch says nothing about the participant afterwards. One
    // that ended frees the grant loop to try the next grant. One that is
    // available already went through candidate selection before this launch
    // pass, so it counts as waiting, and the ready flag asks recovery to run
    // selection again in case it became available in between.
    private async launchedParticipant(
        pk: string,
        generation: number,
        participantId: string,
    ): Promise<TakeoverLaunchOutcome> {
        const participant = await this.repository.read<ConversationParticipant>(
            pk,
            conversationSessionKeys.participant(participantId),
        )

        if (
            !participant
            || participant.sessionGeneration !== generation
            || ['terminating', 'terminated'].includes(participant.state)
        )
            return waiting('CONVERSATION_TAKEOVER_CANDIDATE_ENDED')

        if (participant.state === 'available')
            return {
                ...waiting('CONVERSATION_TAKEOVER_CANDIDATE_INELIGIBLE'),
                readyParticipantId: participantId,
            }

        return { status: 'launched' }
    }

    private async offer(
        pk: string,
        meta: ConversationMeta,
        lost: BoundRunnerParticipant,
        policy: TakeoverPolicy,
        grant: AgentHelperLaunchGrant,
        inventory: InventoryLookup,
        missingAt: number,
        claimFence: ((now: number) => TransactOperation) | undefined,
    ): Promise<TakeoverLaunchOutcome> {
        const session = conversationSessionState(meta)
        const requestId = this.takeoverRequestId(
            meta,
            missingAt,
            grant.grantId,
        )
        const participantId = `takeover-${requestId.slice(0, 32)}`
        const marker = await this.repository.read<{ intentSeq: number }>(
            pk,
            conversationSessionKeys.takeover(participantId),
        )

        if (marker) {
            const intent = await this.repository.read<ConversationSessionIntent>(
                pk,
                conversationSessionKeys.intent(marker.intentSeq),
            )

            if (
                !intent
                || intent.sessionGeneration !== session.sessionGeneration
            )
                return waiting('CONVERSATION_TAKEOVER_SUPERSEDED')

            if (
                intent.state === 'waiting'
                && intent.reason
                && pendingReasons.has(intent.reason)
            )
                return {
                    status: 'unknown',
                    reason: intent.reason,
                }

            if (
                intent.state === 'waiting'
                || intent.state === 'cancelled'
            )
                return waiting(intent.reason ?? 'CONVERSATION_TAKEOVER_RUNNER_UNAVAILABLE')

            if (intent.state !== 'delivered')
                return { status: 'launched' }

            return await this.launchedParticipant(
                pk,
                session.sessionGeneration,
                participantId,
            )
        }

        const advertised = await inventory(grant.runnerId)
        const profile = advertised?.profiles.find(candidate => candidate.profileId === grant.profileId)

        if (
            !profile
            || !advertised?.accepting
            || !advertised.freeSlots
        )
            return waiting('CONVERSATION_TAKEOVER_RUNNER_UNAVAILABLE')

        const harness = profile.harness as ConversationParticipantHarness

        if (
            policy.eligibleHarnesses?.length
            && !policy.eligibleHarnesses.includes(harness)
        )
            return waiting('CONVERSATION_TAKEOVER_HARNESS_INELIGIBLE')

        if (
            harness === 'custom'
            && policy.eligibleTierIds?.length
        ) {
            const routing = await ConversationModelRouting.load(meta, this.modelProfile)
            const tier = routing.custom(grant.runnerId, grant.profileId)

            if (
                !tier
                || !policy.eligibleTierIds.includes(tier)
            )
                return waiting('CONVERSATION_TAKEOVER_TIER_INELIGIBLE')
        }

        const acknowledgement = await this.sessions.command(
            {
                protocolVersion: 1,
                workspaceId: meta.workspaceId,
                conversationAssetId: meta.conversationAssetId,
                sessionGeneration: session.sessionGeneration,
                commandId: `takeover-${requestId}`,
                command: {
                    kind: 'request-child',
                    parentParticipantId: lost.participantId,
                    childParticipantId: participantId,
                    harness,
                    displayName: 'Recovery participant',
                    runnerId: grant.runnerId,
                    profileId: grant.profileId,
                },
            },
            {
                kind: 'user',
                userId: meta.ownerUserId,
            },
            undefined,
            {
                grantId: grant.grantId,
                leadRevision: session.leadRevision,
                ...(policy.eligibleTierIds?.length ? { eligibleTierIds: policy.eligibleTierIds } : {}),
            },
            undefined,
            claimFence,
        )

        if (acknowledgement.status !== 'rejected')
            return { status: 'launched' }

        return acknowledgement.error.code === 'CONVERSATION_BUSY'
            ? {
                status: 'unknown',
                reason: acknowledgement.error.code,
            }
            : waiting(acknowledgement.error.code)
    }
}
