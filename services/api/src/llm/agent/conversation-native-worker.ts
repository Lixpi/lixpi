import { createHash } from 'node:crypto'
import { logAgentTurnTiming } from '@lixpi/agent-runtime/turn-timing'
import {
    agentIntentAllows,
    type LegacyAgentIntent,
} from './agent-execution-scope.ts'
import {
    CONVERSATION_DEFAULT_PARTICIPANT_ID,
    exhaustsAgentHelperLaunches,
    exceedsAgentHelperDepth,
    getDynamoDbTableStageName,
    type AccountAgentOrchestration,
    type ConversationEvent,
    type ConversationMessageNode,
    type ConversationNativeWorkerFunding,
    type ConversationParticipant,
    type ConversationPeerMessage,
    type ConversationSessionCommandRecord,
    type ConversationTask,
    type ConversationTaskAttempt,
    type ConversationTurn,
} from '@lixpi/constants'
import {
    isTransactionConditionalCheckFailure,
    type TransactOperation,
} from '@lixpi/dynamodb-service'
import {
    conversationAttemptId,
    conversationTaskInstruction,
    conversationWorkId,
} from './conversation-participant-execution.ts'
import {
    conversationPartition,
    conversationSequenceKey,
    conversationSessionKeys,
    isConversationParticipantTreeOpen,
    nativeWorkerRuns,
    retryFreshConversationDispatch,
    type ConversationDispatchResult,
    type ConversationMeta,
    type ConversationRepository,
    type ConversationStoredSessionIntent,
    type ConversationStoredTurn,
} from './conversation-repository.ts'
import { ConversationSessionOutbox } from './conversation-session-outbox.ts'
import {
    ConversationNativeWorkerFundingLineage,
    type ConversationNativeWorkerFundingSource,
} from './conversation-session.ts'
import { conversationArtifactTargets } from './conversation-artifact-targets.ts'
import { ConversationNativeTask } from './conversation-native-task.ts'
import {
    type ConversationAccess,
    type ConversationService,
} from './conversation-service.ts'
import {
    getAgentRunnerCustomerId,
    readConversationLaunchChoices,
} from '../../services/account-orchestration-options.ts'
import {
    controlBuiltInEnvironment,
    environmentParticipantKey,
} from './conversation-built-in-environment.ts'

type NativeWorkerPorts = {
    authorize: (
        workspaceId: string,
        userId: string,
        write: boolean,
    ) => Promise<ConversationAccess>
    service: () => ConversationService
    preferences: (userId: string) => Promise<AccountAgentOrchestration | undefined>
    publish: (event: ConversationEvent) => Promise<void>
    dispatchScheduled: (dueAt: number) => void
    now: () => number
}

const taskFragment = (text: string): ConversationMessageNode => ({
    type: 'aiUserMessage',
    content: [{
        type: 'paragraph',
        content: [{
            type: 'text',
            text,
        }],
    }],
})

const freshWorkerSubmissionRetryWindowMs = 2_000

export class ConversationNativeWorker {
    private readonly outbox: ConversationSessionOutbox
    private readonly fundingLineage: ConversationNativeWorkerFundingLineage

    constructor(
        private readonly repository: ConversationRepository,
        private readonly ports: NativeWorkerPorts,
    ) {
        this.outbox = new ConversationSessionOutbox(repository)
        this.fundingLineage = new ConversationNativeWorkerFundingLineage(repository)
    }

    private async fundingFences(
        pk: string,
        meta: ConversationMeta,
        funding: ConversationNativeWorkerFunding,
        userId: string,
        kind: 'participant' | 'task',
        id: string,
        needsRequester: boolean,
    ): Promise<{
        source: ConversationNativeWorkerFundingSource
        operations: TransactOperation[]
    } | undefined> {
        const [source, requester] = await Promise.all([
            this.fundingLineage.source(
                pk,
                meta,
                funding,
                userId,
            ),
            needsRequester ? this.fundingLineage.request(
                pk,
                kind,
                id,
            ) : undefined,
        ])

        if (
            !source
            || (needsRequester && (!requester?.origin || requester.userId !== userId))
        )
            return undefined

        const requesterFences = requester?.origin
            ? await this.fundingLineage.requestFences(
                pk,
                meta,
                requester.origin,
                userId,
                this.ports.now(),
            )
            : []

        if (!requesterFences)
            return undefined

        const checks = [
            ...(source.pk === pk ? [] : [this.fundingLineage.fence(source, funding)]),
            ...source.activity,
            ...requesterFences,
        ]
        const checkedRows = new Set<string>()
        const operations = checks.filter(check => {
            if (check.type !== 'check')
                return true

            const key = JSON.stringify([check.tableName, check.key.pk, check.key.sk])

            if (checkedRows.has(key))
                return false

            checkedRows.add(key)

            return true
        })

        return {
            source,
            operations,
        }
    }

    async launch(
        pk: string,
        meta: ConversationMeta,
        intent: ConversationStoredSessionIntent,
        participant: ConversationParticipant,
    ): Promise<{
        status: 'delivered' | 'waiting' | 'unknown'
        reason?: string
    }> {
        if (participant.state === 'available')
            return await this.confirmEnvironment(participant)

        if (
            !intent.actorUserId
            || participant.state !== 'requested'
            || !(await isConversationParticipantTreeOpen(
                this.repository,
                pk,
                meta,
                participant.participantId,
            ))
        )
            return {
                status: 'waiting',
                reason: 'CONVERSATION_LAUNCH_SCOPE_CLOSED',
            }

        const command = intent.sessionCommandSeq === undefined ? undefined : await this.repository.read<ConversationSessionCommandRecord>(
            pk,
            conversationSessionKeys.command(intent.sessionCommandSeq),
        )
        const selection = command?.command.kind === 'request-child'
            ? command.command
            : command?.command.kind === 'delegate'
                && (
                command.command.independent
                || (command.actor.kind === 'participant' && command.command.assigneeParticipantId === CONVERSATION_DEFAULT_PARTICIPANT_ID)
            )
                ? intent.parallelLaunch
                : undefined

        if (
            !command
            || !selection
            || selection.harness !== 'lixpi'
            || selection.childParticipantId !== participant.participantId
            || Boolean(selection.runnerId) !== Boolean(selection.profileId)
            || selection.fileGrants?.length
            || (selection.expectedAuthMode && selection.expectedAuthMode !== 'lixpi-metered')
        )
            return {
                status: 'waiting',
                reason: 'CONVERSATION_NATIVE_WORKER_LAUNCH_INVALID',
            }

        const parent = command.actor.kind === 'participant'
            ? await this.repository.read<ConversationParticipant>(
                pk,
                conversationSessionKeys.participant(command.actor.participantId),
            )
            : undefined
        const funding = participant.nativeWorkerFunding
        const externalRequester = command.actor.kind === 'participant'
            && command.actor.participantId !== CONVERSATION_DEFAULT_PARTICIPANT_ID
            && parent?.harness !== 'lixpi'
        const funded = funding ? await this.fundingFences(
            pk,
            meta,
            funding,
            intent.actorUserId,
            'participant',
            participant.participantId,
            externalRequester,
        ) : undefined

        if (
            (funding && !funded)
            || (externalRequester && !funding)
        )
            return {
                status: 'waiting',
                reason: 'CONVERSATION_NATIVE_WORKER_FUNDING_UNAVAILABLE',
            }

        const helper = command.actor.kind === 'participant' || Boolean(intent.parallelLaunch)
        const preferences = helper ? await this.ports.preferences(meta.ownerUserId) : undefined
        const allowanceKey = `HELPER_LAUNCHES#${intent.sessionGeneration}`
        const allowance = helper ? await this.repository.read<{ revision: number }>(pk, allowanceKey) : undefined

        if (
            helper
            && exhaustsAgentHelperLaunches(preferences?.helperLaunch, allowance?.revision ?? 0)
        )
            return {
                status: 'waiting',
                reason: 'CONVERSATION_HELPER_LAUNCH_LIMIT_REACHED',
            }

        if (
            helper
            && preferences?.helperLaunch?.maxDepth !== undefined
        ) {
            let id = participant.spawnedBy?.participantId
            let depth = 1

            while (
                id
                && depth <= preferences.helperLaunch.maxDepth
            ) {
                const parent = await this.repository.read<ConversationParticipant>(
                    pk,
                    conversationSessionKeys.participant(id),
                )
                id = parent?.spawnedBy?.participantId

                if (id)
                    depth++
            }

            if (exceedsAgentHelperDepth(preferences.helperLaunch, depth))
                return {
                    status: 'waiting',
                    reason: 'CONVERSATION_HELPER_DEPTH_EXCEEDED',
                }
        }

        const access = await this.ports.authorize(
            meta.workspaceId,
            intent.actorUserId,
            true,
        )

        if (
            access.organizationId !== meta.organizationId
            || access.userId !== intent.actorUserId
        )
            return {
                status: 'waiting',
                reason: 'CONVERSATION_LAUNCH_PRINCIPAL_MISMATCH',
            }

        let builtInEnvironment: ConversationParticipant['builtInEnvironment']

        if (
            selection.runnerId
            && selection.profileId
        ) {
            const choices = await readConversationLaunchChoices(
                {
                    conversationAssetId: meta.conversationAssetId,
                    organizationId: meta.organizationId,
                    workspaceId: meta.workspaceId,
                    sessionGeneration: intent.sessionGeneration,
                },
                intent.actorUserId,
                true,
            )
            const placement = choices.find(
                choice => choice.harness === 'lixpi'
                    && choice.runnerId === selection.runnerId
                    && choice.profileId === selection.profileId
                    && choice.isolation,
            )

            if (!placement?.isolation)
                return {
                    status: 'waiting',
                    reason: 'CONVERSATION_RUNNER_PROFILE_UNAVAILABLE',
                }

            const identity = access.runnerIdentity ?? access.account

            if (identity?.subject !== intent.actorUserId)
                return {
                    status: 'waiting',
                    reason: 'CONVERSATION_LAUNCH_PRINCIPAL_MISMATCH',
                }

            builtInEnvironment = {
                runnerId: placement.runnerId,
                profileId: placement.profileId,
                isolation: placement.isolation,
                participantKey: environmentParticipantKey(
                    getAgentRunnerCustomerId(identity.identityKey),
                    {
                        organizationId: meta.organizationId,
                        workspaceId: meta.workspaceId,
                        conversationAssetId: meta.conversationAssetId,
                        sessionGeneration: intent.sessionGeneration,
                        participantId: participant.participantId,
                    },
                ),
            }

            if (!(await controlBuiltInEnvironment(
                placement.runnerId,
                {
                    kind: 'agent-environment-prepare',
                    environment: builtInEnvironment,
                },
            )))
                return {
                    status: 'waiting',
                    reason: 'CONVERSATION_RUNNER_CAPACITY_UNAVAILABLE',
                }
        }

        const now = this.ports.now()
        const available: ConversationParticipant = {
            ...participant,
            state: 'available',
            updatedAt: now,
            ...(builtInEnvironment && { builtInEnvironment }),
        }
        const event: ConversationEvent = {
            protocolVersion: 1,
            workspaceId: meta.workspaceId,
            conversationAssetId: meta.conversationAssetId,
            turnId: null,
            runId: null,
            epoch: meta.epoch,
            eventSeq: meta.eventSeq + 1,
            createdAt: now,
            type: 'session.participant.changed',
            payload: available,
        }

        try {
            await this.repository.commit([
                ...access.fences,
                ...(funded?.operations ?? []),
                this.repository.put(
                    pk,
                    'META',
                    {
                        ...meta,
                        revision: meta.revision + 1,
                        eventSeq: event.eventSeq,
                        updatedAt: now,
                    },
                    meta.revision,
                ),
                this.repository.replace(
                    pk,
                    conversationSessionKeys.participant(participant.participantId),
                    available,
                ),
                this.repository.put(
                    pk,
                    `EVENT#${conversationSequenceKey(event.eventSeq)}`,
                    event,
                ),
                ...(helper ? [
                    {
                        type: 'check' as const,
                        tableName: getDynamoDbTableStageName(
                            'USERS',
                            process.env.ORG_NAME!,
                            process.env.STAGE!,
                        ),
                        key: { userId: meta.ownerUserId },
                        conditionExpression: preferences
                            ? '#preferences.#revision = :revision'
                            : 'attribute_not_exists(#preferences.#revision)',
                        expressionAttributeNames: {
                            '#preferences': 'agentOrchestrationPreferences',
                            '#revision': 'revision',
                        },
                        ...(preferences && { expressionAttributeValues: { ':revision': preferences.revision } }),
                    },
                    this.repository.put(
                        pk,
                        allowanceKey,
                        { revision: (allowance?.revision ?? 0) + 1 },
                        allowance?.revision,
                    ),
                ] : []),
            ])
        } catch (error) {
            if (!isTransactionConditionalCheckFailure(error))
                throw error

            return {
                status: 'unknown',
                reason: 'CONVERSATION_LAUNCH_COMMIT_RETRY',
            }
        }

        await this.ports.publish(event)

        return await this.confirmEnvironment(available)
    }

    private async confirmEnvironment(participant: ConversationParticipant): Promise<{
        status: 'delivered' | 'unknown'
        reason?: string
    }> {
        const placement = participant.builtInEnvironment

        if (
            placement?.isolation === 'dedicated'
            && !(await controlBuiltInEnvironment(
                placement.runnerId,
                {
                    kind: 'agent-environment-confirm',
                    environment: placement,
                },
            ))
        )
            return {
                status: 'unknown',
                reason: 'CONVERSATION_LAUNCH_COMMIT_RETRY',
            }

        return { status: 'delivered' }
    }

    async interrupt(
        pk: string,
        meta: ConversationMeta,
        intent: ConversationStoredSessionIntent,
    ): Promise<'done' | 'defer'> {
        if (
            !intent.participantId
            || !intent.actorUserId
        )
            return 'done'

        const access = await this.ports.authorize(
            meta.workspaceId,
            intent.actorUserId,
            true,
        )

        if (
            access.organizationId !== meta.organizationId
            || access.userId !== intent.actorUserId
        )
            return 'defer'

        const index = await this.repository.query<{ conversationAssetId: string }>(
            pk,
            nativeWorkerRuns({
                sessionGeneration: intent.sessionGeneration,
                participantId: intent.participantId,
            }),
            {
                descending: true,
                limit: 1,
            },
        )
        const backingId = index.items[0]?.conversationAssetId
        const backingPk = backingId ? conversationPartition(meta.organizationId, backingId) : undefined
        const backing = backingPk ? await this.repository.read<ConversationMeta>(backingPk, 'META') : undefined
        const worker = backing?.nativeSessionWorker
        const run = backing?.run
        const task = intent.taskId
            ? await this.repository.read<ConversationTask>(
                pk,
                conversationSessionKeys.task(intent.taskId),
            )
            : undefined
        const attempt = task?.currentAttemptId
            ? await this.repository.read<ConversationTaskAttempt>(
                pk,
                conversationSessionKeys.attempt(task.taskId, task.currentAttemptId),
            )
            : undefined
        const queued = backingPk
            && !run
            ? (await this.repository.query<{ turnId: string }>(
                backingPk,
                'QUEUED#',
                { limit: 1 },
            )).items[0]
            : undefined
        const turnId = run?.turnId ?? queued?.turnId
        const turn = backingPk
            && turnId
            ? await this.repository.read<ConversationTurn>(backingPk, `TURN#${turnId}`)
            : undefined
        const now = this.ports.now()
        const stop = this.outbox.transition(
            pk,
            intent,
            { state: 'delivered' },
            now,
        )
        const scope = {
            organizationId: meta.organizationId,
            workspaceId: meta.workspaceId,
            conversationAssetId: meta.conversationAssetId,
            userId: intent.actorUserId,
            ...(access.account && { account: access.account }),
        }
        const matched = !intent.taskId
            || (turn?.sessionTask?.taskId === intent.taskId && attempt?.attemptId === turn.sessionTask.attemptId)
        const ledger = new ConversationNativeTask(this.repository)
        const ended = backingPk
            && turn?.state === 'queued'
            && matched
            ? worker?.sourceTurnId
                ? await ledger.prepareWorkerMessage(
                    worker,
                    pk,
                    meta,
                    backingPk,
                    turn,
                    scope,
                    'stopped',
                    now,
                )
                : await ledger.prepare(
                    pk,
                    scope,
                    turn,
                    'stopped',
                    now,
                    backingPk,
                )
            : undefined
        const stopping = !ended
            && matched
            && run
            && !['completed', 'failed', 'stopped', 'stopping'].includes(run.state)
            ? {
                ...run,
                state: 'stopping' as const,
                continuationEpoch: run.continuationEpoch + 1,
                updatedAt: now,
            }
            : undefined
        const cancelled = task?.state === 'accepted'
            && task.assigneeParticipantId === intent.participantId
            && task.sessionGeneration === intent.sessionGeneration
            && !task.currentAttemptId
            ? {
                ...task,
                state: 'cancelled' as const,
                updatedAt: now,
            }
            : undefined

        try {
            await this.repository.commit([
                ...access.fences,
                stop.operation,
                ...(ended
                    ? [
                        this.repository.put(
                            pk,
                            'META',
                            {
                                ...meta,
                                ...ended.patch(meta),
                                revision: meta.revision + 1,
                                updatedAt: now,
                            },
                            meta.revision,
                        ),
                        ...ended.operations(meta),
                    ]
                    : cancelled
                        ? [
                            this.repository.put(
                                pk,
                                'META',
                                {
                                    ...meta,
                                    revision: meta.revision + 1,
                                    updatedAt: now,
                                },
                                meta.revision,
                            ),
                            this.repository.replace(
                                pk,
                                conversationSessionKeys.task(cancelled.taskId),
                                cancelled,
                            ),
                        ]
                        : [this.repository.revisionFence(pk, meta.revision)]),
                ...(backingPk
                    && backing
                    && stopping
                    ? [
                        this.repository.put(
                            backingPk,
                            'META',
                            {
                                ...backing,
                                run: stopping,
                                revision: backing.revision + 1,
                                updatedAt: now,
                            },
                            backing.revision,
                        ),
                        this.repository.replace(
                            backingPk,
                            `RUN#${stopping.runId}`,
                            stopping,
                        ),
                    ]
                    : []),
                ...(backingPk
                    && backing
                    && turn
                    && ended
                    ? [
                        this.repository.revisionFence(backingPk, backing.revision),
                        this.repository.replace(
                            backingPk,
                            `TURN#${turn.turnId}`,
                            {
                                ...turn,
                                state: 'stopped',
                            },
                        ),
                        this.repository.remove(backingPk, `QUEUED#${conversationSequenceKey(turn.commandSeq)}`),
                    ]
                    : []),
            ])
        } catch (error) {
            if (!isTransactionConditionalCheckFailure(error))
                throw error

            return 'defer'
        }

        if (ended) {
            this.ports.dispatchScheduled(now)

            for (const event of ended.events(meta))
                await this.ports.publish(event)
        }

        return 'done'
    }

    async deliver(
        pk: string,
        meta: ConversationMeta,
        intent: ConversationStoredSessionIntent,
    ): Promise<ConversationDispatchResult> {
        if (
            !intent.participantId
            || !intent.actorUserId
        )
            return 'done'

        if (!(await this.outbox.isFirst(pk, intent)))
            return retryFreshConversationDispatch(
                intent.createdAt,
                this.ports.now(),
            )

        const [task, sourceTurn, participant] = await Promise.all([
            intent.taskId ? this.repository.read<ConversationTask>(
                pk,
                conversationSessionKeys.task(intent.taskId),
            ) : undefined,
            intent.turnId ? this.repository.read<ConversationStoredTurn>(pk, `TURN#${intent.turnId}`) : undefined,
            this.repository.read<ConversationParticipant>(
                pk,
                conversationSessionKeys.participant(intent.participantId),
            ),
        ])

        if (intent.kind === 'deliver-task' ? !task || task.state !== 'accepted' || task.currentAttemptId || task.assigneeParticipantId !== intent.participantId : !sourceTurn || sourceTurn.state !== 'queued' || sourceTurn.recipientParticipantId !== intent.participantId)
            return 'done'

        const userAdmission = sourceTurn?.nativeWorkerUserAdmission
        const userTurn = intent.kind === 'deliver-message'
            && sourceTurn?.userId === intent.actorUserId
            && userAdmission?.participantId === intent.participantId
            && userAdmission.sessionGeneration === intent.sessionGeneration
        const funding = task?.nativeWorkerFunding ?? (userTurn ? undefined : participant?.nativeWorkerFunding)
        const request = task ? await this.fundingLineage.request(
            pk,
            'task',
            task.taskId,
        ) : undefined
        const externalRequester = request?.origin !== undefined
            && (!intent.predecessorAttemptId || request.retryCommandId === intent.commandId)
        const funded = funding ? await this.fundingFences(
            pk,
            meta,
            funding,
            intent.actorUserId,
            'task',
            task?.taskId ?? '',
            externalRequester,
        ) : undefined
        const fundingSource = funded?.source

        if (
            (funding && !funded)
            || (externalRequester && !funding)
        ) {
            if (intent.reason !== 'CONVERSATION_NATIVE_WORKER_FUNDING_UNAVAILABLE') {
                try {
                    await this.repository.commit([
                        this.outbox.transition(
                            pk,
                            intent,
                            {
                                state: 'waiting',
                                reason: 'CONVERSATION_NATIVE_WORKER_FUNDING_UNAVAILABLE',
                            },
                            this.ports.now(),
                        ).operation,
                    ])
                } catch (error) {
                    if (!isTransactionConditionalCheckFailure(error))
                        throw error
                }
            }

            return 'defer'
        }

        const sourceAssetId = request?.sourceConversationAssetId

        if (
            sourceAssetId
            && request.userId !== intent.actorUserId
        )
            return 'defer'

        const sourcePk = sourceAssetId ? conversationPartition(meta.organizationId, sourceAssetId) : undefined
        const sourceMeta = sourcePk ? await this.repository.read<ConversationMeta>(sourcePk, 'META') : undefined
        const sourceWorker = sourceMeta?.nativeSessionWorker
        const verifiedSource = sourceMeta?.ownerUserId === intent.actorUserId
            && sourceMeta.workspaceId === meta.workspaceId
            && sourceMeta.organizationId === meta.organizationId
            && sourceWorker?.conversationAssetId === meta.conversationAssetId
            && sourceWorker.sessionGeneration === intent.sessionGeneration

        if (
            sourceAssetId
            && (!verifiedSource || sourceMeta?.conversationAssetId !== sourceAssetId || (!request?.origin && sourceWorker?.participantId !== task?.delegatorParticipantId))
        )
            return 'defer'

        const taskSourcePartition = verifiedSource
            && sourcePk
            ? sourcePk
            : fundingSource
                && task?.sourceTurnId === funding?.turnId
                ? fundingSource.pk
                : pk
        const [taskSource, peerMessage, failureWake] = await Promise.all([
            task?.sourceTurnId ? this.repository.read<ConversationTurn>(taskSourcePartition, `TURN#${task.sourceTurnId}`) : undefined,
            sourceTurn?.sessionPeerMessage
                ? this.repository.read<ConversationPeerMessage>(
                    pk,
                    conversationSessionKeys.peerMessage(sourceTurn.sessionPeerMessage.messageId),
                )
                : undefined,
            sourceTurn?.sessionDeliveryFailure
                ? this.repository.read<ConversationStoredSessionIntent>(
                    pk,
                    conversationSessionKeys.intent(sourceTurn.sessionDeliveryFailure.wakeIntentSeq),
                )
                : undefined,
        ])

        if (
            sourceAssetId
            && (!taskSource || taskSource.turnId !== task?.sourceTurnId || taskSource.userId !== intent.actorUserId)
        )
            return 'defer'

        const worker = {
            ...(participant?.builtInEnvironment && { builtInEnvironment: participant.builtInEnvironment }),
            conversationAssetId: meta.conversationAssetId,
            sessionGeneration: intent.sessionGeneration,
            participantId: intent.participantId,
            intentSeq: intent.intentSeq,
            ...(funding && { funding }),
            ...(sourceTurn && { sourceTurnId: sourceTurn.turnId }),
        }
        const workerId = createHash('sha256')
            .update(
                JSON.stringify([worker, intent.actorUserId, intent.intentSeq]),
            )
            .digest('hex')
        const service = this.ports.service()
        const backing = await service.create(
            {
                protocolVersion: 1,
                workspaceId: meta.workspaceId,
                clientConversationId: `native-worker-${workerId}`,
                settings: sourceTurn?.settings ?? meta.settings,
            },
            intent.actorUserId,
            { nativeSessionWorker: worker },
        )
        const attemptId = conversationAttemptId(intent.intentSeq)
        const delegation = sourceTurn?.delegation
            ?? (taskSource?.userId === intent.actorUserId ? taskSource.delegation : undefined)
            ?? fundingSource?.turn.delegation
        const sourceIntents = new Map<string, {
            partition: string
            turnId: string
        }>()
        const addSource = (
            partition: string,
            turn?: ConversationTurn,
        ) => {
            if (
                turn
                && turn.userId === intent.actorUserId
            )
                sourceIntents.set(
                    JSON.stringify([partition, turn.turnId]),
                    {
                        partition,
                        turnId: turn.turnId,
                    },
                )
        }
        addSource(pk, sourceTurn)
        addSource(taskSourcePartition, taskSource)

        if (fundingSource)
            addSource(fundingSource.pk, fundingSource.turn)

        const restrictions = await Promise.all(
            [...sourceIntents.values()].map(source => this.repository.read<LegacyAgentIntent>(source.partition, `INTENT#${source.turnId}`)),
        )
        let legacy: LegacyAgentIntent | undefined

        for (const permission of restrictions) {
            if (!permission)
                continue

            legacy = {
                intent: !legacy
                    || permission.intent === 'chat'
                    || agentIntentAllows(legacy.intent, permission.intent)
                    ? permission.intent
                    : legacy.intent,
                operationFamilies: legacy ? legacy.operationFamilies.filter(family => permission.operationFamilies.includes(family)) : permission.operationFamilies,
                targetAssetIds: legacy ? legacy.targetAssetIds.filter(assetId => permission.targetAssetIds.includes(assetId)) : permission.targetAssetIds,
                needsClarification: Boolean(legacy?.needsClarification || permission.needsClarification),
                ...(legacy?.question
                    || permission.question
                    ? { question: legacy?.question ?? permission.question }
                    : {}),
            }
        }

        const result = await service.submit(
            {
                protocolVersion: 1,
                workspaceId: meta.workspaceId,
                conversationAssetId: backing.conversationAssetId,
                settingsRevision: backing.settingsRevision,
                clientMessageId: `native-work-${attemptId}`,
                references: sourceTurn?.references ?? (taskSource?.userId === intent.actorUserId ? taskSource.references : []),
                ...conversationArtifactTargets(sourceTurn ?? (taskSource?.userId === intent.actorUserId ? taskSource : undefined)),
                fragment: sourceTurn?.fragment ?? taskFragment(
                    conversationTaskInstruction(task!, intent),
                ),
            },
            intent.actorUserId,
            {
                ...(delegation && { delegation }),
                ...(task && { sessionTask: {
                    taskId: task.taskId,
                    attemptId,
                    authorLabel: `Task from ${task.delegatorParticipantId}`,
                } }),
                ...(sourceTurn?.sessionReportPickup && { sessionReportPickup: sourceTurn.sessionReportPickup }),
                ...(sourceTurn?.sessionPeerMessage && peerMessage && {
                    sessionPeerMessage: {
                        ...peerMessage,
                        deliveryIntentSeq: sourceTurn.sessionPeerMessage.deliveryIntentSeq,
                    },
                }),
                ...(sourceTurn?.sessionDeliveryFailure && failureWake?.deliveryFailure && {
                    sessionDeliveryFailure: {
                        ...sourceTurn.sessionDeliveryFailure,
                        failure: failureWake.deliveryFailure,
                    },
                }),
                nativeSessionWorker: true,
                sessionDelivery: {
                    generation: intent.sessionGeneration,
                    operations: receipt => {
                        const now = this.ports.now()
                        const attempt: ConversationTaskAttempt = {
                            taskId: conversationWorkId(intent),
                            attemptId,
                            participantId: worker.participantId,
                            sessionGeneration: worker.sessionGeneration,
                            intentSeq: intent.intentSeq,
                            turnId: sourceTurn?.turnId ?? receipt.turnId,
                            state: 'accepted',
                            ...(intent.predecessorAttemptId && { predecessorAttemptId: intent.predecessorAttemptId }),
                            ...(intent.recoveryOrigin && { recoveryOrigin: intent.recoveryOrigin }),
                            ...(intent.recoveryTierBand && { recoveryTierBand: intent.recoveryTierBand }),
                            createdAt: now,
                            updatedAt: now,
                        }

                        return [
                            ...(funded?.operations ?? []),
                            this.repository.put(
                                pk,
                                'META',
                                {
                                    ...meta,
                                    revision: meta.revision + 1,
                                    updatedAt: now,
                                },
                                meta.revision,
                            ),
                            ...(legacy ? [this.repository.put(
                                conversationPartition(meta.organizationId, backing.conversationAssetId),
                                `INTENT#${receipt.turnId}`,
                                legacy,
                            )] : []),
                            this.repository.put(
                                pk,
                                conversationSessionKeys.attempt(attempt.taskId, attemptId),
                                attempt,
                            ),
                            this.repository.put(
                                pk,
                                `${nativeWorkerRuns(worker)}${conversationSequenceKey(intent.intentSeq)}`,
                                {
                                    conversationAssetId: backing.conversationAssetId,
                                },
                            ),
                            ...(task ? [this.repository.replace(
                                pk,
                                conversationSessionKeys.task(task.taskId),
                                {
                                    ...task,
                                    currentAttemptId: attemptId,
                                    updatedAt: now,
                                },
                            )] : []),
                            ...(sourceTurn ? [this.repository.replace(
                                pk,
                                `TURN#${sourceTurn.turnId}`,
                                {
                                    ...sourceTurn,
                                    state: 'running',
                                },
                            )] : []),
                            this.outbox.transition(
                                pk,
                                intent,
                                {
                                    state: 'delivered',
                                    turnId: sourceTurn?.turnId ?? receipt.turnId,
                                },
                                now,
                            ).operation,
                        ]
                    },
                },
            },
        )

        if (result.status !== 'rejected')
            return 'done'

        if (result.error.code !== 'CONVERSATION_BUSY')
            return 'defer'

        const now = this.ports.now()

        if (intent.turnId)
            logAgentTurnTiming(
                'addressed-delivery-contended',
                { turnId: intent.turnId },
                now - intent.createdAt,
            )

        return retryFreshConversationDispatch(
            intent.createdAt,
            now,
            freshWorkerSubmissionRetryWindowMs,
        )
    }
}
