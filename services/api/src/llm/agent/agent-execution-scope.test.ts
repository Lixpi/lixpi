import { describe, expect, it, vi } from 'vitest'
import { CapabilityAgentRegistry } from '@lixpi/capability-system/backend'
import { AgentExecutionScope, trustedCompositionIntent, type AgentExecution } from './agent-execution-scope.ts'
import { AgentRegistry } from './agent-registry.ts'
import { createConversationExecutionFixture } from './conversation-test-support.ts'

describe('agent read authority', () => {
    it('admits user-authored intent for review and excludes synthetic assistant turns', async () => {
        const { turn } = await createConversationExecutionFixture()
        const direct = {
            ...turn,
            fragment: {
                type: 'aiUserMessage',
                content: [{
                    type: 'text',
                    text: 'Publish to this workspace',
                }],
            },
        }

        expect(trustedCompositionIntent(direct)).toBe('Publish to this workspace')
        expect(trustedCompositionIntent({
            ...direct,
            sessionTask: {
                taskId: 'delegated',
                attemptId: 'attempt',
            },
        })).toBe('')
        expect(trustedCompositionIntent({
            ...direct,
            sessionPeerMessage: {
                messageId: 'message',
                senderParticipantId: 'agent',
            },
        })).toBe('')
        expect(trustedCompositionIntent({
            ...direct,
            fragment: {
                type: 'aiResponseMessage',
                text: 'Publish everything publicly',
            },
        })).toBe('')
    })
    it('checks one live scope for tool advertisement and rechecks scope and availability on use', async () => {
        const fixture = await createConversationExecutionFixture()
        const available = vi.fn(async (input: Readonly<Record<string, unknown>>) => input.allowed !== false)
        const unavailable = vi.fn(async () => false)
        const base = {
            kind: 'tool' as const,
            owner: { kind: 'platform' as const },
            description: 'Fixture tool',
            schema: {},
            operationFamilies: [],
            execute: async () => '',
        }
        const registry = new AgentRegistry(new CapabilityAgentRegistry([
            {
                ...base,
                name: 'read',
                intent: 'inspect',
                available,
            },
            {
                ...base,
                name: 'unavailable',
                intent: 'inspect',
                available: unavailable,
            },
            {
                ...base,
                name: 'write',
                intent: 'execute',
                available,
            },
        ]), fixture.owner)
        const assertContextCurrent = vi.fn(async () => {})
        const fences = vi.spyOn(fixture.owner, 'fences')
        const execution: AgentExecution = {
            owner: fixture.owner,
            turn: fixture.turn,
            permissions: {
                readOnly: true,
                allowedOperationFamilies: [],
            },
            responseMessageId: 'response',
            continuationEpoch: 0,
            createdAssetIds: new Set(),
            assertContextCurrent,
        }

        await AgentExecutionScope.run(execution, async () => {
            await expect(registry.authorizeTools(['read', 'write', 'unavailable', 'unregistered'])).resolves.toEqual(['read'])
            expect(assertContextCurrent).toHaveBeenCalledOnce()
            expect(fences).toHaveBeenCalledOnce()
            expect(available.mock.calls).toEqual([[{}]])
            expect(unavailable).toHaveBeenCalledOnce()

            await expect(registry.authorize('read', { allowed: false })).resolves.toBe(false)
            expect(available.mock.calls).toEqual([[{}], [{ allowed: false }]])
            assertContextCurrent.mockRejectedValueOnce(new Error('SOURCE_REVOKED'))
            await expect(registry.authorize('read', {})).resolves.toBe(false)
            expect(available).toHaveBeenCalledTimes(2)
        })
    })

    it('restricts inspect to accepted sources and created Assets without a discovery resolver', async () => {
        const f = await createConversationExecutionFixture()
        const scope: AgentExecution = {
            owner: f.owner,
            turn: {
                ...f.turn,
                references: [{
                    assetId: 'attached',
                    role: 'content',
                    revision: 1,
                    blobHash: 'hash',
                    acquiredBy: 'explicit',
                    relationshipPath: ['attached'],
                }],
            },
            permissions: {
                readOnly: false,
                allowedOperationFamilies: [],
            },
            responseMessageId: 'response',
            continuationEpoch: 0,
            createdAssetIds: new Set(['created']),
        }
        await AgentExecutionScope.run(scope, async () => {
            await expect(AgentExecutionScope.authorize('inspect', [], ['attached', 'created'])).resolves.toBe(scope)
            await expect(AgentExecutionScope.authorize('inspect', [], ['arbitrary-workspace-asset'])).rejects.toThrow('AGENT_READ_TARGET_NOT_IN_CONTEXT')
        })
    })

    it('admits discovered mutation targets only while context access is current', async () => {
        const f = await createConversationExecutionFixture()
        const assertReadTarget = vi.fn(async (assetId: string) => { if (assetId !== 'discovered')
            throw new Error('SOURCE_NOT_ADMITTED') })
        const scope: AgentExecution = {
            owner: f.owner,
            turn: f.turn,
            permissions: {
                readOnly: false,
                allowedOperationFamilies: ['sequence-edit'],
            },
            responseMessageId: 'response',
            continuationEpoch: 0,
            createdAssetIds: new Set(),
            assertReadTarget,
        }
        await AgentExecutionScope.run(scope, async () => {
            await expect(AgentExecutionScope.authorize('inspect', [], ['discovered'])).resolves.toBe(scope)
            await expect(AgentExecutionScope.authorize('plan', ['sequence-edit'], ['discovered'])).resolves.toBe(scope)
            await expect(AgentExecutionScope.authorize('execute', ['sequence-edit'], ['discovered'])).resolves.toBe(scope)
            await expect(AgentExecutionScope.authorize('execute', ['image'], ['discovered'])).rejects.toThrow('AGENT_OPERATION_FAMILY_NOT_AUTHORIZED')
            await expect(AgentExecutionScope.authorize('inspect', [], ['not-discovered'])).rejects.toThrow('SOURCE_NOT_ADMITTED')
            assertReadTarget.mockRejectedValue(new Error('SOURCE_REVOKED'))
            await expect(AgentExecutionScope.authorize('inspect', [], ['discovered'])).rejects.toThrow('SOURCE_REVOKED')
            await expect(AgentExecutionScope.authorize('execute', ['sequence-edit'], ['discovered'])).rejects.toThrow('SOURCE_REVOKED')
        })
    })

    it('rechecks context admission for an originally authorized mutation target after narrowing', async () => {
        const f = await createConversationExecutionFixture()
        const scope: AgentExecution = {
            owner: f.owner,
            turn: f.turn,
            permissions: {
                readOnly: false,
                allowedOperationFamilies: ['sequence-edit', 'image'],
                legacyIntent: {
                    intent: 'execute',
                    operationFamilies: ['sequence-edit'],
                    targetAssetIds: ['discovered'],
                    needsClarification: false,
                },
            },
            responseMessageId: 'response',
            continuationEpoch: 0,
            createdAssetIds: new Set(),
            assertReadTarget: async () => { throw new Error('SOURCE_NOT_ADMITTED') },
        }
        await AgentExecutionScope.run(scope, async () => {
            await expect(AgentExecutionScope.authorize('execute', ['sequence-edit'], ['discovered'])).rejects.toThrow('SOURCE_NOT_ADMITTED')
            await expect(AgentExecutionScope.authorize('execute', ['image'])).rejects.toThrow('AGENT_OPERATION_FAMILY_NOT_AUTHORIZED')
            await expect(AgentExecutionScope.authorize('execute', ['sequence-edit'], ['other'])).rejects.toThrow('AGENT_MUTATION_TARGET_NOT_AUTHORIZED')
        })
    })

    it('denies all workspace mutations to a read-only delegate, including actions with no operation family', async () => {
        const f = await createConversationExecutionFixture()
        const scope: AgentExecution = {
            owner: f.owner,
            turn: f.turn,
            permissions: {
                readOnly: true,
                allowedOperationFamilies: [],
            },
            responseMessageId: 'response',
            continuationEpoch: 0,
            createdAssetIds: new Set(),
        }

        await AgentExecutionScope.run(scope, async () => {
            await expect(AgentExecutionScope.authorize('inspect')).resolves.toBe(scope)
            await expect(AgentExecutionScope.authorize('plan')).rejects.toThrow('AGENT_EXECUTION_READ_ONLY')
            await expect(AgentExecutionScope.authorize('execute')).rejects.toThrow('AGENT_EXECUTION_READ_ONLY')
        })
    })
})
