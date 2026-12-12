import {
    type CanvasState,
} from '@lixpi/constants'
import { OrthogonalRoutingError } from '@lixpi/canvas-engine/shared'
import {
    WorkspaceMediaLayer,
    type WorkspaceMediaLayerOptions,
} from '../media/workspace-media-layer.ts'

export type WorkspaceRenderSceneOptions = {
    layer: WorkspaceMediaLayerOptions
    state: CanvasState
    bounds: {
        x: number
        y: number
        width: number
        height: number
    }
    width: number
    height: number
    waitForContent: () => Promise<void>
}

// An isolated read-only host supplies the workspace node and media factories.
export class WorkspaceRenderScene {
    private readonly layer: WorkspaceMediaLayer
    private readonly errors: unknown[] = []
    private readonly failedEdgeIds = new Set<string>()
    private destroyed = false

    constructor(private readonly options: WorkspaceRenderSceneOptions) {
        const {
            bounds,
            width,
            height,
        } = options

        if (
            ![bounds.x, bounds.y, bounds.width, bounds.height, width, height].every(Number.isFinite)
            || bounds.width <= 0
            || bounds.height <= 0
            || width <= 0
            || height <= 0
        )
            throw new RangeError('CANVAS_RENDER_INVALID_BOUNDS')

        this.layer = new WorkspaceMediaLayer({
            ...options.layer,
            onError: error => {
                if (
                    error instanceof OrthogonalRoutingError
                    && error.edgeId
                )
                    this.failedEdgeIds.add(error.edgeId)
                else {
                    this.errors.push(error)
                    options.layer.onError(error)
                }
            },
        })
    }

    async render(): Promise<{
        drawing: HTMLCanvasElement
        failedEdgeIds: string[]
    }> {
        if (
            this.destroyed
            || !(await this.layer.canvas.ready)
        )
            throw new Error('CANVAS_RENDER_UNAVAILABLE')

        const {
            bounds,
            width,
            height,
        } = this.options
        const zoom = Math.min(width / bounds.width, height / bounds.height)
        this.layer.canvas.resize({
            width,
            height,
        })
        this.layer.setViewport({
            x: (width - bounds.width * zoom) / 2 - bounds.x * zoom,
            y: (height - bounds.height * zoom) / 2 - bounds.y * zoom,
            zoom,
        })
        this.layer.sync(this.options.state)
        await this.options.waitForContent()
        const fonts = this.options.layer.paneEl.ownerDocument.fonts
        await fonts.ready

        if (Array.from(fonts).some(font => font.status === 'error'))
            throw new Error('CANVAS_RENDER_INPUT_UNAVAILABLE')

        if (
            this.destroyed
            || this.errors.length
        )
            throw new Error('CANVAS_RENDER_INCOMPLETE', { cause: this.errors[0] })

        const drawing = await this.layer.canvas.renderer.exportDrawingLayer()

        if (
            this.destroyed
            || this.errors.length
        )
            throw new Error('CANVAS_RENDER_INCOMPLETE', { cause: this.errors[0] })

        return {
            drawing,
            failedEdgeIds: [...this.failedEdgeIds],
        }
    }

    destroy(): void {
        if (this.destroyed)
            return

        this.destroyed = true
        this.layer.destroy()
    }
}
