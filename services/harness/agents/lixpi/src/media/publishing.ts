import { randomUUID } from 'node:crypto'
import {
    MAX_UPLOAD_FILE_SIZE,
    type CapabilityGenerationTrace,
    type CanvasGeometryUpdate,
    type ImageGenerationTrace,
    type MediaBranchLineagePlan,
    type MediaBranchVlmResolution,
    type MediaGenerationRunMeta,
    type ProviderName,
    type StreamStatus,
    type VideoGenerationTrace,
    type WorkspaceContextResolution,
} from '@lixpi/constants'
import {
    type AgentGraphCall,
} from '../wire.ts'

export const MEDIA_TRANSFER_CHUNK_BYTES = 1024 * 1024
export const MEDIA_TRANSFER_MAX_BYTES = MAX_UPLOAD_FILE_SIZE

export type MediaStreamContent = {
    text?: string
    status: StreamStatus
    aiProvider: ProviderName
    collapsibleTitle?: string
    imageUrl?: string
    assetId?: string
    partialIndex?: number
    videoUrl?: string
    posterUrl?: string
    frameUrl?: string
    durationSeconds?: number
    aspectRatio?: string | number
    hasAudio?: boolean
    responseId?: string
    revisedPrompt?: string
    imageModelProvider?: string
    imageModelId?: string
    videoModelProvider?: string
    videoModelId?: string
    resolution?: MediaBranchVlmResolution
    workspaceContextResolution?: WorkspaceContextResolution
    imageGenerationTrace?: ImageGenerationTrace
    lineagePlan?: MediaBranchLineagePlan
    canvasGeometry?: CanvasGeometryUpdate
    videoGenerationTrace?: VideoGenerationTrace
    capabilityGenerationTrace?: CapabilityGenerationTrace
    error?: string
    generationRequestId?: string
    generationRun?: MediaGenerationRunMeta
}

export type MediaView = {
    width: number
    height: number
}

export type MediaStreamSpec = {
    provider: ProviderName
    generationRun?: MediaGenerationRunMeta
    enableProseMirrorStream?: boolean
    deferProseMirrorEnd?: boolean
    canvasVisibleArea?: MediaView
    mirrorStreamId?: string
}

type ImageComplete = {
    imageBase64: string
    responseId: string
    revisedPrompt: string
    imageModelId: string
    generationSeed?: number
}

type VideoComplete = {
    videoBuffer: Buffer
    posterBuffer: Buffer | null
    frameBuffer?: Buffer | null
    durationSeconds: number
    aspectRatio: string
    hasAudio: boolean
    responseId: string
    revisedPrompt: string
    videoModelId: string
    generationSeed?: number
    containerFormat?: 'mp4' | 'mov'
}

type VideoCompletePayload = Omit<VideoComplete, 'videoBuffer' | 'posterBuffer' | 'frameBuffer'>
type VideoPart = 'video' | 'poster' | 'frame'
type VideoPartLengths = {
    video: number
    poster: number | null
    frame?: number | null
}

type MediaStreamCommands = {
    start: []
    chunk: [text: string]
    end: [options?: { deferPipelineFinish?: boolean }]
    error: [message: string, code?: string, type?: string]
    publishChatContent: [content: MediaStreamContent, options?: { mirrorProseMirror?: boolean }]
    publishProseMirrorContent: [content: MediaStreamContent]
    setGenerationRun: [run?: MediaGenerationRunMeta]
    beginMediaGenerationRequestCancellation: [generationRequestId: string]
    cancelProseMirrorGenerationRequest: [generationRequestId: string]
    mediaGenerationRequestComplete: [generationRequestId: string, options?: { removeProjectedPendingNodes?: boolean }]
    mediaGenerationSkipped: [generationRequestId: string, run?: MediaGenerationRunMeta]
    completeKnownMediaGenerationRequests: []
    finishProseMirrorStream: []
    finishProseMirrorConversation: []
    drainPendingWrites: []
    getProseMirrorSnapshot: []
    mediaBranchResolved: [resolution: MediaBranchVlmResolution, run?: MediaGenerationRunMeta]
    mediaBranchResolutionError: [message: string]
    mediaLineagePlanned: [plan: MediaBranchLineagePlan, run?: MediaGenerationRunMeta]
    contextRelevanceResolved: [result: WorkspaceContextResolution, run?: MediaGenerationRunMeta]
    contextRelevanceError: [message: string]
    imageGenerationTrace: [trace: ImageGenerationTrace, run?: MediaGenerationRunMeta]
    imageGenerationError: [message: string, run?: MediaGenerationRunMeta]
    videoGenerationTrace: [trace: VideoGenerationTrace, run?: MediaGenerationRunMeta]
    capabilityGenerationTrace: [trace: CapabilityGenerationTrace, run?: MediaGenerationRunMeta]
}

type Commands<T extends { [K in keyof T]: unknown[] }> = {
    [K in keyof T]: {
        method: K
        args: T[K]
    }
}[keyof T]

export type MediaStreamAction = Commands<MediaStreamCommands>

export type MediaPublisherCallback =
    | {
        operation: 'media-stream-open'
        streamId: string
        spec: MediaStreamSpec
    }
    | {
        operation: 'media-stream-action'
        streamId: string
        action: MediaStreamAction
    }
    | {
        operation: 'media-output-open'
        outputId: string
        kind: 'image' | 'video'
        provider: ProviderName
        generationRun?: MediaGenerationRunMeta
        canvasVisibleArea?: MediaView
        streamId?: string
    }
    | {
        operation: 'media-image-partial'
        outputId: string
        imageBase64: string
        index: number
    }
    | {
        operation: 'media-image-complete'
        outputId: string
        output: ImageComplete
    }
    | {
        operation: 'media-video-notify'
        outputId: string
        status: 'pending' | 'generating' | 'error'
        message?: string
    }
    | {
        operation: 'media-video-transfer-open'
        outputId: string
        lengths: VideoPartLengths
    }
    | {
        operation: 'media-video-transfer-chunk'
        outputId: string
        part: VideoPart
        offset: number
        data: string
    }
    | {
        operation: 'media-video-complete'
        outputId: string
        output: VideoCompletePayload
    }
    | {
        operation: 'media-image-cleanup'
        outputId: string
    }

export type MediaProjection = Pick<StreamPublisher,
    | 'mediaBranchResolved'
    | 'mediaBranchResolutionError'
    | 'contextRelevanceResolved'
    | 'contextRelevanceError'
>

// Serialize an emitter's output, including synchronous provider event hooks.
// Awaitable methods surface a failed publication before the workflow can finish.
class Delivery {
    private tail = Promise.resolve()
    private failure?: { error: unknown }

    constructor(private readonly call: AgentGraphCall) {}

    async send<T = void>(callback: MediaPublisherCallback): Promise<T> {
        const previous = this.tail
        const pending = Promise.withResolvers<void>()
        this.tail = pending.promise
        await previous

        try {
            if (this.failure)
                throw this.failure.error

            return await this.call<T>(callback)
        } catch (error) {
            this.failure ??= { error }

            throw error
        } finally {
            pending.resolve()
        }
    }

    enqueue(callback: MediaPublisherCallback): void {
        void this.record(callback)
    }

    private async record(callback: MediaPublisherCallback): Promise<void> {
        try {
            await this.send(callback)
        } catch {}
    }
}

export class StreamPublisher {
    readonly id = randomUUID()
    private readonly delivery: Delivery
    private buffer = ''
    private timer?: ReturnType<typeof setTimeout>

    constructor(
        call: AgentGraphCall,
        spec: MediaStreamSpec,
    ) {
        this.delivery = new Delivery(call)
        this.delivery.enqueue({
            operation: 'media-stream-open',
            streamId: this.id,
            spec,
        })
    }

    readonly chunk = (text: string): void => {
        this.buffer += text
        this.timer ??= setTimeout(this.flush, 40)
    }

    private readonly flush = (): void => {
        clearTimeout(this.timer)
        this.timer = undefined

        if (this.buffer) {
            const text = this.buffer
            this.buffer = ''
            this.delivery.enqueue({
                operation: 'media-stream-action',
                streamId: this.id,
                action: {
                    method: 'chunk',
                    args: [text],
                },
            })
        }
    }

    private emit(action: MediaStreamAction): void {
        this.flush()
        this.delivery.enqueue({
            operation: 'media-stream-action',
            streamId: this.id,
            action,
        })
    }

    private async send<T = void>(action: MediaStreamAction): Promise<T> {
        this.flush()

        return await this.delivery.send<T>({
            operation: 'media-stream-action',
            streamId: this.id,
            action,
        })
    }

    readonly start = (...args: MediaStreamCommands['start']): void =>
        void this.emit({
            method: 'start',
            args,
        })
    readonly end = (...args: MediaStreamCommands['end']): void =>
        void this.emit({
            method: 'end',
            args,
        })
    readonly error = (...args: MediaStreamCommands['error']): void =>
        void this.emit({
            method: 'error',
            args,
        })
    readonly publishChatContent = (...args: MediaStreamCommands['publishChatContent']): void =>
        void this.emit({
            method: 'publishChatContent',
            args,
        })
    readonly publishProseMirrorContent = (...args: MediaStreamCommands['publishProseMirrorContent']): void =>
        void this.emit({
            method: 'publishProseMirrorContent',
            args,
        })
    readonly setGenerationRun = (...args: MediaStreamCommands['setGenerationRun']): void =>
        void this.emit({
            method: 'setGenerationRun',
            args,
        })
    readonly beginMediaGenerationRequestCancellation = (...args: MediaStreamCommands['beginMediaGenerationRequestCancellation']): void =>
        void this.emit({
            method: 'beginMediaGenerationRequestCancellation',
            args,
        })
    readonly mediaGenerationRequestComplete = (...args: MediaStreamCommands['mediaGenerationRequestComplete']): void =>
        void this.emit({
            method: 'mediaGenerationRequestComplete',
            args,
        })
    readonly mediaGenerationSkipped = (...args: MediaStreamCommands['mediaGenerationSkipped']): void =>
        void this.emit({
            method: 'mediaGenerationSkipped',
            args,
        })
    readonly completeKnownMediaGenerationRequests = (...args: MediaStreamCommands['completeKnownMediaGenerationRequests']): void =>
        void this.emit({
            method: 'completeKnownMediaGenerationRequests',
            args,
        })
    readonly mediaBranchResolved = (...args: MediaStreamCommands['mediaBranchResolved']): void =>
        void this.emit({
            method: 'mediaBranchResolved',
            args,
        })
    readonly mediaBranchResolutionError = (...args: MediaStreamCommands['mediaBranchResolutionError']): void =>
        void this.emit({
            method: 'mediaBranchResolutionError',
            args,
        })
    readonly mediaLineagePlanned = (...args: MediaStreamCommands['mediaLineagePlanned']): void =>
        void this.emit({
            method: 'mediaLineagePlanned',
            args,
        })
    readonly contextRelevanceResolved = (...args: MediaStreamCommands['contextRelevanceResolved']): void =>
        void this.emit({
            method: 'contextRelevanceResolved',
            args,
        })
    readonly contextRelevanceError = (...args: MediaStreamCommands['contextRelevanceError']): void =>
        void this.emit({
            method: 'contextRelevanceError',
            args,
        })
    readonly imageGenerationTrace = (...args: MediaStreamCommands['imageGenerationTrace']): void =>
        void this.emit({
            method: 'imageGenerationTrace',
            args,
        })
    readonly imageGenerationError = (...args: MediaStreamCommands['imageGenerationError']): void =>
        void this.emit({
            method: 'imageGenerationError',
            args,
        })
    readonly videoGenerationTrace = (...args: MediaStreamCommands['videoGenerationTrace']): void =>
        void this.emit({
            method: 'videoGenerationTrace',
            args,
        })
    readonly capabilityGenerationTrace = (...args: MediaStreamCommands['capabilityGenerationTrace']): void =>
        void this.emit({
            method: 'capabilityGenerationTrace',
            args,
        })
    readonly cancelProseMirrorGenerationRequest = async (...args: MediaStreamCommands['cancelProseMirrorGenerationRequest']): Promise<void> =>
        await this.send({
            method: 'cancelProseMirrorGenerationRequest',
            args,
        })
    readonly finishProseMirrorStream = async (): Promise<void> =>
        await this.send({
            method: 'finishProseMirrorStream',
            args: [],
        })
    readonly finishProseMirrorConversation = async (): Promise<void> =>
        await this.send({
            method: 'finishProseMirrorConversation',
            args: [],
        })
    readonly drainPendingWrites = async (): Promise<void> =>
        await this.send({
            method: 'drainPendingWrites',
            args: [],
        })
    readonly getProseMirrorSnapshot = async (): Promise<object | null> =>
        await this.send({
            method: 'getProseMirrorSnapshot',
            args: [],
        })
}

type OutputSpec = Pick<Extract<MediaPublisherCallback, { operation: 'media-output-open' }>,
    'provider' | 'generationRun' | 'canvasVisibleArea' | 'streamId'>

export class ImagePublisher {
    private readonly id = randomUUID()
    private readonly delivery: Delivery
    private opened = false

    constructor(
        private readonly call: AgentGraphCall,
        spec: OutputSpec,
        private readonly captureOnly = false,
        private readonly onCapturedPartial?: (
            imageBase64: string,
            index: number,
        ) => Promise<void>,
    ) {
        this.delivery = new Delivery(call)

        if (!captureOnly)
            void this.open(spec)
    }

    private async open(spec: OutputSpec): Promise<void> {
        try {
            await this.delivery.send({
                operation: 'media-output-open',
                outputId: this.id,
                kind: 'image',
                ...spec,
            })
            this.opened = true
        } catch {
            // Subsequent writes receive the open error from Delivery.
        }
    }

    async partial(
        imageBase64: string,
        index: number,
    ): Promise<void> {
        if (this.captureOnly)
            await this.onCapturedPartial?.(imageBase64, index)
        else
            await this.delivery.send({
                operation: 'media-image-partial',
                outputId: this.id,
                imageBase64,
                index,
            })
    }

    async complete(output: ImageComplete): Promise<void> {
        if (!this.captureOnly)
            await this.delivery.send({
                operation: 'media-image-complete',
                outputId: this.id,
                output,
            })
    }

    async clearTransientMedia(): Promise<void> {
        if (this.opened)
            await this.call({
                operation: 'media-image-cleanup',
                outputId: this.id,
            })
    }
}

export class VideoPublisher {
    private readonly id = randomUUID()
    private readonly delivery: Delivery

    constructor(
        call: AgentGraphCall,
        spec: OutputSpec,
    ) {
        this.delivery = new Delivery(call)
        this.delivery.enqueue({
            operation: 'media-output-open',
            outputId: this.id,
            kind: 'video',
            ...spec,
        })
    }

    async pending(): Promise<void> {
        await this.delivery.send({
            operation: 'media-video-notify',
            outputId: this.id,
            status: 'pending',
        })
    }

    generating(): void {
        this.delivery.enqueue({
            operation: 'media-video-notify',
            outputId: this.id,
            status: 'generating',
        })
    }

    async complete({
        videoBuffer,
        posterBuffer,
        frameBuffer,
        ...output
    }: VideoComplete): Promise<void> {
        const lengths = {
            video: videoBuffer.length,
            poster: posterBuffer?.length ?? null,
            frame: frameBuffer?.length ?? null,
        }

        if (
            lengths.video <= 0
            || lengths.video + (lengths.poster ?? 0) + (lengths.frame ?? 0) > MEDIA_TRANSFER_MAX_BYTES
        )
            throw new Error('MEDIA_VIDEO_TRANSFER_SIZE_INVALID')

        await this.delivery.send({
            operation: 'media-video-transfer-open',
            outputId: this.id,
            lengths,
        })
        const parts: ReadonlyArray<readonly [VideoPart, Buffer | null | undefined]> = [
            ['video', videoBuffer],
            ['poster', posterBuffer],
            ['frame', frameBuffer],
        ]

        for (const [part, bytes] of parts) {
            if (!bytes)
                continue

            for (let offset = 0; offset < bytes.length; offset += MEDIA_TRANSFER_CHUNK_BYTES) {
                await this.delivery.send({
                    operation: 'media-video-transfer-chunk',
                    outputId: this.id,
                    part,
                    offset,
                    data: bytes.subarray(offset, offset + MEDIA_TRANSFER_CHUNK_BYTES).toString('base64'),
                })
            }
        }

        await this.delivery.send({
            operation: 'media-video-complete',
            outputId: this.id,
            output,
        })
    }

    error(message: string): void {
        this.delivery.enqueue({
            operation: 'media-video-notify',
            outputId: this.id,
            status: 'error',
            message,
        })
    }
}
