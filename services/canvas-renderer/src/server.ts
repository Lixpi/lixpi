import {
    createServer,
    type IncomingMessage,
    type ServerResponse,
} from 'node:http'
import { info } from '@lixpi/debug-tools'
import {
    canvasRenderLimits,
    type CanvasRenderWireInput,
    type CanvasRenderWireOutput,
} from '@lixpi/capability-system/workspace-canvas/render-contract'

import { parseCanvasRenderInput } from './render-input.ts'
import {
    type BrowserRenderResult,
    type BrowserRenderTiming,
} from './chromium-driver.ts'

type ErrorCode = Extract<CanvasRenderWireOutput, { status: 'error' }>['code']

export type CanvasRenderDriver = {
    render: (
        input: CanvasRenderWireInput,
        signal: AbortSignal,
        timing: BrowserRenderTiming,
    ) => Promise<BrowserRenderResult>
}

const statusCodes: Record<ErrorCode, number> = {
    CANVAS_RENDER_UNAVAILABLE: 503,
    CANVAS_RENDER_BUSY: 503,
    CANVAS_RENDER_TIMEOUT: 504,
    CANVAS_RENDER_INPUT_UNAVAILABLE: 400,
    CANVAS_RENDER_OUTPUT_TOO_LARGE: 413,
}

const pngSignature = Buffer.from([
    0x89,
    0x50,
    0x4e,
    0x47,
    0x0d,
    0x0a,
    0x1a,
    0x0a,
])

const reply = (
    response: ServerResponse,
    status: number,
    output: CanvasRenderWireOutput,
): void => {
    if (
        response.destroyed
        || response.writableEnded
    )
        return

    const body = Buffer.from(
        JSON.stringify(output),
    )

    if (body.length > canvasRenderLimits.maxResponseBytes)
        return fail(response, 'CANVAS_RENDER_OUTPUT_TOO_LARGE')

    response.writeHead(
        status,
        {
            'content-type': 'application/json',
            'content-length': body.length,
            'cache-control': 'no-store',
            connection: 'close',
        },
    )
    response.end(body)
}

const fail = (
    response: ServerResponse,
    code: ErrorCode,
): void =>
    void reply(
        response,
        statusCodes[code],
        {
            status: 'error',
            code,
        },
    )

export class CanvasRenderServer {
    readonly http = createServer(
        {
            headersTimeout: canvasRenderLimits.timeoutMs,
            requestTimeout: canvasRenderLimits.timeoutMs,
            keepAliveTimeout: 1,
            maxHeaderSize: 4096,
        },
        (request, response) => void this.receive(request, response),
    )

    private active = false

    private readonly driver: CanvasRenderDriver

    constructor(driver: CanvasRenderDriver) {
        this.driver = driver
        this.http.maxConnections = 16
    }

    private async receive(
        request: IncomingMessage,
        response: ServerResponse,
    ): Promise<void> {
        if (
            request.method !== 'POST'
            || request.url !== '/render'
            || request.headers['content-type'] !== 'application/json'
        )
            return fail(response, 'CANVAS_RENDER_INPUT_UNAVAILABLE')

        const declaredLength = request.headers['content-length']

        if (
            typeof declaredLength !== 'string'
            || !/^[1-9][0-9]*$/u.test(declaredLength)
        )
            return fail(response, 'CANVAS_RENDER_INPUT_UNAVAILABLE')

        const length = Number(declaredLength)

        if (length > canvasRenderLimits.maxRequestBytes)
            return reply(
                response,
                413,
                {
                    status: 'error',
                    code: 'CANVAS_RENDER_INPUT_UNAVAILABLE',
                },
            )

        if (this.active)
            return fail(response, 'CANVAS_RENDER_BUSY')

        this.active = true
        const startedAt = performance.now()
        const timing: BrowserRenderTiming = {}
        let width: number | undefined
        let height: number | undefined
        let pngBytes: number | void = undefined
        const controller = new AbortController()
        const close = () => controller.abort()
        response.once('close', close)
        const deadline = setTimeout(
            () => {
                controller.abort()
                fail(response, 'CANVAS_RENDER_TIMEOUT')
            },
            canvasRenderLimits.timeoutMs,
        )

        try {
            const chunks: Buffer[] = []
            let received = 0

            for await (const chunk of request) {
                received += chunk.length

                if (received > length)
                    break

                chunks.push(chunk)
            }

            if (controller.signal.aborted)
                return

            const input = received === length ? parseCanvasRenderInput(
                Buffer.concat(chunks),
            ) : undefined

            if (!input)
                return fail(response, 'CANVAS_RENDER_INPUT_UNAVAILABLE')

            width = input.width
            height = input.height
            const result = await this.driver.render(
                input,
                controller.signal,
                timing,
            )

            if (controller.signal.aborted)
                return

            if ('code' in result)
                return fail(response, result.code)

            pngBytes = this.sendImage(
                response,
                input,
                result,
            )
        } catch {
            if (!controller.signal.aborted)
                fail(response, 'CANVAS_RENDER_UNAVAILABLE')
        } finally {
            clearTimeout(deadline)
            response.removeListener('close', close)
            this.active = false
            info(
                'Canvas render finished',
                {
                    status: response.writableEnded ? response.statusCode : 'disconnected',
                    inputBytes: length,
                    pngBytes,
                    width,
                    height,
                    ...timing,
                    totalMs: Math.round(performance.now() - startedAt),
                },
            )
        }
    }

    private sendImage(
        response: ServerResponse,
        input: CanvasRenderWireInput,
        result: Exclude<BrowserRenderResult, { code: ErrorCode }>,
    ): number | void {
        const edgeIds = new Set(
            input.canvasState.edges.map(edge => edge.edgeId),
        )
        const audioIds = new Set(
            input.canvasState.nodes.filter(node => node.type === 'audio').map(node => node.nodeId),
        )

        if (
            !Array.isArray(result.diagnostics)
            || result.complete !== (result.diagnostics.length === 0)
            || result.diagnostics.length > edgeIds.size + audioIds.size
        )
            return fail(response, 'CANVAS_RENDER_UNAVAILABLE')

        for (const diagnostic of result.diagnostics) {
            const verified = diagnostic?.code === 'connector-route-failed'
                ? edgeIds.has(diagnostic.edgeId)
                : diagnostic?.code === 'audio-visual-unavailable' && audioIds.has(diagnostic.nodeId)

            if (!verified)
                return fail(response, 'CANVAS_RENDER_UNAVAILABLE')
        }

        if (result.pngBase64.length > Math.ceil(canvasRenderLimits.maxOutputBytes / 3) * 4)
            return fail(response, 'CANVAS_RENDER_OUTPUT_TOO_LARGE')

        const image = Buffer.from(result.pngBase64, 'base64')

        if (image.length > canvasRenderLimits.maxOutputBytes)
            return fail(response, 'CANVAS_RENDER_OUTPUT_TOO_LARGE')

        if (
            image.length < 33
            || !image.subarray(0, pngSignature.length).equals(pngSignature)
            || image.toString(
                'ascii',
                12,
                16,
            ) !== 'IHDR'
            || image.readUInt32BE(16) !== input.width
            || image.readUInt32BE(20) !== input.height
            || image.toString('base64') !== result.pngBase64
        )
            return fail(response, 'CANVAS_RENDER_UNAVAILABLE')

        reply(
            response,
            200,
            {
                status: 'rendered',
                mimeType: 'image/png',
                pngBase64: result.pngBase64,
                canvasRevision: input.canvasRevision,
                bounds: input.bounds,
                width: input.width,
                height: input.height,
                complete: result.complete,
                diagnostics: result.diagnostics,
            },
        )

        return response.statusCode === 200 ? image.length : undefined
    }
}
