import { describe, expect, it, vi } from 'vitest'
import { ParticipantMcp } from './participant-mcp.ts'
import { type authorizeConversationSource } from '../llm/agent/agent-context.ts'

vi.mock('../models/capability.ts', () => ({ getAuthorizedCapabilityRecords: async () => new Map() }))

const binding = {
    organizationId: 'org',
    workspaceId: 'workspace',
    conversationAssetId: 'conversation',
    sessionGeneration: 1,
    participantId: 'participant',
    runnerId: 'runner',
    instanceId: 'instance',
    profileId: 'profile',
}
const identity = {
    participantId: binding.participantId,
    sessionGeneration: 1,
    ownershipEpoch: 2,
    ownerId: 'scoped-runner',
    attemptId: 'attempt',
}
const intent = {
    kind: 'deliver-message',
    turnId: 'turn',
    actorUserId: 'author',
    commandId: 'command',
    participantId: binding.participantId,
}
const secret = 'SELECTED_SOURCE_ONLY'
const source = {
    assetId: 'source',
    revision: 4,
    role: 'artifact',
    blobHash: 'body-hash-not-for-runner',
    documentVersion: 3,
    acquiredBy: 'explicit',
    relationshipPath: [],
}

const fixture = (mode?: 'stale' | 'revoked-during-read' | 'lease-lost-during-read') => {
    const rows = new Map<string, unknown>([
        ['META', {
            revision: 1,
            settings: { contextMode: 'explicit' },
        }],
        ['TURN#turn', {
            turnId: 'turn',
            userId: 'author',
            recipientParticipantId: binding.participantId,
            clientMessageId: 'command',
            settings: { contextMode: 'explicit' },
            references: [source],
        }],
    ])
    let revoked = false
    let owned = true
    const readExcerpt = vi.fn(async () => {
        revoked = mode === 'revoked-during-read'
        owned = mode !== 'lease-lost-during-read'

        return {
            text: secret,
            source,
            nextOffset: 5,
            totalCharacters: 11,
        }
    })
    const checkSource: typeof authorizeConversationSource = async (_repository, _partition, _turn, selected, access) => {
        expect(selected).toEqual(source)
        expect(access.userId).toBe('author')

        if (revoked)
            throw new Error('AGENT_SOURCE_REVOKED')

        return mode === 'stale' ? {
            ...selected,
            revision: selected.revision + 1,
        } : selected
    }
    const bridge = new ParticipantMcp(
        { createAgentRegistry: () => ({ list: () => [] }) } as never,
        {
            tableName: 'session',
            read: async (_partition: string, key: string) => rows.get(key),
            commit: async () => {
                if (!owned)
                    throw new Error('CONVERSATION_OWNER_LOST')
            },
        } as never,
        async () => ({
            ...binding,
            userId: 'author',
            fences: [],
        }) as never,
        checkSource,
        readExcerpt,
    )
    const list = () => bridge.execute(binding, intent as never, identity, {
        jsonrpc: '2.0',
        id: 'list',
        method: 'tools/list',
    })
    const read = (referenceId = 1, commandId = 'command') => bridge.execute(binding, {
        ...intent,
        commandId,
    } as never, identity, {
        jsonrpc: '2.0',
        id: 'read',
        method: 'tools/call',
        params: {
            name: 'inspect_inputs',
            arguments: {
                referenceId,
                offset: 0,
                limit: 64,
            },
        },
    })

    return {
        list,
        read,
        readExcerpt,
    }
}

describe('addressed participant source reads', () => {
    it('discovers and reads a selected source under the original author and returns only the excerpt', async () => {
        const {
            list,
            read,
            readExcerpt,
        } = fixture()
        expect(await list()).toMatchObject({ result: { tools: [{ name: 'inspect_inputs' }] } })
        expect(await read()).toMatchObject({
            result: { content: [{
                type: 'text',
                text: JSON.stringify({
                    referenceId: 1,
                    text: secret,
                    nextOffset: 5,
                    totalCharacters: 11,
                }),
            }] },
        })
        expect(await read(2)).toMatchObject({ error: { code: -32602 } })
        expect(await read(1, 'different-command')).toMatchObject({ error: { code: -32602 } })
        expect(readExcerpt).toHaveBeenCalledOnce()
    })

    it.each(['stale', 'revoked-during-read', 'lease-lost-during-read'] as const)('discards excerpts after %s authorization failures', async mode => {
        const {
            read,
            readExcerpt,
        } = fixture(mode)
        const response = await read()
        expect(response).toMatchObject({ error: { code: -32001 } })
        expect(JSON.stringify(response)).not.toContain(secret)
        expect(readExcerpt).toHaveBeenCalledTimes(mode === 'stale' ? 0 : 1)
    })
})

