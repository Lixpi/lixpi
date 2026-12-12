import {
    readdir,
    readFile,
} from 'node:fs/promises'
import {
    extname,
    join,
    relative,
} from 'node:path'
import { fileURLToPath } from 'node:url'
import {
    chromium,
    type Browser,
    type BrowserContext,
} from 'playwright-core'
import { warn } from '@lixpi/debug-tools'
import {
    canvasRenderLimits,
    type CanvasRenderInput,
    type CanvasRenderDiagnostic,
    type CanvasRenderWireInput,
} from '@lixpi/capability-system/workspace-canvas/render-contract'

// The shared Canvas and editor require a secure context for crypto.randomUUID().
const renderOrigin = 'https://canvas-render.invalid'
const contentSecurityPolicy = [
    "default-src 'none'",
    "script-src 'self'",
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' blob: data:",
    "font-src 'self' data:",
    "worker-src 'self'",
    "media-src blob: data:",
    "connect-src 'self' blob: data:",
    "frame-src 'self'",
    "frame-ancestors 'none'",
    "base-uri 'none'",
    "form-action 'none'",
].join('; ')

const mimeTypes: Record<string, string> = {
    '.html': 'text/html; charset=utf-8',
    '.js': 'text/javascript; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.json': 'application/json',
    '.woff': 'font/woff',
    '.woff2': 'font/woff2',
    '.svg': 'image/svg+xml',
    '.png': 'image/png',
    '.webp': 'image/webp',
}

type BrowserCanvasExport = {
    image: Blob
    complete: boolean
    diagnostics: CanvasRenderDiagnostic[]
}

type RenderFile = {
    body: Buffer
    contentType: string
}

export type BrowserRenderTiming = {
    contextSetupMs?: number
    renderExportMs?: number
}

export type BrowserRenderResult = {
    pngBase64: string
    complete: boolean
    diagnostics: CanvasRenderDiagnostic[]
} | {
    code: 'CANVAS_RENDER_UNAVAILABLE' | 'CANVAS_RENDER_INPUT_UNAVAILABLE' | 'CANVAS_RENDER_OUTPUT_TOO_LARGE'
}

export class ChromiumCanvasRenderDriver {
    private browser?: Browser
    private files = new Map<string, RenderFile>()

    async prepare(): Promise<void> {
        const directory = fileURLToPath(
            new URL('../dist/browser/', import.meta.url),
        )
        const entries = await readdir(
            directory,
            {
                withFileTypes: true,
                recursive: true,
            },
        )

        for (const entry of entries) {
            if (!entry.isFile())
                continue

            const path = join(entry.parentPath, entry.name)
            const contentType = mimeTypes[extname(path)]

            if (!contentType)
                continue

            this.files.set(
                `/${  relative(directory, path)}`,
                {
                    body: await readFile(path),
                    contentType,
                },
            )
        }

        if (!this.files.has('/index.html'))
            throw new Error('Canvas renderer browser entry is missing')

        await this.getBrowser()
    }

    private async getBrowser(): Promise<Browser> {
        if (this.browser?.isConnected())
            return this.browser

        this.browser = await chromium.launch({
            headless: true,
            args: ['--use-gl=angle', '--use-angle=swiftshader'],
            timeout: 8_000,
            env: {
                HOME: '/tmp',
                LANG: 'C.UTF-8',
                PATH: process.env.PATH ?? '/usr/bin:/bin',
            },
        })

        return this.browser
    }

    async close(): Promise<void> {
        const browser = this.browser
        this.browser = undefined

        try {
            await browser?.close()
        } catch {
            warn('Canvas renderer browser closed unexpectedly')
        }
    }

    private async closeContext(context: BrowserContext): Promise<void> {
        try {
            await context.close()
        } catch {
            await this.close()
        }
    }

    async render(
        input: CanvasRenderWireInput,
        signal: AbortSignal,
        timing: BrowserRenderTiming,
    ): Promise<BrowserRenderResult> {
        const contextStartedAt = performance.now()
        signal.throwIfAborted()
        const browser = await this.getBrowser()
        signal.throwIfAborted()

        let context: BrowserContext | undefined
        let renderStartedAt: number | undefined
        let closing: Promise<void> | undefined
        const release = () => {
            closing ??= context ? this.closeContext(context) : this.close()

            return closing
        }
        const cancel = () => void release()

        signal.addEventListener(
            'abort',
            cancel,
            { once: true },
        )

        try {
            signal.throwIfAborted()
            context = await browser.newContext({
                viewport: {
                    width: input.width,
                    height: input.height,
                },
                deviceScaleFactor: 1,
                acceptDownloads: false,
                serviceWorkers: 'block',
                timezoneId: 'UTC',
            })
            signal.throwIfAborted()

            await context.route(
                '**/*',
                async route => {
                    const request = route.request()
                    const url = new URL(
                        request.url(),
                    )
                    const file = this.files.get(url.pathname === '/' ? '/index.html' : url.pathname)

                    if (
                        request.method() !== 'GET'
                        || url.origin !== renderOrigin
                        || !file
                    ) {
                        await route.abort()

                        return
                    }

                    await route.fulfill({
                        ...file,
                        headers: {
                            'content-security-policy': contentSecurityPolicy,
                            'x-content-type-options': 'nosniff',
                        },
                    })
                },
            )

            const page = await context.newPage()
            await page.goto(renderOrigin, { waitUntil: 'load' })

            renderStartedAt = performance.now()
            timing.contextSetupMs = Math.round(renderStartedAt - contextStartedAt)

            return await page.evaluate(
                async ({
                    serializedJob,
                    maxOutputBytes,
                }): Promise<BrowserRenderResult> => {
                    const job = JSON.parse(serializedJob) as CanvasRenderWireInput

                    const renderCanvas = (globalThis as typeof globalThis & {
                        renderCanvas?: (input: CanvasRenderInput) => Promise<BrowserCanvasExport>
                    }).renderCanvas

                    if (
                        !globalThis.isSecureContext
                        || !renderCanvas
                    )
                        return { code: 'CANVAS_RENDER_UNAVAILABLE' }

                    try {
                        const {
                            image,
                            complete,
                            diagnostics,
                        } = await renderCanvas({
                            ...job,
                            assets: job.assets.map(
                                ({
                                    asset,
                                    documents,
                                    media,
                                }) => ({
                                    asset,
                                    documents,
                                    media: media && {
                                        name: media.name,
                                        mimeType: media.mimeType,
                                        bytes: Uint8Array.fromBase64(media.base64),
                                    },
                                }),
                            ),
                        })

                        if (
                            !(image instanceof Blob)
                            || image.type !== 'image/png'
                        )
                            return { code: 'CANVAS_RENDER_UNAVAILABLE' }

                        if (image.size > maxOutputBytes)
                            return { code: 'CANVAS_RENDER_OUTPUT_TOO_LARGE' }

                        const pngBase64 = await new Promise<string>((resolve, reject) => {
                            const reader = new FileReader()
                            reader.onerror = () => reject(reader.error)
                            reader.onload = () => resolve(
                                String(reader.result).slice('data:image/png;base64,'.length),
                            )
                            reader.readAsDataURL(image)
                        })

                        return {
                            pngBase64,
                            complete,
                            diagnostics,
                        }
                    } catch (error) {
                        if (
                            error instanceof Error
                            && error.message === 'CANVAS_RENDER_INPUT_UNAVAILABLE'
                        )
                            return { code: 'CANVAS_RENDER_INPUT_UNAVAILABLE' }

                        return { code: 'CANVAS_RENDER_UNAVAILABLE' }
                    }
                },
                {
                    serializedJob: JSON.stringify(input),
                    maxOutputBytes: canvasRenderLimits.maxOutputBytes,
                },
            )
        } finally {
            if (renderStartedAt !== undefined)
                timing.renderExportMs = Math.round(performance.now() - renderStartedAt)

            signal.removeEventListener('abort', cancel)

            if (
                context
                || closing
            )
                await release()
        }
    }
}
