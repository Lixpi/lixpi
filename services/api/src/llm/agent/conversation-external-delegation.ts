import { createHash } from 'node:crypto'
import { ToolMessage } from '@langchain/core/messages'
import {
    CONVERSATION_DEFAULT_PARTICIPANT_ID,
    type ConversationAttemptIdentity,
    type ConversationNativeWorkerFunding,
    type ConversationParticipantExecution,
    type ConversationRun,
    type ConversationTask,
    type ConversationTurn,
} from '@lixpi/constants'
import {
    isTransactionConditionalCheckFailure,
    type TransactOperation,
} from '@lixpi/dynamodb-service'
import {
    AgentExecutionScope,
    type AgentExecution,
} from './agent-execution-scope.ts'
import {
    AgentToolsPending,
    type AgentPendingTools,
} from './agent-pending-tools.ts'
import { AgentToolInvocation } from './agent-tool-invocation.ts'
import {
    conversationAttemptFence,
    conversationAttemptOwned,
} from './conversation-participant-execution.ts'
import { conversationPayloadHash } from './conversation-protocol.ts'
import {
    ConversationNativeWorkerFundingLineage,
    type ConversationNativeWorkerFundingSource,
} from './conversation-session.ts'
import {
    conversationSessionKeys,
    isConversationGenerationOpen,
    isConversationParticipantTreeOpen,
    type ConversationMeta,
    type ConversationRepository,
} from './conversation-repository.ts'
import {
    delegationResult,
    resolveUnifiedDelegation,
    type ConversationUnifiedDelegation,
} from './conversation-unified-delegation.ts'
import { mergeConversationTransactionOperations } from './conversation-transaction-operations.ts'

type ExternalScope = {
    partition: string
    identity: ConversationAttemptIdentity
    task: ConversationTask
    turn: ConversationTurn
    userId: string
    fences: () => Promise<TransactOperation[]>
}

type Invocation = {
    invocationId: string
    runId: string
    continuationEpoch: number
    identity: ConversationAttemptIdentity
    taskId: string
    sessionPartition?: string
    storagePartition?: string
    sourceTurnId?: string
    participantId: string
    attemptId: string
    sessionGeneration: number
    destination: 'workspace' | 'expert'
    destinationId: string
    userId: string
    input: Readonly<Record<string, unknown>>
    fingerprint: string
    revision: number
    createdAt: number
    updatedAt: number
    state: 'queued' | 'running' | 'pending' | 'completed' | 'failed'
    operationId?: string
    result?: Record<string, unknown>
    sk?: string
}

type FundedRun = {
    parent: ConversationNativeWorkerFundingSource
    payer: ConversationNativeWorkerFundingSource
    parentRun: ConversationRun
    payerRun: ConversationRun
    funding?: ConversationNativeWorkerFunding
}

const destinations = ['workspace', 'expert'] as const
const runPrefix = (runId: string) => `EXTERNAL_DELEGATION_RUN#${runId}#`
const terminal = (row: Invocation): boolean => row.state === 'completed' || row.state === 'failed'
const rejected = (code: string) => ({
    status: 'rejected',
    error: { code },
})
const budgetUnavailable = () => rejected('CONVERSATION_EXTERNAL_DELEGATION_BUDGET_UNAVAILABLE')

export class ConversationExternalDelegation {
    private readonly fundingLineage: ConversationNativeWorkerFundingLineage

    constructor(private readonly repository: ConversationRepository) {
        this.fundingLineage = new ConversationNativeWorkerFundingLineage(repository)
    }

    private async fundedRun(
        pk: string,
        meta: ConversationMeta,
        task: ConversationTask,
        userId: string,
    ): Promise<FundedRun | undefined> {
        const lineage = await this.fundingLineage.delegatedSource(pk, task.taskId)

        if (lineage) {
            const [parent, payer] = await Promise.all([
                this.fundingLineage.source(
                    pk,
                    meta,
                    lineage.privateParent,
                    userId,
                ),
                this.fundingLineage.source(
                    pk,
                    meta,
                    lineage.funding,
                    userId,
                ),
            ])
            const parentRun = parent?.meta.run
            const payerRun = payer?.meta.run

            if (
                !parent
                || !payer
                || !parentRun
                || !payerRun
                || task.sourceTurnId !== parent.turn.turnId
                || (parent.parentParticipantId !== undefined ? parent.parentParticipantId !== task.delegatorParticipantId : task.delegatorParticipantId !== CONVERSATION_DEFAULT_PARTICIPANT_ID)
                || (parent.pk === payer.pk && parentRun.runId !== payerRun.runId)
            )
                return undefined

            return {
                parent,
                payer,
                parentRun,
                payerRun,
                funding: lineage.funding,
            }
        }

        const turn = await this.repository.read<ConversationTurn>(pk, `TURN#${task.sourceTurnId}`)

        if (
            !meta.run
            || meta.run.turnId !== task.sourceTurnId
            || task.delegatorParticipantId !== CONVERSATION_DEFAULT_PARTICIPANT_ID
            || !turn
            || turn.userId !== userId
        )
            return undefined

        const source: ConversationNativeWorkerFundingSource = {
            pk,
            meta,
            turn,
            activity: [],
        }

        return {
            parent: source,
            payer: source,
            parentRun: meta.run,
            payerRun: meta.run,
        }
    }

    async submit(
        scope: ExternalScope,
        callId: string,
        input: Readonly<Record<string, unknown>>,
    ): Promise<Record<string, unknown>> {
        if (Buffer.byteLength(
            JSON.stringify(input),
        ) > 32 * 1024)
            return rejected('CONVERSATION_DELEGATION_INPUT_TOO_LARGE')

        const resolved = resolveUnifiedDelegation(input, [...destinations])
        const fingerprint = conversationPayloadHash([resolved.destination, resolved.parameters])
        const {
            identity: attempt,
            partition: pk,
            turn,
        } = scope
        const invocationId = createHash('sha256').update(
            JSON.stringify([attempt.sessionGeneration, attempt.participantId, attempt.attemptId, callId]),
        ).digest('hex')
        const referenceKey = `EXTERNAL_DELEGATION_REF#${invocationId}`
        const existing = await this.repository.read<{ key: string }>(pk, referenceKey)

        if (existing) {
            const row = await this.repository.read<Invocation>(pk, existing.key)

            return row?.fingerprint === fingerprint
                ? await this.status(scope, invocationId)
                : rejected('CONVERSATION_IDEMPOTENCY_CONFLICT')
        }

        const meta = await this.repository.read<ConversationMeta>(pk, 'META')
        const source = meta ? await this.fundedRun(
            pk,
            meta,
            scope.task,
            scope.userId,
        ) : undefined
        const run = source?.parentRun
        const payerRun = source?.payerRun

        if (
            !meta
            || !source
            || !run
            || !payerRun
            || !isConversationGenerationOpen(meta, attempt.sessionGeneration)
            || !['running', 'waiting-tools'].includes(run.state)
            || run.budgetBlockedOn
            || scope.task.sessionGeneration !== attempt.sessionGeneration
            || scope.task.assigneeParticipantId !== attempt.participantId
            || scope.task.currentAttemptId !== attempt.attemptId
            || scope.task.state !== 'running'
            || scope.task.sourceTurnId !== turn.turnId
            || turn.userId !== scope.userId
            || (turn.recipientParticipantId ?? CONVERSATION_DEFAULT_PARTICIPANT_ID) !== CONVERSATION_DEFAULT_PARTICIPANT_ID
            || run.budget.modelCalls >= run.budget.maxModelCalls
            || run.budget.toolCalls >= run.budget.maxToolCalls
            || payerRun.budget.toolCalls >= payerRun.budget.maxToolCalls
            || (resolved.destination === 'workspace' ? run.budget.delegationCalls >= run.budget.maxDelegationCalls : run.budget.specialistCalls >= run.budget.maxSpecialistCalls)
        )
            return budgetUnavailable()

        if (
            resolved.destination === 'expert'
            && (!Array.isArray(resolved.parameters.sourceAssetIds) || !(resolved.parameters.sourceAssetIds as unknown[]).every(
                id => turn.references.some(source => source.assetId === id),
            ))
        )
            return rejected('CONVERSATION_DELEGATION_SOURCE_UNAVAILABLE')

        const key = `${runPrefix(run.runId)}${invocationId}`
        const now = Date.now()
        const row: Invocation = {
            invocationId,
            runId: run.runId,
            continuationEpoch: run.continuationEpoch,
            identity: attempt,
            taskId: scope.task.taskId,
            sessionPartition: pk,
            storagePartition: pk,
            sourceTurnId: turn.turnId,
            participantId: attempt.participantId,
            attemptId: attempt.attemptId,
            sessionGeneration: attempt.sessionGeneration,
            destination: resolved.destination === 'workspace' ? 'workspace' : 'expert',
            destinationId: resolved.destinationId,
            userId: scope.userId,
            input,
            fingerprint,
            state: 'queued',
            revision: 1,
            createdAt: now,
            updatedAt: now,
        }
        const fences = await scope.fences()
        const updatedPartitions = new Set([source.parent.pk])
        const parentRunNext = {
            ...run,
            externalDelegationsPending: (run.externalDelegationsPending ?? 0) + 1,
            updatedAt: now,
        }
        const parentMetaNext = {
            ...source.parent.meta,
            revision: source.parent.meta.revision + 1,
            updatedAt: now,
            run: parentRunNext,
        }

        try {
            await this.repository.commit(
                mergeConversationTransactionOperations([
                    ...fences,
                    ...source.parent.activity,
                    ...source.payer.activity,
                    ...(source.funding
                        && source.payer.pk !== source.parent.pk
                        ? [this.fundingLineage.fence(source.payer, source.funding)]
                        : []),
                    ...(updatedPartitions.has(pk) ? [] : [this.repository.revisionFence(pk, meta.revision)]),
                    this.repository.put(
                        source.parent.pk,
                        'META',
                        parentMetaNext,
                        source.parent.meta.revision,
                    ),
                    this.repository.replace(
                        source.parent.pk,
                        `RUN#${parentRunNext.runId}`,
                        parentRunNext,
                    ),
                    this.taskFence(
                        pk,
                        turn.turnId,
                        row,
                    ),
                    this.repository.put(
                        pk,
                        referenceKey,
                        { key },
                    ),
                    this.repository.put(
                        pk,
                        key,
                        row,
                    ),
                ]),
            )
        } catch (error) {
            if (!isTransactionConditionalCheckFailure(error))
                throw error

            if (await this.repository.read(pk, referenceKey))
                return await this.submit(
                    scope,
                    callId,
                    input,
                )

            return rejected('CONVERSATION_BUSY')
        }

        return {
            status: 'pending',
            delegationRef: invocationId,
        }
    }

    async status(
        scope: ExternalScope,
        invocationId: string,
    ): Promise<Record<string, unknown>> {
        const pk = scope.partition
        const reference = await this.repository.read<{ key: string }>(pk, `EXTERNAL_DELEGATION_REF#${invocationId}`)
        const row = reference ? await this.repository.read<Invocation>(pk, reference.key) : undefined

        if (
            !row
            || row.identity.sessionGeneration !== scope.identity.sessionGeneration
            || row.identity.attemptId !== scope.identity.attemptId
            || row.identity.participantId !== scope.identity.participantId
            || row.userId !== scope.userId
        )
            return rejected('CONVERSATION_DELEGATION_UNAVAILABLE')

        const meta = await this.repository.read<ConversationMeta>(pk, 'META')
        const source = meta ? await this.fundedRun(
            pk,
            meta,
            scope.task,
            scope.userId,
        ) : undefined
        const fences = await scope.fences()

        if (terminal(row)) {
            await this.repository.commit(
                mergeConversationTransactionOperations(fences),
            )

            return {
                status: row.state,
                ...row.result,
                delegationRef: invocationId,
            }
        }

        if (
            !source
            || source.parentRun.runId !== row.runId
            || source.parentRun.continuationEpoch !== row.continuationEpoch
        ) {
            await this.repository.commit(
                mergeConversationTransactionOperations(fences),
            )

            return {
                status: 'pending',
                delegationRef: invocationId,
            }
        }

        if (source.parentRun.budgetBlockedOn) {
            const result = budgetUnavailable()
            const now = Date.now()
            const next = {
                ...row,
                revision: row.revision + 1,
                state: 'failed' as const,
                updatedAt: now,
                result,
            }
            const operations = [...fences]

            if (source.funding) {
                operations.push(...source.parent.activity, ...source.payer.activity)

                if (source.payer.pk !== source.parent.pk)
                    operations.push(
                        this.fundingLineage.fence(source.payer, source.funding),
                    )
            }

            if (source.parent.meta.run?.runId === row.runId) {
                const parentRun = source.parent.meta.run
                const parentMeta = {
                    ...source.parent.meta,
                    revision: source.parent.meta.revision + 1,
                    updatedAt: now,
                    run: {
                        ...parentRun,
                        externalDelegationsPending: Math.max(0, (parentRun.externalDelegationsPending ?? 0) - 1),
                        updatedAt: now,
                    },
                }
                operations.push(
                    this.repository.put(
                        source.parent.pk,
                        'META',
                        parentMeta,
                        source.parent.meta.revision,
                    ),
                    this.repository.replace(
                        source.parent.pk,
                        `RUN#${parentMeta.run!.runId}`,
                        parentMeta.run!,
                    ),
                )
            }

            try {
                await this.repository.commit(
                    mergeConversationTransactionOperations([
                        ...operations,
                        this.repository.put(
                            pk,
                            reference!.key,
                            next,
                            row.revision,
                        ),
                    ]),
                )
            } catch (error) {
                if (isTransactionConditionalCheckFailure(error))
                    return rejected('CONVERSATION_BUSY')

                throw error
            }

            return {
                ...result,
                delegationRef: invocationId,
            }
        }

        await this.repository.commit(
            mergeConversationTransactionOperations(fences),
        )

        return {
            status: 'pending',
            delegationRef: invocationId,
        }
    }

    async advance(
        execution: AgentExecution,
        delegate: ConversationUnifiedDelegation,
        pendingTools: AgentPendingTools,
    ): Promise<void> {
        const { owner } = execution
        const run = (await owner.read()).run

        if (!run?.externalDelegationsPending)
            return

        const partitions = [...new Set([
            owner.partition,
            owner.sessionPartition,
        ])]

        for (const partition of partitions) {
            let after: string | undefined

            do {
                const page = await this.repository.query<Invocation>(
                    partition,
                    runPrefix(run.runId),
                    {
                        limit: 30,
                        after,
                    },
                )

                for (const row of page.items) {
                    if (!terminal(row))
                        await this.process(
                            execution,
                            delegate,
                            pendingTools,
                            {
                                ...row,
                                storagePartition: row.storagePartition ?? partition,
                                sessionPartition: row.sessionPartition ?? owner.sessionPartition,
                            },
                        )
                }

                after = page.cursor
            } while (after)
        }
    }

    private async process(
        execution: AgentExecution,
        delegate: ConversationUnifiedDelegation,
        pendingTools: AgentPendingTools,
        row: Invocation,
    ): Promise<void> {
        const { owner } = execution
        const storagePartition = row.storagePartition ?? owner.partition
        const sessionPartition = row.sessionPartition ?? owner.sessionPartition
        const key = `${runPrefix(row.runId)}${row.invocationId}`

        if (
            row.continuationEpoch !== execution.continuationEpoch
            || row.userId !== owner.job.userId
        ) {
            await this.save(
                execution,
                row,
                'failed',
                budgetUnavailable(),
            )

            return
        }

        const privateMeta = await owner.read()
        const sessionMeta = sessionPartition === owner.partition
            ? privateMeta
            : await owner.session()
        const task = await this.repository.read<ConversationTask>(
            sessionPartition,
            conversationSessionKeys.task(row.taskId),
        )
        const source = task
            ? await this.fundedRun(
                sessionPartition,
                sessionMeta,
                task,
                row.userId,
            )
            : undefined
        const requester = await this.repository.read<ConversationParticipantExecution>(
            sessionPartition,
            conversationSessionKeys.execution(row.identity.participantId),
        )
        const now = Date.now()

        if (
            !isConversationGenerationOpen(sessionMeta, row.identity.sessionGeneration)
            || !source
            || source.parent.pk !== owner.partition
            || source.parentRun.runId !== row.runId
            || source.parentRun.continuationEpoch !== row.continuationEpoch
            || !conversationAttemptOwned(
                requester,
                row.identity,
                now,
            )
            || requester?.recoveryUntil !== undefined
            || !task
            || task?.currentAttemptId !== row.identity.attemptId
            || task.sourceTurnId !== (row.sourceTurnId ?? execution.turn.turnId)
            || !(await isConversationParticipantTreeOpen(
                this.repository,
                sessionPartition,
                sessionMeta,
                row.identity.participantId,
            ))
            || task.assigneeParticipantId !== row.identity.participantId
            || task.state !== 'running'
            || task.correction
        ) {
            await this.save(
                execution,
                row,
                'failed',
                rejected('CONVERSATION_ATTEMPT_OWNER_LOST'),
            )

            return
        }

        if (row.state === 'queued') {
            const claimed: Invocation = {
                ...row,
                state: 'running',
                revision: row.revision + 1,
                updatedAt: now,
            }

            try {
                await owner.consumeBudget(
                    'toolCalls',
                    execution.continuationEpoch,
                    async () => mergeConversationTransactionOperations([
                        ...this.requesterFences(
                            execution,
                            row,
                            Date.now(),
                        ),
                        ...this.lineageFences(source, owner),
                        this.repository.put(
                            storagePartition,
                            key,
                            claimed,
                            row.revision,
                        ),
                    ]),
                )
            } catch (error) {
                if (isTransactionConditionalCheckFailure(error))
                    throw new AgentToolsPending()

                if (
                    error instanceof Error
                    && error.message.startsWith('AGENT_BUDGET_EXHAUSTED:toolCalls')
                ) {
                    await this.save(
                        execution,
                        row,
                        'failed',
                        budgetUnavailable(),
                    )

                    return
                }

                throw error
            }

            row = claimed
        }

        let result: Record<string, unknown>

        try {
            if (
                row.state === 'pending'
                && row.operationId
            ) {
                const messages = await pendingTools.beforeModel([new ToolMessage({
                    tool_call_id: row.invocationId,
                    content: JSON.stringify({
                        status: 'pending',
                        operationId: row.operationId,
                    }),
                })])
                result = delegationResult(messages[0]?.content)
            } else
                result = delegationResult(
                    await AgentExecutionScope.run(
                        {
                            ...execution,
                            delegationAdmissionFences: async () => {
                                const meta = await owner.session()

                                if (!(await isConversationParticipantTreeOpen(
                                    this.repository,
                                    sessionPartition,
                                    meta,
                                    row.identity.participantId,
                                )))
                                    throw new Error('CONVERSATION_ATTEMPT_OWNER_LOST')

                                return mergeConversationTransactionOperations([
                                    ...this.requesterFences(
                                        execution,
                                        row,
                                        Date.now(),
                                    ),
                                    ...this.lineageFences(source!, owner),
                                ])
                            },
                        },
                        async () => await AgentToolInvocation.run(row.invocationId, async () => await delegate.invoke(row.input, row.identity)),
                    ),
                )
        } catch (error) {
            if (
                error instanceof AgentToolsPending
                || owner.abort.signal.aborted
                || isTransactionConditionalCheckFailure(error)
            )
                throw error

            const code = error instanceof Error ? error.message.split(':')[0] : ''
            await this.save(
                execution,
                row,
                'failed',
                rejected(/^[A-Z_]{1,96}$/u.test(code) ? code : 'CONVERSATION_DELEGATION_FAILED'),
            )

            return
        }

        const operationId = typeof result.operationId === 'string' ? result.operationId : undefined

        if (
            result.status === 'pending'
            && operationId
        ) {
            await this.save(
                execution,
                row,
                'pending',
                undefined,
                operationId,
            )

            throw new AgentToolsPending()
        }

        await this.save(
            execution,
            row,
            this.resultState(result),
            result,
            operationId,
        )
    }

    private requesterFences(
        execution: AgentExecution,
        row: Invocation,
        now: number,
    ): TransactOperation[] {
        const pk = row.sessionPartition ?? execution.owner.sessionPartition
        const requester = conversationAttemptFence(
            this.repository,
            pk,
            row.identity,
            now,
        )

        return [{
            ...requester,
            conditionExpression: `${requester.conditionExpression} AND #task = :task AND attribute_not_exists(#recovery)`,
            expressionAttributeNames: {
                ...requester.expressionAttributeNames,
                '#recovery': 'recoveryUntil',
                '#task': 'activeTaskId',
            },
            expressionAttributeValues: {
                ...requester.expressionAttributeValues,
                ':task': row.taskId,
            },
        }, this.taskFence(
            pk,
            row.sourceTurnId ?? execution.turn.turnId,
            row,
        )]
    }

    private lineageFences(
        source: FundedRun,
        owner: AgentExecution['owner'],
    ): TransactOperation[] {
        const operations = [
            ...source.parent.activity,
            ...source.payer.activity,
        ]

        if (
            source.funding
            && source.payer.pk !== owner.partition
            && source.payer.pk !== owner.sessionPartition
        )
            operations.push(
                this.fundingLineage.fence(source.payer, source.funding),
            )

        return operations
    }

    private taskFence(
        pk: string,
        turnId: string,
        row: Invocation,
    ): TransactOperation {
        return {
            type: 'check',
            tableName: this.repository.tableName,
            key: {
                pk,
                sk: conversationSessionKeys.task(row.taskId),
            },
            conditionExpression: '#generation = :generation AND #attempt = :attempt AND #assignee = :assignee AND #source = :source AND #state = :running AND attribute_not_exists(#correction)',
            expressionAttributeNames: {
                '#generation': 'sessionGeneration',
                '#attempt': 'currentAttemptId',
                '#assignee': 'assigneeParticipantId',
                '#source': 'sourceTurnId',
                '#state': 'state',
                '#correction': 'correction',
            },
            expressionAttributeValues: {
                ':generation': row.identity.sessionGeneration,
                ':attempt': row.identity.attemptId,
                ':assignee': row.identity.participantId,
                ':source': turnId,
                ':running': 'running',
            },
        }
    }

    private resultState(result: Record<string, unknown>): 'completed' | 'failed' {
        return ['succeeded', 'completed'].includes(
            String(result.status),
        ) ? 'completed' : 'failed'
    }

    private async save(
        execution: AgentExecution,
        row: Invocation,
        state: Invocation['state'],
        result?: Record<string, unknown>,
        operationId?: string,
    ): Promise<void> {
        const { owner } = execution
        const storagePartition = row.storagePartition ?? owner.partition
        const sessionPartition = row.sessionPartition ?? owner.sessionPartition
        const key = `${runPrefix(row.runId)}${row.invocationId}`
        const tooLarge = result !== undefined && Buffer.byteLength(
            JSON.stringify(result),
        ) > 64 * 1024
        const next: Invocation = {
            ...row,
            revision: row.revision + 1,
            updatedAt: Date.now(),
            state: tooLarge ? 'failed' : state,
            ...(operationId ? { operationId } : {}),
            ...(result ? { result: tooLarge ? rejected('CONVERSATION_DELEGATION_RESULT_TOO_LARGE') : result } : {}),
        }

        try {
            await owner.mutate(meta => {
                const run = meta.run

                if (run?.runId !== row.runId)
                    throw new Error('CONVERSATION_CONTINUATION_STOPPED')

                return {
                    ...meta,
                    run: {
                        ...run,
                        externalDelegationsPending: Math.max(0, (run.externalDelegationsPending ?? 0) - Number(
                            terminal(next),
                        )),
                    },
                }
            }, async meta => {
                const sessionMeta = sessionPartition === owner.partition
                    ? meta
                    : await owner.session()
                const task = await this.repository.read<ConversationTask>(
                    sessionPartition,
                    conversationSessionKeys.task(row.taskId),
                )
                const source = task
                    ? await this.fundedRun(
                        sessionPartition,
                        sessionMeta,
                        task,
                        row.userId,
                    )
                    : undefined
                const requester = await this.repository.read<ConversationParticipantExecution>(
                    sessionPartition,
                    conversationSessionKeys.execution(row.identity.participantId),
                )

                if (
                    !isConversationGenerationOpen(sessionMeta, row.identity.sessionGeneration)
                    || !task
                    || !source
                    || source.parent.pk !== owner.partition
                    || source.parentRun.runId !== row.runId
                    || source.parentRun.continuationEpoch !== row.continuationEpoch
                    || task.currentAttemptId !== row.identity.attemptId
                    || task.assigneeParticipantId !== row.identity.participantId
                    || task.sourceTurnId !== (row.sourceTurnId ?? execution.turn.turnId)
                    || task.state !== 'running'
                    || task.correction
                ) {
                    if (!terminal(next))
                        throw new Error('CONVERSATION_ATTEMPT_OWNER_LOST')

                    const cancelled: Invocation = {
                        ...next,
                        state: 'failed',
                        operationId: undefined,
                        result: rejected('CONVERSATION_ATTEMPT_OWNER_LOST'),
                    }

                    return [this.repository.put(
                        storagePartition,
                        key,
                        cancelled,
                        row.revision,
                    )]
                }

                if (
                    !conversationAttemptOwned(
                        requester,
                        row.identity,
                        Date.now(),
                    )
                    || requester?.recoveryUntil !== undefined
                ) {
                    if (!terminal(next))
                        throw new Error('CONVERSATION_ATTEMPT_OWNER_LOST')

                    return [this.repository.put(
                        storagePartition,
                        key,
                        {
                            ...next,
                            state: 'failed',
                            operationId: undefined,
                            result: rejected('CONVERSATION_ATTEMPT_OWNER_LOST'),
                        },
                        row.revision,
                    )]
                }

                return mergeConversationTransactionOperations([
                    ...this.requesterFences(
                        execution,
                        row,
                        Date.now(),
                    ),
                    ...this.lineageFences(source, owner),
                    this.repository.put(
                        storagePartition,
                        key,
                        next,
                        row.revision,
                    ),
                ])
            })
        } catch (error) {
            const latest = await this.repository.read<Invocation>(storagePartition, key)

            if (
                latest?.revision === next.revision
                && latest.state === next.state
                && latest.operationId === next.operationId
            )
                return

            if (isTransactionConditionalCheckFailure(error))
                throw new AgentToolsPending()

            throw error
        }
    }
}
