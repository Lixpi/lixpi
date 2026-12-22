import {
    COMPOSITION_FRAME_PROTOCOL,
    COMPOSITION_FRAME_VERSIONS,
    isRecord,
    type CompositionFrameCapability,
    type CompositionFrameWelcome,
    type CompositionHostMessage,
} from './composition-frame-protocol.ts'

// Authors bundle this module into their interface. It imports nothing from the
// canvas or the host application.
type GuestPayload = {
    type: 'ready' | 'pong' | 'state' | 'resize' | 'output' | 'operation' | 'error'
    [field: string]: unknown
}

type PendingOperation = {
    resolve: (value: unknown) => void
    reject: (error: Error) => void
}

export class CompositionGuest {
    readonly fixture: boolean
    readonly version: number
    private readonly granted: ReadonlySet<string>
    private readonly values: Record<string, unknown>
    private readonly inputListeners = new Set<(
        portId: string,
        value: unknown,
    ) => void>()
    private readonly configurationListeners = new Set<(configuration: Record<string, unknown>) => void>()
    private readonly disposers = new Set<() => void>()
    private readonly pending = new Map<string, PendingOperation>()
    private currentConfiguration: Record<string, unknown>
    private currentState: unknown
    private sent = 0
    private received = 0
    private disposed = false

    constructor(
        private readonly port: MessagePort,
        private readonly welcome: CompositionFrameWelcome,
    ) {
        this.fixture = welcome.fixture
        this.version = welcome.version
        this.granted = new Set(welcome.capabilities)
        this.values = { ...welcome.inputs }
        this.currentConfiguration = welcome.configuration
        this.currentState = welcome.state
        port.onmessage = event => this.receive(event.data as CompositionHostMessage)
        this.send({ type: 'ready' })
    }

    get inputs(): Readonly<Record<string, unknown>> {
        return this.values
    }

    get configuration(): Readonly<Record<string, unknown>> {
        return this.currentConfiguration
    }

    get state(): unknown {
        return this.currentState
    }

    onConfiguration(listener: (configuration: Record<string, unknown>) => void): () => void {
        this.configurationListeners.add(listener)

        return () => void this.configurationListeners.delete(listener)
    }

    can(capability: CompositionFrameCapability): boolean {
        return this.granted.has(capability)
    }

    onInput(listener: (
        portId: string,
        value: unknown,
    ) => void): () => void {
        this.inputListeners.add(listener)

        return () => void this.inputListeners.delete(listener)
    }

    onDispose(listener: () => void): () => void {
        this.disposers.add(listener)

        return () => void this.disposers.delete(listener)
    }

    setState(value: unknown): void {
        this.assertGranted('state')
        this.currentState = value
        this.send({
            type: 'state',
            value,
        })
    }

    emit(
        portId: string,
        value: unknown,
    ): void {
        this.assertGranted(`output:${portId}`)
        this.send({
            type: 'output',
            portId,
            value,
        })
    }

    resize(height: number): void {
        this.send({
            type: 'resize',
            height,
        })
    }

    // Reports the natural height of an element whenever it changes.
    autoResize(element: Element): () => void {
        const observer = new ResizeObserver(() => this.resize(element.getBoundingClientRect().height))
        observer.observe(element)
        const stop = (): void => {
            observer.disconnect()
            this.disposers.delete(stop)
        }
        this.disposers.add(stop)

        return stop
    }

    reportError(error: unknown): void {
        this.send({
            type: 'error',
            message: error instanceof Error ? error.message : String(error),
        })
    }

    async invoke(
        operation: string,
        input: unknown = null,
    ): Promise<unknown> {
        this.assertGranted(`operation:${operation}`)

        if (this.disposed)
            throw new Error('The session has ended')

        const requestId = crypto.getRandomValues(
            new Uint32Array(4),
        ).join('-')
        const result = new Promise<unknown>(
            (resolve, reject) =>
                void this.pending.set(
                    requestId,
                    {
                        resolve,
                        reject,
                    },
                ),
        )
        this.send({
            type: 'operation',
            requestId,
            operation,
            input,
        })

        return result
    }

    private assertGranted(capability: CompositionFrameCapability): void {
        if (!this.can(capability))
            throw new Error(`The host did not grant ${capability}`)
    }

    private send(payload: GuestPayload): void {
        if (!this.disposed)
            this.port.postMessage({
                ...payload,
                session: this.welcome.session,
                sequence: ++this.sent,
            })
    }

    private receive(message: CompositionHostMessage): void {
        if (
            this.disposed
            || message.session !== this.welcome.session
            || message.sequence !== this.received + 1
        )
            return

        this.received = message.sequence

        switch (message.type) {
            case 'ping':
                this.send({ type: 'pong' })

                break
            case 'input':
                this.values[message.portId] = message.value

                for (const listener of this.inputListeners)
                    listener(message.portId, message.value)

                break
            case 'configuration':
                this.currentConfiguration = message.value

                for (const listener of this.configurationListeners)
                    listener(message.value)

                break
            case 'result': {
                const operation = this.pending.get(message.requestId)
                this.pending.delete(message.requestId)

                if (message.ok)
                    operation?.resolve(message.value)
                else
                    operation?.reject(
                        new Error(message.error),
                    )

                break
            }
            case 'dispose':
                this.dispose()
        }
    }

    private dispose(): void {
        this.disposed = true
        this.port.close()

        for (const operation of this.pending.values())
            operation.reject(
                new Error('The session has ended'),
            )

        this.pending.clear()

        for (const listener of [...this.disposers])
            listener()
    }
}

export type CompositionConnectionOptions = {
    capabilities?: readonly CompositionFrameCapability[]
}

// Asks the host for a session. The host decides which requested capabilities
// it grants, so check `can()` before offering an action.
export const connectComposition = (options: CompositionConnectionOptions = {}): Promise<CompositionGuest> =>
    new Promise(resolve => {
        // The interface sits two frames below the page that hosts it.
        const host = window.parent.parent
        const accept = (event: MessageEvent): void => {
            const data: unknown = event.data
            const [port] = event.ports

            if (
                event.source !== host
                || !port
                || !isRecord(data)
                || data.protocol !== COMPOSITION_FRAME_PROTOCOL
                || data.type !== 'welcome'
            )
                return

            window.removeEventListener('message', accept)
            resolve(
                new CompositionGuest(port, data as CompositionFrameWelcome),
            )
        }
        window.addEventListener('message', accept)
        host.postMessage(
            {
                protocol: COMPOSITION_FRAME_PROTOCOL,
                type: 'hello',
                versions: [...COMPOSITION_FRAME_VERSIONS],
                capabilities: [...(options.capabilities ?? [])],
            },
            '*',
        )
    })
