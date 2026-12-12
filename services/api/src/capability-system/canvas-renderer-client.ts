import {
    request,
    type IncomingMessage,
} from 'node:http'
import {
    canvasRenderLimits,
    type CanvasRenderInput,
    type CanvasRenderOutput,
    type CanvasRenderWireInput,
    type CanvasRenderWireOutput,
} from '@lixpi/capability-system/workspace-canvas/render-contract'

const pngSignature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])
const renderErrors = new Set([
    'CANVAS_RENDER_UNAVAILABLE',
    'CANVAS_RENDER_BUSY',
    'CANVAS_RENDER_TIMEOUT',
    'CANVAS_RENDER_INPUT_UNAVAILABLE',
    'CANVAS_RENDER_OUTPUT_TOO_LARGE',
])

export class CanvasRendererClient {
    constructor(private readonly socketPath = process.env.CANVAS_RENDERER_SOCKET_PATH) {}

    get configured(): boolean {
        return Boolean(this.socketPath)
    }

    async render(
        input: CanvasRenderInput,
        signal: AbortSignal,
    ): Promise<CanvasRenderOutput> {
        if (!this.socketPath)
            return {
                status: 'error',
                code: 'CANVAS_RENDER_UNAVAILABLE',
            }

        signal.throwIfAborted()
        const wire: CanvasRenderWireInput = {
            ...input,
            assets: input.assets.map(
                ({
                    media,
                    ...asset
                }) => ({
                    ...asset,
                    ...(media && { media: {
                        name: media.name,
                        mimeType: media.mimeType,
                        base64: Buffer.from(media.bytes).toString('base64'),
                    } }),
                }),
            ),
        }
        const body = Buffer.from(
            JSON.stringify(wire),
        )

        if (body.byteLength > canvasRenderLimits.maxRequestBytes)
            return {
                status: 'error',
                code: 'CANVAS_RENDER_INPUT_UNAVAILABLE',
            }

        const timeout = AbortSignal.timeout(canvasRenderLimits.timeoutMs)

        try {
            const response = await this.send(
                this.socketPath,
                body,
                AbortSignal.any([signal, timeout]),
            )

            return this.decode(response, input)
        } catch (error) {
            signal.throwIfAborted()

            return {
                status: 'error',
                code: error instanceof Error
                    && error.message === 'CANVAS_RENDER_OUTPUT_TOO_LARGE'
                    ? 'CANVAS_RENDER_OUTPUT_TOO_LARGE'
                    : timeout.aborted
                        ? 'CANVAS_RENDER_TIMEOUT'
                        : 'CANVAS_RENDER_UNAVAILABLE',
            }
        }
    }

    private send(
        socketPath: string,
        body: Buffer,
        signal: AbortSignal,
    ): Promise<CanvasRenderWireOutput> {
        return new Promise((resolve, reject) => {
            const outbound = request(
                {
                    socketPath,
                    path: '/render',
                    method: 'POST',
                    signal,
                    headers: {
                        'content-type': 'application/json',
                        'content-length': body.byteLength,
                    },
                },
                async response => {
                    try {
                        resolve(await this.readResponse(response))
                    } catch (error) {
                        reject(error)
                    }
                },
            )
            outbound.on('error', reject)
            outbound.end(body)
        })
    }

    private async readResponse(response: IncomingMessage): Promise<CanvasRenderWireOutput> {
        const chunks: Buffer[] = []
        let size = 0

        for await (const chunk of response) {
            size += chunk.byteLength

            if (size > canvasRenderLimits.maxResponseBytes)
                throw new Error('CANVAS_RENDER_OUTPUT_TOO_LARGE')

            chunks.push(chunk)
        }

        const result = JSON.parse(
            Buffer.concat(chunks).toString('utf8'),
        ) as CanvasRenderWireOutput

        if (
            response.statusCode !== 200
            && result?.status !== 'error'
        )
            throw new Error('CANVAS_RENDER_UNAVAILABLE')

        return result
    }

    private decode(
        result: CanvasRenderWireOutput,
        input: CanvasRenderInput,
    ): CanvasRenderOutput {
        if (
            result?.status === 'error'
            && renderErrors.has(result.code)
        )
            return {
                status: 'error',
                code: result.code,
            }

        if (
            result?.status !== 'rendered'
            || result.mimeType !== 'image/png'
            || result.canvasRevision !== input.canvasRevision
            || result.bounds?.x !== input.bounds.x
            || result.bounds?.y !== input.bounds.y
            || result.bounds?.width !== input.bounds.width
            || result.bounds?.height !== input.bounds.height
            || result.width !== input.width
            || result.height !== input.height
            || !Array.isArray(result.diagnostics)
            || result.complete !== (result.diagnostics.length === 0)
            || result.diagnostics.length > input.canvasState.edges.length + input.canvasState.nodes.length
            || typeof result.pngBase64 !== 'string'
        )
            throw new Error('CANVAS_RENDER_UNAVAILABLE')

        const edges = new Set(
            input.canvasState.edges.map(edge => edge.edgeId),
        )
        const audio = new Set(
            input.canvasState.nodes.filter(node => node.type === 'audio').map(node => node.nodeId),
        )

        for (const diagnostic of result.diagnostics) {
            const verified = diagnostic?.code === 'connector-route-failed'
                ? edges.has(diagnostic.edgeId)
                : diagnostic?.code === 'audio-visual-unavailable' && audio.has(diagnostic.nodeId)

            if (!verified)
                throw new Error('CANVAS_RENDER_UNAVAILABLE')
        }

        const bytes = Buffer.from(result.pngBase64, 'base64')

        if (bytes.byteLength > canvasRenderLimits.maxOutputBytes)
            return {
                status: 'error',
                code: 'CANVAS_RENDER_OUTPUT_TOO_LARGE',
            }

        if (
            bytes.byteLength < 33
            || !bytes.subarray(0, 8).equals(pngSignature)
            || bytes.toString(
                'ascii',
                12,
                16,
            ) !== 'IHDR'
            || bytes.readUInt32BE(16) !== result.width
            || bytes.readUInt32BE(20) !== result.height
            || bytes.toString('base64') !== result.pngBase64
        )
            throw new Error('CANVAS_RENDER_UNAVAILABLE')

        return {
            status: 'rendered',
            bytes,
            mimeType: result.mimeType,
            canvasRevision: result.canvasRevision,
            bounds: result.bounds,
            width: result.width,
            height: result.height,
            complete: result.complete,
            diagnostics: result.diagnostics,
        }
    }
}
