import { mkdtemp, rm } from 'node:fs/promises'
import { request, type Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
    canvasRenderLimits,
    type CanvasRenderWireInput,
    type CanvasRenderWireOutput,
} from '@lixpi/capability-system/workspace-canvas/render-contract'

import {
    CanvasRenderServer,
    type CanvasRenderDriver,
} from './server.ts'

const pngBase64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X7S8AAAAASUVORK5CYII='

const input: CanvasRenderWireInput = {
    workspaceId: 'workspace',
    models: [],
    canvasRevision: 1,
    width: 1,
    height: 1,
    bounds: {
        x: 2,
        y: 3,
        width: 4,
        height: 4,
    },
    canvasState: {
        viewport: {
            x: 0,
            y: 0,
            zoom: 1,
        },
        nodes: [{
            nodeId: 'audio',
            type: 'audio',
            assetId: 'sound',
            position: {
                x: 0,
                y: 0,
            },
            dimensions: {
                width: 10,
                height: 10,
            },
        }],
        edges: [{
            edgeId: 'connector',
            sourceNodeId: 'a',
            targetNodeId: 'b',
        }],
    },
    assets: [],
    charts: [],
}

const successfulImage = {
    pngBase64,
    complete: true,
    diagnostics: [],
}

describe('private Canvas render server', () => {
    let directory: string
    let socketPath: string
    let server: Server | undefined

    beforeEach(async () => {
        directory = await mkdtemp(join(tmpdir(), 'canvas-render-test-'))
        socketPath = join(directory, 'renderer.sock')
    })

    afterEach(async () => {
        vi.useRealTimers()
        server?.closeAllConnections()

        if (server)
            await new Promise<void>(resolve => server?.close(() => resolve()))

        server = undefined
        await rm(directory, {
            recursive: true,
            force: true,
        })
    })

    const start = async (render: CanvasRenderDriver['render']): Promise<void> => {
        server = new CanvasRenderServer({ render }).http
        await new Promise<void>((resolve, reject) => {
            server?.once('error', reject)
            server?.listen(socketPath, resolve)
        })
    }

    const post = (
        job: CanvasRenderWireInput = input,
        signal?: AbortSignal,
    ): Promise<CanvasRenderWireOutput> =>
        new Promise((resolve, reject) => {
            const body = Buffer.from(JSON.stringify(job))
            const outbound = request({
                socketPath,
                method: 'POST',
                path: '/render',
                signal,
                headers: {
                    'content-type': 'application/json',
                    'content-length': body.length,
                },
            }, response => {
                response.setEncoding('utf8')
                let serialized = ''
                response.on('data', chunk => void (serialized += chunk))
                response.on('end', () => resolve(JSON.parse(serialized)))
                response.on('error', reject)
            })
            outbound.on('error', reject)
            outbound.end(body)
        })

    it('returns PNG bytes, revision, bounds and both diagnostic types', async () => {
        await start(async () => ({
            pngBase64,
            complete: false,
            diagnostics: [{
                code: 'connector-route-failed',
                edgeId: 'connector',
            }, {
                code: 'audio-visual-unavailable',
                nodeId: 'audio',
            }],
        }))

        await expect(post()).resolves.toEqual({
            status: 'rendered',
            mimeType: 'image/png',
            pngBase64,
            width: input.width,
            height: input.height,
            canvasRevision: input.canvasRevision,
            bounds: input.bounds,
            complete: false,
            diagnostics: [{
                code: 'connector-route-failed',
                edgeId: 'connector',
            }, {
                code: 'audio-visual-unavailable',
                nodeId: 'audio',
            }],
        })
    })

    it('rejects an oversized viewport before handing the input to the render driver', async () => {
        const render = vi.fn(async () => successfulImage)
        await start(render)

        await expect(post({
            ...input,
            width: canvasRenderLimits.maxEdge + 1,
        })).resolves.toEqual({
            status: 'error',
            code: 'CANVAS_RENDER_INPUT_UNAVAILABLE',
        })
        expect(render).not.toHaveBeenCalled()
    })

    it('hands chart definitions to the render driver and rejects too many of them', async () => {
        const render = vi.fn<CanvasRenderDriver['render']>(async () => successfulImage)
        await start(render)
        const definition: CanvasRenderWireInput['charts'][number] = {
            id: 'brand-trend',
            revision: 2,
            kind: 'line',
            name: 'Brand trend',
            description: 'Shows changes over time.',
            data: 'A date and one numeric series.',
            sample: {
                kind: 'line',
                title: 'Orders',
                columns: ['Month', 'Orders'],
                rows: [['Jan', 2]],
            },
            instructions: 'Draw a line chart of orders by month.',
            useCases: ['Follow orders.'],
            interpretation: 'Follow the line from left to right.',
            style: { smooth: true },
        }

        await expect(post({
            ...input,
            charts: [definition],
        })).resolves.toMatchObject({ status: 'rendered' })
        expect(render.mock.calls[0]![0].charts).toEqual([definition])

        await expect(post({
            ...input,
            charts: Array(canvasRenderLimits.maxCharts + 1).fill(definition),
        })).resolves.toEqual({
            status: 'error',
            code: 'CANVAS_RENDER_INPUT_UNAVAILABLE',
        })
        expect(render).toHaveBeenCalledOnce()
    })

    it('rejects a PNG with dimensions different from the requested export', async () => {
        await start(async () => successfulImage)

        await expect(post({
            ...input,
            width: 2,
        })).resolves.toEqual({
            status: 'error',
            code: 'CANVAS_RENDER_UNAVAILABLE',
        })
    })

    it('bounds admission and cancels the active job when its API request disconnects', async () => {
        const admitted = Promise.withResolvers<void>()
        const released = Promise.withResolvers<void>()
        await start(async (_input, signal) => {
            admitted.resolve()
            await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }))
            released.resolve()

            return successfulImage
        })

        const caller = new AbortController()
        const first = post(input, caller.signal)
        const disconnected = expect(first).rejects.toMatchObject({ code: 'ABORT_ERR' })
        await admitted.promise

        await expect(post()).resolves.toEqual({
            status: 'error',
            code: 'CANVAS_RENDER_BUSY',
        })
        caller.abort()
        await disconnected
        await released.promise
    })

    it('returns a timeout and aborts work when the render deadline elapses', async () => {
        const admitted = Promise.withResolvers<AbortSignal>()
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
        await start(async (_input, signal) => {
            admitted.resolve(signal)
            await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }))

            return successfulImage
        })

        const result = post()
        const signal = await admitted.promise
        await vi.advanceTimersByTimeAsync(canvasRenderLimits.timeoutMs)

        expect(signal.aborted).toBe(true)
        await expect(result).resolves.toEqual({
            status: 'error',
            code: 'CANVAS_RENDER_TIMEOUT',
        })
    })
})
