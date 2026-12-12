import { createHash } from 'node:crypto'
import {
    CONVERSATION_MCP_IMAGE_CHUNK_BYTES,
    CONVERSATION_MCP_IMAGE_MAX_BYTES,
} from '@lixpi/constants'
import {
    describe,
    expect,
    it,
    vi,
} from 'vitest'
import { resolveNativeToolImage } from './native-tool-image.ts'

const response = (bytes: Buffer) => ({
    jsonrpc: '2.0',
    id: 'call',
    result: {
        isError: false,
        content: [{
            type: 'text',
            text: 'Rendered.',
        }],
        _meta: {
            lixpiImageAttachment: {
                attachmentId: 'a'.repeat(64),
                byteLength: bytes.length,
                sha256: createHash('sha256').update(bytes).digest('hex'),
            },
        },
    },
})

describe('native MCP tool images', () => {
    it('assembles the complete 4 MiB image into a typed MCP result', async () => {
        const bytes = Buffer.alloc(CONVERSATION_MCP_IMAGE_MAX_BYTES, 29)
        const fetchChunk = vi.fn(async (_id: string, index: number) => {
            const offset = index * CONVERSATION_MCP_IMAGE_CHUNK_BYTES

            return {
                index,
                data: bytes.subarray(offset, offset + CONVERSATION_MCP_IMAGE_CHUNK_BYTES).toString('base64'),
            }
        })
        const complete = await resolveNativeToolImage(response(bytes), fetchChunk)

        expect(fetchChunk).toHaveBeenCalledTimes(16)
        expect(complete.result).toEqual({
            isError: false,
            _meta: {},
            content: [
                {
                    type: 'text',
                    text: 'Rendered.',
                },
                {
                    type: 'image',
                    mimeType: 'image/png',
                    data: bytes.toString('base64'),
                },
            ],
        })
    })

    it('rejects incomplete or corrupted chunks without publishing an image', async () => {
        const input = response(Buffer.from([1, 2, 3]))

        await expect(resolveNativeToolImage(input, async () => ({
            index: 0,
            data: 'AQI=',
        }))).rejects.toThrow('Tool image unavailable')
        await expect(resolveNativeToolImage(input, async () => ({
            index: 0,
            data: 'BAUG',
        }))).rejects.toThrow('Tool image unavailable')
        await expect(resolveNativeToolImage(input, async () => ({
            index: 1,
            data: 'AQID',
        }))).rejects.toThrow('Tool image unavailable')
    })
})
