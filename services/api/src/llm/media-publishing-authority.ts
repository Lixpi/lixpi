import {
    MEDIA_TRANSFER_CHUNK_BYTES,
    MEDIA_TRANSFER_MAX_BYTES,
    type MediaPublisherCallback,
    type MediaStreamContent,
    type MediaStreamAction,
} from '@lixpi/agent-runtime/media/publishing'
import {
    PROVIDER_NAMES,
    type MediaBranchLineagePlan,
    type MediaGenerationRunMeta,
} from '@lixpi/constants'
import {
    type default as NatsService,
} from '@lixpi/nats-service'
import { ImagePublisher } from './graph/image-publisher.ts'
import { StreamPublisher } from './graph/stream-publisher.ts'
import { VideoPublisher } from './graph/video-publisher.ts'
import {
    type GeneratedAssetPublicationCheck,
} from '../services/generated-asset-storage.ts'

type MediaPublishingScope = {
    organizationId: string
    workspaceId: string
    conversationAssetId: string
    placementCanvasId?: string
    assetLeaseId?: string
    assetLeaseHolderId?: string
    proseMirrorInitialDoc?: object
    proseMirrorBaseVersion?: number
    assertRun: (run: MediaGenerationRunMeta) => void
    assertLineage: (plan: MediaBranchLineagePlan) => void
    assertRequest: (generationRequestId: string) => void
    assertAsset: (assetId: string) => void
    assertCurrent: GeneratedAssetPublicationCheck
}

const maxEmitters = 1024
const emitterId = /^[a-f0-9-]{36}$/u
const failed = (): Error => new Error('MEDIA_WORKFLOW_PUBLICATION_DENIED')
type TransferPart = {
    length: number
    received: number
    chunks: Buffer[]
}
type VideoTransfer = Record<'video' | 'poster' | 'frame', TransferPart | null>

export class MediaPublishingAuthority {
    private readonly streams = new Map<string, StreamPublisher>()
    private readonly images = new Map<string, ImagePublisher>()
    private readonly videos = new Map<string, VideoPublisher>()
    private readonly transfers = new Map<string, VideoTransfer>()

    constructor(
        private readonly nats: NatsService,
        private readonly scope: MediaPublishingScope,
    ) {}

    async apply(callback: MediaPublisherCallback): Promise<unknown> {
        switch (callback.operation) {
            case 'media-stream-open':
                return this.openStream(callback)
            case 'media-stream-action':
                return await this.streamAction(
                    this.require(this.streams, callback.streamId),
                    callback.action,
                )
            case 'media-output-open':
                return this.openOutput(callback)
            case 'media-image-partial':
                return await this.require(this.images, callback.outputId).partial(callback.imageBase64, callback.index)
            case 'media-image-complete':
                return await this.require(this.images, callback.outputId).complete(callback.output)
            case 'media-image-cleanup':
                return await this.require(this.images, callback.outputId).clearTransientMedia()
            case 'media-video-notify': {
                const publisher = this.require(this.videos, callback.outputId)

                switch (callback.status) {
                    case 'pending':
                        return await publisher.pending()
                    case 'generating':
                        return publisher.generating()
                    case 'error':
                        return publisher.error(callback.message ?? 'Generation failed')
                    default:
                        throw failed()
                }
            }
            case 'media-video-transfer-open':
                return this.openVideoTransfer(callback)
            case 'media-video-transfer-chunk':
                return this.appendVideoTransfer(callback)
            case 'media-video-complete':
                return await this.completeVideoTransfer(callback)
            default:
                throw failed()
        }
    }

    async cleanup(): Promise<void> {
        this.transfers.clear()
        await Promise.allSettled(
            [...this.images.values()].map(image => image.clearTransientMedia()),
        )
        await Promise.allSettled(
            [...this.streams.values()].map(stream => stream.drainPendingWrites()),
        )
        this.images.clear()
        this.videos.clear()
        this.streams.clear()
    }

    projection(streamId: string): StreamPublisher {
        return this.require(this.streams, streamId)
    }

    private openVideoTransfer(callback: Extract<MediaPublisherCallback, { operation: 'media-video-transfer-open' }>): void {
        this.require(this.videos, callback.outputId)
        const {
            video,
            poster,
            frame = null,
        } = callback.lengths
        const lengths = [video, poster, frame]

        if (
            this.transfers.has(callback.outputId)
            || !Number.isSafeInteger(video)
            || video <= 0
            || lengths.some(length => length !== null && (!Number.isSafeInteger(length) || length < 0))
            || lengths.reduce<number>((total, length) => total + (length ?? 0), 0) > MEDIA_TRANSFER_MAX_BYTES
        )
            throw failed()

        const part = (length: number | null): TransferPart | null =>
            length === null ? null : {
                length,
                received: 0,
                chunks: [],
            }
        this.transfers.set(
            callback.outputId,
            {
                video: part(video),
                poster: part(poster),
                frame: part(frame),
            },
        )
    }

    private appendVideoTransfer(callback: Extract<MediaPublisherCallback, { operation: 'media-video-transfer-chunk' }>): void {
        const transfer = this.transfers.get(callback.outputId)
        const part = transfer
            && ['video', 'poster', 'frame'].includes(callback.part)
            ? transfer[callback.part]
            : undefined

        if (
            !part
            || !Number.isSafeInteger(callback.offset)
            || callback.offset !== part.received
            || typeof callback.data !== 'string'
            || !callback.data.length
            || callback.data.length > Math.ceil(MEDIA_TRANSFER_CHUNK_BYTES / 3) * 4
        )
            throw failed()

        const bytes = Buffer.from(callback.data, 'base64')

        if (
            !bytes.length
            || bytes.length > MEDIA_TRANSFER_CHUNK_BYTES
            || bytes.toString('base64') !== callback.data
            || part.received + bytes.length > part.length
        )
            throw failed()

        part.chunks.push(bytes)
        part.received += bytes.length
    }

    private async completeVideoTransfer(callback: Extract<MediaPublisherCallback, { operation: 'media-video-complete' }>): Promise<unknown> {
        const transfer = this.transfers.get(callback.outputId)

        if (
            !transfer?.video
            || Object.values(transfer).some(part => part && part.received !== part.length)
        )
            throw failed()

        await this.scope.assertCurrent()
        this.transfers.delete(callback.outputId)
        const buffer = (part: TransferPart | null): Buffer | null => (part ? Buffer.concat(part.chunks, part.length) : null)

        return await this.require(this.videos, callback.outputId).complete({
            ...callback.output,
            videoBuffer: buffer(transfer.video)!,
            posterBuffer: buffer(transfer.poster),
            frameBuffer: buffer(transfer.frame),
        })
    }

    private openStream({
        streamId,
        spec,
    }: Extract<MediaPublisherCallback, { operation: 'media-stream-open' }>): void {
        this.assertNewId(streamId)

        if (!PROVIDER_NAMES.includes(spec.provider))
            throw failed()

        if (spec.generationRun)
            this.scope.assertRun(spec.generationRun)

        const mirror = spec.mirrorStreamId ? this.require(this.streams, spec.mirrorStreamId) : undefined
        this.streams.set(
            streamId,
            new StreamPublisher(
                this.nats,
                this.scope.workspaceId,
                this.scope.conversationAssetId,
                spec.provider,
                spec.generationRun,
                {
                    organizationId: this.scope.organizationId,
                    assetLeaseId: this.scope.assetLeaseId,
                    assetLeaseHolderId: this.scope.assetLeaseHolderId,
                    enableProseMirrorStream: spec.enableProseMirrorStream,
                    proseMirrorInitialDoc: this.scope.proseMirrorInitialDoc,
                    proseMirrorBaseVersion: this.scope.proseMirrorBaseVersion,
                    deferProseMirrorEnd: spec.deferProseMirrorEnd,
                    placementCanvasId: this.scope.placementCanvasId,
                    canvasVisibleArea: spec.canvasVisibleArea,
                    assertCurrent: this.scope.assertCurrent,
                    proseMirrorContentMirror: mirror && (content => mirror.publishProseMirrorContent(content)),
                },
            ),
        )
    }

    private openOutput(input: Extract<MediaPublisherCallback, { operation: 'media-output-open' }>): void {
        this.assertNewId(input.outputId)

        if (!PROVIDER_NAMES.includes(input.provider))
            throw failed()

        if (input.generationRun)
            this.scope.assertRun(input.generationRun)

        const stream = input.streamId ? this.require(this.streams, input.streamId) : undefined
        const onContent = stream && ((content: MediaStreamContent) => stream.publishChatContent(content))
        const snapshot = stream && (() => stream.getProseMirrorSnapshot())
        const args = [
            this.nats,
            this.scope.organizationId,
            this.scope.workspaceId,
            this.scope.conversationAssetId,
            input.provider,
            input.generationRun,
            undefined,
            onContent,
            input.canvasVisibleArea,
            snapshot,
        ] as const satisfies ConstructorParameters<typeof VideoPublisher>

        if (input.kind === 'image')
            this.images.set(
                input.outputId,
                new ImagePublisher(
                    ...args,
                    undefined,
                    undefined,
                    this.scope.assertCurrent,
                    this.scope.placementCanvasId,
                ),
            )
        else if (input.kind === 'video')
            this.videos.set(
                input.outputId,
                new VideoPublisher(
                    ...args,
                    this.scope.assertCurrent,
                    this.scope.placementCanvasId,
                ),
            )
        else
            throw failed()
    }

    private assertNewId(id: string): void {
        if (
            !emitterId.test(id)
            || this.streams.has(id)
            || this.images.has(id)
            || this.videos.has(id)
            || this.streams.size + this.images.size + this.videos.size >= maxEmitters
        )
            throw failed()
    }

    private require<T>(
        emitters: Map<string, T>,
        id: string,
    ): T {
        const emitter = emitters.get(id)

        if (!emitter)
            throw failed()

        return emitter
    }

    private async streamAction(
        publisher: StreamPublisher,
        action: MediaStreamAction,
    ): Promise<unknown> {
        switch (action.method) {
            case 'start':
                return publisher.start()
            case 'chunk':
                return publisher.chunk(...action.args)
            case 'end':
                return publisher.end(...action.args)
            case 'error':
                return publisher.error(...action.args)
            case 'publishChatContent':
            case 'publishProseMirrorContent': {
                const [content] = action.args

                if (content.assetId)
                    this.scope.assertAsset(content.assetId)

                if (content.generationRun)
                    this.scope.assertRun(content.generationRun)

                if (content.generationRequestId)
                    this.scope.assertRequest(content.generationRequestId)

                if (
                    content.lineagePlan
                    || content.canvasGeometry
                )
                    throw failed()

                return action.method === 'publishChatContent'
                    ? publisher.publishChatContent(content, action.args[1])
                    : publisher.publishProseMirrorContent(content)
            }
            case 'setGenerationRun':
                if (action.args[0])
                    this.scope.assertRun(action.args[0])

                return publisher.setGenerationRun(...action.args)
            case 'beginMediaGenerationRequestCancellation':
                this.scope.assertRequest(action.args[0])

                return publisher.beginMediaGenerationRequestCancellation(...action.args)
            case 'cancelProseMirrorGenerationRequest':
                this.scope.assertRequest(action.args[0])

                return await publisher.cancelProseMirrorGenerationRequest(...action.args)
            case 'mediaGenerationRequestComplete':
                this.scope.assertRequest(action.args[0])

                return publisher.mediaGenerationRequestComplete(...action.args)
            case 'mediaGenerationSkipped':
                this.scope.assertRequest(action.args[0])

                if (action.args[1])
                    this.scope.assertRun(action.args[1])

                return publisher.mediaGenerationSkipped(...action.args)
            case 'completeKnownMediaGenerationRequests':
                return publisher.completeKnownMediaGenerationRequests()
            case 'finishProseMirrorStream':
                return await publisher.finishProseMirrorStream()
            case 'finishProseMirrorConversation':
                return await publisher.finishProseMirrorConversation()
            case 'drainPendingWrites':
                return await publisher.drainPendingWrites()
            case 'getProseMirrorSnapshot':
                return await publisher.getProseMirrorSnapshot()
            case 'mediaLineagePlanned':
                this.scope.assertLineage(action.args[0])

                if (action.args[1])
                    this.scope.assertRun(action.args[1])

                await this.scope.assertCurrent()

                return publisher.mediaLineagePlanned(...action.args)
            case 'mediaBranchResolved':
                if (action.args[1])
                    this.scope.assertRun(action.args[1])

                return publisher.mediaBranchResolved(...action.args)
            case 'mediaBranchResolutionError':
                return publisher.mediaBranchResolutionError(...action.args)
            case 'contextRelevanceResolved':
                if (action.args[1])
                    this.scope.assertRun(action.args[1])

                return publisher.contextRelevanceResolved(...action.args)
            case 'contextRelevanceError':
                return publisher.contextRelevanceError(...action.args)
            case 'imageGenerationTrace':
                if (action.args[1])
                    this.scope.assertRun(action.args[1])

                return publisher.imageGenerationTrace(...action.args)
            case 'imageGenerationError':
                if (action.args[1])
                    this.scope.assertRun(action.args[1])

                return publisher.imageGenerationError(...action.args)
            case 'videoGenerationTrace':
                if (action.args[1])
                    this.scope.assertRun(action.args[1])

                return publisher.videoGenerationTrace(...action.args)
            case 'capabilityGenerationTrace':
                if (action.args[1])
                    this.scope.assertRun(action.args[1])

                return publisher.capabilityGenerationTrace(...action.args)
            default:
                throw failed()
        }
    }
}
