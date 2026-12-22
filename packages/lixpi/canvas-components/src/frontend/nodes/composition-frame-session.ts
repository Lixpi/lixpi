import {
    COMPOSITION_FRAME_PROTOCOL,
    COMPOSITION_FRAME_VERSIONS,
    isBoundedJson,
    parseCompositionGuestMessage,
    type CompositionFrameCapability,
    type CompositionFrameHello,
    type CompositionFrameWelcome,
    type CompositionGuestMessage,
} from './composition-frame-protocol.ts'

// Binds one channel to one view. The operation handler passes this scope to the
// server, which authorizes the call again. The guest never receives it.
export type CompositionFrameScope = {
    principalId: string
    viewId: string
    pin: {
        entryId: string
        revision: number
    }
    deploymentId?: string
    // Epoch milliseconds. The session closes at this time.
    expiresAt?: number
}

export type CompositionFrameLimits = {
    messageSize: number
    messagesPerSecond: number
    pendingOperations: number
    maxHeight: number
    handshakeMs: number
    heartbeatMs: number
    operationMs: number
}

export const compositionFrameLimits: CompositionFrameLimits = {
    messageSize: 256 * 1024,
    messagesPerSecond: 120,
    pendingOperations: 8,
    maxHeight: 4096,
    handshakeMs: 10_000,
    heartbeatMs: 5000,
    operationMs: 60_000,
}

export type CompositionFrameSessionOptions = {
    scope: CompositionFrameScope
    // What the host allows. A guest request never adds to this list.
    grants: readonly CompositionFrameCapability[]
    inputs: Readonly<Record<string, unknown>>
    configuration?: Record<string, unknown>
    state?: unknown
    fixture?: boolean
    limits?: Partial<CompositionFrameLimits>
    onReady?: () => void
    onState?: (state: unknown) => void
    onResize?: (height: number) => void
    onOutput?: (
        portId: string,
        value: unknown,
    ) => void
    onOperation?: (
        request: {
            operation: string
            input: unknown
            requestId: string
            scope: CompositionFrameScope
        },
        signal: AbortSignal,
    ) => Promise<unknown>
    onError?: (message: string) => void
    onClose: (reason: string) => void
}

export type CompositionFramePort = Pick<MessagePort, 'postMessage' | 'close' | 'onmessage' | 'onmessageerror'>

type HostPayload =
    | {
        type: 'input'
        portId: string
        value: unknown
    }
    | {
        type: 'configuration'
        value: Record<string, unknown>
    }
    | {
        type: 'result'
        requestId: string
        ok: true
        value: unknown
    }
    | {
        type: 'result'
        requestId: string
        ok: false
        error: string
    }
    | { type: 'ping' }
    | { type: 'dispose' }

export class CompositionFrameSession {
    readonly welcome: CompositionFrameWelcome
    private readonly limits: CompositionFrameLimits
    private readonly capabilities: ReadonlySet<string>
    private readonly operations = new Map<string, AbortController>()
    private readonly usedRequests = new Set<string>()
    private readonly heartbeat: ReturnType<typeof setInterval>
    private readonly expiry?: ReturnType<typeof setTimeout>
    private sent = 0
    private received = 0
    private windowStart = Date.now()
    private windowCount = 0
    private unansweredPings = 0
    private ready = false
    private closed = false

    constructor(
        private readonly port: CompositionFramePort,
        hello: CompositionFrameHello,
        private readonly options: CompositionFrameSessionOptions,
    ) {
        this.limits = {
            ...compositionFrameLimits,
            ...options.limits,
        }
        const version = Math.max(...hello.versions.filter(candidate => COMPOSITION_FRAME_VERSIONS.includes(candidate)))

        if (!Number.isFinite(version))
            throw new Error('This interface needs an unsupported SDK version.')

        if (
            options.scope.expiresAt !== undefined
            && options.scope.expiresAt <= Date.now()
        )
            throw new Error('The session for this interface has expired.')

        if (!isBoundedJson(
            {
                inputs: options.inputs,
                configuration: options.configuration ?? {},
                state: options.state ?? null,
            },
            this.limits.messageSize,
        ))
            throw new Error('The inputs for this interface are too large or are not plain data.')

        this.capabilities = new Set(
            options.grants.filter(grant => hello.capabilities.includes(grant)),
        )
        this.welcome = {
            protocol: COMPOSITION_FRAME_PROTOCOL,
            type: 'welcome',
            version,
            session: crypto.randomUUID(),
            capabilities: [...this.capabilities],
            inputs: { ...options.inputs },
            configuration: options.configuration ?? {},
            state: options.state ?? null,
            fixture: options.fixture ?? false,
        }
        port.onmessage = event => this.receive(event.data)
        port.onmessageerror = () => this.close('The interface sent an unreadable message.')
        this.heartbeat = setInterval(this.checkHeartbeat, this.limits.heartbeatMs)

        if (options.scope.expiresAt !== undefined)
            this.expiry = setTimeout(
                () => this.close('The session for this interface has expired.'),
                // Longer timers overflow and would fire immediately.
                Math.min(options.scope.expiresAt - Date.now(), 2 ** 31 - 1),
            )
    }

    setInput(
        portId: string,
        value: unknown,
    ): void {
        if (this.closed)
            return

        if (
            !Object.hasOwn(this.options.inputs, portId)
            || !isBoundedJson(value, this.limits.messageSize)
        )
            throw new Error(`Input ${portId} is not available to this interface`)

        this.send({
            type: 'input',
            portId,
            value,
        })
    }

    setConfiguration(value: Record<string, unknown>): void {
        if (this.closed)
            return

        if (!isBoundedJson(value, this.limits.messageSize))
            throw new Error('The configuration is too large for this interface')

        this.send({
            type: 'configuration',
            value,
        })
    }

    private send(payload: HostPayload): void {
        if (!this.closed)
            this.port.postMessage({
                ...payload,
                session: this.welcome.session,
                sequence: ++this.sent,
            })
    }

    private checkHeartbeat = (): void => {
        // Two missed intervals tolerate one timer that fires early after sleep.
        if (this.unansweredPings >= 2) {
            this.close('The interface stopped responding.')

            return
        }

        this.unansweredPings += 1
        this.send({ type: 'ping' })
    }

    private withinRate(): boolean {
        const now = Date.now()

        if (now - this.windowStart >= 1000) {
            this.windowStart = now
            this.windowCount = 0
        }

        this.windowCount += 1

        return this.windowCount <= this.limits.messagesPerSecond
    }

    private receive(data: unknown): void {
        if (this.closed)
            return

        if (!this.withinRate()) {
            this.close('The interface sent too many messages.')

            return
        }

        const message = parseCompositionGuestMessage(data, this.limits.messageSize)

        if (!message) {
            this.close('The interface sent an invalid message.')

            return
        }

        // Ports deliver in order, so any gap or repeat is a replay or a forgery.
        if (
            message.session !== this.welcome.session
            || message.sequence !== this.received + 1
        ) {
            this.close('The interface sent a message out of sequence.')

            return
        }

        this.received = message.sequence
        this.handle(message)
    }

    private handle(message: CompositionGuestMessage): void {
        switch (message.type) {
            case 'ready':
                if (this.ready) {
                    this.close('The interface started twice.')

                    return
                }

                this.ready = true
                this.options.onReady?.()

                break
            case 'pong':
                this.unansweredPings = 0

                break
            case 'resize':
                this.options.onResize?.(
                    Math.min(
                        Math.ceil(message.height),
                        this.limits.maxHeight,
                    ),
                )

                break
            case 'state':
                if (this.requireCapability('state'))
                    this.options.onState?.(message.value)

                break
            case 'output':
                if (this.requireCapability(`output:${message.portId}`))
                    this.options.onOutput?.(message.portId, message.value)

                break
            case 'operation':
                void this.runOperation(message)

                break
            case 'error':
                this.options.onError?.(
                    message.message.slice(0, 1000),
                )
        }
    }

    private requireCapability(capability: string): boolean {
        if (this.capabilities.has(capability))
            return true

        this.close('The interface tried an action it was not granted.')

        return false
    }

    private async runOperation(message: Extract<CompositionGuestMessage, { type: 'operation' }>): Promise<void> {
        const {
            requestId,
            operation,
            input,
        } = message

        if (this.usedRequests.has(requestId)) {
            this.close('The interface repeated a request ID.')

            return
        }

        this.usedRequests.add(requestId)

        const fail = (error: string): void =>
            void this.send({
                type: 'result',
                requestId,
                ok: false,
                error,
            })
        const { onOperation } = this.options

        if (
            !onOperation
            || !this.capabilities.has(`operation:${operation}`)
        ) {
            fail('This operation is not permitted.')

            return
        }

        if (this.operations.size >= this.limits.pendingOperations) {
            fail('Too many operations are already running.')

            return
        }

        const controller = new AbortController()
        const timeout = setTimeout(() => controller.abort(), this.limits.operationMs)
        this.operations.set(requestId, controller)

        try {
            const aborted = new Promise<never>(
                (_, reject) =>
                    controller.signal.addEventListener(
                        'abort',
                        () => reject(
                            new Error('aborted'),
                        ),
                        { once: true },
                    ),
            )
            const value = await Promise.race([
                onOperation(
                    {
                        operation,
                        input,
                        requestId,
                        scope: this.options.scope,
                    },
                    controller.signal,
                ),
                aborted,
            ])
            const result = value ?? null

            if (isBoundedJson(result, this.limits.messageSize))
                this.send({
                    type: 'result',
                    requestId,
                    ok: true,
                    value: result,
                })
            else
                fail('The operation returned data this interface cannot receive.')
        } catch {
            // Host errors can name private resources. The guest learns only
            // that the call did not complete.
            fail(controller.signal.aborted ? 'The operation did not finish in time. Its outcome is unknown.' : 'The operation failed.')
        } finally {
            clearTimeout(timeout)
            this.operations.delete(requestId)
        }
    }

    close(reason: string): void {
        if (this.closed)
            return

        this.send({ type: 'dispose' })
        this.closed = true
        clearInterval(this.heartbeat)
        clearTimeout(this.expiry)

        for (const controller of this.operations.values())
            controller.abort()

        this.operations.clear()
        this.port.onmessage = null
        this.port.onmessageerror = null
        this.port.close()
        this.options.onClose(reason)
    }
}
