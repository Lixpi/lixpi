import {
    CONVERSATION_DEFAULT_PARTICIPANT_ID,
    type ConversationEvent,
    type ConversationTask,
    type ConversationTaskAttempt,
    type ConversationTurn,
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
    isConversationGenerationOpen,
    nativeWorkerSession,
    type ConversationMeta,
    type ConversationRepository,
} from './conversation-repository.ts'
import {
    type ConversationOwner,
} from './conversation-owner.ts'
import {
    type ConversationGraphInvocation,
} from './conversation-graph-driver.ts'
import { builtInTurnAttempt } from './conversation-native-task.ts'
import { conversationAttemptId } from './conversation-participant-execution.ts'
import { localGraphProcessExited } from './conversation-local-graph-process.ts'

export type GraphExitReceipts = {
    read: (
        scope: string,
        nonce: string,
        executionNonce?: string,
    ) => Promise<number | undefined>
    stop: (
        scope: string,
        nonce: string,
        executionNonce?: string,
    ) => Promise<void>
}

export class ConversationGraphAttemptHost {
    private readonly localExits = new Map<string, number>()

    constructor(
        private readonly repository: ConversationRepository,
        private readonly publish: (event: ConversationEvent) => Promise<void>,
        private readonly now: () => number,
        private readonly receipts?: GraphExitReceipts,
    ) {}

    bind(
        owner: ConversationOwner,
        turn: ConversationTurn,
    ): ConversationGraphInvocation['host'] {
        const worker = owner.nativeSessionWorker
        const identity = turn.sessionTask ?? (worker?.sourceTurnId ? {
            taskId: `turn-${worker.sourceTurnId}`,
            attemptId: worker.attemptId ?? conversationAttemptId(worker.intentSeq),
        } : builtInTurnAttempt(turn))

        return {
            admit: async (nonce, executionNonce) => {
                await owner.fences()
                const meta = await this.repository.read<ConversationMeta>(owner.partition, 'META')
                const invocation = meta?.graphInvocation

                if (
                    invocation?.nonce !== nonce
                    || invocation.ownerId !== owner.ownerId
                    || invocation.epoch !== owner.epoch
                    || invocation.terminationRequestedAt !== undefined
                    || invocation.executionNonce !== undefined
                    || this.localExits.has(nonce)
                    || (invocation.workerScope && await this.receipts?.read(invocation.workerScope, nonce) !== undefined)
                )
                    throw new Error('CONVERSATION_GRAPH_ADMISSION_DENIED')

                await owner.mutate(current => {
                    const active = current.graphInvocation

                    if (
                        active?.nonce !== nonce
                        || active.executionNonce !== undefined
                        || active.terminationRequestedAt !== undefined
                    )
                        throw new Error('CONVERSATION_GRAPH_ADMISSION_DENIED')

                    return {
                        ...current,
                        graphInvocation: {
                            ...active,
                            executionNonce,
                        },
                    }
                })
            },
            assigned: async (nonce, workerScope) => {
                await owner.mutate(
                    meta => ({
                        ...meta,
                        graphInvocation: {
                            nonce,
                            workerScope,
                            ...identity,
                            turnId: turn.turnId,
                            ownerId: owner.ownerId,
                            epoch: owner.epoch,
                        },
                    }),
                    async meta => {
                        if (
                            turn.sessionTask
                            || worker
                        )
                            return []

                        const key = conversationSessionKeys.attempt(identity.taskId, identity.attemptId)
                        const previous = await this.repository.read<ConversationTaskAttempt>(owner.partition, key)
                        const now = this.now()

                        return [this.repository.replace(
                            owner.partition,
                            key,
                            {
                                ...identity,
                                participantId: CONVERSATION_DEFAULT_PARTICIPANT_ID,
                                sessionGeneration: conversationSessionState(meta).sessionGeneration,
                                turnId: turn.turnId,
                                ...turn.sessionRecoveryAttempt,
                                state: 'running',
                                createdAt: previous?.createdAt ?? now,
                                updatedAt: now,
                                ownerId: owner.ownerId,
                                ownershipEpoch: owner.epoch,
                            } satisfies ConversationTaskAttempt,
                        )]
                    },
                )
            },
            exited: async nonce => {
                const exitedAt = this.now()
                this.localExits.set(nonce, exitedAt)

                for (let retry = 0; retry < 5; retry++) {
                    const meta = await this.repository.read<ConversationMeta>(owner.partition, 'META')

                    if (meta?.graphInvocation?.nonce !== nonce) {
                        this.localExits.delete(nonce)

                        return
                    }

                    if (await this.confirm(
                        owner.partition,
                        meta,
                        exitedAt,
                        (meta.leaseExpiresAt ?? 0) <= this.now(),
                    ))
                        return
                }
            },
        }
    }

    async reconcile(meta: ConversationMeta): Promise<boolean> {
        const host = meta.graphInvocation

        if (!host)
            return true

        const pk = conversationPartition(meta.organizationId, meta.conversationAssetId)

        // waitForBudget commits only after the isolated invocation has settled.
        if (meta.run?.budgetBlockedOn)
            return this.confirm(
                pk,
                meta,
                this.now(),
                false,
            )

        const requested = host.terminationRequestedAt === undefined ? await this.request(pk, meta) : meta

        if (!requested)
            return false

        let exitedAt = this.localExits.get(host.nonce)

        if (
            exitedAt === undefined
            && host.workerScope
            && this.receipts
        )
            exitedAt = await this.receipts.read(
                host.workerScope,
                host.nonce,
                host.executionNonce,
            )
        else if (
            exitedAt === undefined
            && host.localProcess
            && (await localGraphProcessExited(host.localProcess))
        )
            exitedAt = this.now()

        if (exitedAt === undefined) {
            if (host.workerScope)
                await this.receipts?.stop(
                    host.workerScope,
                    host.nonce,
                    host.executionNonce,
                )

            return false
        }

        return this.confirm(
            pk,
            requested,
            exitedAt,
            true,
        )
    }

    private async request(
        pk: string,
        meta: ConversationMeta,
    ): Promise<ConversationMeta | undefined> {
        const host = meta.graphInvocation!
        const now = this.now()
        const shared = meta.nativeSessionWorker
            ? await nativeWorkerSession(
                this.repository,
                meta.organizationId,
                meta.nativeSessionWorker,
            )
            : undefined
        const workPartition = shared?.pk ?? pk
        const attemptKey = conversationSessionKeys.attempt(host.taskId, host.attemptId)
        const attempt = !meta.nativeSessionWorker
            || shared
            ? await this.repository.read<ConversationTaskAttempt>(workPartition, attemptKey)
            : undefined
        const pending: ConversationTaskAttempt | undefined = attempt?.state === 'running' ? {
            ...attempt,
            state: 'termination-requested',
            terminationReason: 'heartbeat-expired',
            terminationRequestedAt: now,
            updatedAt: now,
        } : undefined
        const next = {
            ...meta,
            graphInvocation: {
                ...host,
                terminationRequestedAt: now,
            },
            eventSeq: meta.eventSeq + (!shared
                && pending
                ? 1
                : 0),
            revision: meta.revision + 1,
        }
        const events = pending ? [this.event(
            shared?.meta ?? meta,
            pending,
            1,
        )] : []
        const updated = await this.commitWithSession(
            pk,
            meta,
            next,
            shared,
            events,
            pending ? [this.repository.replace(
                workPartition,
                attemptKey,
                pending,
            )] : [],
        )

        return updated ? next : undefined
    }

    private async confirm(
        pk: string,
        meta: ConversationMeta,
        exitedAt: number,
        unexpected: boolean,
    ): Promise<boolean> {
        const host = meta.graphInvocation!
        const next = {
            ...meta,
            revision: meta.revision + 1,
        }
        delete next.graphInvocation
        const operations: TransactOperation[] = [this.repository.replace(
            pk,
            `GRAPH_EXIT#${host.nonce}`,
            {
                ...host,
                exitedAt,
            },
        )]
        const events: ConversationEvent[] = []
        const now = this.now()
        const worker = meta.nativeSessionWorker
        const shared = worker ? await nativeWorkerSession(
            this.repository,
            meta.organizationId,
            worker,
        ) : undefined
        const workPartition = shared?.pk ?? pk
        const sessionMeta = shared?.meta ?? meta

        if (
            unexpected
            && !meta.run?.budgetBlockedOn
            && (!worker || shared)
        ) {
            const attemptKey = conversationSessionKeys.attempt(host.taskId, host.attemptId)
            const taskKey = conversationSessionKeys.task(host.taskId)
            const turnKey = `TURN#${host.turnId}`
            const [attempt, task, turn] = await Promise.all([
                this.repository.read<ConversationTaskAttempt>(workPartition, attemptKey),
                this.repository.read<ConversationTask>(workPartition, taskKey),
                this.repository.read<ConversationTurn>(pk, turnKey),
            ])

            if (
                attempt
                && (attempt.state === 'running' || attempt.state === 'termination-requested')
            ) {
                const pending: ConversationTaskAttempt = {
                    ...attempt,
                    state: 'termination-requested',
                    terminationReason: 'heartbeat-expired',
                    terminationRequestedAt: attempt.terminationRequestedAt ?? host.terminationRequestedAt ?? now,
                    updatedAt: now,
                }
                const ended: ConversationTaskAttempt = {
                    ...pending,
                    state: 'unexpectedly-terminated',
                    terminationConfirmedAt: exitedAt,
                }

                if (attempt.state === 'running')
                    events.push(
                        this.event(
                            sessionMeta,
                            pending,
                            events.length + 1,
                        ),
                    )

                events.push(
                    this.event(
                        sessionMeta,
                        ended,
                        events.length + 1,
                    ),
                )
                operations.push(
                    this.repository.replace(
                        workPartition,
                        attemptKey,
                        ended,
                    ),
                )

                if (
                    isConversationGenerationOpen(sessionMeta, attempt.sessionGeneration)
                    && task?.currentAttemptId === attempt.attemptId
                    && turn?.sessionTask?.attemptId === attempt.attemptId
                ) {
                    const attemptId = `recovery-${host.nonce}`
                    const successor: ConversationTaskAttempt = {
                        taskId: attempt.taskId,
                        attemptId,
                        participantId: attempt.participantId,
                        sessionGeneration: attempt.sessionGeneration,
                        state: 'accepted',
                        turnId: turn.turnId,
                        predecessorAttemptId: attempt.attemptId,
                        recoveryOrigin: 'heartbeat-recovery',
                        ...(attempt.intentSeq !== undefined && { intentSeq: attempt.intentSeq }),
                        ...(attempt.recoveryTierBand && { recoveryTierBand: attempt.recoveryTierBand }),
                        createdAt: now,
                        updatedAt: now,
                    }
                    const resumed: ConversationTurn = {
                        ...turn,
                        sessionTask: {
                            taskId: task.taskId,
                            attemptId,
                        },
                    }
                    operations.push(
                        this.repository.put(
                            workPartition,
                            conversationSessionKeys.attempt(task.taskId, attemptId),
                            successor,
                        ),
                        this.repository.replace(
                            workPartition,
                            taskKey,
                            {
                                ...task,
                                currentAttemptId: attemptId,
                                state: 'accepted',
                                updatedAt: now,
                            },
                        ),
                        this.repository.replace(
                            pk,
                            turnKey,
                            resumed,
                        ),
                    )
                    events.push(
                        this.event(
                            sessionMeta,
                            successor,
                            events.length + 1,
                        ),
                    )
                } else if (
                    turn
                    && !turn.sessionTask
                    && meta.run?.turnId === turn.turnId
                    && isConversationGenerationOpen(sessionMeta, attempt.sessionGeneration)
                    && (worker?.sourceTurnId ? (worker.attemptId ?? conversationAttemptId(worker.intentSeq)) === attempt.attemptId : builtInTurnAttempt(turn).attemptId === attempt.attemptId)
                ) {
                    const recovery = {
                        attemptId: `recovery-${host.nonce}`,
                        predecessorAttemptId: attempt.attemptId,
                        recoveryOrigin: 'heartbeat-recovery',
                        ...(turn.sessionRecoveryAttempt?.recoveryTierBand
                            && { recoveryTierBand: turn.sessionRecoveryAttempt.recoveryTierBand }),
                    } satisfies NonNullable<ConversationTurn['sessionRecoveryAttempt']>
                    const successor: ConversationTaskAttempt = {
                        ...recovery,
                        taskId: attempt.taskId,
                        participantId: attempt.participantId,
                        sessionGeneration: attempt.sessionGeneration,
                        state: 'accepted',
                        turnId: worker?.sourceTurnId ?? turn.turnId,
                        ...(attempt.intentSeq !== undefined && { intentSeq: attempt.intentSeq }),
                        createdAt: now,
                        updatedAt: now,
                    }

                    if (worker)
                        next.nativeSessionWorker = {
                            ...worker,
                            attemptId: recovery.attemptId,
                        }

                    operations.push(
                        this.repository.put(
                            workPartition,
                            conversationSessionKeys.attempt(successor.taskId, successor.attemptId),
                            successor,
                        ),
                        this.repository.replace(
                            pk,
                            turnKey,
                            {
                                ...turn,
                                sessionRecoveryAttempt: recovery,
                            } satisfies ConversationTurn,
                        ),
                    )
                    events.push(
                        this.event(
                            sessionMeta,
                            successor,
                            events.length + 1,
                        ),
                    )
                }
            }
        }

        if (!shared)
            next.eventSeq += events.length

        const confirmed = await this.commitWithSession(
            pk,
            meta,
            next,
            shared,
            events,
            operations,
        )

        if (confirmed)
            this.localExits.delete(host.nonce)

        return confirmed
    }

    private async commitWithSession(
        pk: string,
        meta: ConversationMeta,
        next: ConversationMeta,
        shared: {
            pk: string
            meta: ConversationMeta
        } | undefined,
        events: ConversationEvent[],
        operations: TransactOperation[],
    ): Promise<boolean> {
        if (
            !shared
            || !events.length
        )
            return this.commit(
                pk,
                meta,
                next,
                events,
                operations,
            )

        const committed = await this.commit(
            pk,
            meta,
            next,
            [],
            [
                this.repository.put(
                    shared.pk,
                    'META',
                    {
                        ...shared.meta,
                        revision: shared.meta.revision + 1,
                        eventSeq: events.at(-1)!.eventSeq,
                    },
                    shared.meta.revision,
                ),
                ...events.map(
                    event => this.repository.put(
                        shared.pk,
                        `EVENT#${conversationSequenceKey(event.eventSeq)}`,
                        event,
                    ),
                ),
                ...operations,
            ],
        )

        if (committed) for (const event of events)
            await this.publish(event)

        return committed
    }

    private event(
        meta: ConversationMeta,
        attempt: ConversationTaskAttempt,
        offset: number,
    ): ConversationEvent {
        return {
            protocolVersion: 1,
            workspaceId: meta.workspaceId,
            conversationAssetId: meta.conversationAssetId,
            turnId: attempt.turnId ?? null,
            runId: meta.run?.runId ?? null,
            epoch: meta.epoch,
            eventSeq: meta.eventSeq + offset,
            createdAt: this.now(),
            type: 'session.attempt.changed',
            payload: {
                taskId: attempt.taskId,
                attemptId: attempt.attemptId,
                participantId: attempt.participantId,
                turnId: attempt.turnId,
                state: attempt.state,
                terminationReason: attempt.terminationReason,
                terminationRequestedAt: attempt.terminationRequestedAt,
                terminationConfirmedAt: attempt.terminationConfirmedAt,
                predecessorAttemptId: attempt.predecessorAttemptId,
                recoveryOrigin: attempt.recoveryOrigin,
            },
        }
    }

    private async commit(
        pk: string,
        meta: ConversationMeta,
        next: ConversationMeta,
        events: ConversationEvent[],
        operations: TransactOperation[],
    ): Promise<boolean> {
        try {
            await this.repository.commit([
                this.repository.put(
                    pk,
                    'META',
                    next,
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
        } catch (error) {
            if (isTransactionConditionalCheckFailure(error))
                return false

            throw error
        }

        for (const event of events)
            await this.publish(event)

        return true
    }
}
