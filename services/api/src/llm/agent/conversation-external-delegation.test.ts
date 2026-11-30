import {
    describe,
    expect,
    it,
    vi,
} from 'vitest'
import {
    type ConversationTask,
    type ConversationTurn,
} from '@lixpi/constants'
import { AgentConfiguration } from './agent-configuration.ts'
import { AgentDelegation } from './agent-delegation.ts'
import {
    AgentToolsPending,
    AgentPendingTools,
} from './agent-pending-tools.ts'
import { ConversationExternalDelegation } from './conversation-external-delegation.ts'
import { ConversationOwner } from './conversation-owner.ts'
import {
    conversationPartition,
    conversationSessionKeys,
} from './conversation-repository.ts'
import { ConversationService } from './conversation-service.ts'
import { createConversationExecutionFixture } from './conversation-test-support.ts'

vi.mock('../../services/workspace-tree.ts', () => ({
    workspaceTreeRepository: () => ({
        getWorkspaceMeta: async (workspaceId: string) => workspaceId === 'child'
            ? {
                workspaceId,
                organizationId: 'org',
                name: 'Child',
                ancestorIds: ['workspace'],
            }
            : {
                workspaceId,
                organizationId: 'org',
                name: 'Parent',
                ancestorIds: [],
            },
    }),
    workspaceAccessResolver: () => ({
        resolve: async () => ({
            status: 'granted',
            grant: { accessLevel: 'editor' },
        }),
    }),
}))

const request = {
    destination: 'workspace',
    destinationId: 'child',
    instruction: 'Check the draft.',
    parameters: { access: 'read' },
}

const setup = async () => {
    const fixture = await createConversationExecutionFixture()
    const task: ConversationTask = {
        taskId: 'helper-task',
        sessionGeneration: 1,
        assigneeParticipantId: 'helper',
        delegatorParticipantId: 'lixpi',
        sourceTurnId: fixture.turn.turnId,
        currentAttemptId: 'helper-attempt',
        commandId: 'assignment',
        instruction: 'Review the document.',
        state: 'running',
        createdAt: 1000,
        updatedAt: 1000,
    }
    await fixture.repository.commit([fixture.repository.put(
        fixture.partition,
        conversationSessionKeys.task(task.taskId),
        task,
    )])

    return {
        fixture,
        delegation: new ConversationExternalDelegation(fixture.repository),
        scope: {
            partition: fixture.partition,
            turn: fixture.turn,
            userId: fixture.job.userId,
            task,
            identity: {
                sessionGeneration: 1,
                participantId: task.assigneeParticipantId,
                attemptId: task.currentAttemptId!,
                ownerId: 'enrolled-runner',
                ownershipEpoch: 1,
            },
            fences: () => fixture.owner.fences(),
        },
    }
}

const openRequester = async ({
    fixture,
    scope,
}: Awaited<ReturnType<typeof setup>>) => {
    const now = Date.now()
    await fixture.repository.commit([fixture.repository.put(
        scope.partition,
        conversationSessionKeys.execution(scope.identity.participantId),
        {
            participantId: scope.identity.participantId,
            sessionGeneration: scope.identity.sessionGeneration,
            ownershipEpoch: scope.identity.ownershipEpoch,
            ownerId: scope.identity.ownerId,
            activeAttemptId: scope.identity.attemptId,
            activeTaskId: scope.task.taskId,
            leaseExpiresAt: now + 60_000,
            revision: 1,
            updatedAt: now,
        },
    )])
}

describe(ConversationExternalDelegation, () => {
    it('queues external work and charges one tool call when the parent claims it', async () => {
        const setupResult = await setup()
        const {
            fixture,
            delegation,
            scope,
        } = setupResult
        const before = (await fixture.owner.read()).run!
        const receipt = await delegation.submit(scope, 'external-rpc-1', request)
        expect(receipt).toMatchObject({
            status: 'pending',
            delegationRef: expect.any(String),
        })
        expect(await delegation.submit(scope, 'external-rpc-1', request)).toEqual(receipt)
        expect(await delegation.submit(scope, 'external-rpc-1', {
            ...request,
            destinationId: 'other',
        })).toMatchObject({ error: { code: 'CONVERSATION_IDEMPOTENCY_CONFLICT' } })

        const after = (await fixture.owner.read()).run!
        expect(after.budgetAllocationId).toBe(before.budgetAllocationId)
        expect(after.budget.toolCalls).toBe(before.budget.toolCalls)
        expect(after.externalDelegationsPending).toBe(1)

        await openRequester(setupResult)

        await delegation.advance({
            owner: fixture.owner,
            turn: fixture.turn,
            permissions: {
                readOnly: false,
                allowedOperationFamilies: [],
            },
            responseMessageId: 'response',
            continuationEpoch: 0,
            createdAssetIds: new Set(),
        } as never, {
            invoke: async () => ({ status: 'succeeded' }),
        } as never, new AgentPendingTools(
            fixture.repository,
            fixture.payloads,
            fixture.owner,
            0,
        ))

        const completed = (await fixture.owner.read()).run!
        expect(completed.budget.toolCalls).toBe(before.budget.toolCalls + 1)
        expect(completed.externalDelegationsPending).toBe(0)
    })

    it('rejects a different user or work without the funded parent turn', async () => {
        const {
            fixture,
            delegation,
            scope,
        } = await setup()
        const before = (await fixture.owner.read()).run!

        for (const mismatched of [
            {
                ...scope,
                userId: 'another-user',
            },
            {
                ...scope,
                task: {
                    ...scope.task,
                    sourceTurnId: 'other-turn',
                },
            },
        ])
            expect(await delegation.submit(mismatched, 'external-rpc-1', request)).toMatchObject({
                error: { code: 'CONVERSATION_EXTERNAL_DELEGATION_BUDGET_UNAVAILABLE' },
            })

        expect((await fixture.owner.read()).run).toEqual(before)
    })

    it('keeps exactly the live child cost and admission charges after the pending external delegation is cancelled', async () => {
        const setupResult = await setup()
        const {
            fixture,
            delegation,
            scope,
        } = setupResult
        const {
            owner,
            repository,
        } = fixture
        await openRequester(setupResult)
        await owner.mutate(meta => ({
            ...meta,
            run: {
                ...meta.run!,
                budget: {
                    ...meta.run!.budget,
                    maxToolCalls: meta.run!.budget.toolCalls + 1,
                },
            },
        }))
        const before = (await owner.read()).run!
        const receiptA = await delegation.submit(scope, 'external-cancel-a', request)
        const receiptB = await delegation.submit(scope, 'external-cancel-b', {
            ...request,
            instruction: 'Check the other draft.',
        })
        expect([receiptA.status, receiptB.status]).toEqual(['pending', 'pending'])

        let id = 0
        const service = new ConversationService(repository, {
            authorize: fixture.ports.authorize,
            resolveReferences: async () => [],
            activate: async (_meta, operations) => await repository.commit(operations),
            publish: async () => {},
            dispatchScheduled: () => {},
            createId: () => `delegation-cancel-${++id}`,
            now: fixture.ports.now,
        })
        const configuration = new AgentConfiguration({ AGENT_DELEGATION_WAIT_MS: '1' })
        const workspaceDelegation = new AgentDelegation(
            repository,
            configuration,
            () => service,
            async () => {},
        )
        const invoke = vi.fn(async (input: Readonly<Record<string, unknown>>) => await workspaceDelegation.delegate(owner, {
            workspaceId: String(input.destinationId),
            instruction: String(input.instruction),
            access: 'read',
        }))
        const operations = workspaceDelegation.operations()
        const execution = {
            owner,
            turn: fixture.turn,
            permissions: {
                readOnly: false,
                allowedOperationFamilies: [],
            },
            responseMessageId: 'response',
            continuationEpoch: 0,
            createdAssetIds: new Set<string>(),
        }
        const pendingTools = new AgentPendingTools(
            repository,
            fixture.payloads,
            owner,
            0,
            operations,
        )
        const advance = async () => await delegation.advance(execution, { invoke } as never, pendingTools)
        await expect(advance()).rejects.toBeInstanceOf(AgentToolsPending)

        const children = await repository.query<{
            operationId: string
            childConversationAssetId: string
            childTurnId: string
            liveBudgetAllocationId: string
        }>(scope.partition, 'OPERATION#')
        expect(children.items).toHaveLength(1)
        const child = children.items[0]
        expect(child.liveBudgetAllocationId).toBe(before.budgetAllocationId)
        const childPartition = conversationPartition(fixture.job.organizationId, child.childConversationAssetId)
        const childTurn = await repository.read<ConversationTurn>(childPartition, `TURN#${child.childTurnId}`)
        const childOwner = await ConversationOwner.acquire({
            ...fixture.job,
            jobId: 'child-job',
            conversationAssetId: child.childConversationAssetId,
            turnId: child.childTurnId,
            workspaceId: 'child',
        }, repository, fixture.ports)
        expect(childTurn).toBeDefined()
        expect(childOwner).toBeDefined()
        await childOwner!.start(childTurn!, configuration)
        await childOwner!.consumeBudget('modelCalls', 0)

        const charged = (await owner.read()).run!.budget
        expect(charged).toEqual({
            ...before.budget,
            toolCalls: before.budget.toolCalls + 1,
            modelCalls: before.budget.modelCalls + 1,
            delegationCalls: before.budget.delegationCalls + 1,
        })

        await operations.cancelOperation!(owner, child.operationId)
        expect((await childOwner!.read()).run?.state).toBe('stopping')
        await childOwner!.finish('stopped')
        await childOwner!.release()
        await advance()
        await advance()

        const finalRun = (await owner.read()).run!
        expect(finalRun.budgetAllocationId).toBe(before.budgetAllocationId)
        expect(finalRun.budget).toEqual(charged)
        expect(finalRun.externalDelegationsPending).toBe(0)
        expect(invoke).toHaveBeenCalledOnce()
        expect(await repository.read(scope.partition, `OPERATION#${child.operationId}`)).toMatchObject({
            state: 'cancelled',
            chargedBudget: {
                modelCalls: 1,
                toolCalls: 0,
                delegationCalls: 0,
                specialistCalls: 0,
            },
        })
        const statuses = await Promise.all([receiptA, receiptB].map(receipt => delegation.status(scope, String(receipt.delegationRef))))
        expect(statuses).toEqual(expect.arrayContaining([
            expect.objectContaining({
                status: 'error',
                error: expect.objectContaining({ code: 'DELEGATION_STOPPED' }),
            }),
            expect.objectContaining({
                status: 'rejected',
                error: { code: 'CONVERSATION_EXTERNAL_DELEGATION_BUDGET_UNAVAILABLE' },
            }),
        ]))
    })

    it('charges one of two raced requests once when the parent has one tool call left and recovers after a lost claim acknowledgment', async () => {
        const setupResult = await setup()
        const {
            fixture,
            delegation,
            scope,
        } = setupResult
        await fixture.owner.mutate(meta => ({
            ...meta,
            run: {
                ...meta.run!,
                budget: {
                    ...meta.run!.budget,
                    maxToolCalls: meta.run!.budget.toolCalls + 1,
                },
            },
        }))
        const before = (await fixture.owner.read()).run!
        const requests = [
            ['external-rpc-a', request],
            ['external-rpc-b', {
                ...request,
                destinationId: 'other-child',
            }],
        ] as const
        const raced = await Promise.all(requests.map(([callId, input]) => delegation.submit(scope, callId, input)))
        const retry = requests[raced.findIndex(result => result.status === 'rejected')]

        if (retry)
            raced[raced.findIndex(result => result.status === 'rejected')] = await delegation.submit(scope, retry[0], retry[1])

        expect(raced.every(result => result.status === 'pending')).toBe(true)

        await openRequester(setupResult)

        const execution = (owner: typeof fixture.owner) => ({
            owner,
            turn: fixture.turn,
            permissions: {
                readOnly: false,
                allowedOperationFamilies: [],
            },
            responseMessageId: 'response',
            continuationEpoch: 0,
            createdAssetIds: new Set<string>(),
        })
        const invoke = vi.fn(async () => ({ status: 'succeeded' }))
        fixture.database.failAfterCommit = true
        await expect(delegation.advance(execution(fixture.owner) as never, { invoke } as never, new AgentPendingTools(
            fixture.repository,
            fixture.payloads,
            fixture.owner,
            0,
        ))).rejects.toThrow('TRANSACTION_ACKNOWLEDGEMENT_LOST')

        expect((await fixture.owner.read()).run).toMatchObject({
            budget: {
                toolCalls: before.budget.toolCalls + 1,
                maxToolCalls: before.budget.toolCalls + 1,
            },
            externalDelegationsPending: 2,
        })

        await fixture.owner.release()
        const restartedOwner = await ConversationOwner.acquire(fixture.job, fixture.repository, fixture.ports)
        expect(restartedOwner).toBeDefined()
        await delegation.advance(execution(restartedOwner!) as never, { invoke } as never, new AgentPendingTools(
            fixture.repository,
            fixture.payloads,
            restartedOwner!,
            0,
        ))

        const finalRun = (await restartedOwner!.read()).run!
        const invocations = await fixture.repository.query<Record<string, unknown>>(
            scope.partition,
            `EXTERNAL_DELEGATION_RUN#${before.runId}#`,
        )
        expect(finalRun.budget.toolCalls).toBe(before.budget.toolCalls + 1)
        expect(finalRun.externalDelegationsPending).toBe(0)
        expect(invoke).toHaveBeenCalledOnce()
        expect(invocations.items.map(row => row.state).sort()).toEqual(['completed', 'failed'])
        expect(invocations.items.find(row => row.state === 'failed')?.result).toMatchObject({
            error: { code: 'CONVERSATION_EXTERNAL_DELEGATION_BUDGET_UNAVAILABLE' },
        })
        await restartedOwner!.release()
    })
})

