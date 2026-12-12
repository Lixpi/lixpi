import { describe, expect, it, vi } from 'vitest'
import { OrthogonalRoutingError } from '@lixpi/canvas-engine/shared'
import {
    WorkspaceRenderScene,
    type WorkspaceRenderSceneOptions,
} from './workspace-render-scene.ts'

const layers = vi.hoisted(() => [] as any[])
vi.mock('../media/workspace-media-layer.ts', () => ({
    WorkspaceMediaLayer: class {
        canvas = {
            ready: Promise.resolve(true),
            resize: vi.fn(),
            renderer: { exportDrawingLayer: vi.fn(async () => ({ pixels: true })) },
        }
        sync = vi.fn()
        setViewport = vi.fn()
        destroy = vi.fn()
        constructor(readonly options: { onError: (error: unknown) => void }) {
            layers.push(this)
        }
    },
}))

const options = (): WorkspaceRenderSceneOptions => ({
    layer: {
        paneEl: { ownerDocument: { fonts: { ready: Promise.resolve() } } },
        onError: vi.fn(),
    } as unknown as WorkspaceRenderSceneOptions['layer'],
    state: {
        viewport: {
            x: 0,
            y: 0,
            zoom: 1,
        },
        nodes: [],
        edges: [],
    },
    bounds: {
        x: 100,
        y: -50,
        width: 200,
        height: 100,
    },
    width: 400,
    height: 400,
    waitForContent: async () => {},
})

describe('WorkspaceRenderScene', () => {
    it('fits world bounds and retains routing diagnostics', async () => {
        const scene = new WorkspaceRenderScene(options())
        const layer = layers.at(-1)
        layer.options.onError(new OrthogonalRoutingError('edge-1'))

        const result = await scene.render()

        expect(layer.setViewport).toHaveBeenCalledWith({
            x: -200,
            y: 200,
            zoom: 2,
        })
        expect(result.failedEdgeIds).toEqual(['edge-1'])
        expect(result.drawing).toEqual({ pixels: true })
        scene.destroy()
    })

    it('rejects a render when a font failed to load', async () => {
        const input = options()
        const fonts = {
            ready: Promise.resolve(),
            *[Symbol.iterator]() {
                yield { status: 'error' }
            },
        }
        Object.defineProperty(input.layer.paneEl.ownerDocument, 'fonts', { value: fonts })
        const scene = new WorkspaceRenderScene(input)
        await expect(scene.render()).rejects.toThrow('CANVAS_RENDER_INPUT_UNAVAILABLE')
        scene.destroy()
    })

    it('rejects a non-routing render error', async () => {
        const scene = new WorkspaceRenderScene(options())
        layers.at(-1).options.onError(new Error('node failed'))
        await expect(scene.render()).rejects.toThrow('CANVAS_RENDER_INCOMPLETE')
        scene.destroy()
    })
})
