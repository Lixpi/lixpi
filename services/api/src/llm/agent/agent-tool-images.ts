import {
    createHash,
    randomBytes,
} from 'node:crypto'
import NatsService from '@lixpi/nats-service'
import {
    CONVERSATION_MCP_IMAGE_CHUNK_BYTES,
    CONVERSATION_MCP_IMAGE_MAX_BYTES,
    type ConversationMcpImageAttachment,
} from '@lixpi/constants'
import {
    ToolMessage,
    type BaseMessage,
} from '@langchain/core/messages'
import {
    ensureTransientMediaStorage,
    getTransientMediaBucketName,
} from '../../services/transient-media-store.ts'

const expiresInMs = 120_000
const maxImageBytes = CONVERSATION_MCP_IMAGE_MAX_BYTES
const maxSources = 32
const attachmentIdPattern = /^[a-f0-9]{64}$/u

export const agentToolImageProblem = (code: 'AGENT_TOOL_IMAGE_UNAVAILABLE' | 'AGENT_TOOL_IMAGE_TOO_LARGE' | 'AGENT_MODEL_IMAGE_UNSUPPORTED') => ({
    status: 'error',
    error: {
        code,
        message: {
            AGENT_TOOL_IMAGE_UNAVAILABLE: 'The image is unavailable. Request the image again if needed.',
            AGENT_TOOL_IMAGE_TOO_LARGE: 'The image exceeds the attachment limit. Request a smaller output if the tool supports it.',
            AGENT_MODEL_IMAGE_UNSUPPORTED: 'The selected reasoning model does not accept image input.',
        }[code],
    },
})

export type AgentToolImage = {
    bytes: Uint8Array
    mimeType: 'image/png'
}

export type AgentToolImageSourceAccess = 'context' | 'workspace'

export type AgentToolImageScope = {
    organizationId: string
    workspaceId: string
    conversationAssetId: string
    userId: string
    runId: string
    continuationEpoch: number
    invocationId?: string
    signal: AbortSignal
    assertCurrent: () => Promise<unknown>
    assertReadTargets: (
        assetIds: readonly string[],
        sourceAccess: AgentToolImageSourceAccess,
    ) => Promise<void>
}

type AgentToolImageRecord = {
    scope: string
    expiresAt: number
    hash: string
    byteLength: number
    assetIds: string[]
    sourceAccess: AgentToolImageSourceAccess
}

const digest = (value: string | Uint8Array): string => createHash('sha256').update(value).digest('hex')

const scopeKey = (
    scope: AgentToolImageScope,
    callId: string,
): string => digest(
    JSON.stringify([
        scope.organizationId,
        scope.workspaceId,
        scope.conversationAssetId,
        scope.userId,
        scope.runId,
        scope.continuationEpoch,
        scope.invocationId ?? null,
        callId,
    ]),
)

// This key format is private to the agent host. The transient media HTTP route
// accepts only generation-partial keys.
const objectKey = (id: string): string => `agent-tool-image-${id}`
const partKey = (
    id: string,
    part: number,
): string => `${objectKey(id)}-${part}`

export const agentToolImageAttachmentId = (value: unknown): string | undefined => {
    if (
        !value
        || typeof value !== 'object'
        || !('imageAttachmentId' in value)
        || typeof value.imageAttachmentId !== 'string'
        || !attachmentIdPattern.test(value.imageAttachmentId)
    )
        return undefined

    return value.imageAttachmentId
}

export class AgentToolImages {
    constructor(private readonly service = NatsService.getInstance()) {}

    async publish(
        scope: AgentToolImageScope,
        callId: string,
        image: AgentToolImage,
        assetIds: readonly string[],
        sourceAccess: AgentToolImageSourceAccess = 'context',
    ): Promise<string> {
        if (
            !this.service
            || !callId
            || !image.bytes.byteLength
            || image.bytes.byteLength > maxImageBytes
            || assetIds.length > maxSources
        )
            throw new Error('AGENT_TOOL_IMAGE_UNAVAILABLE')

        await this.authorize(
            scope,
            assetIds,
            sourceAccess,
        )
        const id = randomBytes(32).toString('hex')
        const name = objectKey(id)
        const bucketName = getTransientMediaBucketName(scope.organizationId)
        const record: AgentToolImageRecord = {
            scope: scopeKey(scope, callId),
            expiresAt: Date.now() + expiresInMs,
            hash: digest(image.bytes),
            byteLength: image.bytes.byteLength,
            assetIds: [...assetIds],
            sourceAccess,
        }
        await ensureTransientMediaStorage(this.service, scope.organizationId)
        scope.signal.throwIfAborted()

        const written = [name]

        try {
            for (let offset = 0; offset < image.bytes.byteLength; offset += CONVERSATION_MCP_IMAGE_CHUNK_BYTES) {
                scope.signal.throwIfAborted()
                const part = partKey(id, offset / CONVERSATION_MCP_IMAGE_CHUNK_BYTES)
                written.push(part)
                await this.service.putObject(
                    bucketName,
                    part,
                    image.bytes.subarray(offset, offset + CONVERSATION_MCP_IMAGE_CHUNK_BYTES),
                )
            }

            await this.authorize(
                scope,
                assetIds,
                sourceAccess,
            )
            await this.service.putObject(
                bucketName,
                name,
                new Uint8Array([1]),
                { description: JSON.stringify(record) },
            )
            await this.authorize(
                scope,
                assetIds,
                sourceAccess,
            )

            return id
        } catch (error) {
            await Promise.allSettled(
                written.map(key => this.service!.deleteObject(bucketName, key)),
            )

            throw error
        }
    }

    async read(
        scope: AgentToolImageScope,
        callId: string,
        id: string,
        maxBytes = maxImageBytes,
    ): Promise<AgentToolImage> {
        const {
            bucketName,
            record,
        } = await this.open(
            scope,
            callId,
            id,
        )

        if (record.byteLength > maxBytes)
            throw new Error('AGENT_TOOL_IMAGE_TOO_LARGE')

        const parts: Uint8Array[] = []

        for (let index = 0; index < Math.ceil(record.byteLength / CONVERSATION_MCP_IMAGE_CHUNK_BYTES); index++)
            parts.push(await this.loadPart(
                scope,
                bucketName,
                id,
                record.byteLength,
                index,
            ))

        const bytes = Buffer.concat(parts, record.byteLength)

        if (
            digest(bytes) !== record.hash
            || record.expiresAt <= Date.now()
        )
            throw new Error('AGENT_TOOL_IMAGE_UNAVAILABLE')

        await this.authorize(
            scope,
            record.assetIds,
            record.sourceAccess,
        )

        return {
            bytes,
            mimeType: 'image/png',
        }
    }

    async manifest(
        scope: AgentToolImageScope,
        callId: string,
        id: string,
    ): Promise<ConversationMcpImageAttachment> {
        const { record } = await this.open(
            scope,
            callId,
            id,
        )

        return {
            attachmentId: id,
            byteLength: record.byteLength,
            sha256: record.hash,
        }
    }

    async chunk(
        scope: AgentToolImageScope,
        callId: string,
        id: string,
        index: number,
    ): Promise<Uint8Array> {
        const {
            bucketName,
            record,
        } = await this.open(
            scope,
            callId,
            id,
        )
        const bytes = await this.loadPart(
            scope,
            bucketName,
            id,
            record.byteLength,
            index,
        )

        if (record.expiresAt <= Date.now())
            throw new Error('AGENT_TOOL_IMAGE_UNAVAILABLE')

        await this.authorize(
            scope,
            record.assetIds,
            record.sourceAccess,
        )

        return bytes
    }

    private async open(
        scope: AgentToolImageScope,
        callId: string,
        id: string,
    ): Promise<{
        bucketName: string
        record: AgentToolImageRecord
    }> {
        if (
            !this.service
            || !callId
            || !attachmentIdPattern.test(id)
        )
            throw new Error('AGENT_TOOL_IMAGE_UNAVAILABLE')

        scope.signal.throwIfAborted()
        await scope.assertCurrent()
        const bucketName = getTransientMediaBucketName(scope.organizationId)
        const name = objectKey(id)
        const info = await this.service.getObjectInfo(bucketName, name)

        if (
            !info?.description
            || info.deleted
            || info.size !== 1
        )
            throw new Error('AGENT_TOOL_IMAGE_UNAVAILABLE')

        const record = JSON.parse(info.description) as AgentToolImageRecord

        if (
            record.scope !== scopeKey(scope, callId)
            || !Number.isSafeInteger(record.expiresAt)
            || record.expiresAt <= Date.now()
            || !Number.isSafeInteger(record.byteLength)
            || record.byteLength < 1
            || record.byteLength > maxImageBytes
            || !attachmentIdPattern.test(record.hash)
            || !Array.isArray(record.assetIds)
            || record.assetIds.length > maxSources
            || !record.assetIds.every(assetId => typeof assetId === 'string')
            || !['context', 'workspace'].includes(record.sourceAccess)
        )
            throw new Error('AGENT_TOOL_IMAGE_UNAVAILABLE')

        await this.authorize(
            scope,
            record.assetIds,
            record.sourceAccess,
        )

        return {
            bucketName,
            record,
        }
    }

    private async loadPart(
        scope: AgentToolImageScope,
        bucketName: string,
        id: string,
        byteLength: number,
        index: number,
    ): Promise<Uint8Array> {
        if (
            !Number.isSafeInteger(index)
            || index < 0
            || index >= Math.ceil(byteLength / CONVERSATION_MCP_IMAGE_CHUNK_BYTES)
        )
            throw new Error('AGENT_TOOL_IMAGE_UNAVAILABLE')

        const maxBytes = Math.min(CONVERSATION_MCP_IMAGE_CHUNK_BYTES, byteLength - index * CONVERSATION_MCP_IMAGE_CHUNK_BYTES)
        const bytes = await this.service!.getObject(
            bucketName,
            partKey(id, index),
            {
                maxBytes,
                signal: scope.signal,
            },
        )

        if (bytes?.byteLength !== maxBytes)
            throw new Error('AGENT_TOOL_IMAGE_UNAVAILABLE')

        return bytes
    }

    async project(
        messages: BaseMessage[],
        scope: AgentToolImageScope,
        supportsImages: boolean,
        isImageTool: (name: string) => boolean,
    ): Promise<{
        messages: BaseMessage[]
        images: AgentToolImage[]
    }> {
        const images: AgentToolImage[] = []
        const firstTool = messages.findLastIndex(message => message.getType() === 'ai') + 1
        const next = messages.slice(0, firstTool)
        let availableBytes = maxImageBytes

        for (const message of messages.slice(firstTool)) {
            const tool = message.getType() === 'tool' ? (message as ToolMessage) : undefined
            let id: string | undefined

            if (
                typeof tool?.content === 'string'
                && typeof tool.name === 'string'
                && isImageTool(tool.name)
                && tool.content.includes('"imageAttachmentId"')
            ) {
                try {
                    id = agentToolImageAttachmentId(
                        JSON.parse(tool.content),
                    )
                } catch {
                    // Ordinary text and unrelated Tool results remain unaltered.
                }
            }

            if (
                !tool
                || !id
            ) {
                next.push(message)

                continue
            }

            let problem = agentToolImageProblem('AGENT_MODEL_IMAGE_UNSUPPORTED')

            if (supportsImages) {
                try {
                    const image = await this.read(
                        scope,
                        tool.tool_call_id,
                        id,
                        availableBytes,
                    )
                    images.push(image)
                    availableBytes -= image.bytes.byteLength
                    next.push(message)

                    continue
                } catch (error) {
                    scope.signal.throwIfAborted()
                    problem = agentToolImageProblem(
                        error instanceof Error
                            && error.message === 'AGENT_TOOL_IMAGE_TOO_LARGE'
                            ? 'AGENT_TOOL_IMAGE_TOO_LARGE'
                            : 'AGENT_TOOL_IMAGE_UNAVAILABLE',
                    )
                }
            }

            next.push(
                new ToolMessage({
                    ...tool.toDict().data,
                    id: tool.id,
                    name: tool.name,
                    tool_call_id: tool.tool_call_id,
                    status: 'error',
                    content: JSON.stringify(problem),
                }),
            )
        }

        return {
            messages: next,
            images,
        }
    }

    private async authorize(
        scope: AgentToolImageScope,
        assetIds: readonly string[],
        sourceAccess: AgentToolImageSourceAccess,
    ): Promise<void> {
        scope.signal.throwIfAborted()
        await scope.assertCurrent()
        await scope.assertReadTargets(assetIds, sourceAccess)
        scope.signal.throwIfAborted()
    }
}
