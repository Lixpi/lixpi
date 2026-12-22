import {
    validateCompositionConfiguration,
    validateCompositionValue,
    type CompositionInterface,
    type CompositionManifest,
} from '@lixpi/svg-shapes-library/compositions'
import { createButton } from '@lixpi/ui-kit/components/button'
import { createDocumentHtml } from '@lixpi/ui-primitives/dom'
import {
    CompositionFrame,
    type CompositionFrameCapability,
    type CompositionFrameLimits,
    type CompositionFrameScope,
} from './composition-frame.ts'
import { COMPOSITION_FRAME_VERSIONS } from './composition-frame-protocol.ts'

export type CompositionOperationRequest = {
    operation: string
    input: unknown
    requestId: string
    scope: CompositionFrameScope
}

// The host side of every custom interface in one view.
export type CompositionInterfaceHost = {
    scope: Omit<CompositionFrameScope, 'pin'>
    // Returns the text of the pinned entry artifact. The frame checks its digest.
    load: (
        request: {
            manifest: CompositionManifest
            interface: CompositionInterface
        },
        signal: AbortSignal,
    ) => Promise<string>
    // Starts immediately. Otherwise the viewer starts it with a button.
    autoStart?: boolean
    fixture?: boolean
    // Operation IDs this view may call. Declaring one in a manifest grants nothing.
    operations?: readonly string[]
    invoke?: (
        request: CompositionOperationRequest,
        signal: AbortSignal,
    ) => Promise<unknown>
    getState?: (interfaceId: string) => unknown
    onState?: (
        interfaceId: string,
        state: unknown,
    ) => void
    onOutput?: (
        portId: string,
        value: unknown,
    ) => void
    onError?: (message: string) => void
    limits?: Partial<CompositionFrameLimits>
}

export type CompositionInterfaceOptions = {
    document: Document
    manifest: CompositionManifest
    interfaceId: string
    height: number
    label: string
    host?: CompositionInterfaceHost
    configuration: Record<string, unknown>
    inputs: Readonly<Record<string, unknown>>
}

// A manifest declares broad capabilities. The host narrows them to its declared
// output ports and to the operations it permits for this view.
export const compositionInterfaceGrants = (
    manifest: CompositionManifest,
    declared: CompositionInterface,
    host: Pick<CompositionInterfaceHost, 'operations' | 'invoke'>,
): CompositionFrameCapability[] => [
    ...(declared.capabilities.includes('state') ? ['state' as const] : []),
    ...(declared.capabilities.includes('outputs')
        ? manifest.ports.filter(port => port.direction === 'output').map(port => `output:${port.id}` as const)
        : []),
    ...(declared.capabilities.includes('operations')
        && host.invoke
        ? (manifest.operations ?? []).filter(operation => host.operations?.includes(operation.id)).map(
            operation => `operation:${operation.id}` as const,
        )
        : []),
]

export class CompositionInterfaceView {
    readonly element: HTMLElement
    private readonly lifetime = new AbortController()
    private frame: CompositionFrame | null = null
    private configuration: Record<string, unknown>
    private inputs: Readonly<Record<string, unknown>>
    private started = false

    constructor(private readonly options: CompositionInterfaceOptions) {
        const html = createDocumentHtml(options.document)
        this.configuration = options.configuration
        this.inputs = options.inputs
        this.element = html`
            <div
                className="ui-composition-interface"
                role="group"
                aria-label=${options.label}
            ></div>
        ` as HTMLElement
        this.element.style.setProperty('--composition-frame-height', `${options.height}px`)

        if (options.host?.autoStart)
            void this.start()
        else
            this.showPreview()
    }

    private showMessage(message: string): void {
        const html = createDocumentHtml(this.options.document)
        this.element.replaceChildren(
            html`
                <p
                    className="ui-composition-frame-message"
                    role="status"
                >${message}</p>
            ` as HTMLElement,
        )
    }

    private showPreview(message = ''): void {
        const html = createDocumentHtml(this.options.document)
        const button = createButton({
            document: this.options.document,
            label: 'Open interface',
            ariaLabel: `Open ${this.options.label}`,
            disabled: !this.options.host,
            onClick: () => void this.start(),
        })
        this.element.replaceChildren(
            html`
                <div className="ui-composition-interface-preview">
                    <span>${this.options.label}</span>
                    ${message ? html`<span role="status">${message}</span>` : null}
                    ${button.element}
                </div>
            ` as HTMLElement,
        )
    }

    private portInputs(): Record<string, unknown> {
        return Object.fromEntries(
            this.options.manifest.ports.filter(port => port.direction === 'input').map(port => [port.id, this.inputs[port.id] ?? null]),
        )
    }

    private async start(): Promise<void> {
        const {
            manifest,
            interfaceId,
            host,
        } = this.options
        const declared = manifest.interfaces?.find(entry => entry.id === interfaceId)
        const artifact = manifest.artifacts?.find(entry => entry.path === declared?.entry)

        if (
            this.started
            || !host
        )
            return

        if (
            !declared
            || !artifact
            || !COMPOSITION_FRAME_VERSIONS.includes(manifest.requires.sdk ?? 0)
        ) {
            this.showMessage('This interface needs an unsupported SDK version or a missing file.')

            return
        }

        this.started = true
        this.showMessage('Loading the interface.')

        try {
            const source = await host.load(
                {
                    manifest,
                    interface: declared,
                },
                this.lifetime.signal,
            )

            if (this.lifetime.signal.aborted)
                return

            this.frame = new CompositionFrame({
                document: this.options.document,
                title: this.options.label,
                bundle: {
                    source,
                    sha256: artifact.sha256,
                },
                scope: {
                    ...host.scope,
                    pin: manifest.pin,
                },
                grants: compositionInterfaceGrants(
                    manifest,
                    declared,
                    host,
                ),
                inputs: this.portInputs(),
                configuration: this.configuration,
                state: host.getState?.(interfaceId),
                fixture: host.fixture,
                limits: host.limits,
                onState: state => host.onState?.(interfaceId, state),
                onOutput: this.acceptOutput,
                onOperation: this.invoke,
                onError: host.onError,
                onClose: reason => {
                    this.frame = null
                    this.started = false
                    this.showPreview(reason)
                },
            })
            this.element.replaceChildren(this.frame.element)
        } catch {
            if (!this.lifetime.signal.aborted) {
                this.started = false
                this.showPreview('The interface could not be loaded.')
            }
        }
    }

    private acceptOutput = (
        portId: string,
        value: unknown,
    ): void => {
        const {
            manifest,
            host,
        } = this.options
        const port = manifest.ports.find(entry => entry.id === portId && entry.direction === 'output')
        const field = port ? manifest.dataTypes?.[port.dataType] : undefined

        if (
            field
            && validateCompositionValue(field, value).length
        ) {
            host?.onError?.(`Output ${portId} does not match its declared type.`)

            return
        }

        host?.onOutput?.(portId, value)
    }

    private invoke = async (
        request: CompositionOperationRequest,
        signal: AbortSignal,
    ): Promise<unknown> => {
        const operation = this.options.manifest.operations?.find(entry => entry.id === request.operation)

        if (
            !operation
            || !this.options.host?.invoke
            || validateCompositionConfiguration(operation.input, request.input).length
        )
            throw new Error('The operation input does not match its contract')

        const result = await this.options.host.invoke(request, signal)

        if (validateCompositionConfiguration(operation.output, result).length)
            throw new Error('The operation output does not match its contract')

        return result
    }

    update(
        configuration: Record<string, unknown>,
        inputs: Readonly<Record<string, unknown>>,
    ): void {
        const previous = this.portInputs()
        const changed = JSON.stringify(configuration) !== JSON.stringify(this.configuration)
        this.configuration = configuration
        this.inputs = inputs

        if (changed)
            this.frame?.setConfiguration(configuration)

        for (const [portId, value] of Object.entries(
            this.portInputs(),
        ))
            if (JSON.stringify(value) !== JSON.stringify(previous[portId]))
                this.frame?.setInput(portId, value)
    }

    destroy(): void {
        this.lifetime.abort()
        this.frame?.destroy()
        this.frame = null
        this.element.remove()
    }
}
