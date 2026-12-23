import { once } from 'node:events'
import {
    mkdtemp,
    rm,
} from 'node:fs/promises'
import {
    createServer,
    type RequestListener,
} from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
    canvasRenderLimits,
    type CanvasRenderInput,
} from '@lixpi/capability-system/workspace-canvas/render-contract'
import {
    describe,
    expect,
    it,
} from 'vitest'
import { CanvasRendererClient } from './canvas-renderer-client.ts'

const input: CanvasRenderInput = {
    workspaceId: 'workspace',
    canvasRevision: 17,
    canvasState: {
        nodes: [],
        edges: [],
        viewport: {
            x: 0,
            y: 0,
            zoom: 1,
        },
    },
    bounds: {
        x: 0,
        y: 0,
        width: 1,
        height: 1,
    },
    width: 1,
    height: 1,
    models: [],
    assets: [],
    charts: [],
}

const withRenderer = async (listener: RequestListener, exercise: (client: CanvasRendererClient) => Promise<unknown>) => {
    const directory = await mkdtemp(join(tmpdir(), 'canvas-render-'))
    const socketPath = join(directory, 'render.sock')
    const server = createServer(listener)

    try {
        server.listen(socketPath)
        await once(server, 'listening')
        await exercise(new CanvasRendererClient(socketPath))
    } finally {
        server.closeAllConnections()
        server.close()
        await rm(directory, {
            recursive: true,
            force: true,
        })
    }
}

describe('private canvas renderer socket', () => {
    it('accepts the image only when it matches the requested revision and bounds', async () => {
        const pngBase64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl2nGQAAAAASUVORK5CYII='
        const response = {
            status: 'rendered',
            mimeType: 'image/png',
            pngBase64,
            canvasRevision: input.canvasRevision,
            bounds: input.bounds,
            width: 1,
            height: 1,
            complete: true,
            diagnostics: [],
        }

        await withRenderer((request, reply) => {
            expect(request.method).toBe('POST')
            expect(request.url).toBe('/render')
            request.resume()
            reply.end(JSON.stringify(response))
        }, async client => {
            const signal = new AbortController().signal
            expect(await client.render(input, signal)).toMatchObject({
                status: 'rendered',
                bytes: Buffer.from(pngBase64, 'base64'),
                canvasRevision: 17,
            })
            expect(await client.render({
                ...input,
                canvasRevision: 18,
            }, signal)).toEqual({
                status: 'error',
                code: 'CANVAS_RENDER_UNAVAILABLE',
            })
        })
    })

    it('reports an oversized socket response without parsing its body', async () => {
        await withRenderer((request, response) => {
            request.resume()
            response.end(Buffer.alloc(canvasRenderLimits.maxResponseBytes + 1, 65))
        }, async client => {
            expect(await client.render(input, new AbortController().signal)).toEqual({
                status: 'error',
                code: 'CANVAS_RENDER_OUTPUT_TOO_LARGE',
            })
        })
    })
})
