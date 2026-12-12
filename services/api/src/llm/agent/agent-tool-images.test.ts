import type NatsService from '@lixpi/nats-service'
import {
    AIMessage,
    HumanMessage,
    ToolMessage,
} from '@langchain/core/messages'
import {
    describe,
    expect,
    it,
    vi,
} from 'vitest'
import { CONVERSATION_MCP_IMAGE_CHUNK_BYTES } from '@lixpi/constants'
import {
    AgentToolImages,
    type AgentToolImageScope,
} from './agent-tool-images.ts'

const fixture = () => {
    const objects = new Map<string, {
        bytes: Uint8Array
        description?: string
    }>()
    const nats = {
        getObjectStore: async () => ({}),
        putObject: async (_bucket: string, name: string, bytes: Uint8Array, metadata?: { description?: string }) => void objects.set(name, {
            bytes,
            description: metadata?.description,
        }),
        deleteObject: async (_bucket: string, name: string) => objects.delete(name),
        getObjectInfo: async (_bucket: string, name: string) => {
            const object = objects.get(name)

            return object && {
                size: object.bytes.byteLength,
                description: object.description,
            }
        },
        getObject: vi.fn(async (_bucket: string, name: string) => objects.get(name)?.bytes),
    }
    const owner = new AbortController()
    const scope: AgentToolImageScope = {
        organizationId: 'organization',
        workspaceId: 'workspace',
        conversationAssetId: 'conversation',
        userId: 'owner',
        runId: 'run',
        continuationEpoch: 1,
        signal: owner.signal,
        assertCurrent: vi.fn(async () => {}),
        assertReadTargets: vi.fn(async () => {}),
    }

    return {
        store: new AgentToolImages(nats as unknown as NatsService),
        nats,
        scope,
        owner,
    }
}

describe('private agent tool images', () => {
    it('scopes every chunk to the publishing tool call and continuation', async () => {
        const {
            store,
            scope,
            nats,
        } = fixture()
        const bytes = new Uint8Array(CONVERSATION_MCP_IMAGE_CHUNK_BYTES + 5).fill(17)
        const id = await store.publish(scope, 'call', {
            bytes,
            mimeType: 'image/png',
        }, ['source'])

        await expect(store.chunk(scope, 'wrong-call', id, 0)).rejects.toThrow('AGENT_TOOL_IMAGE_UNAVAILABLE')
        await expect(store.manifest({
            ...scope,
            continuationEpoch: 2,
        }, 'call', id)).rejects.toThrow('AGENT_TOOL_IMAGE_UNAVAILABLE')
        await expect(store.chunk(scope, 'call', id, 2)).rejects.toThrow('AGENT_TOOL_IMAGE_UNAVAILABLE')
        expect(nats.getObject).not.toHaveBeenCalled()

        expect(await store.chunk(scope, 'call', id, 1)).toEqual(new Uint8Array(5).fill(17))
        expect(await store.read(scope, 'call', id)).toEqual({
            bytes: Buffer.from(bytes),
            mimeType: 'image/png',
        })
        expect(scope.assertReadTargets).toHaveBeenCalledWith(['source'], 'context')
    })

    it('expires receipts and refuses bytes when cancellation wins', async () => {
        const {
            store,
            scope,
            owner,
            nats,
        } = fixture()
        const now = vi.spyOn(Date, 'now').mockReturnValue(100)

        try {
            const id = await store.publish(scope, 'call', {
                bytes: Uint8Array.of(1),
                mimeType: 'image/png',
            }, [])
            now.mockReturnValue(120_100)
            await expect(store.read(scope, 'call', id)).rejects.toThrow('AGENT_TOOL_IMAGE_UNAVAILABLE')
            now.mockReturnValue(101)
            owner.abort()
            await expect(store.read(scope, 'call', id)).rejects.toThrow()
            expect(nats.getObject).not.toHaveBeenCalled()
        } finally {
            now.mockRestore()
        }
    })

    it('projects a recent image once per model step and preserves checkpoint receipts', async () => {
        const {
            store,
            scope,
        } = fixture()
        const bytes = Uint8Array.of(1, 2, 3)
        const id = await store.publish(scope, 'call', {
            bytes,
            mimeType: 'image/png',
        }, [])
        const receipt = new ToolMessage({
            name: 'image-tool',
            tool_call_id: 'call',
            content: JSON.stringify({ imageAttachmentId: id }),
        })
        const messages = [new HumanMessage('Inspect.'), new AIMessage(''), receipt]
        const isImageTool = (name: string): boolean => name === 'image-tool'

        expect((await store.project(messages, scope, true, isImageTool)).images).toEqual([{
            bytes: Buffer.from(bytes),
            mimeType: 'image/png',
        }])
        expect((await store.project([...messages, new AIMessage('Done.')], scope, true, isImageTool)).images).toEqual([])
        expect((await store.project(messages, scope, true, () => false)).images).toEqual([])
        expect((await store.project(messages, scope, false, isImageTool)).messages.at(-1)?.content).toContain('AGENT_MODEL_IMAGE_UNSUPPORTED')
        expect(receipt.content).toBe(JSON.stringify({ imageAttachmentId: id }))
    })
})
