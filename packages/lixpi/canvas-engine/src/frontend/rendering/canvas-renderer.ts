import {
    Application,
    Rectangle,
} from 'pixi.js'
import {
    type CanvasEngineRect,
    type CanvasEngineSize,
    type CanvasViewport,
    type Dispose,
} from '../../shared/index.ts'
import { FrameScheduler } from '../runtime/frame-scheduler.ts'
import { Lifetime } from '../runtime/lifetime.ts'
import { CanvasMedia } from '../media/canvas-media.ts'
import {
    type ImageDecoderOptions,
} from '../media/image-decoder.ts'
import {
    type EngineMedia,
    type MediaCacheOptions,
    type MediaSourceResolver,
} from '../media/types.ts'
import {
    type CanvasLayer,
    type DrawingResources,
    type TextureInput,
} from './resources.ts'
import { PixiDrawingResources } from './pixi-drawing-resources.ts'
import { CanvasDrawingScope } from './drawing-scope.ts'
import { ScopedDrawingResources } from './scoped-drawing-resources.ts'
import { PixiGpuRetirement } from './pixi-gpu-retirement.ts'
import { keepMsaaStored } from './pixi-stored-msaa.ts'
import { webGpuBisect } from './webgpu-bisect.ts'

// Diagnostic spans are folded away by the web client Vite config when disabled.
const recordTiming = import.meta.env.VITE_CLIENT_PERFORMANCE_DEBUG === 'true'
    ? (name: string, start: number): void => {
        const end = performance.now()

        if (end - start < 8)
            return

        performance.measure(
            name,
            {
                start,
                end,
            },
        )
        performance.clearMeasures(name)
    }
    : undefined

export type CanvasRendererOptions = {
    root: HTMLElement
    onError: (error: unknown) => void
    preference?: 'webgpu' | 'webgl'
    resolution?: number
    mediaResolver?: MediaSourceResolver
    mediaCache?: MediaCacheOptions
    decoder?: ImageDecoderOptions
    beforeRender?: () => void
}

// The bisect's bitmap-upload round hands Pixi plain pixels instead of the
// decoded ImageBitmap, which takes copyExternalImageToTexture out of the path.
const bitmapPixels = (
    bitmap: ImageBitmap,
    mipmaps: boolean,
): TextureInput => {
    const canvas = new OffscreenCanvas(bitmap.width, bitmap.height)
    const context = canvas.getContext('2d')

    if (!context)
        throw new Error('Canvas 2D is unavailable for the WebGPU bisect')

    context.drawImage(
        bitmap,
        0,
        0,
    )
    const pixels = context.getImageData(
        0,
        0,
        bitmap.width,
        bitmap.height,
    ).data
    bitmap.close()

    return {
        kind: 'pixels',
        size: {
            width: canvas.width,
            height: canvas.height,
        },
        rgba: pixels,
        mipmaps,
    }
}

export class CanvasRenderer {
    readonly ready: Promise<boolean>
    readonly resources: DrawingResources
    readonly media: EngineMedia
    readonly layers: Readonly<{
        media: CanvasLayer
        connectors: CanvasLayer
        foreground: CanvasLayer
    }>
    private readonly app = new Application()
    private readonly lifetime = new Lifetime()
    private readonly backend: PixiDrawingResources
    private readonly mediaCache: CanvasMedia
    private readonly frames: FrameScheduler
    private resizeObserver: ResizeObserver | null = null
    private readonly retirements: Dispose[] = []
    private retirement: Promise<void> | null = null
    private applicationDisposal: Promise<void> | null = null
    private gpuRetirement: PixiGpuRetirement | null = null
    private canvas: HTMLCanvasElement | null = null
    private initialized = false
    private destroyed = false
    private size: CanvasEngineSize = {
        width: 1,
        height: 1,
    }
    private renderedSize: CanvasEngineSize | null = null

    constructor(private readonly options: CanvasRendererOptions) {
        this.frames = new FrameScheduler({
            render: () => this.render(),
            onError: options.onError,
        })
        this.backend = new PixiDrawingResources(
            this.app.stage,
            this.retire,
            () => this.schedule(),
        )
        this.resources = new ScopedDrawingResources(this.backend, this.lifetime)
        this.layers = Object.freeze({
            connectors: this.backend.addLayer(),
            media: this.backend.addLayer(),
            foreground: this.backend.addLayer(),
        })
        this.mediaCache = new CanvasMedia({
            resolver: options.mediaResolver ?? {
                resolve: async () => {
                    throw new Error('Canvas media requires a source resolver')
                },
            },
            cache: options.mediaCache,
            decoder: options.decoder,
            createTexture: bitmap => {
                const bisect = webGpuBisect()
                const mipmaps = !bisect?.disables('mipmaps')
                const texture = bisect?.disables('bitmap-upload')
                    ? this.backend.createTexture(
                        bitmapPixels(bitmap, mipmaps),
                    )
                    : this.backend.createOwnedTexture(
                        {
                            kind: 'image',
                            source: bitmap,
                            mipmaps,
                        },
                        () => bitmap.close(),
                    )
                bisect?.imageShown()

                return {
                    texture,
                    release: () => this.backend.release(texture),
                }
            },
        })
        this.media = this.mediaCache.scoped(this.lifetime.signal)

        try {
            this.resizeObserver = new ResizeObserver(() => this.resize())
            this.resizeObserver.observe(options.root)
            this.ready = this.initialize()
        } catch (error) {
            this.destroy()

            throw error
        }
    }

    private async initialize(): Promise<boolean> {
        try {
            await this.app.init({
                preference: this.options.preference ?? 'webgpu',
                backgroundAlpha: 0,
                antialias: !webGpuBisect()?.disables('antialias'),
                autoDensity: true,
                resolution: this.options.resolution ?? Math.min(window.devicePixelRatio || 1, 2),
                autoStart: false,
                sharedTicker: false,
                gcActive: false,
                webgpu: {
                    antialias: !webGpuBisect()?.disables('antialias'),
                    powerPreference: 'high-performance',
                },
                webgl: {
                    antialias: true,
                    powerPreference: 'high-performance',
                },
            })
            this.app.ticker.stop()
            this.initialized = true

            if (import.meta.env.VITE_CLIENT_PERFORMANCE_DEBUG === 'true') {
                const backend = 'gpu' in this.app.renderer ? 'webgpu' : 'webgl'
                const mark = `canvas:renderer:${backend}`
                performance.mark(mark)
                performance.clearMarks(mark)
            }

            if (
                'gpu' in this.app.renderer
                && 'buffer' in this.app.renderer
            ) {
                keepMsaaStored(this.app.renderer)
                this.gpuRetirement = new PixiGpuRetirement(this.app.renderer, this.retire)
                webGpuBisect()?.watch(this.app.renderer.gpu.device)
            }

            if (this.destroyed) {
                await this.disposeApplication()

                return false
            }

            this.canvas = this.app.canvas
            this.canvas.style.pointerEvents = 'none'
            this.options.root.appendChild(this.canvas)
            this.resize()

            return true
        } catch (error) {
            this.initialized = Boolean(this.app.renderer)

            if (!this.destroyed) {
                this.options.onError(error)
                this.destroy()
            } else if (this.initialized)
                await this.disposeApplication()

            return false
        }
    }

    resize(size?: CanvasEngineSize): void {
        if (this.destroyed)
            return

        const bounds = size ?? this.options.root.getBoundingClientRect()
        this.size = {
            width: Math.max(1, bounds.width),
            height: Math.max(1, bounds.height),
        }

        // ResizeObserver can run after the frame callback. Keep the displayed
        // surface at its last painted size until the next render can replace it.
        this.invalidate()
    }

    setViewport(viewport: CanvasViewport): void {
        if (this.destroyed)
            return

        this.backend.setViewport(viewport)
    }

    invalidate(bounds?: CanvasEngineRect): void {
        this.backend.invalidateCaptures(bounds)
        this.schedule(bounds)
    }

    private schedule(bounds?: CanvasEngineRect): void {
        if (
            !this.destroyed
            && this.initialized
        )
            this.frames.invalidate(bounds)
    }

    requestFrame(callback: (elapsedMs: number) => void): Dispose {
        return this.frames.animate(callback)
    }

    createScope(): CanvasDrawingScope {
        if (this.destroyed)
            throw new Error('Canvas renderer is disposed')

        return new CanvasDrawingScope(
            {
                resources: this.backend,
                media: this.media,
                layers: this.layers,
                requestFrame: callback => this.requestFrame(callback),
                invalidate: bounds => this.invalidate(bounds),
            },
            this.lifetime.child(),
        )
    }

    private render(): void {
        if (
            this.destroyed
            || !this.initialized
        )
            return

        const frameStart = import.meta.env.VITE_CLIENT_PERFORMANCE_DEBUG === 'true' ? performance.now() : 0

        try {
            const beforeRenderStart = import.meta.env.VITE_CLIENT_PERFORMANCE_DEBUG === 'true' ? performance.now() : 0
            this.options.beforeRender?.()

            if (import.meta.env.VITE_CLIENT_PERFORMANCE_DEBUG === 'true')
                recordTiming?.('canvas:before-render', beforeRenderStart)

            if (this.destroyed)
                return

            if (
                this.renderedSize?.width !== this.size.width
                || this.renderedSize?.height !== this.size.height
            ) {
                this.app.renderer.resize(this.size.width, this.size.height)
                this.renderedSize = { ...this.size }

                if (import.meta.env.VITE_CLIENT_PERFORMANCE_DEBUG === 'true') {
                    const canvas = this.app.canvas
                    const mark = `canvas:resize:${canvas.width}x${canvas.height}`
                    performance.mark(mark)
                    performance.clearMarks(mark)
                }
            }

            if (!webGpuBisect()?.disables('captures')) {
                const captureStart = import.meta.env.VITE_CLIENT_PERFORMANCE_DEBUG === 'true' ? performance.now() : 0
                this.backend.renderCaptures(this.app.renderer)

                if (import.meta.env.VITE_CLIENT_PERFORMANCE_DEBUG === 'true')
                    recordTiming?.('canvas:captures', captureStart)
            }

            this.backend.prepareProjection({
                x: 0,
                y: 0,
                ...this.size,
            })
            const drawStart = import.meta.env.VITE_CLIENT_PERFORMANCE_DEBUG === 'true' ? performance.now() : 0
            this.app.render()

            if (import.meta.env.VITE_CLIENT_PERFORMANCE_DEBUG === 'true')
                recordTiming?.('canvas:draw', drawStart)
        } finally {
            if (import.meta.env.VITE_CLIENT_PERFORMANCE_DEBUG === 'true')
                recordTiming?.('canvas:frame', frameStart)
        }
    }

    renderNow(): void {
        this.render()
    }

    // Renders the GPU layers at their current viewport without exposing Pixi.
    // DOM content and native playback are composed separately by the caller.
    async exportDrawingLayer(): Promise<HTMLCanvasElement> {
        if (
            !(await this.ready)
            || this.destroyed
        )
            throw new Error('CANVAS_RENDERER_UNAVAILABLE')

        this.render()
        const canvas = this.app.renderer.extract.canvas({
            target: this.app.stage,
            frame: new Rectangle(
                0,
                0,
                this.size.width,
                this.size.height,
            ),
            resolution: this.options.resolution ?? Math.min(window.devicePixelRatio || 1, 2),
            clearColor: '#00000000',
        })

        return canvas as HTMLCanvasElement
    }

    private retire = (dispose: Dispose): void => {
        this.retirements.push(dispose)
        this.retirement ??= this.drainRetirements()
    }

    private async drainRetirements(): Promise<void> {
        // Yield once so the retirement promise is registered before cleanup can finish.
        await Promise.resolve()

        try {
            while (this.retirements.length > 0) {
                const batch = this.retirements.splice(0)

                try {
                    if (
                        this.initialized
                        && 'gpu' in this.app.renderer
                    )
                        await this.app.renderer.gpu.device.queue.onSubmittedWorkDone()
                } catch (error) {
                    this.options.onError(error)
                }

                for (const dispose of batch) {
                    try {
                        dispose()
                    } catch (error) {
                        this.options.onError(error)
                    }
                }
            }
        } finally {
            this.retirement = null
        }
    }

    destroy(): void {
        if (this.destroyed)
            return

        this.destroyed = true
        this.resizeObserver?.disconnect()
        this.frames.destroy()
        this.canvas?.remove()

        try {
            this.lifetime.destroy()
        } catch (error) {
            this.options.onError(error)
        }

        this.mediaCache.destroy()
        this.backend.destroy()

        if (this.initialized)
            void this.disposeApplication()
    }

    private disposeApplication(): Promise<void> {
        this.applicationDisposal ??= this.destroyApplication()

        return this.applicationDisposal
    }

    private async destroyApplication(): Promise<void> {
        try {
            await this.retirement

            if ('gpu' in this.app.renderer) {
                try {
                    await this.app.renderer.gpu.device.queue.onSubmittedWorkDone()
                } catch (error) {
                    this.options.onError(error)
                }
            }

            this.gpuRetirement?.destroy()
            this.gpuRetirement = null
            this.initialized = false
            this.app.destroy(
                true,
                {
                    children: true,
                    texture: false,
                    textureSource: false,
                },
            )
            await this.retirement
        } catch (error) {
            this.options.onError(error)
        }
    }
}
