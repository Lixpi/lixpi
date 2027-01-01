import {
    readWorkspaceAgentConfiguration,
    workspaceAgentAdmissionFence,
    workspaceAgentStartDeferred,
} from './workspace-agent-configuration.ts'
import { hostedLaunchQueueMetrics } from '../../services/agent-runner-queue-metrics.ts'
import {
    CONVERSATION_DEFAULT_PARTICIPANT_ID,
    type AgentTierBand,
    type ConversationMessageNode,
    type ConversationEvent,
    type ConversationParticipant,
    type ConversationNativeWorkerFunding,
    type ConversationParticipantDelivery,
    type ConversationSessionCommandRecord,
    type ConversationSessionIntent,
    type ConversationSessionIntentState,
    type ConversationTask,
    type ConversationTaskAttempt,
    type ConversationTurn,
} from '@lixpi/constants'
import {
    isTransactionConditionalCheckFailure,
    type TransactOperation,
} from '@lixpi/dynamodb-service'
import {
    runnerSignInAllows,
    type BoundRunnerParticipant,
} from '../../services/agent-runner-bindings.ts'
import {
    conversationPartition,
    conversationSequenceKey,
    conversationSessionKeys,
    conversationSessionState,
    isConversationGenerationOpen,
    isConversationParticipantTreeOpen,
    nativeWorkerFundingCurrent,
    type ConversationDispatch,
    type ConversationDispatchResult,
    type ConversationMeta,
    type ConversationStoredSessionIntent,
    type ConversationRepository,
} from './conversation-repository.ts'
import {
    conversationAttemptId,
    conversationTaskInstruction,
    conversationWorkId,
    runnerAdmissionFences,
} from './conversation-participant-execution.ts'
import {
    type ConversationAccess,
    type ConversationService,
} from './conversation-service.ts'
import {
    ConversationSessionOutbox,
    workflowMcpRequiredReason,
} from './conversation-session-outbox.ts'
import {
    ConversationModelRouting,
    type ConversationModelProfileReader,
} from './conversation-model-routing.ts'
import { ConversationNativeTask } from './conversation-native-task.ts'
import { ConversationNativeWorkerFundingLineage } from './conversation-session.ts'
import { conversationArtifactTargets } from './conversation-artifact-targets.ts'
import {
    type ConversationNativeWorker,
} from './conversation-native-worker.ts'
import { ConversationReportDelivery } from './conversation-report-delivery.ts'
import { ConversationPeerDelivery } from './conversation-peer-delivery.ts'
import {
    ConversationDeliveryFailures,
    departedFailureWakeTurn,
} from './conversation-delivery-failures.ts'
import {
    workflowInputsReady,
    workflowReportContents,
} from './conversation-workflow-inputs.ts'

// Hands a delivery to the runner serving an external participant. `offered`
// means the runner has it and will accept it through the execution ledger;
// `unreachable` means no runner serves the participant now.
export type ConversationParticipantDeliveryPort = {
    offer: (
        delivery: ConversationParticipantDelivery,
        organizationId: string,
    ) => Promise<ConversationDeliveryOffer>
}

export type ConversationDeliveryOffer = 'offered' | 'unreachable' | {
    status: 'offered' | 'unreachable'
    transport: 'synadia' | 'native'
    reason?: 'native-control-operation' | 'sdk-channel-unsupported' | 'sdk-discovery-unavailable' | 'sdk-offer-unconfirmed'
}

export type ConversationParticipantLifecyclePort = {
    apply: (
        meta: ConversationMeta,
        intent: ConversationSessionIntent,
    ) => Promise<{
        status: 'delivered' | 'waiting' | 'unknown'
        reason?: string
    }>
}

export type ConversationParticipantRouterPorts = {
    modelProfile?: ConversationModelProfileReader
    authorize: (
        workspaceId: string,
        userId: string,
        write: boolean,
    ) => Promise<ConversationAccess>
    service: () => ConversationService
    delivery?: ConversationParticipantDeliveryPort
    lifecycle?: ConversationParticipantLifecyclePort
    nativeWorker?: Pick<ConversationNativeWorker, 'launch' | 'deliver' | 'interrupt'>
    workflowReplacement?: (
        pk: string,
        meta: ConversationMeta,
        source: BoundRunnerParticipant,
        tierBand: AgentTierBand,
        userId: string,
        taskId: string,
        funding?: ConversationNativeWorkerFunding,
    ) => Promise<{
        participantId: string
        modelClass?: string
        funding?: ConversationNativeWorkerFunding
        fundingFence?: TransactOperation
        instanceId?: string
        native?: true
    } | undefined>
    publish?: (event: ConversationEvent) => Promise<void>
    dispatchScheduled?: (dueAt: number) => void
    now: () => number
}

// Errors that mean the acting person no longer has authority. Anything else
// is treated as transient and the delivery is retried.
const refusals = new Set([
    'CONVERSATION_WORKSPACE_ACCESS_DENIED',
    'CONVERSATION_NOT_FOUND',
])

const openTaskStates = new Set<ConversationTask['state'] | undefined>([
    'accepted',
    'running',
])

const textFragment = (text: string): ConversationMessageNode => ({
    type: 'aiUserMessage',
    content: [{
        type: 'paragraph',
        content: [{
            type: 'text',
            text,
        }],
    }],
})

// Consumes session intents from the conversation outbox. Before anything
// reaches a participant it reloads the stored intent and checks that the
// person who sent the command still has write access, the session
// generation is current, the participant is still in the session and the
// task is still open. The message on the queue is never trusted.
export class ConversationParticipantRouter {
    private readonly outbox: ConversationSessionOutbox
    private readonly reports: ConversationReportDelivery
    private readonly peers: ConversationPeerDelivery
    private readonly failures: ConversationDeliveryFailures

    constructor(
        private readonly repository: ConversationRepository,
        private readonly ports: ConversationParticipantRouterPorts,
    ) {
        this.outbox = new ConversationSessionOutbox(repository)
        this.reports = new ConversationReportDelivery(repository, ports)
        this.peers = new ConversationPeerDelivery(repository, ports)
        this.failures = new ConversationDeliveryFailures(repository)
    }

    async deliver(job: ConversationDispatch): Promise<ConversationDispatchResult> {
        if (
            job.purpose !== 'session-intent'
            || job.intentSeq === undefined
        )
            return 'done'

        const pk = conversationPartition(job.organizationId, job.conversationAssetId)
        const [intent, meta] = await Promise.all([
            this.read<ConversationStoredSessionIntent>(
                pk,
                conversationSessionKeys.intent(job.intentSeq),
            ),
            this.read<ConversationMeta>(pk, 'META'),
        ])

        if (
            !intent
            || !meta
            || meta.workspaceId !== job.workspaceId
            || meta.organizationId !== job.organizationId
            || !['pending', 'offered', 'waiting'].includes(intent.state)
        )
            return 'done'

        if ((intent.notBefore ?? 0) > this.ports.now())
            return 'defer'

        if (
            intent.kind === 'notify-delegator'
            && intent.reportSeq !== undefined
        )
            return await this.reports.arrive(
                pk,
                meta,
                intent,
            )

        const abandonedWake = await departedFailureWakeTurn(
            this.repository,
            pk,
            meta,
            intent,
        )

        if (abandonedWake)
            return await this.failures.cancelDispatchedWake(
                pk,
                meta,
                intent,
                abandonedWake,
                'CONVERSATION_PARTICIPANT_UNAVAILABLE',
                this.ports,
            )

        const refusal = await this.refusal(
            pk,
            meta,
            intent,
        )

        if (refusal) {
            if (intent.kind === 'deliver-peer-message')
                return await this.peers.fail(
                    pk,
                    meta,
                    intent,
                    refusal,
                )

            if (intent.kind === 'wake-delegator')
                return await this.inheritReports(
                    pk,
                    meta,
                    intent,
                    refusal,
                ) ?? await this.reports.fail(
                    pk,
                    meta,
                    intent,
                    refusal,
                )

            if (
                intent.kind === 'deliver-message'
                && intent.turnId
            ) {
                const turn = await this.read<ConversationTurn>(pk, `TURN#${intent.turnId}`)

                if (
                    turn?.sessionDeliveryFailure
                    && refusal === 'CONVERSATION_ACTOR_ACCESS_REVOKED'
                )
                    return 'defer'

                if (turn?.sessionDeliveryFailure)
                    return await this.failures.cancelDispatchedWake(
                        pk,
                        meta,
                        intent,
                        turn,
                        refusal,
                        this.ports,
                    )

                if (turn?.sessionReportPickup)
                    return await this.inheritReports(
                        pk,
                        meta,
                        intent,
                        refusal,
                        turn.sessionReportPickup,
                    ) ?? await this.reports.fail(
                        pk,
                        meta,
                        intent,
                        refusal,
                        turn.sessionReportPickup,
                    )

                if (turn?.sessionPeerMessage)
                    return await this.peers.fail(
                        pk,
                        meta,
                        intent,
                        refusal,
                        turn,
                    )
            }

            await this.settle(
                pk,
                intent,
                'cancelled',
                refusal,
            )

            return 'done'
        }

        if (intent.kind === 'wake-delivery-failure') {
            const delivery = await this.failures.deliver(
                pk,
                meta,
                intent,
                this.ports,
            )

            if (typeof delivery === 'string')
                return delivery

            const settled = await this.settle(
                pk,
                intent,
                'cancelled',
                delivery.rejected,
            )

            return settled ? 'done' : 'defer'
        }

        if (intent.kind === 'wake-delegator') {
            if (
                intent.participantId !== CONVERSATION_DEFAULT_PARTICIPANT_ID
                && !this.ports.delivery
            )
                return 'defer'

            const pickup = await this.reports.pickup(
                pk,
                meta,
                intent,
            )

            if (typeof pickup === 'string')
                return pickup

            return await this.reports.fail(
                pk,
                meta,
                intent,
                pickup.rejected,
            )
        }

        if (intent.kind === 'deliver-peer-message')
            return await this.peers.deliver(
                pk,
                meta,
                intent,
            )

        if (
            intent.kind === 'deliver-task'
            && intent.taskId
            && intent.actorUserId
        ) {
            const task = await this.read<ConversationTask>(
                pk,
                conversationSessionKeys.task(intent.taskId),
            )

            if (
                task
                && !(await workflowInputsReady(
                    this.repository,
                    pk,
                    task,
                    {
                        now: this.ports.now(),
                        publish: this.ports.publish,
                    },
                ))
            )
                return 'defer'

            if (
                task
                && (!task.minTierId || !task.maxTierId)
            ) {
                const result = await this.ports.service().session(
                    {
                        protocolVersion: 1,
                        workspaceId: meta.workspaceId,
                        conversationAssetId: meta.conversationAssetId,
                        commandId: `classify-before-delivery-${intent.intentSeq}`,
                        sessionGeneration: intent.sessionGeneration,
                        command: {
                            kind: 'request-tier-review',
                            taskId: task.taskId,
                            reason: 'This queued assignment has no verified model-tier range.',
                        },
                    },
                    intent.actorUserId,
                )

                if (result.status === 'rejected')
                    return 'defer'

                await this.settle(
                    pk,
                    intent,
                    'cancelled',
                    'CONVERSATION_TASK_CLASSIFICATION_REQUIRED',
                )

                return 'done'
            }

            if (
                task?.requiredReportTaskIds?.length
                && task.minTierId
                && task.maxTierId
            ) {
                const routing = await this.routeWorkflowTask(
                    pk,
                    meta,
                    intent,
                    task,
                    intent.recoveryTierBand ?? {
                        minTierId: task.minTierId,
                        maxTierId: task.maxTierId,
                        complexityRange: task.complexityRange,
                        allowedComplexityRange: task.allowedComplexityRange,
                    },
                    intent.actorUserId,
                )

                if (routing)
                    return routing
            }
        }

        if (
            intent.kind === 'launch-child'
            || intent.kind === 'terminate'
            || intent.kind === 'clear'
        )
            return await this.deliverLifecycle(
                pk,
                meta,
                intent,
            )

        if (intent.participantId === CONVERSATION_DEFAULT_PARTICIPANT_ID)
            return await this.deliverNative(
                pk,
                meta,
                intent,
            )

        if (
            (intent.kind === 'deliver-task' || intent.kind === 'deliver-message' || intent.kind === 'interrupt')
            && intent.participantId
            && this.ports.nativeWorker
        ) {
            const participant = await this.read<ConversationParticipant>(
                pk,
                conversationSessionKeys.participant(intent.participantId),
            )

            if (participant?.harness === 'lixpi') {
                if (intent.kind === 'interrupt')
                    return await this.ports.nativeWorker.interrupt(
                        pk,
                        meta,
                        intent,
                    )

                return participant.state === 'available' ? await this.ports.nativeWorker.deliver(
                    pk,
                    meta,
                    intent,
                ) : 'defer'
            }
        }

        return await this.deliverExternal(
            pk,
            meta,
            intent,
        )
    }

    private async routeWorkflowTask(
        pk: string,
        meta: ConversationMeta,
        intent: ConversationStoredSessionIntent,
        task: ConversationTask,
        tierBand: AgentTierBand,
        userId: string,
    ): Promise<'done' | 'defer' | undefined> {
        const participantId = task.assigneeParticipantId

        if (participantId === CONVERSATION_DEFAULT_PARTICIPANT_ID)
            return

        const bindingKey = (id: string) => `PARTICIPANT_BINDING#${intent.sessionGeneration}#${id}`
        const source = await this.read<BoundRunnerParticipant>(
            pk,
            bindingKey(participantId),
        )

        if (
            !source
            || source.supportedOperations?.includes('mcp')
        )
            return

        const inputs = await workflowReportContents(
            this.repository,
            pk,
            intent.sessionGeneration,
            task.taskId,
        )

        if (!inputs.hasMore)
            return

        const candidate = await this.ports.workflowReplacement?.(
            pk,
            meta,
            source,
            tierBand,
            userId,
            task.taskId,
            task.nativeWorkerFunding,
        )

        if (!candidate) {
            await this.settle(
                pk,
                intent,
                'waiting',
                workflowMcpRequiredReason,
            )

            return 'defer'
        }

        const current = await this.read<ConversationMeta>(pk, 'META')
        const storedTask = await this.read<ConversationTask>(
            pk,
            conversationSessionKeys.task(task.taskId),
        )

        if (
            !current
            || !isConversationGenerationOpen(current, intent.sessionGeneration)
            || storedTask?.state !== 'accepted'
            || storedTask.assigneeParticipantId !== participantId
            || storedTask.currentAttemptId
            || (storedTask.eligibleFromIntentSeq ?? 0) > intent.intentSeq
        )
            return 'defer'

        const access = await this.ports.authorize(
            current.workspaceId,
            userId,
            true,
        )

        if (
            access.organizationId !== current.organizationId
            || access.workspaceId !== current.workspaceId
            || access.userId !== userId
        )
            return 'defer'

        const native = candidate.native || candidate.participantId === CONVERSATION_DEFAULT_PARTICIPANT_ID
        const [binding, participant] = await Promise.all([
            native ? undefined : this.read<BoundRunnerParticipant>(
                pk,
                bindingKey(candidate.participantId),
            ),
            candidate.participantId === CONVERSATION_DEFAULT_PARTICIPANT_ID ? undefined : this.read<ConversationParticipant>(
                pk,
                conversationSessionKeys.participant(candidate.participantId),
            ),
        ])
        const now = this.ports.now()
        const routing = await ConversationModelRouting.load(current, this.ports.modelProfile)

        if (
            !(await isConversationParticipantTreeOpen(
                this.repository,
                pk,
                current,
                candidate.participantId,
            ))
            || !routing.accepts(native ? candidate.modelClass : routing.binding(binding, participant?.harness), tierBand)
            || (native && current.settingsRevision !== meta.settingsRevision)
            || (candidate.funding && !candidate.funding.conversationAssetId && !nativeWorkerFundingCurrent(current, candidate.funding))
            || (candidate.participantId === CONVERSATION_DEFAULT_PARTICIPANT_ID && (current.nativeParticipantRevoked || current.queuePaused))
            || (native && candidate.participantId !== CONVERSATION_DEFAULT_PARTICIPANT_ID && (participant?.harness !== 'lixpi' || participant.state !== 'available' || participant.sessionGeneration !== intent.sessionGeneration))
            || (!native && (!binding || participant?.state !== 'available' || participant.sessionGeneration !== intent.sessionGeneration || binding.instanceId !== candidate.instanceId || binding.leaseExpiresAt <= now || !runnerSignInAllows(
                binding,
                userId,
                access.account,
            ) || !binding.supportedOperations.includes('mcp')))
        )
            return 'defer'

        const sessionIntentSeq = conversationSessionState(current).sessionIntentSeq + 1
        const {
            claimedByParticipantId: _claim,
            ...keptTask
        } = storedTask
        const nextIntent: ConversationSessionIntent = {
            kind: 'deliver-task',
            intentSeq: sessionIntentSeq,
            participantId: candidate.participantId,
            taskId: task.taskId,
            commandId: intent.commandId,
            actorUserId: userId,
            sessionGeneration: intent.sessionGeneration,
            ...(intent.sessionCommandSeq !== undefined && { sessionCommandSeq: intent.sessionCommandSeq }),
            ...(intent.predecessorAttemptId && { predecessorAttemptId: intent.predecessorAttemptId }),
            ...(intent.recoveryOrigin && { recoveryOrigin: intent.recoveryOrigin }),
            ...(intent.recoveryTierBand && { recoveryTierBand: intent.recoveryTierBand }),
            state: 'pending',
            createdAt: now,
        }

        try {
            await this.repository.commit([
                ...access.fences,
                ...(candidate.fundingFence ? [candidate.fundingFence] : []),
                this.repository.put(
                    pk,
                    'META',
                    {
                        ...current,
                        sessionIntentSeq,
                        revision: current.revision + 1,
                        updatedAt: now,
                    } satisfies ConversationMeta,
                    current.revision,
                ),
                ...(binding ? runnerAdmissionFences(
                    this.repository,
                    pk,
                    binding,
                    now,
                ) : []),
                this.repository.replace(
                    pk,
                    conversationSessionKeys.task(task.taskId),
                    {
                        ...keptTask,
                        assigneeParticipantId: candidate.participantId,
                        eligibleFromIntentSeq: sessionIntentSeq,
                        updatedAt: now,
                    } satisfies ConversationTask,
                ),
                this.outbox.transition(
                    pk,
                    intent,
                    {
                        state: 'cancelled',
                        reason: 'CONVERSATION_WORKFLOW_REASSIGNED',
                    },
                    now,
                ).operation,
                ...this.outbox.dequeue(pk, intent),
                ...this.outbox.write(
                    {
                        organizationId: current.organizationId,
                        workspaceId: current.workspaceId,
                        conversationAssetId: current.conversationAssetId,
                        account: access.account ?? intent.account,
                    },
                    nextIntent,
                    now,
                ),
            ])
        } catch (error) {
            if (!isTransactionConditionalCheckFailure(error))
                throw error

            return 'defer'
        }

        this.ports.dispatchScheduled?.(now)

        return 'done'
    }

    // Reports waiting for a participant that has left the session go to the
    // current lead. Any other refusal is recorded as a failed pickup.
    private async inheritReports(
        pk: string,
        meta: ConversationMeta,
        intent: ConversationStoredSessionIntent,
        refusal: string,
        pickup?: ConversationTurn['sessionReportPickup'],
    ): Promise<'done' | 'defer' | undefined> {
        if (refusal !== 'CONVERSATION_PARTICIPANT_UNAVAILABLE')
            return undefined

        return await this.reports.inherit(
            pk,
            meta,
            intent,
            pickup,
        )
    }

    private async refusal(
        pk: string,
        meta: ConversationMeta,
        intent: ConversationSessionIntent,
    ): Promise<string | undefined> {
        if (
            intent.actorUserId
            && intent.kind !== 'terminate'
            && intent.kind !== 'clear'
            && intent.kind !== 'wake-delivery-failure'
        ) {
            try {
                const access = await this.ports.authorize(
                    meta.workspaceId,
                    intent.actorUserId,
                    true,
                )

                if (
                    access.organizationId !== meta.organizationId
                    || access.workspaceId !== meta.workspaceId
                    || access.userId !== intent.actorUserId
                )
                    return 'CONVERSATION_ACTOR_ACCESS_REVOKED'
            } catch (error) {
                if (
                    error instanceof Error
                    && refusals.has(error.message)
                )
                    return 'CONVERSATION_ACTOR_ACCESS_REVOKED'

                throw error
            }
        }

        const session = conversationSessionState(meta)

        if (intent.sessionGeneration !== session.sessionGeneration)
            return 'STALE_CONVERSATION_SESSION'

        if (
            intent.kind !== 'terminate'
            && intent.kind !== 'clear'
            && !isConversationGenerationOpen(meta, intent.sessionGeneration)
        )
            return 'CONVERSATION_SESSION_CLOSED'

        if (
            intent.participantId
            && intent.participantId !== CONVERSATION_DEFAULT_PARTICIPANT_ID
            && intent.kind !== 'wake-delivery-failure'
        ) {
            const participant = await this.read<ConversationParticipant>(
                pk,
                conversationSessionKeys.participant(intent.participantId),
            )

            if (
                !participant
                || (['terminated', 'terminating'].includes(participant.state) && intent.kind !== 'terminate')
                || participant.sessionGeneration !== session.sessionGeneration
            )
                return 'CONVERSATION_PARTICIPANT_UNAVAILABLE'
        }

        if (
            intent.taskId
            && intent.kind !== 'notify-delegator'
            && intent.kind !== 'launch-child'
        ) {
            const task = await this.read<ConversationTask>(
                pk,
                conversationSessionKeys.task(intent.taskId),
            )
            const open = intent.kind === 'deliver-task'
                ? task?.state === 'accepted' && task.assigneeParticipantId === intent.participantId && intent.intentSeq >= (task.eligibleFromIntentSeq ?? 0)
                : openTaskStates.has(task?.state)

            if (
                !open
                || (intent.correction && task?.currentAttemptId !== intent.attemptId)
            )
                return 'CONVERSATION_TASK_UNAVAILABLE'
        }

        if (intent.sessionCommandSeq !== undefined) {
            const command = await this.read<ConversationSessionCommandRecord>(
                pk,
                conversationSessionKeys.command(intent.sessionCommandSeq),
            )

            if (
                !command
                || command.commandId !== intent.commandId
                || command.sessionGeneration !== intent.sessionGeneration
            )
                return 'CONVERSATION_COMMAND_MISSING'

            if (command.actor.userId !== intent.actorUserId) {
                if (
                    command.command.kind !== 'resolve-tier-review'
                    || intent.kind !== 'deliver-task'
                    || !intent.taskId
                    || intent.taskId !== command.command.taskId
                )
                    return 'CONVERSATION_COMMAND_MISSING'

                const [task, fundedRequest] = await Promise.all([
                    this.read<ConversationTask>(
                        pk,
                        conversationSessionKeys.task(intent.taskId),
                    ),
                    new ConversationNativeWorkerFundingLineage(this.repository).request(
                        pk,
                        'task',
                        intent.taskId,
                    ),
                ])

                if (
                    task?.assignmentIntentSeq !== intent.intentSeq
                    || task.nativeWorkerFunding?.userId !== intent.actorUserId
                    || fundedRequest?.userId !== intent.actorUserId
                )
                    return 'CONVERSATION_COMMAND_MISSING'
            }
        }

        if (intent.kind === 'deliver-message') {
            const turn = await this.read<ConversationTurn>(pk, `TURN#${intent.turnId}`)

            if (
                turn?.state !== 'queued'
                || turn.recipientParticipantId !== intent.participantId
                || turn.userId !== intent.actorUserId
                || turn.clientMessageId !== intent.commandId
            )
                return 'CONVERSATION_MESSAGE_WITHDRAWN'
        }

        return undefined
    }

    // The built-in agent runs inside the API, so its deliveries become
    // ordinary queued turns, steers or stops through the conversation service.
    private async deliverNative(
        pk: string,
        meta: ConversationMeta,
        intent: ConversationSessionIntent,
    ): Promise<'done' | 'defer'> {
        const userId = intent.actorUserId

        if (
            !userId
            || intent.kind === 'deliver-message'
        ) {
            await this.settle(
                pk,
                intent,
                'cancelled',
                'CONVERSATION_DELIVERY_UNSUPPORTED',
            )

            return 'done'
        }

        const base = {
            protocolVersion: 1 as const,
            workspaceId: meta.workspaceId,
            conversationAssetId: meta.conversationAssetId,
        }

        if (intent.kind === 'deliver-task') {
            const task = (await this.read<ConversationTask>(
                pk,
                conversationSessionKeys.task(intent.taskId!),
            ))!
            const attemptId = conversationAttemptId(intent.intentSeq)
            const source = task.sourceTurnId ? await this.read<ConversationTurn>(pk, `TURN#${task.sourceTurnId}`) : undefined
            const result = await this.ports.service().submit(
                {
                    ...base,
                    clientMessageId: `session-${attemptId}`,
                    fragment: textFragment(
                        conversationTaskInstruction(task, intent),
                    ),
                    references: [],
                    ...conversationArtifactTargets(source?.userId === userId ? source : undefined),
                    settingsRevision: meta.settingsRevision,
                },
                userId,
                {
                    sessionTask: {
                        taskId: task.taskId,
                        attemptId,
                        authorLabel: `Task from ${task.delegatorParticipantId}`,
                    },
                    sessionDelivery: {
                        generation: intent.sessionGeneration,
                        operations: acknowledgement => {
                            const now = this.ports.now()
                            const attempt: ConversationTaskAttempt = {
                                taskId: task.taskId,
                                attemptId,
                                participantId: CONVERSATION_DEFAULT_PARTICIPANT_ID,
                                sessionGeneration: intent.sessionGeneration,
                                state: 'accepted',
                                ...(intent.predecessorAttemptId && { predecessorAttemptId: intent.predecessorAttemptId }),
                                ...(intent.recoveryOrigin && { recoveryOrigin: intent.recoveryOrigin }),
                                ...(intent.recoveryTierBand && { recoveryTierBand: intent.recoveryTierBand }),
                                intentSeq: intent.intentSeq,
                                turnId: acknowledgement.turnId,
                                nativeThreadId: meta.checkpointNamespace,
                                createdAt: now,
                                updatedAt: now,
                            }

                            return [
                                this.repository.put(
                                    pk,
                                    conversationSessionKeys.attempt(task.taskId, attemptId),
                                    attempt,
                                ),
                                {
                                    ...this.repository.replace(
                                        pk,
                                        conversationSessionKeys.task(task.taskId),
                                        {
                                            ...task,
                                            state: 'accepted',
                                            currentAttemptId: attemptId,
                                            updatedAt: now,
                                        } satisfies ConversationTask,
                                    ),
                                    conditionExpression: `#state = :accepted AND attribute_not_exists(#attempt) AND ${task.correction ? '#correction.#commandId = :correction' : 'attribute_not_exists(#correction)'}`,
                                    expressionAttributeNames: {
                                        '#state': 'state',
                                        '#attempt': 'currentAttemptId',
                                        '#correction': 'correction',
                                        ...(task.correction ? { '#commandId': 'commandId' } : {}),
                                    },
                                    expressionAttributeValues: {
                                        ':accepted': 'accepted',
                                        ...(task.correction ? { ':correction': task.correction.commandId } : {}),
                                    },
                                },
                                this.outbox.transition(
                                    pk,
                                    intent,
                                    {
                                        state: 'delivered',
                                        turnId: acknowledgement.turnId,
                                    },
                                    now,
                                ).operation,
                            ]
                        },
                    },
                },
            )

            if (
                result.status === 'rejected'
                && ['CONVERSATION_BUSY', 'CONVERSATION_QUEUE_FULL'].includes(result.error.code)
            )
                return 'defer'

            if (result.status === 'rejected')
                await this.settle(
                    pk,
                    intent,
                    'cancelled',
                    result.error.code,
                )

            return 'done'
        }

        if (intent.kind === 'steer') {
            const record = intent.sessionCommandSeq === undefined
                ? undefined
                : await this.read<ConversationSessionCommandRecord>(
                    pk,
                    conversationSessionKeys.command(intent.sessionCommandSeq),
                )
            const instruction = record?.command.kind === 'steer' ? record.command.instruction : undefined

            if (!instruction) {
                await this.settle(
                    pk,
                    intent,
                    'cancelled',
                    'CONVERSATION_COMMAND_MISSING',
                )

                return 'done'
            }

            const result = await this.ports.service().submit(
                {
                    ...base,
                    clientMessageId: `session-steer-${intent.intentSeq}`,
                    fragment: textFragment(instruction),
                    references: [],
                    settingsRevision: meta.settingsRevision,
                    midRunPolicy: 'steer',
                    recipientParticipantId: CONVERSATION_DEFAULT_PARTICIPANT_ID,
                },
                userId,
                {
                    sessionDelivery: {
                        generation: intent.sessionGeneration,
                        operations: () => [this.outbox.transition(
                            pk,
                            intent,
                            { state: 'delivered' },
                            this.ports.now(),
                        ).operation],
                    },
                },
            )

            if (result.status === 'rejected')
                await this.settle(
                    pk,
                    intent,
                    'cancelled',
                    result.error.code,
                )

            return 'done'
        }

        if (intent.kind === 'interrupt')
            return await this.interruptNative(
                pk,
                meta,
                intent,
                userId,
            )

        // A notice without a report carries a task failure, which stays
        // visible in session activity. Termination uses the session stop flow.
        await this.settle(
            pk,
            intent,
            intent.kind === 'notify-delegator' ? 'delivered' : 'waiting',
            intent.kind === 'notify-delegator' ? undefined : 'CONVERSATION_TERMINATION_PENDING',
        )

        return 'done'
    }

    // A task-specific stop targets its run or its queued turn. Without a
    // task ID, only the currently active built-in run is stopped.
    private async interruptNative(
        pk: string,
        meta: ConversationMeta,
        intent: ConversationStoredSessionIntent,
        userId: string,
    ): Promise<'done' | 'defer'> {
        const run = meta.run
        const active = run
            && !['completed', 'failed', 'stopped', 'stopping'].includes(run.state)
            ? run
            : undefined
        const activeTurn = active ? await this.read<ConversationTurn>(pk, `TURN#${active.turnId}`) : undefined

        if (
            intent.taskId
            && activeTurn?.sessionTask?.taskId !== intent.taskId
        )
            return await this.stopQueuedNativeTask(
                pk,
                meta,
                intent,
                userId,
            )

        if (!active) {
            await this.settle(
                pk,
                intent,
                'delivered',
            )

            return 'done'
        }

        try {
            await this.ports.service().stop(
                {
                    protocolVersion: 1,
                    workspaceId: meta.workspaceId,
                    conversationAssetId: meta.conversationAssetId,
                    runId: active.runId,
                    clientCommandId: `session-interrupt-${intent.intentSeq}`,
                },
                userId,
                {
                    pauseQueue: false,
                    sessionGeneration: intent.sessionGeneration,
                },
            )
        } catch (error) {
            if (
                !(error instanceof Error)
                || error.message !== 'STALE_CONVERSATION_RUN'
            )
                throw error

            return 'defer'
        }

        await this.settle(
            pk,
            intent,
            'delivered',
        )

        return 'done'
    }

    private async stopQueuedNativeTask(
        pk: string,
        meta: ConversationMeta,
        intent: ConversationStoredSessionIntent,
        userId: string,
    ): Promise<'done' | 'defer'> {
        const task = await this.read<ConversationTask>(
            pk,
            conversationSessionKeys.task(intent.taskId!),
        )

        if (
            !task
            || task.state !== 'accepted'
            || intent.intentSeq < (task.eligibleFromIntentSeq ?? 0)
            || task.assigneeParticipantId !== CONVERSATION_DEFAULT_PARTICIPANT_ID
        ) {
            await this.settle(
                pk,
                intent,
                'delivered',
            )

            return 'done'
        }

        const access = await this.ports.authorize(
            meta.workspaceId,
            userId,
            true,
        )
        const attempt = task.currentAttemptId
            ? await this.read<ConversationTaskAttempt>(
                pk,
                conversationSessionKeys.attempt(task.taskId, task.currentAttemptId),
            )
            : undefined
        const turn = attempt?.turnId ? await this.read<ConversationTurn>(pk, `TURN#${attempt.turnId}`) : undefined
        const now = this.ports.now()
        const end = turn?.state === 'queued' ? await new ConversationNativeTask(this.repository).prepare(
            pk,
            {
                organizationId: meta.organizationId,
                workspaceId: meta.workspaceId,
                conversationAssetId: meta.conversationAssetId,
                userId,
                account: access.account,
            },
            turn,
            'stopped',
            now,
        ) : undefined

        if (
            access.organizationId !== meta.organizationId
            || access.userId !== userId
        )
            return 'defer'

        if (
            task.currentAttemptId
            && !end
        )
            return 'defer'

        try {
            await this.repository.commit([
                ...access.fences,
                this.repository.put(
                    pk,
                    'META',
                    {
                        ...meta,
                        ...end?.patch(meta),
                        revision: meta.revision + 1,
                        queueRevision: meta.queueRevision + (turn ? 1 : 0),
                        updatedAt: now,
                    } satisfies ConversationMeta,
                    meta.revision,
                ),
                this.outbox.transition(
                    pk,
                    intent,
                    { state: 'delivered' },
                    now,
                ).operation,
                ...(turn
                    && end
                    ? [
                        this.repository.replace(
                            pk,
                            `TURN#${turn.turnId}`,
                            {
                                ...turn,
                                state: 'stopped',
                            } satisfies ConversationTurn,
                        ),
                        this.repository.remove(pk, `QUEUED#${conversationSequenceKey(turn.commandSeq)}`),
                        ...end.operations(meta),
                    ]
                    : [
                        this.repository.replace(
                            pk,
                            conversationSessionKeys.task(task.taskId),
                            {
                                ...task,
                                state: 'cancelled',
                                updatedAt: now,
                            } satisfies ConversationTask,
                        ),
                    ]),
            ])
        } catch (error) {
            if (isTransactionConditionalCheckFailure(error))
                return 'defer'

            throw error
        }

        if (end) {
            this.ports.dispatchScheduled?.(now)

            for (const event of end.events(meta))
                await this.ports.publish?.(event)
        }

        return 'done'
    }

    private async deliverLifecycle(
        pk: string,
        meta: ConversationMeta,
        intent: ConversationStoredSessionIntent,
    ): Promise<'done' | 'defer'> {
        const participant = intent.kind === 'launch-child'
            && intent.participantId
            ? await this.read<ConversationParticipant>(
                pk,
                conversationSessionKeys.participant(intent.participantId),
            )
            : undefined
        const result = participant?.harness === 'lixpi'
            && this.ports.nativeWorker
            ? await this.ports.nativeWorker.launch(
                pk,
                meta,
                intent,
                participant,
            )
            : await this.ports.lifecycle?.apply(meta, intent) ?? {
                status: 'waiting',
                reason: 'CONVERSATION_RUNNER_CONTROL_UNAVAILABLE',
            }
        await this.settle(
            pk,
            intent,
            result.status === 'delivered' ? 'delivered' : 'waiting',
            result.reason,
        )

        if (
            intent.kind === 'launch-child'
            && result.status === 'waiting'
        ) {
            if (result.reason === 'CONVERSATION_HOSTED_RUNNER_CAPACITY_UNAVAILABLE')
                hostedLaunchQueueMetrics.observe(intent.createdAt)

            if (['CONVERSATION_HOSTED_RUNNER_CAPACITY_UNAVAILABLE', 'CONVERSATION_RUNNER_CAPACITY_UNAVAILABLE', 'CONVERSATION_RUNNER_PROFILE_UNAVAILABLE', 'CONVERSATION_LAUNCH_ALLOWANCE_EXHAUSTED', 'CONVERSATION_HELPER_LAUNCH_LIMIT_REACHED', 'CONVERSATION_HELPER_DEPTH_EXCEEDED'].includes(
                result.reason ?? '',
            ))
                return 'defer'
        }

        return result.status === 'unknown' ? 'defer' : 'done'
    }

    private async deliverExternal(
        pk: string,
        meta: ConversationMeta,
        intent: ConversationStoredSessionIntent,
    ): Promise<'done' | 'defer'> {
        if (!this.ports.delivery) {
            await this.settle(
                pk,
                intent,
                'waiting',
                'CONVERSATION_PARTICIPANT_UNREACHABLE',
            )

            return 'defer'
        }

        const workspace = await readWorkspaceAgentConfiguration(this.repository, meta)

        if (
            (intent.kind !== 'interrupt' && intent.kind !== 'steer' && workspaceAgentStartDeferred(workspace))
            || !(await this.outbox.isFirst(pk, intent))
        )
            return 'defer'

        const participant = await this.read<ConversationParticipant>(
            pk,
            conversationSessionKeys.participant(intent.participantId!),
        )

        if (participant?.state !== 'available') {
            if (intent.state !== 'waiting')
                await this.settle(
                    pk,
                    intent,
                    'waiting',
                    'CONVERSATION_PARTICIPANT_UNREACHABLE',
                )

            return 'defer'
        }

        // The runner may accept only an offered intent. Leave the delivery
        // in JetStream until the runner commits its acceptance.
        const offeredIntent = intent.state === 'offered' ? intent : await this.settle(
            pk,
            intent,
            'offered',
            undefined,
            workspaceAgentAdmissionFence(
                this.repository,
                meta,
                workspace,
            ),
        )

        if (!offeredIntent)
            return 'defer'

        const offered = await this.ports.delivery.offer(
            {
                protocolVersion: 1,
                workspaceId: meta.workspaceId,
                conversationAssetId: meta.conversationAssetId,
                participantId: intent.participantId!,
                sessionGeneration: intent.sessionGeneration,
                intentSeq: intent.intentSeq,
                kind: intent.kind,
                commandId: intent.commandId,
                attemptId: intent.attemptId ?? conversationAttemptId(intent.intentSeq),
                ...(intent.taskId
                    || intent.turnId
                    ? { taskId: conversationWorkId(intent) }
                    : {}),
                ...(intent.turnId ? { turnId: intent.turnId } : {}),
                ...(intent.reportSeq === undefined ? {} : { reportSeq: intent.reportSeq }),
            },
            meta.organizationId,
        )

        if (typeof offered === 'object')
            await this.recordDeliveryRoute(
                pk,
                meta,
                offeredIntent,
                offered,
            )

        if ((typeof offered === 'string' ? offered : offered.status) === 'unreachable') {
            await this.settle(
                pk,
                offeredIntent,
                'waiting',
                'CONVERSATION_PARTICIPANT_UNREACHABLE',
            )

            return 'defer'
        }

        const current = await this.read<ConversationSessionIntent>(
            pk,
            conversationSessionKeys.intent(intent.intentSeq),
        )

        return current?.state === 'offered' ? 'defer' : 'done'
    }

    private async recordDeliveryRoute(
        pk: string,
        meta: ConversationMeta,
        intent: ConversationStoredSessionIntent,
        route: Exclude<ConversationDeliveryOffer, string>,
    ): Promise<void> {
        const key = `DELIVERY_ROUTE#${conversationSequenceKey(intent.intentSeq)}#${intent.deliveryRevision ?? 0}#${route.transport}`

        for (let retry = 0; retry < 5; retry++) {
            const current = await this.repository.read<ConversationMeta>(pk, 'META')

            if (
                !current
                || !isConversationGenerationOpen(current, intent.sessionGeneration)
                || (await this.repository.read(pk, key))
            )
                return

            const event: ConversationEvent = {
                protocolVersion: 1,
                workspaceId: meta.workspaceId,
                conversationAssetId: meta.conversationAssetId,
                turnId: intent.turnId ?? null,
                runId: null,
                epoch: current.epoch,
                eventSeq: current.eventSeq + 1,
                createdAt: this.ports.now(),
                type: 'session.delivery.routed',
                payload: {
                    sessionGeneration: intent.sessionGeneration,
                    intentSeq: intent.intentSeq,
                    participantId: intent.participantId,
                    attemptId: intent.attemptId ?? conversationAttemptId(intent.intentSeq),
                    transport: route.transport,
                    reason: route.reason,
                },
            }

            try {
                await this.repository.commit([
                    this.repository.put(
                        pk,
                        'META',
                        {
                            ...current,
                            revision: current.revision + 1,
                            eventSeq: event.eventSeq,
                        },
                        current.revision,
                    ),
                    this.repository.put(
                        pk,
                        key,
                        event.payload,
                    ),
                    this.repository.put(
                        pk,
                        `EVENT#${conversationSequenceKey(event.eventSeq)}`,
                        event,
                    ),
                ])
            } catch (error) {
                if (!isTransactionConditionalCheckFailure(error))
                    throw error

                continue
            }

            await this.ports.publish(event)

            return
        }
    }

    // Moves the intent only if nobody else moved it first, such as a runner
    // that accepted it while this delivery was in flight.
    private async settle(
        pk: string,
        intent: ConversationStoredSessionIntent,
        state: ConversationSessionIntentState,
        reason?: string,
        admissionFence?: TransactOperation,
    ): Promise<ConversationStoredSessionIntent | undefined> {
        if (
            state === 'waiting'
            && intent.state === state
            && reason === intent.reason
        )
            return intent

        const update = this.outbox.transition(
            pk,
            intent,
            {
                state,
                ...(reason ? { reason } : {}),
            },
            this.ports.now(),
        )

        try {
            await this.repository.commit([
                update.operation,
                ...(admissionFence ? [admissionFence] : []),
                ...(state === 'cancelled' ? this.outbox.dequeue(pk, intent) : []),
            ])

            return update.next
        } catch (error) {
            if (!isTransactionConditionalCheckFailure(error))
                throw error

            return undefined
        }
    }

    private async read<T>(
        pk: string,
        sk: string,
    ): Promise<T | undefined> {
        const row = await this.repository.read<T & {
            pk?: string
            sk?: string
        }>(pk, sk)

        if (!row)
            return undefined

        const {
            pk: _pk,
            sk: _sk,
            ...value
        } = row

        return value as T
    }
}
