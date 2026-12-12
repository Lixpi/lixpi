import {
    createHash,
    randomUUID,
} from 'node:crypto'
import {
    DEFAULT_AGENT_ATTEMPT_HEARTBEAT,
    type AgentAttemptHeartbeat,
    type ConversationEvent,
    type ConversationEventPayloads,
    type ConversationMessage,
    type ConversationHumanAction,
    type ConversationRun,
    type ConversationTaskAttempt,
    type ConversationTurn,
    type AgentOperation,
    type AgentTurnBudget,
    type ConversationOperationSummary,
} from '@lixpi/constants'
import {
    isTransactionConditionalCheckFailure,
    type TransactOperation,
} from '@lixpi/dynamodb-service'
import {
    conversationPartition,
    conversationSequenceKey,
    conversationSessionKeys,
    conversationSessionState,
    fundedNativeWorkerTasks,
    isConversationGenerationOpen,
    nativeWorkerSession,
    type ConversationRepository,
    type ConversationMeta,
    type ConversationDispatch,
    type NativeSessionWorker,
} from './conversation-repository.ts'
import {
    type ConversationAccess,
} from './conversation-service.ts'
import {
    type AgentConfiguration,
} from './agent-configuration.ts'
import {
    ConversationNativeTask,
    builtInTurnAttempt,
} from './conversation-native-task.ts'
import {
    readWorkspaceAgentConfiguration,
    workspaceAgentAdmissionFence,
    workspaceAgentStartDeferred,
} from './workspace-agent-configuration.ts'
import { AgentToolsPending } from './agent-pending-tools.ts'
import { ConversationDeliveryFailures } from './conversation-delivery-failures.ts'
import { mergeConversationTransactionOperations } from './conversation-transaction-operations.ts'
import {
    type DelegationOperation,
} from './agent-delegation.ts'
import {
    ConversationNativeWorkerFundingLineage,
    type ConversationNativeWorkerFundingSource,
} from './conversation-session.ts'

export type ConversationOwnerPorts = {
    authorize: (
        workspaceId: string,
        userId: string,
        write: boolean,
    ) => Promise<ConversationAccess>
    publish: (event: ConversationEvent) => Promise<void>
    // Wakes the outbox sweep after a finished session task commits its notice.
    dispatchScheduled?: (dueAt: number) => void
    heartbeat?: (meta: ConversationMeta) => Promise<AgentAttemptHeartbeat>
    now: () => number
}

const terminal = new Set([
    'stopped',
    'completed',
    'failed',
])

type BudgetSource = ConversationNativeWorkerFundingSource & { fences: TransactOperation[] }

type AdmissionLease = {
    revision: number
    ownerId: string
    leaseExpiresAt: number
    expiresAt: number
}

const budgetDimensions = [
    {
        count: 'modelCalls',
        maximum: 'maxModelCalls',
    },
    {
        count: 'toolCalls',
        maximum: 'maxToolCalls',
    },
    {
        count: 'specialistCalls',
        maximum: 'maxSpecialistCalls',
    },
    {
        count: 'delegationCalls',
        maximum: 'maxDelegationCalls',
    },
] as const

const admissionPartition = (job: ConversationDispatch): string =>
    `ORG#${encodeURIComponent(job.organizationId)}#AGENT_ADMISSION#${encodeURIComponent(job.userId)}`

// A fresh allowance for a turn. A delegated turn never gets more than the
// caller had left when it delegated, for every kind.
export const createTurnBudget = (
    configuration: AgentConfiguration,
    turn: Pick<ConversationTurn, 'delegation'>,
): AgentTurnBudget => {
    const limits = turn.delegation?.budgetLimits

    return {
        modelCalls: 0,
        toolCalls: 0,
        specialistCalls: 0,
        delegationCalls: 0,
        maxModelCalls: Math.min(configuration.maxModelCalls, limits?.maxModelCalls ?? Infinity),
        maxToolCalls: Math.min(configuration.maxToolCalls, limits?.maxToolCalls ?? Infinity),
        maxSpecialistCalls: Math.min(configuration.maxSpecialistCalls, limits?.maxSpecialistCalls ?? Infinity),
        maxDelegationCalls: Math.min(configuration.maxDelegationCalls, limits?.maxDelegationCalls ?? Infinity),
    }
}

export class ConversationOwner {
    readonly partition: string
    readonly abort = new AbortController()
    private released = false
    private toolBudgetTail = Promise.resolve()

    private constructor(
        readonly job: ConversationDispatch,
        readonly ownerId: string,
        readonly epoch: number,
        readonly heartbeat: AgentAttemptHeartbeat,
        readonly initialLeaseExpiresAt: number,
        readonly sessionGeneration: number,
        private readonly admissionSlot: string,
        private readonly repository: ConversationRepository,
        private readonly ports: ConversationOwnerPorts,
        readonly nativeSessionWorker?: NativeSessionWorker,
    ) {
        this.partition = conversationPartition(job.organizationId, job.conversationAssetId)
    }

    static async acquire(
        job: ConversationDispatch,
        repository: ConversationRepository,
        ports: ConversationOwnerPorts,
    ): Promise<ConversationOwner | undefined> {
        const access = await ports.authorize(
            job.workspaceId,
            job.userId,
            true,
        )

        if (access.organizationId !== job.organizationId)
            throw new Error('CONVERSATION_TENANT_MISMATCH')

        const partition = conversationPartition(job.organizationId, job.conversationAssetId)
        const meta = await repository.read<ConversationMeta>(partition, 'META')
        const now = ports.now()

        if (
            !meta?.activated
            || meta.workspaceId !== job.workspaceId
        )
            throw new Error('CONVERSATION_NOT_FOUND')

        if (
            meta.sessionClosedAt !== undefined
            || (meta.nativeParticipantRevoked && job.purpose !== 'projection')
        )
            throw new Error('CONVERSATION_SESSION_CLOSED')

        if ((meta.leaseExpiresAt ?? 0) > now)
            return undefined

        if (meta.graphInvocation)
            return undefined

        const shared = meta.nativeSessionWorker ? await nativeWorkerSession(
            repository,
            job.organizationId,
            meta.nativeSessionWorker,
        ) : undefined

        if (
            meta.nativeSessionWorker
            && !shared
        )
            throw new Error('CONVERSATION_SESSION_CLOSED')

        const ownerId = randomUUID()
        const heartbeat = (await ports.heartbeat?.(meta)) ?? DEFAULT_AGENT_ATTEMPT_HEARTBEAT
        const next = {
            ...meta,
            epoch: meta.epoch + 1,
            revision: meta.revision + 1,
            leaseOwner: ownerId,
            leaseExpiresAt: now + heartbeat.intervalMs * heartbeat.missedThreshold,
        }

        for (let slot = 0; slot < 2; slot++) {
            const slotKey = `SLOT#${slot}`
            const admission = await repository.read<AdmissionLease>(
                admissionPartition(job),
                slotKey,
            )

            if (
                admission
                && admission.leaseExpiresAt > now
            )
                continue

            try {
                await repository.commit([
                    ...access.fences,
                    ...(shared ? [repository.revisionFence(shared.pk, shared.meta.revision)] : []),
                    repository.put(
                        partition,
                        'META',
                        next,
                        meta.revision,
                    ), repository.put(
                        admissionPartition(job),
                        slotKey,
                        {
                            revision: (admission?.revision ?? 0) + 1,
                            ownerId,
                            leaseExpiresAt: next.leaseExpiresAt,
                            expiresAt: Math.ceil(next.leaseExpiresAt / 1000),
                        },
                        admission?.revision,
                    )])

                return new ConversationOwner(
                    job,
                    ownerId,
                    next.epoch,
                    heartbeat,
                    next.leaseExpiresAt,
                    conversationSessionState(meta).sessionGeneration,
                    slotKey,
                    repository,
                    ports,
                    meta.nativeSessionWorker,
                )
            } catch (error) {
                if (!isTransactionConditionalCheckFailure(error))
                    throw error
            }
        }

        return undefined
    }

    get sessionPartition(): string {
        return this.nativeSessionWorker
            ? conversationPartition(this.job.organizationId, this.nativeSessionWorker.conversationAssetId)
            : this.partition
    }

    async session(): Promise<ConversationMeta> {
        if (!this.nativeSessionWorker)
            return await this.read()

        const shared = await nativeWorkerSession(
            this.repository,
            this.job.organizationId,
            this.nativeSessionWorker,
        )

        if (!shared)
            throw new Error('CONVERSATION_SESSION_CLOSED')

        return shared.meta
    }

    async read(): Promise<ConversationMeta> {
        const meta = await this.repository.read<ConversationMeta>(this.partition, 'META')

        if (
            this.released
            || !meta
            || meta.epoch !== this.epoch
            || !isConversationGenerationOpen(meta, this.sessionGeneration)
            || (meta.nativeParticipantRevoked && this.job.purpose !== 'projection')
            || meta.leaseOwner !== this.ownerId
            || (meta.leaseExpiresAt ?? 0) <= this.ports.now()
        ) {
            this.abort.abort(
                new Error('CONVERSATION_OWNER_LOST'),
            )

            throw new Error('CONVERSATION_OWNER_LOST')
        }

        return meta
    }

    async fences(expectedContinuation?: number): Promise<TransactOperation[]> {
        const meta = await this.read()
        const access = await this.ports.authorize(
            this.job.workspaceId,
            this.job.userId,
            true,
        )

        this.assertNativeWorkerAccess(access)

        if (
            expectedContinuation !== undefined
            && (meta.run?.continuationEpoch !== expectedContinuation || !['running', 'waiting-tools'].includes(meta.run.state))
        )
            throw new Error('CONVERSATION_CONTINUATION_STOPPED')

        const fence = this.repository.ownerFence(
            meta,
            this.ports.now(),
            this.job.purpose === 'projection',
        )

        if (expectedContinuation !== undefined) {
            fence.conditionExpression += ' AND #run.#continuation = :continuation AND #run.#state = :runState'
            fence.expressionAttributeNames = {
                ...fence.expressionAttributeNames,
                '#run': 'run',
                '#continuation': 'continuationEpoch',
                '#state': 'state',
            }
            fence.expressionAttributeValues = {
                ...fence.expressionAttributeValues,
                ':continuation': expectedContinuation,
                ':runState': meta.run!.state,
            }
        }

        const shared = this.nativeSessionWorker ? await this.session() : undefined

        const sources = expectedContinuation === undefined ? [] : await this.budgetSources(meta)

        return mergeConversationTransactionOperations([
            ...access.fences,
            fence,
            this.admissionFence(),
            ...(shared ? [this.repository.revisionFence(this.sessionPartition, shared.revision)] : []),
            ...sources.flatMap(
                source => [
                    this.repository.revisionFence(source.pk, source.meta.revision),
                    ...source.activity,
                    ...source.fences,
                ],
            ),
        ])
    }

    private assertNativeWorkerAccess(access: ConversationAccess): void {
        if (
            this.nativeSessionWorker
            && (access.organizationId !== this.job.organizationId || access.workspaceId !== this.job.workspaceId || access.userId !== this.job.userId)
        )
            throw new Error('CONVERSATION_WORKSPACE_ACCESS_DENIED')
    }

    private admissionFence(): TransactOperation {
        return {
            type: 'check',
            tableName: this.repository.tableName,
            key: {
                pk: admissionPartition(this.job),
                sk: this.admissionSlot,
            },
            conditionExpression: '#owner = :owner AND #expires > :now',
            expressionAttributeNames: {
                '#owner': 'ownerId',
                '#expires': 'leaseExpiresAt',
            },
            expressionAttributeValues: {
                ':owner': this.ownerId,
                ':now': this.ports.now(),
            },
        }
    }

    private async admissionMutation(leaseExpiresAt?: number): Promise<TransactOperation> {
        const pk = admissionPartition(this.job)
        const admission = await this.repository.read<AdmissionLease>(pk, this.admissionSlot)

        if (
            !admission
            || admission.ownerId !== this.ownerId
        )
            throw new Error('CONVERSATION_OWNER_LOST')

        if (leaseExpiresAt === undefined) {
            const operation = this.repository.remove(pk, this.admissionSlot)
            operation.conditionExpression = '#owner = :owner'
            operation.expressionAttributeNames = { '#owner': 'ownerId' }
            operation.expressionAttributeValues = { ':owner': this.ownerId }

            return operation
        }

        return this.repository.put(
            pk,
            this.admissionSlot,
            {
                ...admission,
                revision: admission.revision + 1,
                leaseExpiresAt,
                expiresAt: Math.ceil(leaseExpiresAt / 1000),
            },
            admission.revision,
        )
    }

    async renew(): Promise<number> {
        const meta = await this.mutate(
            meta => ({
                ...meta,
                leaseExpiresAt: this.ports.now() + this.heartbeat.intervalMs * this.heartbeat.missedThreshold,
            }),
        )

        return meta.leaseExpiresAt!
    }

    async release(): Promise<void> {
        this.released = true
        this.abort.abort()

        // Close may revoke this generation before local execution exits. Only
        // remove the ownership fields and the admission slot this process held.
        for (let attempt = 0; attempt < 10; attempt++) {
            const meta = await this.repository.read<ConversationMeta>(this.partition, 'META')

            if (
                !meta
                || meta.epoch !== this.epoch
                || meta.leaseOwner !== this.ownerId
            )
                return

            const next = {
                ...meta,
                revision: meta.revision + 1,
                updatedAt: this.ports.now(),
            }
            delete next.leaseOwner
            delete next.leaseExpiresAt
            const operation = this.repository.put(
                this.partition,
                'META',
                next,
                meta.revision,
            )
            operation.conditionExpression += ' AND #epoch = :epoch AND #owner = :owner'
            operation.expressionAttributeNames = {
                ...operation.expressionAttributeNames,
                '#epoch': 'epoch',
                '#owner': 'leaseOwner',
            }
            operation.expressionAttributeValues = {
                ...operation.expressionAttributeValues,
                ':epoch': this.epoch,
                ':owner': this.ownerId,
            }

            try {
                await this.repository.commit([operation, await this.admissionMutation()])

                return
            } catch (error) {
                if (
                    !isTransactionConditionalCheckFailure(error)
                    || attempt === 9
                )
                    throw error
            }
        }
    }

    async start(
        turn: ConversationTurn,
        configuration: AgentConfiguration,
    ): Promise<ConversationRun> {
        let sessionStart: ConversationEvent | undefined
        const saved = await this.mutate(
            meta => {
                const recovering = meta.run && !terminal.has(meta.run.state)

                if (
                    recovering
                    && meta.run!.turnId !== turn.turnId
                )
                    throw new Error('CONVERSATION_RUN_ACTIVE')

                return {
                    ...meta,
                    run: recovering ? {
                        ...meta.run!,
                        epoch: this.epoch,
                        state: 'running',
                    } : {
                        runId: `run-${turn.turnId}`,
                        budgetAllocationId: this.nativeSessionWorker?.funding?.budgetAllocationId ?? `budget-${turn.turnId}`,
                        turnId: turn.turnId,
                        state: 'running',
                        epoch: this.epoch,
                        instructionRevision: turn.commandSeq,
                        continuationEpoch: 0,
                        budget: createTurnBudget(configuration, turn),
                        operationIds: [],
                        updatedAt: this.ports.now(),
                    },
                }
            },
            async meta => {
                const worker = this.nativeSessionWorker
                const session = worker ? await this.session() : meta
                const tasks = new ConversationNativeTask(this.repository)
                const now = this.ports.now()
                const starting = !meta.run || terminal.has(meta.run.state)
                const workspace = starting ? await readWorkspaceAgentConfiguration(this.repository, session) : undefined

                if (workspaceAgentStartDeferred(workspace))
                    throw new Error('WORKSPACE_AGENT_CONFIGURATION_PENDING')

                const started = worker?.sourceTurnId
                    ? await tasks.startWorkerMessage(
                        this.sessionPartition,
                        worker,
                        this.ownerId,
                        this.epoch,
                        now,
                    )
                    : await tasks.start(
                        this.sessionPartition,
                        session,
                        turn,
                        this.ownerId,
                        this.epoch,
                        now,
                    )

                sessionStart = undefined

                if (
                    worker
                    && started[0]?.type === 'put'
                ) {
                    const attempt = started[0].item as unknown as ConversationTaskAttempt
                    sessionStart = {
                        protocolVersion: 1,
                        workspaceId: session.workspaceId,
                        conversationAssetId: session.conversationAssetId,
                        type: 'session.attempt.changed',
                        turnId: attempt.turnId ?? turn.turnId,
                        runId: `run-${turn.turnId}`,
                        epoch: session.epoch,
                        eventSeq: session.eventSeq + 1,
                        createdAt: now,
                        payload: {
                            taskId: attempt.taskId,
                            attemptId: attempt.attemptId,
                            participantId: attempt.participantId,
                            state: 'running',
                            ...(attempt.turnId && { turnId: attempt.turnId }),
                            ...(attempt.predecessorAttemptId && { predecessorAttemptId: attempt.predecessorAttemptId }),
                            ...(attempt.recoveryOrigin && { recoveryOrigin: attempt.recoveryOrigin }),
                        },
                    }
                }

                return [
                    ...(starting ? [workspaceAgentAdmissionFence(
                        this.repository,
                        session,
                        workspace,
                    )] : []),
                    this.repository.replace(
                        this.partition,
                        `TURN#${turn.turnId}`,
                        {
                            ...turn,
                            state: 'running',
                        },
                    ),
                    this.repository.remove(this.partition, `QUEUED#${conversationSequenceKey(turn.commandSeq)}`),
                    ...started,
                    ...(sessionStart ? [
                        this.repository.put(
                            this.sessionPartition,
                            'META',
                            {
                                ...session,
                                revision: session.revision + 1,
                                eventSeq: sessionStart.eventSeq,
                                updatedAt: now,
                            },
                            session.revision,
                        ),
                        this.repository.put(
                            this.sessionPartition,
                            `EVENT#${conversationSequenceKey(sessionStart.eventSeq)}`,
                            sessionStart,
                        ),
                    ] : []),
                ]
            },
        )

        if (sessionStart)
            await this.publish(sessionStart)

        await this.event('run.state', saved.run!)

        return saved.run!
    }

    async steer(turn: ConversationTurn): Promise<ConversationRun> {
        const saved = await this.mutate(meta => {
            if (
                !meta.run
                || meta.run.state !== 'running'
            )
                throw new Error('CONVERSATION_CONTINUATION_STOPPED')

            const {
                interruptId: _interruptId,
                ...run
            } = meta.run

            return {
                ...meta,
                queueRevision: meta.queueRevision + 1,
                run: {
                    ...run,
                    turnId: turn.turnId,
                    instructionRevision: turn.commandSeq,
                    continuationEpoch: meta.run.continuationEpoch + 1,
                    updatedAt: this.ports.now(),
                },
            }
        }, async meta => {
            const current = await this.repository.read<ConversationTurn>(this.partition, `TURN#${meta.run!.turnId}`)
            const steering = await this.repository.read<ConversationTurn>(this.partition, `TURN#${turn.turnId}`)

            if (
                !current
                || steering?.state !== 'queued'
            )
                throw new Error('CONVERSATION_STEER_NO_LONGER_QUEUED')

            return [
                this.repository.replace(
                    this.partition,
                    `TURN#${current.turnId}`,
                    {
                        ...current,
                        state: 'completed',
                    },
                ),
                this.repository.replace(
                    this.partition,
                    `TURN#${turn.turnId}`,
                    {
                        ...turn,
                        ...(current.sessionTask ? { sessionTask: current.sessionTask } : {}),
                        state: 'running',
                    },
                ),
                this.repository.remove(this.partition, `QUEUED#${conversationSequenceKey(turn.commandSeq)}`),
            ]
        })
        await this.event('run.state', saved.run!)

        return saved.run!
    }

    async renewBudget(
        answer: ConversationTurn,
        configuration: AgentConfiguration,
        responseMessageId: string,
    ): Promise<ConversationRun> {
        const allocationId = `budget-${answer.turnId}`
        const receiptKey = `BUDGET_ANSWER#${answer.turnId}`
        const recover = async (): Promise<ConversationRun | undefined> => {
            const receipt = await this.repository.read<{
                allocationId: string
                runId: string
                interruptId: string
                userId: string
            }>(this.partition, receiptKey)

            if (!receipt)
                return undefined

            const meta = await this.read()
            await this.fences(meta.run?.continuationEpoch)

            if (
                receipt.allocationId !== allocationId
                || receipt.interruptId !== answer.interruptId
                || receipt.userId !== answer.userId
                || receipt.runId !== meta.run?.runId
            )
                throw new Error('CONVERSATION_BUDGET_IDEMPOTENCY_CONFLICT')

            return meta.run
        }
        const recovered = await recover()

        if (recovered)
            return recovered

        let saved: ConversationMeta

        try {
            saved = await this.mutate(meta => {
                if (
                    !meta.run
                    || meta.run.state !== 'running'
                    || !answer.interruptId
                    || meta.run.interruptId !== answer.interruptId
                    || answer.userId !== this.job.userId
                )
                    throw new Error('STALE_CONVERSATION_INTERRUPT')

                const run = {
                    ...meta.run,
                    budgetAllocationId: allocationId,
                    continuedFromBudgetAllocationId: meta.run.budgetAllocationId ?? `budget-${meta.run.runId}`,
                    budget: createTurnBudget(configuration, answer),
                    updatedAt: this.ports.now(),
                }
                delete run.interruptId
                delete run.humanAction

                return {
                    ...meta,
                    queueRevision: meta.queueRevision + 1,
                    run,
                }
            }, async meta => {
                const current = await this.repository.read<ConversationTurn>(this.partition, `TURN#${answer.turnId}`)

                if (
                    current?.state !== 'queued'
                    || current.interruptId !== answer.interruptId
                    || current.userId !== answer.userId
                )
                    throw new Error('CONVERSATION_INTERRUPT_ALREADY_ANSWERED')

                const previousId = meta.run!.budgetAllocationId ?? `budget-${meta.run!.runId}`
                const previous = await this.repository.read<Record<string, unknown>>(this.partition, `BUDGET_ALLOCATION#${previousId}`)

                return [
                    this.repository.replace(
                        this.partition,
                        `BUDGET_ALLOCATION#${previousId}`,
                        {
                            ...previous,
                            allocationId: previousId,
                            runId: meta.run!.runId,
                            turnId: meta.run!.turnId,
                            budget: meta.run!.budget,
                            ...(meta.run!.continuedFromBudgetAllocationId ? { previousAllocationId: meta.run!.continuedFromBudgetAllocationId } : {}),
                        },
                    ),
                    this.repository.put(
                        this.partition,
                        `BUDGET_ALLOCATION#${allocationId}`,
                        {
                            allocationId,
                            previousAllocationId: previousId,
                            runId: meta.run!.runId,
                            turnId: meta.run!.turnId,
                            acceptedAnswerTurnId: answer.turnId,
                            createdAt: this.ports.now(),
                        },
                    ),
                    this.repository.put(
                        this.partition,
                        receiptKey,
                        {
                            allocationId,
                            runId: meta.run!.runId,
                            interruptId: answer.interruptId,
                            userId: answer.userId,
                        },
                    ),
                    this.repository.remove(this.partition, `BUDGET_WAIT#${meta.run!.turnId}`),
                    this.repository.replace(
                        this.partition,
                        `INPUT_RESPONSE#${meta.run!.turnId}`,
                        { responseMessageId },
                    ),
                    this.repository.replace(
                        this.partition,
                        `TURN#${answer.turnId}`,
                        {
                            ...current,
                            state: 'completed',
                        },
                    ),
                    this.repository.remove(this.partition, `QUEUED#${conversationSequenceKey(answer.commandSeq)}`),
                ]
            })
        } catch (error) {
            const committed = await recover()

            if (!committed)
                throw error

            return committed
        }

        await this.event('run.state', saved.run!)

        return saved.run!
    }

    private chargeBudget(
        meta: ConversationMeta,
        kind: 'modelCalls' | 'toolCalls' | 'specialistCalls' | 'delegationCalls',
        continuation: number,
    ): ConversationMeta {
        const maximum = {
            modelCalls: 'maxModelCalls',
            toolCalls: 'maxToolCalls',
            specialistCalls: 'maxSpecialistCalls',
            delegationCalls: 'maxDelegationCalls',
        } as const
        const run = meta.run

        if (
            !run
            || run.state === 'stopping'
            || terminal.has(run.state)
            || run.continuationEpoch !== continuation
        )
            throw new Error('CONVERSATION_CONTINUATION_STOPPED')

        if (run.budget[kind] >= run.budget[maximum[kind]])
            throw new Error(`AGENT_BUDGET_EXHAUSTED:${kind}`)

        return {
            ...meta,
            run: {
                ...run,
                budget: {
                    ...run.budget,
                    [kind]: run.budget[kind] + 1,
                },
            },
        }
    }

    async consumeBudget(
        kind: 'modelCalls' | 'toolCalls' | 'specialistCalls' | 'delegationCalls',
        continuation: number,
        operations: TransactOperation[] | (() => Promise<TransactOperation[]>) = [],
        expectedRun?: Pick<ConversationRun, 'runId' | 'instructionRevision'>,
    ): Promise<void> {
        await this.mutate(
            meta => {
                if (
                    expectedRun
                    && (
                    meta.run?.runId !== expectedRun.runId
                    || meta.run.instructionRevision !== expectedRun.instructionRevision
                )
                )
                    throw new Error('CONVERSATION_CONTINUATION_STOPPED')

                return this.chargeBudget(
                    meta,
                    kind,
                    continuation,
                )
            },
            typeof operations === 'function' ? operations : () => operations,
        )
    }

    async consumeToolCallBudget(
        name: string,
        callId: string,
        continuation: number,
        namespace?: string,
    ): Promise<void> {
        // Parallel calls from one model response all charge the same META row.
        // Queue their claims so they cannot exhaust its conditional retries.
        const previous = this.toolBudgetTail
        const {
            promise,
            resolve,
        } = Promise.withResolvers<void>()
        this.toolBudgetTail = promise
        await previous

        try {
            await this.chargeToolCallBudget(
                name,
                callId,
                continuation,
                namespace,
            )
        } finally {
            resolve()
        }
    }

    private async chargeToolCallBudget(
        name: string,
        callId: string,
        continuation: number,
        namespace?: string,
    ): Promise<void> {
        const run = (await this.read()).run

        if (
            !run
            || !callId
            || run.continuationEpoch !== continuation
        )
            throw new Error('CONVERSATION_CONTINUATION_STOPPED')

        const key = `TOOL_BUDGET#${createHash('sha256').update(
            JSON.stringify([run.runId, continuation, run.instructionRevision, namespace, callId]),
        ).digest('hex')}`
        const existing = await this.repository.read<{ name: string }>(this.partition, key)

        if (existing) {
            if (existing.name !== name)
                throw new Error('AGENT_TOOL_BUDGET_IDEMPOTENCY_CONFLICT')

            await this.fences(continuation)

            return
        }

        try {
            await this.consumeBudget(
                'toolCalls',
                continuation,
                [
                    this.repository.put(
                        this.partition,
                        key,
                        { name },
                    ),
                ],
                run,
            )
        } catch (error) {
            const committed = await this.repository.read<{ name: string }>(this.partition, key)

            if (committed?.name !== name)
                throw error

            await this.fences(continuation)
        }
    }

    // The caller adds these writes to the child acceptance transaction, with
    // the normal active-owner fence, so a duplicate send spends budget once.
    async prepareDelegationCharge(continuation: number): Promise<{
        run: ConversationRun
        payerBudget?: AgentTurnBudget
        operations: TransactOperation[]
    }> {
        const meta = await this.read()
        const charged = this.chargeBudget(
            meta,
            'delegationCalls',
            continuation,
        )
        const next = {
            ...charged,
            revision: meta.revision + 1,
            updatedAt: this.ports.now(),
        }
        const run = next.run!
        const fences = await this.fences(continuation)
        const funded = await this.chargeBudgetSources(meta, next)

        return {
            run,
            payerBudget: funded?.budget,
            operations: [
                ...fences,
                this.repository.put(
                    this.partition,
                    'META',
                    next,
                    meta.revision,
                ),
                this.repository.replace(
                    this.partition,
                    `RUN#${run.runId}`,
                    run,
                ),
                ...(funded?.operations ?? []),
            ],
        }
    }

    async finish(
        state: 'completed' | 'failed' | 'stopped',
        error?: ConversationRun['error'],
    ): Promise<void> {
        let finishing: ConversationTurn | undefined
        let sessionTask: Awaited<ReturnType<ConversationNativeTask['prepare']>>
        let processingFailure: Awaited<ReturnType<ConversationDeliveryFailures['prepareProcessingFailure']>>
        let sharedSession: ConversationMeta | undefined
        let sessionEvents: ConversationEvent[] = []
        let endedTurnAttempt: ConversationTaskAttempt | undefined
        let endedTurnEvent: ConversationEvent | undefined
        const saved = await this.mutate(
            async meta => {
                if (!meta.run)
                    throw new Error('CONVERSATION_RUN_REQUIRED')

                if (
                    state === 'completed'
                    && (
                    meta.run.externalDelegationsPending
                    || await this.hasFundedNativeWork(meta.run.runId)
                )
                )
                    throw new AgentToolsPending()

                finishing = await this.repository.read<ConversationTurn>(this.partition, `TURN#${meta.run.turnId}`)
                // Recompute the finish after any command wins a revision race.
                sharedSession = this.nativeSessionWorker ? await this.session() : undefined
                const tasks = new ConversationNativeTask(this.repository)
                const scope = {
                    organizationId: this.job.organizationId,
                    workspaceId: this.job.workspaceId,
                    conversationAssetId: sharedSession?.conversationAssetId ?? this.job.conversationAssetId,
                    userId: this.job.userId,
                    ...(this.job.account ? { account: this.job.account } : {}),
                }
                const now = this.ports.now()
                sessionTask = finishing
                    ? sharedSession
                        && this.nativeSessionWorker?.sourceTurnId
                        ? await tasks.prepareWorkerMessage(
                            this.nativeSessionWorker,
                            this.sessionPartition,
                            sharedSession,
                            this.partition,
                            finishing,
                            scope,
                            state,
                            now,
                            error?.code,
                        )
                        : await tasks.prepare(
                            this.sessionPartition,
                            scope,
                            finishing,
                            state,
                            now,
                            this.partition,
                            sharedSession ? meta.run.runId : undefined,
                        )
                    : undefined
                processingFailure = state === 'failed'
                    && finishing
                    && !terminal.has(meta.run.state)
                    && !sessionTask
                    ? await new ConversationDeliveryFailures(this.repository).prepareProcessingFailure(
                        this.partition,
                        meta,
                        finishing,
                        error?.code ?? 'CONVERSATION_NATIVE_TURN_FAILED',
                        this.ports.now(),
                    )
                    : undefined
                sessionEvents = processingFailure ? [processingFailure.event] : sessionTask?.events(sharedSession ?? meta) ?? []
                endedTurnAttempt = undefined
                endedTurnEvent = undefined

                if (
                    finishing
                    && !finishing.sessionTask
                    && !sharedSession
                ) {
                    const identity = builtInTurnAttempt(finishing)
                    const attempt = await this.repository.read<ConversationTaskAttempt>(
                        this.partition,
                        conversationSessionKeys.attempt(identity.taskId, identity.attemptId),
                    )

                    if (
                        attempt?.state === 'running'
                        && attempt.ownerId === this.ownerId
                    ) {
                        endedTurnAttempt = {
                            ...attempt,
                            state: state === 'stopped' ? 'abandoned' : state,
                            updatedAt: this.ports.now(),
                        }
                        endedTurnEvent = {
                            protocolVersion: 1,
                            workspaceId: meta.workspaceId,
                            conversationAssetId: meta.conversationAssetId,
                            turnId: finishing.turnId,
                            runId: meta.run.runId,
                            epoch: meta.epoch,
                            eventSeq: (sessionEvents.at(-1)?.eventSeq ?? meta.eventSeq) + 1,
                            createdAt: endedTurnAttempt.updatedAt,
                            type: 'session.attempt.changed',
                            payload: {
                                ...identity,
                                participantId: attempt.participantId,
                                state: endedTurnAttempt.state,
                                turnId: finishing.turnId,
                                ...(attempt.predecessorAttemptId && { predecessorAttemptId: attempt.predecessorAttemptId }),
                                ...(attempt.recoveryOrigin && { recoveryOrigin: attempt.recoveryOrigin }),
                            },
                        }
                        sessionEvents.push(endedTurnEvent)
                    }
                }

                return {
                    ...meta,
                    ...(!sharedSession && sessionTask?.patch(meta)),
                    ...(processingFailure ? {
                        sessionIntentSeq: processingFailure.intentSeq,
                        eventSeq: processingFailure.event.eventSeq,
                    } : {}),
                    ...(endedTurnEvent && { eventSeq: endedTurnEvent.eventSeq }),
                    run: {
                        ...meta.run,
                        state,
                        ...(error ? { error } : {}),
                        updatedAt: this.ports.now(),
                    },
                }
            },
            meta => [
                ...(finishing ? [this.repository.replace(
                    this.partition,
                    `TURN#${finishing.turnId}`,
                    {
                        ...finishing,
                        state,
                    },
                )] : []),
                ...sessionTask?.operations(sharedSession ?? meta) ?? [],
                ...(sharedSession
                    && sessionTask
                    ? [this.repository.put(
                        this.sessionPartition,
                        'META',
                        {
                            ...sharedSession,
                            ...sessionTask.patch(sharedSession),
                            revision: sharedSession.revision + 1,
                            updatedAt: this.ports.now(),
                        },
                        sharedSession.revision,
                    )]
                    : []),
                ...(endedTurnAttempt
                    && endedTurnEvent
                    ? [
                        this.repository.replace(
                            this.partition,
                            conversationSessionKeys.attempt(endedTurnAttempt.taskId, endedTurnAttempt.attemptId),
                            endedTurnAttempt,
                        ),
                        this.repository.put(
                            this.partition,
                            `EVENT#${conversationSequenceKey(endedTurnEvent.eventSeq)}`,
                            endedTurnEvent,
                        ),
                    ]
                    : []),
                ...(processingFailure ? [
                    this.repository.put(
                        this.partition,
                        `EVENT#${conversationSequenceKey(processingFailure.event.eventSeq)}`,
                        processingFailure.event,
                    ),
                    ...processingFailure.operations,
                ] : []),
            ],
        )

        if (sessionEvents.length)
            this.ports.dispatchScheduled?.(
                this.ports.now(),
            )

        for (const event of sessionEvents)
            await this.publish(event)

        await this.event('run.state', saved.run!)
    }

    private async hasFundedNativeWork(runId: string): Promise<boolean> {
        let after: string | undefined

        do {
            const page = await this.repository.query<{ taskId: string }>(
                this.sessionPartition,
                fundedNativeWorkerTasks(runId),
                {
                    after,
                    limit: 40,
                },
            )

            for (const { taskId } of page.items) {
                const task = await this.repository.read<{ state: string }>(
                    this.sessionPartition,
                    conversationSessionKeys.task(taskId),
                )

                if (
                    task
                    && ['accepted', 'running', 'awaiting-review'].includes(task.state)
                )
                    return true
            }

            after = page.cursor
        } while (after)

        return false
    }

    async waitForBudget(dimension: NonNullable<ConversationRun['budgetBlockedOn']>): Promise<void> {
        const saved = await this.mutate(meta => {
            if (
                !meta.run
                || terminal.has(meta.run.state)
                || meta.run.state === 'stopping'
            )
                throw new Error('CONVERSATION_CONTINUATION_STOPPED')

            return {
                ...meta,
                run: {
                    ...meta.run,
                    budgetBlockedOn: dimension,
                    state: 'waiting-tools',
                    updatedAt: this.ports.now(),
                },
            }
        })
        await this.event('run.state', saved.run!)
    }

    async resumeAvailableBudget(
        turn: ConversationTurn,
        configuration: AgentConfiguration,
    ): Promise<boolean> {
        const meta = await this.read()
        const run = meta.run
        const dimension = run?.budgetBlockedOn

        if (
            !run
            || !dimension
        )
            return true

        const cap = budgetDimensions.find(item => item.count === dimension)!.maximum
        const allowed = createTurnBudget(configuration, turn)[cap]

        if (run.budget[dimension] >= allowed)
            return false

        if (!(await this.resumeBudgetSources(
            meta,
            dimension,
            cap,
            configuration,
        )))
            return false

        const saved = await this.mutate(meta => {
            if (
                !meta.run
                || meta.run.runId !== run.runId
                || meta.run.budgetBlockedOn !== dimension
                || meta.run.state !== 'waiting-tools'
                || meta.run.budget[dimension] >= allowed
            )
                throw new Error('CONVERSATION_CONTINUATION_STOPPED')

            const {
                budgetBlockedOn: _blocked,
                ...current
            } = meta.run

            return {
                ...meta,
                run: {
                    ...current,
                    state: 'running',
                    budget: {
                        ...current.budget,
                        [cap]: allowed,
                    },
                    updatedAt: this.ports.now(),
                },
            }
        })
        await this.event('run.state', saved.run!)

        return true
    }

    private async resumeBudgetSources(
        meta: ConversationMeta,
        dimension: NonNullable<ConversationRun['budgetBlockedOn']>,
        cap: typeof budgetDimensions[number]['maximum'],
        configuration: AgentConfiguration,
    ): Promise<boolean> {
        try {
            const sources = await this.budgetSources(meta)
            const updates: TransactOperation[] = []
            const checks: TransactOperation[] = []

            for (const source of sources) {
                const run = source.meta.run!
                const authorized = createTurnBudget(configuration, source.turn)[cap]

                if (run.budget[dimension] >= authorized)
                    return false

                checks.push(
                    ...source.activity,
                    ...source.fences,
                    this.repository.revisionFence(source.pk, source.meta.revision),
                )

                if (run.budget[dimension] < run.budget[cap])
                    continue

                const renewed = {
                    ...run,
                    budget: {
                        ...run.budget,
                        [cap]: authorized,
                    },
                    updatedAt: this.ports.now(),
                }
                updates.push(
                    this.repository.put(
                        source.pk,
                        'META',
                        {
                            ...source.meta,
                            run: renewed,
                            revision: source.meta.revision + 1,
                            updatedAt: renewed.updatedAt,
                        },
                        source.meta.revision,
                    ),
                    this.repository.replace(
                        source.pk,
                        `RUN#${renewed.runId}`,
                        renewed,
                    ),
                )
            }

            if (updates.length)
                await this.repository.commit(
                    mergeConversationTransactionOperations([
                        ...await this.fences(),
                        ...checks,
                        ...updates,
                    ]),
                )

            return true
        } catch (error) {
            if (
                isTransactionConditionalCheckFailure(error)
                || (error instanceof Error && ['CONVERSATION_NATIVE_WORKER_FUNDING_UNAVAILABLE', 'CONVERSATION_DELEGATION_BUDGET_UNAVAILABLE'].includes(error.message))
            )
                return false

            throw error
        }
    }

    async waitForTools(): Promise<void> {
        const saved = await this.mutate(meta => {
            if (
                !meta.run
                || meta.run.state !== 'running'
            )
                throw new Error('CONVERSATION_CONTINUATION_STOPPED')

            return {
                ...meta,
                run: {
                    ...meta.run,
                    state: 'waiting-tools',
                    updatedAt: this.ports.now(),
                },
            }
        })
        await this.event('run.state', saved.run!)
    }

    async waitForInput(
        interruptId: string,
        humanAction?: ConversationHumanAction,
    ): Promise<void> {
        const saved = await this.mutate(meta => {
            if (
                !meta.run
                || meta.run.state !== 'running'
            )
                throw new Error('CONVERSATION_CONTINUATION_STOPPED')

            return {
                ...meta,
                run: {
                    ...meta.run,
                    state: 'waiting-input',
                    interruptId,
                    ...(humanAction ? { humanAction } : {}),
                    updatedAt: this.ports.now(),
                },
            }
        })
        await this.event('run.state', saved.run!)
    }

    async completeInputAnswer(
        answer: ConversationTurn,
        operations: TransactOperation[],
    ): Promise<void> {
        const saved = await this.mutate(meta => {
            if (
                !meta.run
                || meta.run.state !== 'running'
                || meta.run.interruptId !== answer.interruptId
                || answer.userId !== this.job.userId
            )
                throw new Error('STALE_CONVERSATION_INTERRUPT')

            const run = {
                ...meta.run,
                updatedAt: this.ports.now(),
            }
            delete run.interruptId
            delete run.humanAction

            return {
                ...meta,
                queueRevision: meta.queueRevision + 1,
                run,
            }
        }, async () => {
            const current = await this.repository.read<ConversationTurn>(this.partition, `TURN#${answer.turnId}`)

            if (
                current?.state !== 'queued'
                || current.interruptId !== answer.interruptId
            )
                throw new Error('CONVERSATION_INTERRUPT_ALREADY_ANSWERED')

            return [
                ...operations,
                this.repository.replace(
                    this.partition,
                    `TURN#${answer.turnId}`,
                    {
                        ...current,
                        state: 'completed',
                    },
                ),
                this.repository.remove(this.partition, `QUEUED#${conversationSequenceKey(answer.commandSeq)}`),
            ]
        })
        await this.event('run.state', saved.run!)
    }

    // Bound terminal cleanup may run after account admission has cancelled the
    // request. It can revoke this owner, but cannot authorize replacement work.
    async pauseForReauthentication(): Promise<void> {
        for (let attempt = 0; attempt < 5; attempt++) {
            const meta = await this.repository.read<ConversationMeta>(this.partition, 'META')

            if (
                !meta
                || !isConversationGenerationOpen(meta, this.sessionGeneration)
                || meta.epoch !== this.epoch
                || meta.leaseOwner !== this.ownerId
            )
                return

            const next = {
                ...meta,
                revision: meta.revision + 1,
                queuePaused: true,
                queueRevision: meta.queueRevision + 1,
                ...(meta.run
                    && !terminal.has(meta.run.state)
                    ? { run: {
                        ...meta.run,
                        state: 'needs-reauthentication' as const,
                        updatedAt: this.ports.now(),
                    } }
                    : {}),
            }
            delete next.leaseOwner
            delete next.leaseExpiresAt

            try {
                await this.repository.commit([this.repository.put(
                    this.partition,
                    'META',
                    next,
                    meta.revision,
                ), await this.admissionMutation()])
                this.released = true

                return
            } catch (error) {
                if (
                    !isTransactionConditionalCheckFailure(error)
                    || attempt === 4
                )
                    throw error
            }
        }
    }

    async partialMessage(
        message: ConversationMessage,
        text: string,
        offset: number,
        continuationEpoch?: number,
    ): Promise<void> {
        let parentEvent: ConversationEvent | undefined
        await this.event(
            'message.delta',
            {
                messageId: message.messageId,
                text,
                offset,
            },
            async meta => {
                if (continuationEpoch !== undefined) {
                    this.abort.signal.throwIfAborted()

                    if (
                        meta.run?.continuationEpoch !== continuationEpoch
                        || meta.run.turnId !== message.turnId
                        || !['running', 'waiting-tools'].includes(meta.run.state)
                    )
                        throw new Error('CONVERSATION_CONTINUATION_STOPPED')
                }

                const operations: TransactOperation[] = [this.repository.replace(
                    this.partition,
                    `MESSAGE#${message.messageId}`,
                    message,
                )]
                parentEvent = undefined

                if (
                    this.nativeSessionWorker?.sourceTurnId
                    && text
                ) {
                    const parent = await this.session()
                    const now = this.ports.now()
                    const projection = await new ConversationNativeTask(this.repository).prepareWorkerText(
                        this.nativeSessionWorker,
                        this.sessionPartition,
                        parent,
                        {
                            ...this.job,
                            conversationAssetId: parent.conversationAssetId,
                        },
                        {
                            messageId: message.messageId,
                            text,
                            offset,
                            ...(message.responseMetadata && { responseMetadata: message.responseMetadata }),
                        },
                        this,
                        now,
                    )

                    if (projection) {
                        parentEvent = projection.event
                        operations.push(
                            this.repository.put(
                                this.sessionPartition,
                                'META',
                                {
                                    ...parent,
                                    eventSeq: projection.event.eventSeq,
                                    revision: parent.revision + 1,
                                    updatedAt: now,
                                },
                                parent.revision,
                            ),
                            ...projection.operations,
                        )
                    }
                }

                return operations
            },
        )

        if (parentEvent) {
            this.ports.dispatchScheduled?.(parentEvent.createdAt)
            await this.publish(parentEvent)
        }
    }

    async message(message: ConversationMessage): Promise<void> {
        const sk = `MESSAGE#${message.messageId}`

        const existing = await this.repository.read<ConversationMessage>(this.partition, sk)

        if (
            existing
            && existing.complete !== false
        )
            return

        await this.event(
            'message.completed',
            message,
            () => [this.repository.replace(
                this.partition,
                sk,
                message,
            )],
        )
    }

    async event<K extends keyof ConversationEventPayloads>(
        type: K,
        payload: K extends 'operation.status' ? AgentOperation : ConversationEventPayloads[K],
        extra: (meta: ConversationMeta) => TransactOperation[] | Promise<TransactOperation[]> = () => [],
    ): Promise<ConversationEvent> {
        if (type === 'operation.status') {
            const operation = payload as ConversationEventPayloads['operation.status']

            if (!(await this.repository.read(this.partition, `MESSAGE#${operation.responseMessageId}`)))
                await this.partialMessage(
                    {
                        messageId: operation.responseMessageId,
                        turnId: operation.turnId,
                        role: 'assistant',
                        text: '',
                        complete: false,
                        createdAt: operation.createdAt,
                    },
                    '',
                    0,
                )
        }

        const publicPayload = type === 'operation.status' ? this.operationSummary(payload as AgentOperation) : payload
        let event: ConversationEvent | undefined
        await this.mutate(
            meta => {
                event = {
                    protocolVersion: 1,
                    workspaceId: meta.workspaceId,
                    conversationAssetId: meta.conversationAssetId,
                    type,
                    payload: publicPayload,
                    turnId: meta.run?.turnId ?? null,
                    runId: meta.run?.runId ?? null,
                    epoch: this.epoch,
                    eventSeq: meta.eventSeq + 1,
                    createdAt: this.ports.now(),
                } as ConversationEvent

                return {
                    ...meta,
                    eventSeq: event.eventSeq,
                }
            },
            async meta => [...await extra(meta), ...(type === 'operation.status' ? [this.repository.replace(
                this.partition,
                `PUBLIC_OPERATION#${(payload as ConversationEventPayloads['operation.status']).responseMessageId}#${(payload as ConversationEventPayloads['operation.status']).operationId}`,
                publicPayload,
            )] : []), this.repository.put(
                this.partition,
                `EVENT#${conversationSequenceKey(event!.eventSeq)}`,
                event!,
            )],
        )
        await this.publish(event!)

        return event!
    }

    private async publish(event: ConversationEvent): Promise<void> {
        if (
            !this.nativeSessionWorker
            || event.conversationAssetId === this.nativeSessionWorker.conversationAssetId
        )
            await this.ports.publish(event)
    }

    private operationSummary(operation: AgentOperation): ConversationOperationSummary {
        const {
            operationId,
            turnId,
            responseMessageId,
            operationKey,
            executionId,
            stepId,
            stepLabel,
            state,
            outputAssetIds,
            error,
            createdAt,
            updatedAt,
        } = operation

        return {
            operationId,
            turnId,
            responseMessageId,
            operationKey,
            ...(executionId ? { executionId } : {}),
            ...(stepId ? { stepId } : {}),
            ...(stepLabel ? { stepLabel: stepLabel.slice(0, 160) } : {}),
            state,
            outputAssetIds: state === 'succeeded' ? outputAssetIds : {},
            ...(error ? { error } : {}),
            createdAt,
            updatedAt,
        }
    }

    private async budgetSources(meta: ConversationMeta): Promise<BudgetSource[]> {
        const turn = meta.run && (await this.repository.read<ConversationTurn>(this.partition, `TURN#${meta.run.turnId}`))

        if (
            meta.run
            && !turn
        )
            throw new Error('CONVERSATION_TURN_NOT_FOUND')

        const sources: BudgetSource[] = []
        const visited = new Set([this.partition])
        let current = turn && (await this.nextBudgetSource(meta, turn))

        while (current) {
            if (visited.has(current.pk))
                throw new Error('CONVERSATION_DELEGATION_BUDGET_CYCLE')

            visited.add(current.pk)
            sources.push(current)
            current = await this.nextBudgetSource(current.meta, current.turn)
        }

        return sources
    }

    private async nextBudgetSource(
        meta: ConversationMeta,
        turn: ConversationTurn,
    ): Promise<BudgetSource | undefined> {
        const worker = meta.nativeSessionWorker
        const lineage = new ConversationNativeWorkerFundingLineage(this.repository)

        if (worker) {
            if (!worker.funding)
                return undefined

            const session = await nativeWorkerSession(
                this.repository,
                meta.organizationId,
                worker,
            )
            const source = session && (await lineage.source(
                session.pk,
                session.meta,
                worker.funding,
                this.job.userId,
            ))

            if (
                !session
                || !source
            )
                throw new Error('CONVERSATION_NATIVE_WORKER_FUNDING_UNAVAILABLE')

            return {
                ...source,
                fences: source.pk === session.pk ? [] : [this.repository.revisionFence(session.pk, session.meta.revision)],
            }
        }

        const delegation = turn.delegation

        if (!delegation?.liveBudgetAccounting)
            return undefined

        const pk = conversationPartition(meta.organizationId, delegation.parentConversationAssetId)
        const operationKey = `OPERATION#${delegation.operationId}`
        const [parent, operation] = await Promise.all([
            this.repository.read<ConversationMeta>(pk, 'META'),
            this.repository.read<DelegationOperation>(pk, operationKey),
        ])

        if (
            !parent
            || parent.organizationId !== meta.organizationId
            || parent.workspaceId !== delegation.parentWorkspaceId
            || parent.conversationAssetId !== delegation.parentConversationAssetId
            || parent.sessionClosedAt !== undefined
            || parent.nativeParticipantRevoked
            || operation?.operationId !== delegation.operationId
            || operation.operationKey !== 'workspace-delegation'
            || operation.conversationAssetId !== parent.conversationAssetId
            || operation.state !== 'running'
            || operation.turnId !== delegation.parentTurnId
            || operation.childWorkspaceId !== meta.workspaceId
            || operation.childConversationAssetId !== meta.conversationAssetId
            || operation.childTurnId !== turn.turnId
            || !operation.liveBudgetAllocationId
            || turn.userId !== this.job.userId
        )
            throw new Error('CONVERSATION_DELEGATION_BUDGET_UNAVAILABLE')

        const access = await this.ports.authorize(
            parent.workspaceId,
            this.job.userId,
            true,
        )
        const parentWorker = parent.nativeSessionWorker
        const session = parentWorker && (await nativeWorkerSession(
            this.repository,
            parent.organizationId,
            parentWorker,
        ))
        const funding = {
            ...(parentWorker && { conversationAssetId: parent.conversationAssetId }),
            userId: this.job.userId,
            turnId: operation.turnId,
            runId: operation.runId,
            budgetAllocationId: operation.liveBudgetAllocationId,
            continuationEpoch: operation.continuationEpoch,
        }
        const source = parentWorker
            ? session && await lineage.source(
                session.pk,
                session.meta,
                funding,
                this.job.userId,
            )
            : await lineage.source(
                pk,
                parent,
                funding,
                this.job.userId,
            )

        if (
            source?.pk !== pk
            || access.userId !== this.job.userId
            || access.organizationId !== parent.organizationId
            || access.workspaceId !== parent.workspaceId
        )
            throw new Error('CONVERSATION_DELEGATION_BUDGET_UNAVAILABLE')

        return {
            ...source,
            fences: [
                ...access.fences,
                ...(session ? [this.repository.revisionFence(session.pk, session.meta.revision)] : []),
                {
                    type: 'check',
                    tableName: this.repository.tableName,
                    key: {
                        pk,
                        sk: operationKey,
                    },
                    conditionExpression: '#state = :running AND #run = :run AND #allocation = :allocation AND #continuation = :continuation AND #child = :child AND #turn = :childTurn',
                    expressionAttributeNames: {
                        '#state': 'state',
                        '#run': 'runId',
                        '#allocation': 'liveBudgetAllocationId',
                        '#continuation': 'continuationEpoch',
                        '#child': 'childConversationAssetId',
                        '#turn': 'childTurnId',
                    },
                    expressionAttributeValues: {
                        ':running': 'running',
                        ':run': operation.runId,
                        ':allocation': operation.liveBudgetAllocationId,
                        ':continuation': operation.continuationEpoch,
                        ':child': meta.conversationAssetId,
                        ':childTurn': turn.turnId,
                    },
                },
            ],
        }
    }

    private async chargeBudgetSources(
        previous: ConversationMeta,
        next: ConversationMeta,
    ): Promise<{
        budget: AgentTurnBudget
        operations: TransactOperation[]
    } | undefined> {
        const run = next.run

        if (!run)
            return undefined

        const previousBudget = previous.run?.runId === run.runId ? previous.run.budget : undefined
        const deltas = budgetDimensions.map(
            dimension => ({
                ...dimension,
                countDelta: run.budget[dimension.count] - (previousBudget?.[dimension.count] ?? 0),
            }),
        ).filter(dimension => dimension.countDelta > 0)

        if (!deltas.length)
            return undefined

        const sources = await this.budgetSources(next)

        if (!sources.length)
            return undefined

        const budget = { ...run.budget }
        const operations: TransactOperation[] = []

        for (const source of sources) {
            const payer = source.meta.run!
            const debited = { ...payer.budget }

            for (const {
                count,
                maximum,
                countDelta,
            } of deltas) {
                if (debited[count] + countDelta > debited[maximum])
                    throw new Error(`AGENT_BUDGET_EXHAUSTED:${count}`)

                debited[count] += countDelta
            }

            for (const {
                count,
                maximum,
            } of budgetDimensions) {
                budget[maximum] = Math.min(budget[maximum] - budget[count], debited[maximum] - debited[count])
                budget[count] = 0
            }

            const charged = {
                ...payer,
                budget: debited,
                updatedAt: this.ports.now(),
            }
            operations.push(
                ...source.activity,
                ...source.fences,
                this.repository.put(
                    source.pk,
                    'META',
                    {
                        ...source.meta,
                        run: charged,
                        revision: source.meta.revision + 1,
                        updatedAt: charged.updatedAt,
                    },
                    source.meta.revision,
                ),
                this.repository.replace(
                    source.pk,
                    `RUN#${charged.runId}`,
                    charged,
                ),
            )
        }

        return {
            budget,
            operations,
        }
    }

    async mutate(
        change: (meta: ConversationMeta) => ConversationMeta | Promise<ConversationMeta>,
        extra: (meta: ConversationMeta) => TransactOperation[] | Promise<TransactOperation[]> = () => [],
    ): Promise<ConversationMeta> {
        for (let attempt = 0; attempt < 10; attempt++) {
            const meta = await this.read()
            const access = await this.ports.authorize(
                this.job.workspaceId,
                this.job.userId,
                true,
            )
            this.assertNativeWorkerAccess(access)
            const next = {
                ...await change(meta),
                revision: meta.revision + 1,
                updatedAt: this.ports.now(),
            }
            const operation = this.repository.put(
                this.partition,
                'META',
                next,
                meta.revision,
            )
            operation.conditionExpression += ' AND #epoch = :epoch AND #owner = :owner AND #expires > :now'
            operation.expressionAttributeNames = {
                ...operation.expressionAttributeNames,
                '#epoch': 'epoch',
                '#owner': 'leaseOwner',
                '#expires': 'leaseExpiresAt',
            }
            operation.expressionAttributeValues = {
                ...operation.expressionAttributeValues,
                ':epoch': this.epoch,
                ':owner': this.ownerId,
                ':now': this.ports.now(),
            }

            const operations = await extra(meta)
            const sharedWritten = this.nativeSessionWorker && operations.some(
                item => item.type === 'put' && item.item.pk === this.sessionPartition && item.item.sk === 'META',
            )
            const shared = this.nativeSessionWorker
                && !sharedWritten
                ? await this.session()
                : undefined
            const funded = await this.chargeBudgetSources(meta, next)

            try {
                await this.repository.commit(
                    mergeConversationTransactionOperations([
                        ...access.fences,
                        operation,
                        ...(shared ? [this.repository.revisionFence(this.sessionPartition, shared.revision)] : []),
                        ...(funded?.operations ?? []),
                        await this.admissionMutation(next.leaseExpiresAt),
                        ...(next.run ? [this.repository.replace(
                            this.partition,
                            `RUN#${next.run.runId}`,
                            next.run,
                        )] : []),
                        ...operations,
                    ]),
                )

                return next
            } catch (error) {
                if (
                    !isTransactionConditionalCheckFailure(error)
                    || attempt === 9
                )
                    throw error
            }
        }

        throw new Error('CONVERSATION_CONTENTION')
    }
}
