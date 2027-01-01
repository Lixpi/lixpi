import { describe, expect, it, vi } from 'vitest'
import { ConversationParticipantExecutionEndpoint } from './conversation-participant-execution-endpoint.ts'
import { conversationSessionKeys } from './conversation-repository.ts'
import { type authorizeConversationSource } from './agent-context.ts'
import { getAgentRunnerClaudeProfileScope } from '../../services/account-orchestration-options.ts'
import { RunnerAccountIdentity } from '../../services/runner-account-identity.ts'

const binding = {
    workspaceId: 'workspace',
    conversationAssetId: 'conversation',
    organizationId: 'organization',
    participantId: 'participant',
    sessionGeneration: 7,
    runnerId: 'runner',
    instanceId: 'instance',
}
const request = {
    protocolVersion: 1,
    workspaceId: binding.workspaceId,
    conversationAssetId: binding.conversationAssetId,
    participantId: binding.participantId,
    sessionGeneration: binding.sessionGeneration,
    intentSeq: 14,
    kind: 'read',
}
const source = {
    assetId: 'selected',
    role: 'artifact',
    revision: 5,
    blobHash: 'retained-blob-hash',
    relationshipPath: ['opaque-relationship'],
    documentVersion: 3,
    acquiredBy: 'explicit',
}

const fixture = (verifySource: typeof authorizeConversationSource, identityKey?: string) => {
    const rows = new Map<string, unknown>([
        ['META', binding],
        [conversationSessionKeys.intent(14), {
            kind: 'deliver-message',
            turnId: 'turn',
            commandId: 'addressed-message',
            actorUserId: 'author',
            participantId: binding.participantId,
            sessionGeneration: binding.sessionGeneration,
            state: 'offered',
        }],
        ['TURN#turn', {
            turnId: 'turn',
            userId: 'author',
            clientMessageId: 'addressed-message',
            recipientParticipantId: binding.participantId,
            canvasId: 'submitted-canvas',
            fragment: {
                type: 'doc',
                content: [{
                    type: 'paragraph',
                    content: [{
                        type: 'text',
                        text: 'Use the selected source',
                    }],
                }],
            },
            references: [source],
        }],
    ])
    const endpoint = new ConversationParticipantExecutionEndpoint(
        { read: async (_pk: string, key: string) => rows.get(key) } as never,
        {} as never,
        {
            authorize: async () => ({
                ...binding,
                userId: 'author',
                fences: [],
                ...(identityKey && { account: {
                    identityKey,
                    issuer: 'https://fixture.example',
                    subject: 'author',
                    epoch: 1,
                    personalOrganizationId: binding.organizationId,
                    tokenExpiresAt: Date.now() + 60_000,
                } }),
            }),
            now: Date.now,
            publish: async () => {},
            dispatchScheduled: () => {},
        },
        undefined,
        verifySource,
    )

    return endpoint
}

describe('addressed delivery reference selectors', () => {
    it('validates the frozen snapshot and returns bounded selectors without retained body metadata', async () => {
        const check = vi.fn<typeof authorizeConversationSource>(async (_repo, _pk, _turn, snapshot) => snapshot)
        const reply = await fixture(check).execute(binding, request)
        expect(reply).toEqual({
            kind: 'deliver-message',
            instruction: 'Use the selected source',
            artifactTargets: { canvasId: 'submitted-canvas' },
            references: [{
                referenceId: 1,
                assetId: 'selected',
                role: 'artifact',
                revision: 5,
            }],
        })
        expect(check.mock.calls[0]?.[2]).toBe('turn')
        expect(check.mock.calls[0]?.[3]).toEqual(source)
    })

    it.each(['revoked', 'changed'])('discards delivery descriptors on %s access', async reason => {
        const authorizer: typeof authorizeConversationSource = async (_repo, _pk, _turn, snapshot) => {
            if (reason === 'revoked')
                throw new Error('AGENT_SOURCE_UNAVAILABLE')

            return {
                ...snapshot,
                revision: snapshot.revision + 1,
            }
        }
        expect(await fixture(authorizer).execute(binding, request)).toMatchObject({ code: 'CONVERSATION_DELIVERY_UNAVAILABLE' })
    })
})


describe('account-bound Claude participant delivery', () => {
    it('unlocks the scoped addressed message only for the profile-owning verified account', async () => {
        vi.stubEnv('ENVIRONMENT', 'local')
        vi.stubEnv('STAGE', 'Shelby-local')
        vi.stubEnv('ACCOUNT_ADMISSION_ENABLED', 'false')

        try {
            const snapshot: typeof authorizeConversationSource = async (_repo, _pk, _turn, retained) => retained
            const bound = {
                ...binding,
                userId: 'author',
                claudeProfileScope: getAgentRunnerClaudeProfileScope('Shelby-local', 'owner-fixture'),
            }
            const execute = (identityKey: string, record = bound) =>
                RunnerAccountIdentity.run({
                    subject: 'author',
                    identityKey,
                }, () => fixture(snapshot).execute(record, request))
            expect(await execute('owner-fixture')).toMatchObject({ kind: 'deliver-message' })
            expect(await execute('other-fixture')).toMatchObject({ code: 'CONVERSATION_DELIVERY_UNAVAILABLE' })
            expect(await fixture(snapshot, 'owner-fixture').execute(bound, request)).toMatchObject({ code: 'CONVERSATION_DELIVERY_UNAVAILABLE' })
            expect(await execute('owner-fixture', {
                ...bound,
                userId: 'other',
            })).toMatchObject({ code: 'CONVERSATION_DELIVERY_UNAVAILABLE' })
        } finally {
            vi.unstubAllEnvs()
        }
    })
})
