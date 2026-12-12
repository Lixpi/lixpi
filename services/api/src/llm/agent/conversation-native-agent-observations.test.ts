import {
    beforeEach,
    describe,
    expect,
    it,
    vi,
} from 'vitest'
import {
    createConversationSettings,
    type ConversationEvent,
    type ConversationNativeAgentActivityPage,
    type ConversationNativeAgentObservation,
    type ConversationNativeAgentTreePage,
    type ConversationParticipant,
    type ConversationParticipantExecution,
    type ConversationTaskAttempt,
} from '@lixpi/constants'
import {
    type BoundRunnerParticipant,
} from '../../services/agent-runner-bindings.ts'
import { ConversationParticipantExecutionEndpoint } from './conversation-participant-execution-endpoint.ts'
import { conversationParticipantSubject } from './conversation-participant-nats.ts'
import { ConversationProtocol } from './conversation-protocol.ts'
import {
    ConversationRepository,
    conversationPartition,
    conversationSessionKeys,
    type ConversationMeta,
    type ConversationStoredSessionIntent,
} from './conversation-repository.ts'
import {
    ConversationService,
    type ConversationServicePorts,
} from './conversation-service.ts'
import { AtomicConversationTestDatabase } from './conversation-test-support.ts'

const now = 10_000
const userId = 'viewer'
const rootParticipantId = 'managed-codex'
const address = {
    protocolVersion: 1 as const,
    workspaceId: 'workspace',
    conversationAssetId: 'conversation',
}
const pk = conversationPartition('organization', address.conversationAssetId)
const bindingKey = `PARTICIPANT_BINDING#1#${  rootParticipantId}`
const treeRequest = {
    ...address,
    view: 'native-agents' as const,
    sessionGeneration: 1,
}

const state = (
    sourceEventId: string,
    nativeChildId: string,
    sequence: number,
    values: Partial<Extract<ConversationNativeAgentObservation, { kind: 'state' }>> = {},
): ConversationNativeAgentObservation => ({
    kind: 'state',
    lineage: 'spawn',
    sourceEventId,
    nativeChildId,
    sequence,
    state: 'running',
    coverage: 'partial',
    ...values,
})

describe('native child observations', () => {
    let repository: ConversationRepository
    let service: ConversationService
    let endpoint: ConversationParticipantExecutionEndpoint
    let binding: BoundRunnerParticipant

    const seedParentTurn = async (
        intentSeq: number,
        nativeThreadId: string,
        nativeTurnId: string,
    ) => {
        const attemptId = `attempt-${  intentSeq}`
        const ownerId = conversationParticipantSubject(binding, 'execution')
        await repository.commit([
            repository.replace(pk, conversationSessionKeys.execution(rootParticipantId), {
                participantId: rootParticipantId,
                sessionGeneration: 1,
                ownershipEpoch: intentSeq,
                revision: intentSeq,
                ownerId,
                activeAttemptId: attemptId,
                activeTaskId: 'parent-task',
                nativeThreadId,
                leaseExpiresAt: now + 60_000,
                updatedAt: now,
            } satisfies ConversationParticipantExecution),
            repository.put(pk, conversationSessionKeys.attempt('parent-task', attemptId), {
                taskId: 'parent-task',
                attemptId,
                participantId: rootParticipantId,
                sessionGeneration: 1,
                state: 'running',
                intentSeq,
                ownershipEpoch: intentSeq,
                ownerId,
                nativeReceiptVersion: 1,
                nativeThreadId,
                nativeTurnId,
                nativeStartGrantedAt: now,
                createdAt: now,
                updatedAt: now,
            } satisfies ConversationTaskAttempt),
            repository.put(pk, conversationSessionKeys.intent(intentSeq), {
                kind: 'deliver-task',
                intentSeq,
                commandId: 'root-delivery',
                sessionGeneration: 1,
                participantId: rootParticipantId,
                taskId: 'parent-task',
                actorUserId: userId,
                state: 'delivered',
                createdAt: now,
            } satisfies ConversationStoredSessionIntent),
        ])
    }

    const observe = (
        observations: unknown[],
        overrides: Record<string, unknown> = {},
        reporter = binding,
    ) => endpoint.execute(reporter, {
        ...address,
        participantId: rootParticipantId,
        intentSeq: 1,
        sessionGeneration: 1,
        ownershipEpoch: 1,
        kind: 'native-agent-observations',
        nativeTurnId: 'parent-turn-1',
        observations,
        ...overrides,
    })

    const tree = async () => await service.activity(treeRequest, userId) as ConversationNativeAgentTreePage

    const activity = async (
        observationId: string,
        options: {
            cursor?: string
            limit?: number
        } = {},
    ) => await service.activity({
        ...address,
        view: 'native-agent-activity',
        sessionGeneration: 1,
        observationId,
        ...options,
    }, userId) as ConversationNativeAgentActivityPage

    beforeEach(async () => {
        const database = new AtomicConversationTestDatabase()
        database.pageSize = 100
        repository = new ConversationRepository(
            database as unknown as ConstructorParameters<typeof ConversationRepository>[0],
            'Conversations',
        )
        const ports: ConversationServicePorts = {
            authorize: async (workspaceId, viewer) => {
                if (viewer !== userId)
                    throw new Error('CONVERSATION_WORKSPACE_ACCESS_DENIED')

                return {
                    organizationId: 'organization',
                    workspaceId,
                    userId: viewer,
                    fences: [],
                }
            },
            resolveReferences: async () => [],
            activate: async (_meta, operations) => await repository.commit(operations),
            publish: vi.fn(async () => {}),
            dispatchScheduled: vi.fn(),
            createId: () => 'unused',
            now: () => now,
        }
        service = new ConversationService(repository, ports)
        endpoint = new ConversationParticipantExecutionEndpoint(repository, service, ports)
        binding = {
            organizationId: 'organization',
            workspaceId: address.workspaceId,
            conversationAssetId: address.conversationAssetId,
            participantId: rootParticipantId,
            sessionGeneration: 1,
            runnerId: 'runner',
            instanceId: 'instance',
            harness: 'codex',
            userId,
            customerId: 'customer',
            profileId: 'profile',
            supportedOperations: [],
            nativeDelegation: {
                control: 'supported',
                observation: 'supported',
                effectiveMode: 'native-allowed',
            },
            leaseExpiresAt: now + 60_000,
            account: {
                identityKey: 'fixture-account',
                issuer: 'fixture-issuer',
                subject: userId,
                epoch: 1,
                personalOrganizationId: 'organization',
                tokenExpiresAt: now + 60_000,
            },
        }
        await repository.commit([
            repository.put(pk, 'META', {
                protocolVersion: 1,
                organizationId: 'organization',
                workspaceId: address.workspaceId,
                conversationAssetId: address.conversationAssetId,
                ownerUserId: userId,
                creationHash: 'created',
                title: 'Observed test',
                activated: true,
                revision: 1,
                settings: createConversationSettings(),
                settingsRevision: 1,
                queueRevision: 1,
                queuePaused: false,
                commandSeq: 0,
                eventSeq: 0,
                projectedCommandSeq: 0,
                documentRevision: 0,
                epoch: 0,
                checkpointNamespace: 'context-1',
                sessionGeneration: 1,
                sessionIntentSeq: 1,
                createdAt: now,
                updatedAt: now,
            } satisfies ConversationMeta),
            repository.put(pk, bindingKey, binding),
            repository.put(pk, conversationSessionKeys.participant(rootParticipantId), {
                participantId: rootParticipantId,
                harness: 'codex',
                displayName: 'Codex',
                state: 'available',
                sessionGeneration: 1,
                createdAt: now,
                updatedAt: now,
            } satisfies ConversationParticipant),
        ])
        await seedParentTurn(1, 'provider-root-1', 'parent-turn-1')
    })

    it('admits ordered state and visible detail without creating participants, messages or turns', async () => {
        const batch: ConversationNativeAgentObservation[] = [
            state('spawn-child', 'native-child', 1, {
                parentNativeChildId: null,
                label: 'Reviewer',
            }),
            {
                kind: 'message',
                nativeChildId: 'native-child',
                sourceEventId: 'prompt',
                sequence: 2,
                role: 'delegated-instruction',
                text: 'Review the selected file',
            },
            {
                kind: 'tool',
                nativeChildId: 'native-child',
                sourceEventId: 'file-inspection',
                sequence: 3,
                name: 'Inspect',
                summary: 'Read the selected file',
                state: 'completed',
            },
            {
                kind: 'message',
                nativeChildId: 'native-child',
                sourceEventId: 'result',
                sequence: 4,
                role: 'assistant',
                text: 'Review finished.',
            },
        ]
        expect(await observe(batch)).toEqual({ duplicate: false })
        expect(await observe(batch)).toEqual({ duplicate: true })
        expect(await observe(batch.map(item => item.kind === 'message' ? {
            ...item,
            text: 'Changed content',
        } : item))).toMatchObject({ code: 'CONVERSATION_IDEMPOTENCY_CONFLICT' })

        const [child] = (await tree()).items
        expect(child).toMatchObject({
            origin: 'harness-native',
            parentParticipantId: rootParticipantId,
            parentAttemptId: 'attempt-1',
            state: 'running',
            parentage: 'root',
            revision: 1,
        })
        const first = await activity(child.observationId, { limit: 2 })
        expect(first.items.map(item => item.kind)).toEqual(['state', 'message'])
        expect(first.items[1]).toMatchObject({ text: 'Review the selected file' })
        const second = await activity(child.observationId, { cursor: first.cursor })
        expect(second.items.map(item => item.kind)).toEqual(['tool', 'message'])
        expect(second.items[1]).toMatchObject({ text: 'Review finished.' })
        await expect(service.activity({
            ...treeRequest,
            cursor: first.cursor,
        }, userId)).rejects.toThrow('INVALID_CONVERSATION_CURSOR')
        const event = (await repository.query<ConversationEvent>(pk, 'EVENT#')).items[0]
        expect(event).toMatchObject({
            type: 'native.child.changed',
            eventSeq: child.revision,
            payload: child,
        })
        expect(JSON.stringify(event)).not.toContain('Review the selected file')
        expect(JSON.stringify(event)).not.toContain('native-child')
        expect((await repository.query(pk, 'MESSAGE#')).items).toEqual([])
        expect((await repository.query(pk, 'TURN#')).items).toEqual([])
        expect((await repository.query(pk, 'PARTICIPANT#')).items).toHaveLength(1)
        expect(await service.activity(address, userId)).toEqual({ commands: [] })
    })

    it('keeps the immediate parent unknown until independently observed and rejects cyclical claims', async () => {
        expect(await observe([
            state('child-first', 'child', 1, {
                parentNativeChildId: 'parent',
                lineage: 'verified-parent',
            }),
        ])).toEqual({ duplicate: false })
        const [initial] = (await tree()).items
        expect(initial.parentage).toBe('unknown')
        expect(initial.parentObservationId).toBeUndefined()

        expect(await observe([
            state('cycle', 'parent', 2, {
                parentNativeChildId: 'child',
                lineage: 'verified-parent',
            }),
        ])).toMatchObject({ code: 'CONVERSATION_NATIVE_AGENT_LINEAGE_UNAVAILABLE' })
        expect(await observe([
            state('parent-found', 'parent', 3, {
                parentNativeChildId: null,
                label: 'Parent',
            }),
        ])).toEqual({ duplicate: false })
        const items = (await tree()).items
        const parent = items.find(item => item.label === 'Parent')!
        const child = items.find(item => item.observationId === initial.observationId)!
        expect(child).toMatchObject({
            parentage: 'linked',
            parentObservationId: parent.observationId,
            revision: initial.revision,
        })
        const { cursor } = await activity(child.observationId, { limit: 1 })
        const parentActivity = await activity(parent.observationId)
        expect(parentActivity.items).toHaveLength(1)
        const treeCursor = (await service.activity({
            ...treeRequest,
            limit: 1,
        }, userId) as ConversationNativeAgentTreePage).cursor
        expect(treeCursor).toBeDefined()
        await expect(activity(child.observationId, { cursor: treeCursor })).rejects.toThrow('INVALID_CONVERSATION_CURSOR')
        expect(cursor).toBeUndefined()
    })

    it('rejects unbound, stale, cross-scope, and unproven observations', async () => {
        const spawn = state('spawn', 'child', 1)
        expect(await observe([spawn], { nativeTurnId: 'not-the-owned-turn' })).toMatchObject({
            code: 'CONVERSATION_ATTEMPT_OWNER_LOST',
        })
        expect(await observe([spawn], { ownershipEpoch: 2 })).toMatchObject({
            code: 'CONVERSATION_ATTEMPT_OWNER_LOST',
        })
        expect(await observe([spawn], { workspaceId: 'other-workspace' })).toMatchObject({
            code: 'CONVERSATION_DELIVERY_UNAVAILABLE',
        })
        expect(await observe([spawn], {}, {
            ...binding,
            instanceId: 'another-instance',
        })).toMatchObject({
            code: 'CONVERSATION_ATTEMPT_OWNER_LOST',
        })
        expect(await observe([{
            ...spawn,
            reasoning: 'hidden text',
        }])).toMatchObject({
            code: 'CONVERSATION_DELIVERY_UNAVAILABLE',
        })
        expect(await observe([{
            kind: 'message',
            nativeChildId: 'unknown-child',
            sourceEventId: 'result-without-lineage',
            sequence: 1,
            role: 'assistant',
            text: 'No spawn was observed.',
        }])).toMatchObject({ code: 'CONVERSATION_NATIVE_AGENT_LINEAGE_UNAVAILABLE' })
        await repository.commit([repository.replace(pk, bindingKey, {
            ...binding,
            nativeDelegation: undefined,
        })])
        expect(await observe([spawn])).toMatchObject({ code: 'CONVERSATION_DELIVERY_UNAVAILABLE' })
        expect((await tree()).items).toEqual([])
        await expect(service.activity(treeRequest, 'unauthorized')).rejects.toThrow('CONVERSATION_WORKSPACE_ACCESS_DENIED')
        await expect(service.activity({
            ...treeRequest,
            workspaceId: 'other-workspace',
        }, userId)).rejects.toThrow('CONVERSATION_NOT_FOUND')
        await expect(service.activity({
            ...treeRequest,
            sessionGeneration: 2,
        }, userId)).rejects.toThrow('STALE_CONVERSATION_SESSION')
    })

    it('resumes a child under the same provider root and keeps delayed or historical state from replacing a newer observation', async () => {
        expect(await observe([state('completed', 'child', 10, { state: 'completed' })])).toEqual({ duplicate: false })
        const [completed] = (await tree()).items
        expect(await observe([state('delayed-start', 'child', 5)])).toEqual({ duplicate: false })
        expect((await tree()).items[0]).toMatchObject({
            observationId: completed.observationId,
            state: 'completed',
            revision: 2,
        })
        await seedParentTurn(2, 'provider-root-1', 'parent-turn-2')
        const next = {
            intentSeq: 2,
            ownershipEpoch: 2,
            nativeTurnId: 'parent-turn-2',
        }
        expect(await observe([state('running-again', 'child', 1)], next)).toEqual({ duplicate: false })
        expect(await observe([state('historical-result', 'child', 2, {
            historical: true,
            state: 'completed',
        })], next)).toEqual({ duplicate: false })
        expect(await observe([state('stale-owner', 'child', 999, { state: 'stopped' })])).toMatchObject({
            code: 'CONVERSATION_ATTEMPT_OWNER_LOST',
        })
        const [resumed] = (await tree()).items
        expect(resumed).toMatchObject({
            observationId: completed.observationId,
            parentAttemptId: 'attempt-2',
            state: 'running',
            revision: 4,
        })
        expect((await activity(resumed.observationId)).items).toEqual(expect.arrayContaining([
            expect.objectContaining({
                historical: true,
                state: 'completed',
            }),
        ]))
        await seedParentTurn(3, 'provider-root-2', 'parent-turn-3')
        expect(await observe([state('new-root-child', 'child', 1)], {
            intentSeq: 3,
            ownershipEpoch: 3,
            nativeTurnId: 'parent-turn-3',
        })).toEqual({ duplicate: false })
        const roots = (await tree()).items
        expect(roots).toHaveLength(2)
        expect(roots.find(item => item.observationId === resumed.observationId)?.state).toBe('unknown')
        expect(roots.find(item => item.observationId !== resumed.observationId)?.state).toBe('running')
    })

    it('records background child completion through the original sealed attempt and protects a newer summary', async () => {
        expect(await observe([state('spawn', 'child', 1)])).toEqual({ duplicate: false })
        const attemptKey = conversationSessionKeys.attempt('parent-task', 'attempt-1')
        const executionKey = conversationSessionKeys.execution(rootParticipantId)
        const attempt = (await repository.read<ConversationTaskAttempt>(pk, attemptKey))!
        await repository.commit([
            repository.replace(pk, attemptKey, {
                ...attempt,
                state: 'completed',
                nativeObservationSealedAt: now,
            }),
            repository.replace(pk, executionKey, {
                participantId: rootParticipantId,
                sessionGeneration: 1,
                ownershipEpoch: 1,
                revision: 2,
                nativeThreadId: 'provider-root-1',
                updatedAt: now,
            } satisfies ConversationParticipantExecution),
        ])

        expect(await observe([state('new-after-finish', 'new-child', 2)])).toMatchObject({
            code: 'CONVERSATION_NATIVE_AGENT_LATE_UPDATE_UNAVAILABLE',
        })
        expect(await observe([state('nonterminal-after-finish', 'child', 2)])).toMatchObject({
            code: 'CONVERSATION_NATIVE_AGENT_LATE_UPDATE_UNAVAILABLE',
        })
        const child = (await tree()).items[0]
        expect(child.state).toBe('unknown')
        await repository.commit([repository.replace(pk, attemptKey, {
            ...attempt,
            state: 'failed',
            providerQuotaRetryAt: now + 60_000,
        })])
        expect(await observe([state('paused-parent', 'child', 3, { state: 'completed' })])).toMatchObject({
            code: 'CONVERSATION_ATTEMPT_OWNER_LOST',
        })
        await repository.commit([repository.replace(pk, attemptKey, {
            ...attempt,
            state: 'completed',
            nativeObservationSealedAt: now,
        })])
        expect(await observe([state('background-ended', 'child', 3, { state: 'completed' })])).toEqual({ duplicate: false })
        expect((await tree()).items[0].state).toBe('completed')
        await seedParentTurn(2, 'provider-root-1', 'parent-turn-2')
        expect(await observe([
            state('resumed', 'child', 1),
            state('spawned-later', 'later-child', 2),
        ], {
            intentSeq: 2,
            ownershipEpoch: 2,
            nativeTurnId: 'parent-turn-2',
        })).toEqual({ duplicate: false })
        expect(await observe([state('late-unregistered', 'later-child', 4, { state: 'completed' })])).toMatchObject({
            code: 'CONVERSATION_NATIVE_AGENT_LATE_UPDATE_UNAVAILABLE',
        })
        expect(await observe([{
            kind: 'message',
            nativeChildId: 'child',
            sourceEventId: 'background-result',
            sequence: 4,
            role: 'assistant',
            text: 'The original background work finished.',
        }])).toEqual({ duplicate: false })
        expect(await observe([state('old-terminal', 'child', 5, { state: 'stopped' })])).toEqual({ duplicate: false })
        expect((await tree()).items.find(item => item.observationId === child.observationId)).toMatchObject({
            observationId: child.observationId,
            parentAttemptId: 'attempt-2',
            state: 'running',
        })
        expect((await activity(child.observationId)).items).toEqual(expect.arrayContaining([
            expect.objectContaining({
                kind: 'message',
                parentAttemptId: 'attempt-1',
            }),
        ]))

        await repository.commit([repository.replace(pk, bindingKey, {
            ...binding,
            instanceId: 'replacement',
        })])
        expect(await observe([state('old-binding-stopped', 'child', 6, { state: 'stopped' })])).toMatchObject({
            code: 'CONVERSATION_DELIVERY_UNAVAILABLE',
        })
        await repository.commit([repository.replace(pk, bindingKey, binding)])
        await seedParentTurn(3, 'provider-root-2', 'parent-turn-3')
        expect(await observe([state('old-root-stopped', 'child', 6, { state: 'stopped' })])).toMatchObject({
            code: 'CONVERSATION_ATTEMPT_OWNER_LOST',
        })
        await repository.commit([repository.replace(pk, 'META', {
            ...await repository.read<ConversationMeta>(pk, 'META'),
            sessionClosedAt: now,
            sessionClearRequestedAt: now,
        })])
        expect(await observe([state('cleared-root-stopped', 'child', 6, { state: 'stopped' })])).toMatchObject({
            code: 'CONVERSATION_DELIVERY_UNAVAILABLE',
        })
        await expect(tree()).rejects.toThrow('CONVERSATION_NOT_FOUND')
    })

    it.each(['native-agents', 'native-agent-activity'] as const)('rejects an in-flight %s page when the chat is cleared', async view => {
        expect(await observe([
            state('child-started', 'child', 1),
            {
                kind: 'message',
                nativeChildId: 'child',
                sourceEventId: 'child-result',
                sequence: 2,
                role: 'assistant',
                text: 'Retained child result.',
            },
        ])).toEqual({ duplicate: false })
        const [child] = (await tree()).items
        const query = repository.query.bind(repository)
        vi.spyOn(repository, 'query').mockImplementationOnce(async (...args) => {
            const page = await query(...args)
            expect(page.items.length).toBeGreaterThan(0)
            expect(await service.session({
                ...address,
                sessionGeneration: 1,
                commandId: 'clear-during-activity-read',
                command: { kind: 'clear' },
            }, userId)).toMatchObject({ status: 'accepted' })

            return page
        })

        const pendingPage = view === 'native-agents' ? tree() : activity(child.observationId)
        await expect(pendingPage).rejects.toThrow('CONVERSATION_NOT_FOUND')
    })

    it('parses native activity views without changing ordinary session activity', () => {
        const protocol = new ConversationProtocol()
        const observationId = `na-${  'b'.repeat(64)}`
        expect(protocol.parse('activity', address)).toEqual(address)
        expect(protocol.parse('activity', treeRequest)).toEqual(treeRequest)
        expect(protocol.parse('activity', {
            ...treeRequest,
            view: 'native-agent-activity',
            observationId,
        })).toHaveProperty('observationId', observationId)
        expect(() => protocol.parse('activity', {
            ...treeRequest,
            observationId,
        })).toThrow('INVALID_CONVERSATION_COMMAND')
        expect(() => protocol.parse('activity', {
            ...treeRequest,
            view: 'native-agent-activity',
            observationId: 'raw-provider-thread',
        })).toThrow('INVALID_CONVERSATION_COMMAND')
        expect(() => protocol.parse('activity', {
            ...address,
            view: 'native-agents',
        })).toThrow()
        expect(() => protocol.parse('sessionStatus', treeRequest)).toThrow('UNKNOWN_CONVERSATION_FIELD')
    })
})
