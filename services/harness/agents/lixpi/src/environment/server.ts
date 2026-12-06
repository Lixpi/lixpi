import process from 'node:process'
import {
    chmodSync,
    lstatSync,
    readFileSync,
    unlinkSync,
} from 'node:fs'
import {
    createConnection,
    createServer,
    type Server,
    type Socket,
} from 'node:net'
import {
    dirname,
    isAbsolute,
    join,
} from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { info } from '@lixpi/debug-tools'
import { CallbackCheckpointer } from '../callback-checkpointer.ts'
import { AgentGraphIsolatePool } from '../graph-isolate.ts'
import { runAgentInput } from '../input-graph.ts'
import {
    agentGraphFailureCode,
    graphDeadlineMs,
    maxCallbacks,
    type AgentGraphCall,
    type AgentGraphCallback,
} from '../wire.ts'
import {
    AGENT_ENVIRONMENT_PROTOCOL_VERSION,
    AgentEnvironmentChannel,
    agentEnvironmentLimits,
    capacityValid,
    parseClientFrame,
    type AgentEnvironmentClientFrame,
    type AgentEnvironmentStatus,
} from './protocol.ts'

export type AgentEnvironmentServerOptions = {
    socketPath: string
    capacity: number
    // Aborting starts the drain. The process owner decides when that happens.
    stop: AbortSignal
    drainMs?: number
    participantKey?: string
    leaseActive?: () => boolean
}

type StartFrame = Extract<AgentEnvironmentClientFrame, { kind: 'start' }>

// A callback the runner answered with a failure. The runner keeps the error
// itself, so only the callback id crosses back.
class EnvironmentCallbackFailure extends Error {
    constructor(readonly id: number) {
        super('CONVERSATION_GRAPH_CALLBACK_FAILED')
    }
}

const callbackFailure = (error: unknown): EnvironmentCallbackFailure | undefined => {
    for (
        let depth = 0;
        depth < 12
        && error instanceof Error;
        depth++
    ) {
        if (error instanceof EnvironmentCallbackFailure)
            return error

        error = error.cause
    }

    return undefined
}

// One graph or input invocation, owned by exactly one connection. Closing that
// connection or sending `cancel` stops this invocation and nothing else.
class EnvironmentInvocation {
    readonly settled: Promise<void>
    private readonly cancelled = new AbortController()
    private readonly deadline = AbortSignal.timeout(graphDeadlineMs)
    private readonly signal: AbortSignal
    private readonly pending = new Map<number, ReturnType<typeof Promise.withResolvers<unknown>>>()
    private next = 0

    constructor(
        private readonly channel: AgentEnvironmentChannel,
        private readonly start: StartFrame,
        private readonly pool: AgentGraphIsolatePool,
        private readonly halt: AbortSignal,
    ) {
        this.signal = AbortSignal.any([this.cancelled.signal, halt, this.deadline])
        this.signal.addEventListener(
            'abort',
            () => this.rejectPending(),
            { once: true },
        )
        this.settled = this.run()
    }

    cancel(): void {
        this.cancelled.abort(
            new Error('AGENT_ENVIRONMENT_CANCELLED'),
        )
    }

    receive(frame: AgentEnvironmentClientFrame): void {
        if (frame.kind === 'cancel') {
            this.cancel()

            return
        }

        if (
            frame.kind !== 'ok'
            && frame.kind !== 'failed'
        )
            throw new Error('AGENT_ENVIRONMENT_PROTOCOL_INVALID')

        const awaited = this.pending.get(frame.id)

        // A reply can cross a cancellation. Any other unknown id is a fault.
        if (!awaited) {
            if (this.signal.aborted)
                return

            throw new Error('AGENT_ENVIRONMENT_PROTOCOL_INVALID')
        }

        this.pending.delete(frame.id)

        if (frame.kind === 'ok')
            awaited.resolve(frame.value)
        else
            awaited.reject(
                new EnvironmentCallbackFailure(frame.id),
            )
    }

    private readonly call: AgentGraphCall = async <T>(callback: AgentGraphCallback): Promise<T> => {
        this.signal.throwIfAborted()

        if (
            this.next >= maxCallbacks
            || this.pending.size >= agentEnvironmentLimits.pendingCallbacks
        )
            throw new Error('CONVERSATION_GRAPH_CALLBACK_LIMIT')

        const id = ++this.next
        const awaited = Promise.withResolvers<unknown>()
        this.pending.set(id, awaited)

        try {
            // A disconnect can reject the reply while its request is still being written.
            const [reply] = await Promise.all([
                awaited.promise,
                this.channel.send(
                    {
                        kind: 'callback',
                        id,
                        callback,
                    },
                    this.signal,
                ),
            ])

            return reply as T
        } finally {
            this.pending.delete(id)
        }
    }

    private rejectPending(): void {
        for (const awaited of this.pending.values())
            awaited.reject(this.signal.reason)

        this.pending.clear()
    }

    private async execute(): Promise<Record<string, unknown>> {
        if (this.start.invocation === 'graph')
            return { messages: await this.pool.run(
                this.start.manifest,
                this.call,
                this.signal,
            ) }

        return { input: await runAgentInput(
            this.start.manifest,
            new CallbackCheckpointer(this.start.manifest.checkpointThreadId, this.call),
            this.signal,
        ) }
    }

    private failure(error: unknown): Record<string, unknown> {
        if (this.deadline.aborted)
            return { code: 'AGENT_ENVIRONMENT_INVOCATION_EXPIRED' }

        if (this.signal.aborted)
            return { code: this.halt.aborted ? 'AGENT_ENVIRONMENT_STOPPED' : 'AGENT_ENVIRONMENT_CANCELLED' }

        const failed = callbackFailure(error)
        const code = agentGraphFailureCode(error)

        return {
            ...(failed && { callback: failed.id }),
            ...(code && { code }),
        }
    }

    // The terminal frame is sent only after the isolate pool has confirmed the
    // worker thread exited, so the runner never outlives the graph it called.
    private async run(): Promise<void> {
        let terminal: Record<string, unknown>

        try {
            terminal = {
                kind: 'complete',
                ...(await this.execute()),
            }
        } catch (error) {
            terminal = {
                kind: 'failed',
                ...this.failure(error),
            }
        } finally {
            this.rejectPending()
        }

        try {
            await this.channel.send(terminal)
        } catch {
            // The runner closed the connection. It already treats that as an end.
        }

        this.channel.end()
    }
}

// Both processes can open the control socket on a private mount. The runner's
// group is 0 in production. A private owner-only directory also works.
const prepareSocket = async (path: string): Promise<number> => {
    const uid = process.getuid?.()
    const directory = lstatSync(
        dirname(path),
        { throwIfNoEntry: false },
    )
    const mode = (directory?.mode ?? 0) & 0o777
    const groupAccess = mode === 0o770
        && process.getgid?.() === 0
        && directory?.gid === 0
        && (directory.uid === 0 || directory.uid === uid)
    const ownerAccess = mode === 0o700 && directory?.uid === uid

    if (
        !isAbsolute(path)
        || !directory?.isDirectory()
        || (!groupAccess && !ownerAccess)
    )
        throw new Error('AGENT_ENVIRONMENT_CONTROL_DIRECTORY_INVALID')

    const socketMode = groupAccess ? 0o660 : 0o600
    const previous = lstatSync(path, { throwIfNoEntry: false })

    if (!previous)
        return socketMode

    if (
        !previous.isSocket()
        || previous.uid !== uid
    )
        throw new Error('AGENT_ENVIRONMENT_CONTROL_SOCKET_INVALID')

    if (await liveSocket(path))
        throw new Error('AGENT_ENVIRONMENT_CONTROL_SOCKET_IN_USE')

    const stale = lstatSync(path, { throwIfNoEntry: false })

    if (
        stale
        && stale.dev === previous.dev
        && stale.ino === previous.ino
    )
        unlinkSync(path)

    return socketMode
}

const liveSocket = async (path: string): Promise<boolean> => {
    const socket = createConnection(path)
    const connected = Promise.withResolvers<boolean>()
    const timeout = setTimeout(
        () => socket.destroy(
            new Error('AGENT_ENVIRONMENT_CONTROL_SOCKET_IN_USE'),
        ),
        agentEnvironmentLimits.statusTimeoutMs,
    )
    socket.once('connect', () => connected.resolve(true))
    socket.once('error', (error: NodeJS.ErrnoException) => {
        if (
            error.code === 'ECONNREFUSED'
            || error.code === 'ENOENT'
        )
            connected.resolve(false)
        else
            connected.reject(error)
    })

    try {
        return await connected.promise
    } finally {
        clearTimeout(timeout)
        socket.destroy()
    }
}

const leaseExpiredCode = 'AGENT_ENVIRONMENT_LEASE_EXPIRED'
const finalWriteGraceMs = 250

// Serves graph and input invocations for one environment container. A shared
// environment serves many participants at once, and a dedicated one serves one
// participant across its turns. Both use the same bounded server.
export class AgentEnvironmentServer {
    readonly closed: Promise<void>
    private readonly halt = new AbortController()
    private readonly invocations = new Set<EnvironmentInvocation>()
    private readonly connections = new Set<Socket>()
    private readonly server: Server
    private readonly listening = Promise.withResolvers<void>()
    private socketInode?: number
    private draining = false

    private constructor(
        private readonly options: AgentEnvironmentServerOptions,
        private readonly pool: AgentGraphIsolatePool,
        private readonly socketMode: number,
    ) {
        this.server = createServer(socket => this.connection(socket))
        this.closed = this.serve()
    }

    // Opens after a graph isolate has loaded its modules, so a healthy socket
    // means the next invocation starts on a warm thread.
    static async open(options: AgentEnvironmentServerOptions): Promise<AgentEnvironmentServer> {
        if (!capacityValid(options.capacity))
            throw new Error('AGENT_ENVIRONMENT_CAPACITY_INVALID')

        options.stop.throwIfAborted()
        const startup = new AbortController()
        const pool = new AgentGraphIsolatePool(startup.signal)
        let socketMode: number

        try {
            await pool.ready()
            options.stop.throwIfAborted()
            socketMode = await prepareSocket(options.socketPath)
            options.stop.throwIfAborted()
        } catch (error) {
            startup.abort()
            await pool.close()

            throw error
        }

        const server = new AgentEnvironmentServer(
            options,
            pool,
            socketMode,
        )
        await server.listening.promise

        return server
    }

    status(): AgentEnvironmentStatus {
        return {
            protocolVersion: AGENT_ENVIRONMENT_PROTOCOL_VERSION,
            capacity: this.options.capacity,
            active: this.invocations.size,
            draining: this.draining || this.options.leaseActive?.() === false,
        }
    }

    private async serve(): Promise<void> {
        try {
            await new Promise<void>((resolve, reject) => {
                this.server.once('error', reject)
                this.server.listen(this.options.socketPath, () => {
                    this.server.off('error', reject)
                    resolve()
                })
            })
            this.socketInode = lstatSync(this.options.socketPath).ino
            chmodSync(this.options.socketPath, this.socketMode)
            this.listening.resolve()
        } catch (error) {
            this.listening.reject(error)

            if (this.server.listening)
                this.server.close()

            await this.shutdown()

            return
        }

        const stopped = Promise.withResolvers<void>()
        this.options.stop.addEventListener(
            'abort',
            () => stopped.resolve(),
            { once: true },
        )

        if (this.options.stop.aborted)
            stopped.resolve()

        await stopped.promise
        await this.drain()
    }

    // Stops accepting work, lets running invocations finish for a bounded time
    // and then stops the rest. The socket path is removed only if it still
    // belongs to this server.
    private async drain(): Promise<void> {
        this.draining = true
        const listenerClosed = new Promise<void>(resolve => this.server.close(() => resolve()))
        const settled = Promise.allSettled(
            Array.from(this.invocations, invocation => invocation.settled),
        )

        if (this.options.stop.reason?.message !== leaseExpiredCode)
            await Promise.race([settled, delay(
                this.options.drainMs ?? agentEnvironmentLimits.drainMs,
                undefined,
                { ref: false },
            )])

        await this.shutdown()
        await listenerClosed
    }

    private async shutdown(): Promise<void> {
        this.halt.abort()
        const settled = Promise.allSettled(
            Array.from(this.invocations, invocation => invocation.settled),
        )
        await Promise.race([settled, delay(
            finalWriteGraceMs,
            undefined,
            { ref: false },
        )])

        for (const socket of this.connections)
            socket.destroy()

        await settled
        await this.pool.close()

        const current = lstatSync(this.options.socketPath, { throwIfNoEntry: false })

        if (
            current?.isSocket()
            && current.ino === this.socketInode
        )
            unlinkSync(this.options.socketPath)
    }

    private connection(socket: Socket): void {
        // Idle connections are bounded too: each must name its invocation quickly.
        if (this.connections.size >= this.options.capacity * 2 + 4) {
            socket.destroy()

            return
        }

        this.connections.add(socket)
        const idle = setTimeout(() => socket.destroy(), agentEnvironmentLimits.startTimeoutMs)
        idle.unref()
        let invocation: EnvironmentInvocation | undefined
        const channel = new AgentEnvironmentChannel(socket, async frame => {
            const parsed = parseClientFrame(frame)

            if (invocation) {
                invocation.receive(parsed)

                return
            }

            clearTimeout(idle)
            invocation = await this.begin(channel, parsed)

            if (!channel.open)
                invocation?.cancel()
        })
        socket.once('close', () => {
            clearTimeout(idle)
            this.connections.delete(socket)
            invocation?.cancel()
        })
    }

    private async begin(
        channel: AgentEnvironmentChannel,
        frame: AgentEnvironmentClientFrame,
    ): Promise<EnvironmentInvocation | undefined> {
        if (frame.kind === 'status') {
            await channel.send({
                kind: 'ready',
                ...this.status(),
            })
            channel.end()

            return undefined
        }

        if (frame.kind !== 'start')
            throw new Error('AGENT_ENVIRONMENT_PROTOCOL_INVALID')

        const refusal = this.refusal(frame)

        if (refusal) {
            await channel.send({
                kind: 'failed',
                code: refusal,
            })
            channel.end()

            return undefined
        }

        const invocation = new EnvironmentInvocation(
            channel,
            frame,
            this.pool,
            this.halt.signal,
        )
        this.invocations.add(invocation)
        void this.forget(invocation)

        return invocation
    }

    private refusal(frame: StartFrame): string | undefined {
        const environment = frame.manifest.environment
        const intended = this.options.participantKey === undefined
            ? environment.isolation === 'shared'
            : environment.isolation === 'dedicated' && environment.participantKey === this.options.participantKey

        if (!intended)
            return 'AGENT_ENVIRONMENT_PLACEMENT_DENIED'

        if (this.options.leaseActive?.() === false)
            return leaseExpiredCode

        if (
            this.draining
            || this.halt.signal.aborted
        )
            return 'AGENT_ENVIRONMENT_DRAINING'

        if (this.invocations.size >= this.options.capacity)
            return 'AGENT_ENVIRONMENT_CAPACITY_REACHED'
    }

    private async forget(invocation: EnvironmentInvocation): Promise<void> {
        await invocation.settled
        this.invocations.delete(invocation)
    }
}

const capacityFrom = (raw: string | undefined): number => {
    const capacity = Number(raw)

    if (
        !raw
        || !/^\d+$/u.test(raw)
        || !capacityValid(capacity)
    )
        throw new Error('LIXPI_AGENT_ENVIRONMENT_CAPACITY must be a whole number from 1 to 32')

    return capacity
}

const dedicatedLease = (
    socketPath: string,
    environment: NodeJS.ProcessEnv,
): Pick<AgentEnvironmentServerOptions, 'participantKey' | 'leaseActive'> => {
    const participantKey = environment.LIXPI_AGENT_ENVIRONMENT_PARTICIPANT_KEY
    const file = environment.LIXPI_AGENT_ENVIRONMENT_LEASE_FILE

    if (
        participantKey === undefined
        && file === undefined
    )
        return {}

    const directory = dirname(
        dirname(socketPath),
    )
    const parent = lstatSync(directory, { throwIfNoEntry: false })

    if (
        !participantKey
        || !/^[a-f0-9]{64}$/u.test(participantKey)
        || file !== join(directory, 'lease')
        || dirname(socketPath) !== join(directory, 'control')
        || !parent?.isDirectory()
        || parent.uid !== 0
        || parent.gid !== 0
        || (parent.mode & 0o777) !== 0o750
    )
        throw new Error('AGENT_ENVIRONMENT_LEASE_CONFIGURATION_INVALID')

    return {
        participantKey,
        leaseActive: () => {
            try {
                const entry = lstatSync(file)

                if (
                    !entry.isFile()
                    || entry.uid !== 0
                    || entry.gid !== 0
                    || (entry.mode & 0o777) !== 0o640
                    || entry.size > 16
                )
                    return false

                const raw = readFileSync(file, 'utf8')
                const expiry = Number(raw)

                return /^\d+$/u.test(raw) && Number.isSafeInteger(expiry) && expiry > Date.now()
            } catch {
                return false
            }
        },
    }
}

export const runAgentEnvironment = async (): Promise<void> => {
    const socketPath = process.env.LIXPI_AGENT_ENVIRONMENT_SOCKET

    if (!socketPath)
        throw new Error('LIXPI_AGENT_ENVIRONMENT_SOCKET must name the control socket')

    process.umask(0o077)
    const stop = new AbortController()
    const lease = dedicatedLease(socketPath, process.env)
    const checkLease = (): void => {
        if (lease.leaseActive?.() === false)
            stop.abort(
                new Error(leaseExpiredCode),
            )
    }
    checkLease()
    const leaseTimer = lease.leaseActive ? setInterval(checkLease, 500) : undefined
    leaseTimer?.unref()
    const stopProcess = (): void => void stop.abort()
    process.once('SIGTERM', stopProcess)
    process.once('SIGINT', stopProcess)

    try {
        const server = await AgentEnvironmentServer.open({
            socketPath,
            capacity: capacityFrom(process.env.LIXPI_AGENT_ENVIRONMENT_CAPACITY),
            stop: stop.signal,
            ...lease,
        })
        info(
            '[AgentEnvironment] Ready',
            server.status(),
        )
        await server.closed
    } finally {
        clearInterval(leaseTimer)
        process.off('SIGTERM', stopProcess)
        process.off('SIGINT', stopProcess)
    }
}
