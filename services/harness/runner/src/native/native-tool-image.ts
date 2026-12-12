import { createHash } from 'node:crypto'
import {
    CONVERSATION_MCP_IMAGE_CHUNK_BYTES,
    CONVERSATION_MCP_IMAGE_MAX_BYTES,
    CONVERSATION_MCP_IMAGE_RESULT_MAX_BYTES,
} from '@lixpi/constants'
import {
    nativeObject,
    type NativeMessage,
} from '@lixpi/agent-runtime/native-harness'

const digestPattern = /^[a-f0-9]{64}$/u

export const resolveNativeToolImage = async (
    response: NativeMessage,
    fetchChunk: (
        attachmentId: string,
        index: number,
    ) => Promise<unknown>,
): Promise<NativeMessage> => {
    const result = nativeObject(response.result)
    const meta = nativeObject(result?._meta)

    if (
        !meta
        || !Object.hasOwn(meta, 'lixpiImageAttachment')
    )
        return response

    const manifest = nativeObject(meta.lixpiImageAttachment)
    const attachmentId = manifest?.attachmentId
    const byteLength = manifest?.byteLength

    if (
        !result
        || result.isError !== false
        || !Array.isArray(result.content)
        || typeof attachmentId !== 'string'
        || !digestPattern.test(attachmentId)
        || typeof byteLength !== 'number'
        || !Number.isSafeInteger(byteLength)
        || byteLength < 1
        || byteLength > CONVERSATION_MCP_IMAGE_MAX_BYTES
        || typeof manifest?.sha256 !== 'string'
        || !digestPattern.test(manifest.sha256)
    )
        throw new Error('Tool image unavailable')

    const chunks: Buffer[] = []

    for (let offset = 0; offset < byteLength; offset += CONVERSATION_MCP_IMAGE_CHUNK_BYTES) {
        const index = offset / CONVERSATION_MCP_IMAGE_CHUNK_BYTES
        const chunk = nativeObject(await fetchChunk(attachmentId, index))
        const size = Math.min(CONVERSATION_MCP_IMAGE_CHUNK_BYTES, byteLength - offset)

        if (
            chunk?.index !== index
            || typeof chunk.data !== 'string'
            || chunk.data.length !== Math.ceil(size / 3) * 4
        )
            throw new Error('Tool image unavailable')

        const bytes = Buffer.from(chunk.data, 'base64')

        if (
            bytes.length !== size
            || bytes.toString('base64') !== chunk.data
        )
            throw new Error('Tool image unavailable')

        chunks.push(bytes)
    }

    const bytes = Buffer.concat(chunks, byteLength)

    if (createHash('sha256').update(bytes).digest('hex') !== manifest.sha256)
        throw new Error('Tool image unavailable')

    const {
        lixpiImageAttachment: _attachment,
        ...forwardedMeta
    } = meta
    const complete = {
        ...response,
        result: {
            ...result,
            _meta: forwardedMeta,
            content: [...result.content, {
                type: 'image',
                mimeType: 'image/png',
                data: bytes.toString('base64'),
            }],
        },
    }

    if (Buffer.byteLength(
        JSON.stringify(complete),
    ) > CONVERSATION_MCP_IMAGE_RESULT_MAX_BYTES)
        throw new Error('Tool image unavailable')

    return complete
}
