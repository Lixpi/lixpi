import { constants } from 'node:fs'
import { open } from 'node:fs/promises'
import {
    createConnection,
    type Socket,
} from 'node:net'
import {
    basename,
    dirname,
    isAbsolute,
} from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import {
    type BaseMessage,
} from '@langchain/core/messages'
import {
    type AgentGraphExecutor,
    type AgentInputExecutor,
} from '../run.ts'
import {
    type AgentGraphCall,
    type AgentGraphCallback,
    type AgentInputOutcome,
} from '../wire.ts'
import {
    AgentEnvironmentChannel,
    agentEnvironmentLimits,
    parseServerFrame,
    type AgentEnvironmentClientFrame,
    type AgentEnvironmentInvocation,
    type AgentEnvironmentServerFrame,
    type AgentEnvironmentStatus,
} from './protocol.ts'

// What the runner needs from one Lixpi agent environment, shared or dedicated.
// `stop` belongs to this client: aborting it cancels the invocations this
// client started and never stops the environment or its other clients.
export type AgentEnvironment = {
    readonly ready: Promise<void>
    readonly graph: AgentGraphExecutor
    readonly input: AgentInputExecutor
}

// The input graph saves its boundary through the checkpointer and calls
// nothing else, so the runner answers no other callback for it.
const inputOperations = new Set<AgentGraphCallback['operation']>([
    'checkpoint-read',
    'checkpoint-list',
    'checkpoint-put',
    'checkpoint-writes',
])

const unavailable = (cause?: unknown): Error => new Error('AGENT_ENVIRONMENT_UNAVAILABLE', { cause })

const dial = async (
    socketPath: string,
    signal: AbortSignal,
): Promise<Socket> => {
    signal.throwIfAborted()
    const socket = createConnection(socketPath)
    const connected = Promise.withResolvers<void>()
    const abort = (): void => void socket.destroy(signal.reason)
    socket.once('connect', () => connected.resolve())
    socket.once(
        'error',
        error => connected.reject(
            unavailable(error),
        ),
    )
    signal.addEventListener(
        'abort',
        abort,
        { once: true },
    )

    try {
        await connected.promise
        signal.throwIfAborted()

        return socket
    } catch (error) {
        socket.destroy()
        signal.throwIfAborted()

        throw error
    } finally {
        signal.removeEventListener('abort', abort)
    }
}

const connect = async (
    socketPath: string,
    signal: AbortSignal,
): Promise<Socket> => {
    signal.throwIfAborted()

    if (
        process.platform !== 'linux'
        || !isAbsolute(socketPath)
        || Buffer.byteLength(socketPath) <= 107
    )
        return await dial(socketPath, signal)

    // Linux limits pathname sockets to 107 bytes. Pin the existing control
    // directory and dial its socket through the process-local descriptor.
    try {
        const directory = await open(
            dirname(socketPath),
            constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
        )

        try {
            return await dial(`/proc/self/fd/${directory.fd}/${basename(socketPath)}`, signal)
        } finally {
            await directory.close()
        }
    } catch (error) {
        signal.throwIfAborted()

        throw unavailable(error)
    }
}

type Terminal<T> = (frame: Extract<AgentEnvironmentServerFrame, { kind: 'complete' }>) => T

// One invocation over its own connection. The environment asks for callbacks
// by id, and this side answers each one once through the trusted `call`. An
// error from `call` stays on this side; the environment names only the id
// that failed, and the invocation rejects with that same error.
class EnvironmentCall<T> {
    private readonly outcome = Promise.withResolvers<T>()
    private readonly failures = new Map<number, unknown>()
    private channel?: AgentEnvironmentChannel
    private lastId = 0
    private answering = 0
    private settled = false

    constructor(
        private readonly socketPath: string,
        private readonly invocation: AgentEnvironmentInvocation,
        private readonly start: Extract<AgentEnvironmentClientFrame, { kind: 'start' }>,
        private readonly call: AgentGraphCall,
        private readonly signal: AbortSignal,
        private readonly complete: Terminal<T>,
    ) {}

    async run(): Promise<T> {
        const socket = await connect(this.socketPath, this.signal)
        const channel = new AgentEnvironmentChannel(socket, frame => this.receive(frame))
        this.channel = channel
        void settle(this.outcome.promise)
        const cancel = (): void => void this.cancel()
        this.signal.addEventListener(
            'abort',
            cancel,
            { once: true },
        )
        void this.watchClose(channel)

        try {
            await channel.send(this.start, this.signal)
            this.signal.throwIfAborted()

            return await this.outcome.promise
        } catch (error) {
            this.signal.throwIfAborted()

            throw error
        } finally {
            this.signal.removeEventListener('abort', cancel)
            this.settled = true

            if (this.signal.aborted)
                await this.confirmCancellation(channel)

            channel.destroy()
        }
    }

    private async watchClose(channel: AgentEnvironmentChannel): Promise<void> {
        await channel.closed
        this.fail(this.signal.aborted ? this.signal.reason : unavailable())
    }

    private resolve(value: T): void {
        if (!this.settled) {
            this.settled = true
            this.outcome.resolve(value)
        }
    }

    private fail(error: unknown): void {
        if (!this.settled) {
            this.settled = true
            this.outcome.reject(error)
        }
    }

    private cancel(): void {
        this.fail(this.signal.reason)
    }

    // A cancelled invocation ends when the environment confirms its isolate
    // exited, or after a bounded wait for an environment that cannot answer.
    private async confirmCancellation(channel: AgentEnvironmentChannel): Promise<void> {
        const stop = new AbortController()
        const deadline = delay(
            agentEnvironmentLimits.cancelGraceMs,
            undefined,
            { signal: stop.signal },
        )
        const confirm = async (): Promise<void> => {
            await channel.send({ kind: 'cancel' })
            await channel.closed
        }

        try {
            await Promise.race([confirm(), deadline])
        } catch {
            // The connection has already closed.
        } finally {
            stop.abort()
        }
    }

    // A malformed or out-of-place frame ends this invocation with the protocol
    // error, and the channel closes the connection.
    private receive(raw: Record<string, unknown>): void {
        try {
            this.handle(raw)
        } catch (error) {
            this.fail(error)

            throw error
        }
    }

    private handle(raw: Record<string, unknown>): void {
        const frame = parseServerFrame(raw, this.invocation)

        if (frame.kind === 'callback') {
            this.accept(frame.id, frame.callback)

            return
        }

        if (frame.kind === 'complete') {
            this.resolve(
                this.complete(frame),
            )
            this.channel?.end()

            return
        }

        if (frame.kind === 'failed') {
            this.fail(
                frame.callback !== undefined
                    && this.failures.has(frame.callback)
                    ? this.failures.get(frame.callback)
                    : new Error(frame.code ?? 'AGENT_ENVIRONMENT_INVOCATION_FAILED'),
            )
            this.channel?.end()

            return
        }

        throw new Error('AGENT_ENVIRONMENT_PROTOCOL_INVALID')
    }

    private accept(
        id: number,
        callback: AgentGraphCallback,
    ): void {
        if (
            id <= this.lastId
            || this.answering >= agentEnvironmentLimits.pendingCallbacks
        )
            throw new Error('AGENT_ENVIRONMENT_PROTOCOL_INVALID')

        this.lastId = id

        if (this.settled)
            return

        void this.answer(id, callback)
    }

    private async answer(
        id: number,
        callback: AgentGraphCallback,
    ): Promise<void> {
        this.answering++

        try {
            if (
                this.invocation === 'input'
                && !inputOperations.has(callback.operation)
            )
                throw new Error('AGENT_ENVIRONMENT_CALLBACK_DENIED')

            const value = await this.call(callback)
            await this.reply({
                kind: 'ok',
                id,
                value,
            })
        } catch (error) {
            this.failures.set(id, error)
            await this.reply({
                kind: 'failed',
                id,
            })
        } finally {
            this.answering--
        }
    }

    private async reply(frame: Record<string, unknown>): Promise<void> {
        if (
            this.settled
            || !this.channel?.open
        )
            return

        try {
            await this.channel.send(frame)
        } catch (error) {
            // A value the codec refuses becomes a failed callback, so the graph
            // reports it instead of waiting for an answer that never arrives.
            if (frame.kind !== 'ok')
                return

            this.failures.set(frame.id as number, error)
            await this.reply({
                kind: 'failed',
                id: frame.id,
            })
        }
    }
}

const status = async (
    socketPath: string,
    signal: AbortSignal,
): Promise<AgentEnvironmentStatus> => {
    const probe = AbortSignal.any([signal, AbortSignal.timeout(agentEnvironmentLimits.statusTimeoutMs)])
    const socket = await connect(socketPath, probe)
    const answer = Promise.withResolvers<AgentEnvironmentStatus>()
    const channel = new AgentEnvironmentChannel(socket, raw => {
        try {
            const frame = parseServerFrame(raw)

            if (frame.kind !== 'ready')
                throw new Error('AGENT_ENVIRONMENT_PROTOCOL_INVALID')

            answer.resolve(frame)
        } catch (error) {
            answer.reject(error)

            throw error
        }
    })
    const abort = (): void => void answer.reject(probe.reason)
    probe.addEventListener(
        'abort',
        abort,
        { once: true },
    )
    void rejectWhenClosed(channel, answer.reject)

    try {
        await channel.send({ kind: 'status' }, probe)

        return await answer.promise
    } finally {
        probe.removeEventListener('abort', abort)
        channel.destroy()
    }
}

const rejectWhenClosed = async (
    channel: AgentEnvironmentChannel,
    reject: (error: unknown) => void,
): Promise<void> => {
    await channel.closed
    reject(
        unavailable(),
    )
}

const settle = async (promise: Promise<unknown>): Promise<void> => {
    try {
        await promise
    } catch {
        // The caller that owns the promise observes its outcome.
    }
}

// Waits until the environment answers on its socket with this protocol and
// is accepting work. A container that is still starting or replacing a
// draining daemon is retried until `stop` aborts.
const waitUntilReady = async (
    socketPath: string,
    stop: AbortSignal,
): Promise<void> => {
    for (let wait = 50; ; wait = Math.min(wait * 2, 1_000)) {
        stop.throwIfAborted()

        try {
            if (!(await status(socketPath, stop)).draining)
                return
        } catch (error) {
            if (
                error instanceof Error
                && error.message === 'AGENT_ENVIRONMENT_PROTOCOL_MISMATCH'
            )
                throw error
        }

        await delay(
            wait,
            undefined,
            { signal: stop },
        )
    }
}

class AgentEnvironmentClient implements AgentEnvironment {
    private readiness?: Promise<void>

    constructor(
        private readonly socketPath: string,
        private readonly stop: AbortSignal,
    ) {}

    // Probing starts when someone first asks, and is shared after that.
    get ready(): Promise<void> {
        if (!this.readiness) {
            this.readiness = waitUntilReady(this.socketPath, this.stop)
            // A caller that drops the promise must not see an unhandled rejection.
            void settle(this.readiness)
        }

        return this.readiness
    }

    readonly graph: AgentGraphExecutor = async (
        manifest,
        call,
        signal,
    ): Promise<BaseMessage[]> =>
        await new EnvironmentCall(
            this.socketPath,
            'graph',
            {
                kind: 'start',
                invocation: 'graph',
                manifest,
            },
            call,
            AbortSignal.any([signal, this.stop]),
            frame => (frame as { messages: BaseMessage[] }).messages,
        ).run()

    readonly input: AgentInputExecutor = async (
        manifest,
        call,
        signal,
    ): Promise<AgentInputOutcome> =>
        await new EnvironmentCall(
            this.socketPath,
            'input',
            {
                kind: 'start',
                invocation: 'input',
                manifest,
            },
            call,
            AbortSignal.any([signal, this.stop]),
            frame => (frame as { input: AgentInputOutcome }).input,
        ).run()
}

export const openAgentEnvironment = (
    socketPath: string,
    stop: AbortSignal,
): AgentEnvironment => new AgentEnvironmentClient(socketPath, stop)
