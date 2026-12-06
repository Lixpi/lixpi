import {
    type AgentModelProfile,
} from '@lixpi/agent-runtime/wire'
import { describe, expect, it, vi } from 'vitest'
import { AgentModelSnapshot } from './agent-model-snapshot.ts'
import { localAgentModelProfile } from './agent-reasoning-options.ts'
import { createConversationExecutionFixture } from './conversation-test-support.ts'

const profile = {
    model: 'test-model',
    modelVersion: 'version-1',
    inferenceProviderCalledByThePlatform: 'aws-bedrock',
    contextWindow: 100_000,
    maxCompletionSize: 4096,
    inferenceCapabilities: { thinkingMode: 'none' },
    reasoningGenerationControls: [],
} as AgentModelProfile
const selection = {
    selectionId: 'anthropic:test-model',
    executionRoute: 'bedrock',
    profile,
}

describe('reasoning model recovery snapshots', () => {
    it('pins the approved local runner revision before a request is sent', async () => {
        const {
            repository,
            payloads,
            owner,
        } = await createConversationExecutionFixture()
        const descriptor = {
            modelId: 'local:personal-runner/chat',
            title: 'Local chat',
            route: `local-${'a'.repeat(48)}`,
            revision: 'a'.repeat(64),
            contextWindow: 24_000,
            maxCompletionTokens: 2_000,
            supportsImages: true,
        }
        const snapshots = new AgentModelSnapshot(repository, payloads)
        const local = {
            selectionId: descriptor.modelId,
            executionRoute: descriptor.route,
            localRevision: descriptor.revision,
            profile: localAgentModelProfile(descriptor),
            resolvedModelId: descriptor.modelId,
        }
        const pinned = await snapshots.pin(owner, local, descriptor.modelId)

        expect(pinned).toMatchObject({
            selectionId: descriptor.modelId,
            executionRoute: descriptor.route,
            localRevision: descriptor.revision,
            profile: { inferenceCapabilities: { supportedInputKinds: ['image', 'video-frame'] } },
        })
        expect(await snapshots.read(owner.partition, 'turn')).toEqual(pinned)
        expect(await snapshots.pin(owner, local, descriptor.modelId)).toEqual(pinned)
        await expect(snapshots.pin(owner, {
            ...local,
            executionRoute: `local-${'b'.repeat(48)}`,
            localRevision: 'b'.repeat(64),
        }, descriptor.modelId)).rejects.toThrow('AGENT_REASONING_MODEL_CHANGED')
    })

    it('isolates preparation snapshots while preserving the root turn key', async () => {
        const {
            repository,
            payloads,
            owner,
            database,
        } = await createConversationExecutionFixture()
        const resolve = vi.fn().mockResolvedValueOnce('root-route').mockResolvedValueOnce('matrix-route-one').mockResolvedValueOnce('matrix-route-two')
        const snapshots = new AgentModelSnapshot(repository, payloads)
        await snapshots.load(owner, selection, resolve)
        const first = await snapshots.load(owner, selection, resolve, 'matrix#one')
        await snapshots.load(owner, selection, resolve, 'matrix#two')
        expect(await snapshots.load(owner, selection, resolve, 'matrix#one')).toEqual(first)
        const keys = [...database.rows.values()].map(row => String(row.sk)).filter(key => key.startsWith('MODEL_PROFILE#'))
        expect(keys).toContain('MODEL_PROFILE#turn')
        expect(keys.filter(key => /^MODEL_PROFILE#turn#[a-f0-9]{64}$/u.test(key))).toHaveLength(2)
        expect(resolve).toHaveBeenCalledTimes(3)
    })

    it('keeps transport route and controls stable across resolver and registry refreshes', async () => {
        const {
            repository,
            payloads,
            owner,
        } = await createConversationExecutionFixture()
        const resolve = vi.fn().mockResolvedValue('resolved-profile-1')
        const original = await new AgentModelSnapshot(repository, payloads).load(owner, selection, resolve)
        resolve.mockResolvedValue('resolved-profile-2')
        const resumed = await new AgentModelSnapshot(repository, payloads).load(owner, {
            ...selection,
            profile: {
                ...profile,
                contextWindow: 200_000,
            },
        }, resolve)
        expect(resumed).toEqual(original)
        expect(resolve).toHaveBeenCalledTimes(1)
    })

    it('commits nothing until a route is pinned and gives later pins the saved route', async () => {
        const {
            repository,
            payloads,
            owner,
        } = await createConversationExecutionFixture()
        const snapshots = new AgentModelSnapshot(repository, payloads)
        expect(await snapshots.find(owner, selection)).toBeUndefined()
        const pinned = await Promise.all([
            snapshots.pin(owner, selection, 'route-one'),
            snapshots.pin(owner, selection, 'route-two'),
        ])
        const saved = await snapshots.find(owner, selection)
        expect(pinned.map(snapshot => snapshot.resolvedModelId)).toEqual([saved!.resolvedModelId, saved!.resolvedModelId])
    })

    it('recovers a saved route after losing its transaction acknowledgement', async () => {
        const {
            repository,
            payloads,
            owner,
            database,
        } = await createConversationExecutionFixture()
        database.failAfterCommit = true
        const snapshot = await new AgentModelSnapshot(repository, payloads).load(owner, selection, async () => 'resolved-profile')
        expect(snapshot.resolvedModelId).toBe('resolved-profile')
        expect([...database.rows.values()].filter(row => String(row.sk).startsWith('MODEL_PROFILE#'))).toHaveLength(1)
    })

    it('rejects changed model versions and changed routes before another provider request', async () => {
        const {
            repository,
            payloads,
            owner,
        } = await createConversationExecutionFixture()
        const resolve = vi.fn().mockResolvedValue('resolved-profile')
        const snapshots = new AgentModelSnapshot(repository, payloads)
        await snapshots.load(owner, selection, resolve)
        await expect(snapshots.load(owner, {
            ...selection,
            profile: {
                ...profile,
                modelVersion: 'version-2',
            },
        }, resolve)).rejects.toThrow('AGENT_REASONING_MODEL_CHANGED')
        await expect(snapshots.load(owner, {
            ...selection,
            executionRoute: 'openai-bedrock',
        }, resolve)).rejects.toThrow('AGENT_REASONING_MODEL_CHANGED')
        expect(resolve).toHaveBeenCalledTimes(1)
    })
})
