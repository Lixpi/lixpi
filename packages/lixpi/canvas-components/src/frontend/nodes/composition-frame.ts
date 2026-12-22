import { createDocumentHtml } from '@lixpi/ui-primitives/dom'
import { parseCompositionFrameHello } from './composition-frame-protocol.ts'
import {
    CompositionFrameSession,
    compositionFrameLimits,
    type CompositionFrameSessionOptions,
} from './composition-frame-session.ts'

export type {
    CompositionFrameLimits,
    CompositionFrameScope,
    CompositionFrameSessionOptions,
} from './composition-frame-session.ts'
export type { CompositionFrameCapability } from './composition-frame-protocol.ts'

// One self-contained ES module with every library already bundled. The digest
// comes from the manifest's pinned artifact, never from the download.
export type CompositionFrameBundle = {
    source: string
    sha256: string
}

export type CompositionFrameOptions = Omit<CompositionFrameSessionOptions, 'onClose'> & {
    document: Document
    title: string
    bundle: CompositionFrameBundle
    onClose?: (reason: string) => void
}

const escapeAttribute = (value: string): string => value.replaceAll('&', '&amp;').replaceAll('"', '&quot;')

// Nothing loads from the network. Workers can start from blobs the bundle
// creates and inherit the same policy.
const contentPolicy = (nonce: string): string =>
    [
        "default-src 'none'",
        `script-src 'nonce-${nonce}'`,
        "style-src 'unsafe-inline'",
        'img-src data: blob:',
        'media-src data: blob:',
        'font-src data:',
        'worker-src blob:',
        "connect-src 'none'",
        "frame-src 'none'",
        "form-action 'none'",
        "base-uri 'none'",
        "webrtc 'block'",
    ].join('; ')

const page = (
    nonce: string,
    head: string,
    body: string,
): string =>
    `<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${escapeAttribute(
        contentPolicy(nonce),
    )}"><meta http-equiv="x-dns-prefetch-control" content="off"><meta name="referrer" content="no-referrer">${head}</head><body>${body}</body></html>`

// The interface runs in the inner frame. The outer frame holds no script, and
// its frame-src policy stops the interface from navigating itself to a URL that
// carries data out. Each frame has its own opaque origin.
export const compositionFrameDocument = (
    source: string,
    nonce: string,
): string => {
    // Encoding the module as JSON keeps `</script>` inside it from ending the tag.
    const data = JSON.stringify(source).replaceAll('<', '\\u003c')
    const start = [
        'const nonce = document.currentScript.nonce',
        'const script = document.createElement("script")',
        'script.type = "module"',
        'script.nonce = nonce',
        'script.textContent = JSON.parse(document.getElementById("bundle").textContent)',
        'document.body.append(script)',
    ].join(';')
    const guest = page(
        nonce,
        '<style>html,body{margin:0}</style>',
        `<div id="app"></div><script type="application/json" id="bundle">${data}</script><script nonce="${nonce}">{${start}}</script>`,
    )

    return page(
        nonce,
        '<style>html,body,iframe{margin:0;border:0;width:100%;height:100%;display:block}</style>',
        `<iframe sandbox="allow-scripts" referrerpolicy="no-referrer" srcdoc="${escapeAttribute(guest)}"></iframe>`,
    )
}

const digest = async (source: string): Promise<string> => {
    const bytes = await crypto.subtle.digest(
        'SHA-256',
        new TextEncoder().encode(source),
    )

    return Array.from(
        new Uint8Array(bytes),
        byte => byte.toString(16).padStart(2, '0'),
    ).join('')
}

export class CompositionFrame {
    readonly element: HTMLElement
    private readonly frame: HTMLIFrameElement
    private readonly inputs: Record<string, unknown>
    private readonly window: Window
    private readonly handshake: ReturnType<typeof setTimeout>
    private configuration: Record<string, unknown>
    private session: CompositionFrameSession | null = null
    private closed = false

    constructor(private readonly options: CompositionFrameOptions) {
        const html = createDocumentHtml(options.document)
        const view = options.document.defaultView

        if (!view)
            throw new Error('A composition frame needs a document in a window')

        this.window = view
        this.inputs = { ...options.inputs }
        this.configuration = options.configuration ?? {}
        this.frame = html`
            <iframe
                className="ui-composition-frame"
                sandbox="allow-scripts"
                referrerpolicy="no-referrer"
                allow=""
                aria-label=${options.title}
            ></iframe>
        ` as HTMLIFrameElement
        this.element = html`<div className="ui-composition-frame-host">${this.frame}</div>` as HTMLElement
        this.window.addEventListener('message', this.connect)
        this.handshake = setTimeout(
            () => this.close('The interface did not start in time.'),
            options.limits?.handshakeMs ?? compositionFrameLimits.handshakeMs,
        )
        void this.load()
    }

    private async load(): Promise<void> {
        const {
            source,
            sha256,
        } = this.options.bundle

        try {
            if ((await digest(source)) !== sha256) {
                this.close('The interface does not match its published revision.')

                return
            }

            if (!this.closed)
                this.frame.srcdoc = compositionFrameDocument(
                    source,
                    crypto.randomUUID(),
                )
        } catch {
            this.close('The interface could not be verified.')
        }
    }

    private connect = (event: MessageEvent): void => {
        // Window indexing works across origins and reaches the inner frame.
        const guest = this.frame.contentWindow?.[0]

        if (
            !guest
            || event.source !== guest
        )
            return

        const hello = event.origin === 'null' ? parseCompositionFrameHello(event.data) : null

        // One document gets one session. A second hello means it reloaded.
        if (
            !hello
            || this.session
        ) {
            this.close(this.session ? 'The interface restarted.' : 'The interface sent an invalid message.')

            return
        }

        const channel = new MessageChannel()

        try {
            this.session = new CompositionFrameSession(
                channel.port1,
                hello,
                {
                    ...this.options,
                    inputs: this.inputs,
                    configuration: this.configuration,
                    onResize: height => {
                        this.frame.style.height = `${height}px`
                        this.options.onResize?.(height)
                    },
                    onReady: () => {
                        clearTimeout(this.handshake)
                        this.options.onReady?.()
                    },
                    onClose: this.close,
                },
            )
            // An opaque origin cannot be named as a target. The source check
            // above identifies the recipient and the outer policy pins it.
            guest.postMessage(
                this.session.welcome,
                '*',
                [channel.port2],
            )
        } catch (error) {
            channel.port1.close()
            this.close(error instanceof Error ? error.message : 'The interface could not start.')
        }
    }

    setInput(
        portId: string,
        value: unknown,
    ): void {
        if (this.closed)
            return

        if (!Object.hasOwn(this.inputs, portId))
            throw new Error(`Input ${portId} is not available to this interface`)

        this.session?.setInput(portId, value)
        this.inputs[portId] = value
    }

    setConfiguration(configuration: Record<string, unknown>): void {
        if (this.closed)
            return

        this.session?.setConfiguration(configuration)
        this.configuration = configuration
    }

    private release(): void {
        this.closed = true
        clearTimeout(this.handshake)
        this.window.removeEventListener('message', this.connect)
        // Removing the frame ends the guest even when it ignores the channel.
        this.frame.remove()
        this.session?.close('')
    }

    private close = (reason: string): void => {
        if (this.closed)
            return

        this.release()
        const html = createDocumentHtml(this.options.document)
        this.element.replaceChildren(
            html`
                <p
                    className="ui-composition-frame-message"
                    role="status"
                >${reason}</p>
            ` as HTMLElement,
        )
        this.options.onClose?.(reason)
    }

    destroy(): void {
        if (!this.closed)
            this.release()

        this.element.remove()
    }
}
