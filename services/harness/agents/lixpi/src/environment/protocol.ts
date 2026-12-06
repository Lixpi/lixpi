import {
    isBaseMessage,
    type BaseMessage,
} from '@langchain/core/messages'
import {
    type Socket,
} from 'node:net'
import {
    decodeAgentGraphFrame,
    encodeAgentGraphFrame,
    graphSettlementTimeoutMs,
    isAgentEnvironment,
    maxGraphFrameBytes,
    sequence,
    validAgentGraphFailureCode,
    type AgentGraphCallback,
    type AgentGraphManifest,
    type AgentInputManifest,
    type AgentInputOutcome,
} from '../wire.ts'

// The Lixpi agent environment runs graph and input invocations without NATS or
// provider credentials. The trusted runner reaches it through one Unix socket
// connection per invocation. Each frame is a 4-byte big-endian length followed
// by a payload that the graph isolate codec encodes, so the size limit and the
// accepted message constructors are the same as between a runner and its
// isolate threads.

export const AGENT_ENVIRONMENT_PROTOCOL_VERSION = 1

export const agentEnvironmentLimits = {
    frameBytes: maxGraphFrameBytes,
    // Matches the callbacks one graph isolate may have outstanding.
    pendingCallbacks: 512,
    maxCapacity: 32,
    // A connection that names no invocation in this time is closed.
    startTimeoutMs: 5_000,
    statusTimeoutMs: 2_000,
    writeTimeoutMs: 5_000,
    // How long a cancelled invocation may take to confirm its isolate exited.
    cancelGraceMs: graphSettlementTimeoutMs,
    // How long a stopping environment lets running invocations finish.
    drainMs: 8_000,
} as const

export type AgentEnvironmentInvocation = 'graph' | 'input'

export type AgentEnvironmentStatus = {
    protocolVersion: number
    capacity: number
    active: number
    draining: boolean
}

export type AgentEnvironmentClientFrame =
    | { kind: 'status' }
    | {
        kind: 'start'
        invocation: 'graph'
        manifest: AgentGraphManifest
    }
    | {
        kind: 'start'
        invocation: 'input'
        manifest: AgentInputManifest
    }
    | {
        kind: 'ok'
        id: number
        value: unknown
    }
    | {
        kind: 'failed'
        id: number
    }
    | { kind: 'cancel' }

export type AgentEnvironmentServerFrame =
    | (AgentEnvironmentStatus & { kind: 'ready' })
    | {
        kind: 'callback'
        id: number
        callback: AgentGraphCallback
    }
    | {
        kind: 'complete'
        messages: BaseMessage[]
    }
    | {
        kind: 'complete'
        input: AgentInputOutcome
    }
    | {
        kind: 'failed'
        callback?: number
        code?: string
    }

const invalid = (): Error => new Error('AGENT_ENVIRONMENT_PROTOCOL_INVALID')

const isRecord = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value)

const hasOnly = (
    value: Record<string, unknown>,
    keys: readonly string[],
): boolean => Object.keys(value).every(key => keys.includes(key))

const isGraphManifest = (value: unknown): value is AgentGraphManifest => isRecord(value)
    && value.kind === 'agent'
    && isAgentEnvironment(value.environment)
    && typeof value.checkpointThreadId === 'string'
    && isRecord(value.model)
    && typeof value.model.route === 'string'
    && Array.isArray(value.tools)

const isInputManifest = (value: unknown): value is AgentInputManifest =>
    isRecord(value)
        && value.kind === 'input'
        && isAgentEnvironment(value.environment)
        && typeof value.checkpointThreadId === 'string'
        && typeof value.question === 'string'
        && (
        value.answer === undefined
        || (
            isRecord(value.answer)
            && typeof value.answer.interruptId === 'string'
            && typeof value.answer.text === 'string'
        )
    )

const isInputOutcome = (value: unknown): value is AgentInputOutcome =>
    isRecord(value)
        && hasOnly(value, ['interruptId', 'answer'])
        && (value.interruptId === undefined || typeof value.interruptId === 'string')
        && (value.answer === undefined || typeof value.answer === 'string')
        && (value.interruptId === undefined) !== (value.answer === undefined)

// Every frame names the protocol version, so a runner and an environment
// built from different sources refuse each other instead of guessing.
const versioned = (frame: Record<string, unknown>): void => {
    if (frame.protocolVersion !== AGENT_ENVIRONMENT_PROTOCOL_VERSION)
        throw new Error('AGENT_ENVIRONMENT_PROTOCOL_MISMATCH')
}

export const parseClientFrame = (frame: Record<string, unknown>): AgentEnvironmentClientFrame => {
    versioned(frame)

    switch (frame.kind) {
        case 'status':
        case 'cancel':
            return { kind: frame.kind }
        case 'start':
            if (
                frame.invocation === 'graph'
                && isGraphManifest(frame.manifest)
            )
                return {
                    kind: 'start',
                    invocation: 'graph',
                    manifest: frame.manifest,
                }

            if (
                frame.invocation === 'input'
                && isInputManifest(frame.manifest)
            )
                return {
                    kind: 'start',
                    invocation: 'input',
                    manifest: frame.manifest,
                }

            throw invalid()
        case 'ok':
            if (!sequence(frame.id))
                throw invalid()

            return {
                kind: 'ok',
                id: frame.id,
                value: frame.value,
            }
        case 'failed':
            if (!sequence(frame.id))
                throw invalid()

            return {
                kind: 'failed',
                id: frame.id,
            }
        default:
            throw invalid()
    }
}

export const parseServerFrame = (
    frame: Record<string, unknown>,
    invocation?: AgentEnvironmentInvocation,
): AgentEnvironmentServerFrame => {
    versioned(frame)

    if (
        frame.kind === 'ready'
        && invocation === undefined
        && typeof frame.capacity === 'number'
        && capacityValid(frame.capacity)
        && typeof frame.active === 'number'
        && Number.isSafeInteger(frame.active)
        && frame.active >= 0
        && frame.active <= frame.capacity
        && typeof frame.draining === 'boolean'
    )
        return {
            kind: 'ready',
            protocolVersion: AGENT_ENVIRONMENT_PROTOCOL_VERSION,
            capacity: frame.capacity as number,
            active: frame.active as number,
            draining: frame.draining,
        }

    if (
        frame.kind === 'callback'
        && invocation !== undefined
        && sequence(frame.id)
        && isRecord(frame.callback)
        && typeof frame.callback.operation === 'string'
    )
        return {
            kind: 'callback',
            id: frame.id,
            callback: frame.callback as AgentGraphCallback,
        }

    if (
        frame.kind === 'complete'
        && invocation === 'graph'
        && Array.isArray(frame.messages)
        && frame.messages.every(message => isBaseMessage(message))
    )
        return {
            kind: 'complete',
            messages: frame.messages as BaseMessage[],
        }

    if (
        frame.kind === 'complete'
        && invocation === 'input'
        && isInputOutcome(frame.input)
    )
        return {
            kind: 'complete',
            input: frame.input,
        }

    if (
        frame.kind === 'failed'
        && (frame.callback === undefined || sequence(frame.callback))
        && (frame.code === undefined || validAgentGraphFailureCode(frame.code))
    )
        return {
            kind: 'failed',
            ...(frame.callback !== undefined && { callback: frame.callback as number }),
            ...(frame.code !== undefined && { code: frame.code as string }),
        }

    throw invalid()
}

const headerBytes = 4

export const capacityValid = (capacity: number): boolean => Number.isSafeInteger(capacity)
    && capacity >= 1
    && capacity <= agentEnvironmentLimits.maxCapacity

// One framed Unix socket connection. Reading holds at most one frame plus one
// socket chunk, and the socket stays paused while a frame is decoded and
// handled, so a peer cannot make the other side buffer without bound.
export class AgentEnvironmentChannel {
    readonly closed: Promise<void>
    private readonly chunks: Buffer[] = []
    private buffered = 0
    private expected?: number
    private waiting = 0
    private queue: Promise<void> = Promise.resolve()
    private writes: Promise<void> = Promise.resolve()
    private failed = false

    constructor(
        private readonly socket: Socket,
        private readonly receive: (frame: Record<string, unknown>) => Promise<void> | void,
    ) {
        this.closed = new Promise(resolve => socket.once('close', () => resolve()))
        socket.on('data', (chunk: Buffer) => this.collect(chunk))
        socket.on('error', () => socket.destroy())
    }

    get open(): boolean {
        return !this.failed && !this.socket.destroyed && this.socket.writable
    }

    async send(
        frame: Record<string, unknown>,
        signal?: AbortSignal,
    ): Promise<void> {
        const previous = this.writes
        const done = Promise.withResolvers<void>()
        this.writes = done.promise

        try {
            await previous
            await this.write(frame, signal)
        } finally {
            done.resolve()
        }
    }

    private async write(
        frame: Record<string, unknown>,
        signal: AbortSignal | undefined,
    ): Promise<void> {
        signal?.throwIfAborted()

        if (!this.open)
            throw new Error('AGENT_ENVIRONMENT_UNAVAILABLE')

        const payload = await encodeAgentGraphFrame(
            {
                protocolVersion: AGENT_ENVIRONMENT_PROTOCOL_VERSION,
                ...frame,
            },
            agentEnvironmentLimits.frameBytes,
        )
        signal?.throwIfAborted()

        if (!this.open)
            throw new Error('AGENT_ENVIRONMENT_UNAVAILABLE')

        const header = Buffer.alloc(headerBytes)
        header.writeUInt32BE(payload.length)
        this.socket.write(header)

        if (!this.socket.write(payload))
            await this.drained(signal)
    }

    end(): void {
        this.socket.end()
    }

    destroy(): void {
        this.failed = true
        this.socket.destroy()
    }

    private async drained(signal: AbortSignal | undefined): Promise<void> {
        const writeTimeout = AbortSignal.timeout(agentEnvironmentLimits.writeTimeoutMs)
        const stop = signal ? AbortSignal.any([signal, writeTimeout]) : writeTimeout
        const done = Promise.withResolvers<void>()
        const drained = (): void => void done.resolve()
        const closed = (): void => void done.reject(
            new Error('AGENT_ENVIRONMENT_UNAVAILABLE'),
        )
        const abort = (): void => {
            this.destroy()
            done.reject(stop.reason)
        }
        this.socket.once('drain', drained)
        this.socket.once('close', closed)
        stop.addEventListener(
            'abort',
            abort,
            { once: true },
        )

        try {
            if (stop.aborted)
                abort()

            await done.promise
        } finally {
            this.socket.off('drain', drained)
            this.socket.off('close', closed)
            stop.removeEventListener('abort', abort)
        }
    }

    private collect(chunk: Buffer): void {
        if (this.failed)
            return

        this.chunks.push(chunk)
        this.buffered += chunk.length

        try {
            for (;;) {
                if (this.expected === undefined) {
                    if (this.buffered < headerBytes)
                        return

                    const length = this.take(headerBytes).readUInt32BE(0)

                    if (
                        length < 1
                        || length > agentEnvironmentLimits.frameBytes
                    )
                        throw new Error('AGENT_ENVIRONMENT_FRAME_LIMIT')

                    this.expected = length
                }

                if (this.buffered < this.expected)
                    return

                const bytes = this.take(this.expected)
                this.expected = undefined
                this.enqueue(bytes)
            }
        } catch {
            this.destroy()
        }
    }

    private take(count: number): Buffer {
        const joined = this.chunks.length === 1 ? this.chunks[0]! : Buffer.concat(this.chunks, this.buffered)
        const taken = joined.subarray(0, count)
        const rest = joined.subarray(count)
        this.chunks.length = 0

        if (rest.length)
            this.chunks.push(rest)

        this.buffered = rest.length

        return taken
    }

    private enqueue(bytes: Buffer): void {
        this.waiting++
        this.socket.pause()
        this.queue = this.process(this.queue, bytes)
    }

    private async process(
        previous: Promise<void>,
        bytes: Buffer,
    ): Promise<void> {
        await previous

        try {
            if (!this.failed)
                await this.receive(await decodeAgentGraphFrame(bytes, agentEnvironmentLimits.frameBytes))
        } catch {
            this.destroy()
        } finally {
            this.waiting--

            if (
                !this.waiting
                && !this.failed
                && !this.socket.destroyed
            )
                this.socket.resume()
        }
    }
}
