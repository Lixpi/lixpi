import { randomBytes } from 'node:crypto'
import {
    chmodSync,
    chownSync,
    lstatSync,
    mkdirSync,
    readdirSync,
    rmSync,
    unlinkSync,
} from 'node:fs'
import {
    createServer,
    type Socket,
} from 'node:net'
import { hostname } from 'node:os'
import {
    dirname,
    join,
} from 'node:path'
import {
    type NativeProcessGroup,
} from './process-group.ts'

const MAX_LINE_LENGTH = 1_048_576
const MAX_TIMEOUT = 2_147_483_647
const MAX_CAPACITY = 32
const idPattern = /^[a-f0-9]{64}$/u
const namePattern = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/u
const isRecord = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value)

type State = 'created' | 'running' | 'paused' | 'exited'
type Endpoint = {
    port: number
    token: string
}
type Workload = {
    id: string
    name: string
    state: State
    labels: Record<string, string>
    host: string
    workspace: string
    uid: number
    gid: number
}
export type NativeEnvironment = Workload & {
    home: string
    profile?: string
}
type Startup = {
    group: NativeProcessGroup
    endpoint: Promise<Endpoint>
}
type Configuration = {
    socket: string
    root: string
    capacity: number
    allocateIdentity: (
        requested: number,
        allocated: readonly NativeEnvironment[],
    ) => {
        uid: number
        gid: number
    }
    prepare?: (environment: NativeEnvironment) => void
    start?: (environment: NativeEnvironment) => Startup
    reap?: (environment: NativeEnvironment) => Promise<void>
    cleanup?: (environment: NativeEnvironment) => void
    attach?: (
        environment: NativeEnvironment,
        args: string[],
    ) => NativeProcessGroup
}
type Reservation = {
    environment: NativeEnvironment
    directory: string
    requestedUid: number
    expiresAt: number
    timer?: NodeJS.Timeout
    endpoint?: Endpoint
    executor?: NativeProcessGroup
    attach?: NativeProcessGroup
    probe?: NativeProcessGroup
    operation?: Promise<void>
}

const makeRoot = (
    directory: string,
    mode: number,
): void => {
    mkdirSync(
        directory,
        {
            recursive: true,
            mode,
        },
    )
    const info = lstatSync(directory)

    if (
        !info.isDirectory()
        || info.uid !== 0
        || info.gid !== 0
    )
        throw new Error('Invalid native environment directory')

    chmodSync(directory, mode)
}

const makePrivate = (
    directory: string,
    uid: number,
    gid: number,
): void => {
    mkdirSync(directory, { mode: 0o700 })
    chownSync(
        directory,
        uid,
        gid,
    )
}

export const nativeEnvironmentCapacity = (): number => {
    const raw = process.env.LIXPI_NATIVE_ENVIRONMENT_CAPACITY ?? '4'
    const capacity = Number(raw)

    if (
        !/^\d+$/u.test(raw)
        || capacity < 1
        || capacity > MAX_CAPACITY
    )
        throw new Error('Invalid native environment capacity')

    return capacity
}

export const allocateNativeId = (
    first: number,
    allocated: readonly number[],
): number => {
    const reserved = new Set([
        ...allocated,
        ...relayGroups(),
    ])

    for (let id = first; id < first + MAX_CAPACITY; id++) {
        if (!reserved.has(id))
            return id
    }

    throw new Error('Native execution identity unavailable')
}

const relayGroups = (): number[] => {
    const root = '/run/lixpi-native-relays/mcp'
    const directory = lstatSync(root, { throwIfNoEntry: false })

    if (!directory)
        return []

    if (
        !directory.isDirectory()
        || directory.uid !== 0
    )
        throw new Error('Invalid native relay directory')

    const groups: number[] = []

    for (const entry of readdirSync(root, { withFileTypes: true })) {
        if (
            !entry.isDirectory()
            || !/^sbx-[a-f0-9]{32}$/u.test(entry.name)
        )
            continue

        const socket = lstatSync(
            join(
                root,
                entry.name,
                'relay.sock',
            ),
            { throwIfNoEntry: false },
        )

        if (
            socket?.isSocket()
            && socket.uid === 0
            && (socket.mode & 0o777) === 0o060
        )
            groups.push(socket.gid)
    }

    return groups
}

const expiration = (value: unknown): number => {
    if (
        typeof value !== 'number'
        || !Number.isSafeInteger(value)
        || value <= Date.now()
    )
        throw new Error('Invalid native lease')

    return value
}

const writeLine = (
    socket: Socket,
    value: object,
): boolean => socket.write(`${JSON.stringify(value)}\n`)

export class NativeEnvironmentSupervisor {
    private readonly workloads = new Map<string, Reservation>()
    private readonly sockets = new Set<Socket>()
    private readonly host = hostname()
    private readonly server = createServer(socket => this.connection(socket))
    private closing = false

    constructor(private readonly configuration: Configuration) {}

    listen = async (): Promise<void> => {
        const path = this.configuration.socket
        makeRoot(
            dirname(path),
            0o700,
        )
        makeRoot(this.configuration.root, 0o711)
        process.umask(0o077)
        const previous = lstatSync(path, { throwIfNoEntry: false })

        if (previous) {
            if (
                !previous.isSocket()
                || previous.uid !== 0
            )
                throw new Error('Invalid native control socket')

            unlinkSync(path)
        }

        await new Promise<void>((resolve, reject) => {
            this.server.once('error', reject)
            this.server.listen(path, () => {
                this.server.off('error', reject)
                resolve()
            })
        })
        chmodSync(path, 0o600)
    }

    close = async (): Promise<void> => {
        this.closing = true

        for (const socket of this.sockets)
            socket.destroy()

        const closed = new Promise<void>(resolve => this.server.close(() => resolve()))
        await Promise.all(
            Array.from(
                this.workloads.values(),
                cell => this.remove(cell),
            ),
        )
        await closed
    }

    private status = (cell: Reservation): Workload & Partial<Endpoint> => {
        const {
            home,
            profile,
            ...workload
        } = cell.environment

        return {
            ...workload,
            ...cell.endpoint,
        }
    }

    private through = (
        cell: Reservation,
        operation: () => Promise<void>,
    ): Promise<void> => {
        const previous = cell.operation
        const queued = (async () => {
            try {
                await previous
            } catch {
                // Each request can recover independently after the previous one settles.
            }

            await operation()
        })()
        cell.operation = queued

        return queued
    }

    private groups = (cell: Reservation): NativeProcessGroup[] => [cell.executor, cell.attach, cell.probe].filter(group => group !== undefined)

    private find = (target: unknown): Reservation | undefined => {
        if (
            typeof target !== 'string'
            || !idPattern.test(target)
        )
            throw new Error('Invalid native workload handle')

        return this.workloads.get(target)
    }

    private schedule = (
        cell: Reservation,
        retryDelay = 0,
    ): void => {
        clearTimeout(cell.timer)
        const expectedExpiry = cell.expiresAt
        cell.timer = setTimeout(
            async () => {
                if (Date.now() < expectedExpiry) {
                    this.schedule(cell)

                    return
                }

                try {
                    await this.remove(cell, expectedExpiry)
                } catch {
                    this.schedule(cell, 1_000)
                }
            },
            Math.max(
                retryDelay,
                Math.min(MAX_TIMEOUT, expectedExpiry - Date.now()),
            ),
        )
    }

    private create = (request: Record<string, unknown>): Workload => {
        const {
            name,
            labels,
            uid,
            profile,
        } = request

        if (
            typeof name !== 'string'
            || !namePattern.test(name)
            || !isRecord(labels)
            || Object.values(labels).some(value => typeof value !== 'string')
            || typeof uid !== 'number'
            || (profile !== undefined && (typeof profile !== 'string' || !idPattern.test(profile)))
        )
            throw new Error('Invalid native workload')

        const expiresAt = expiration(request.expiresAt)
        const serialized = JSON.stringify(
            Object.entries(labels).sort(),
        )

        for (const cell of this.workloads.values()) {
            if (cell.environment.name !== name)
                continue

            if (
                cell.environment.profile !== profile
                || cell.requestedUid !== uid
                || serialized !== JSON.stringify(
                    Object.entries(cell.environment.labels).sort(),
                )
                || cell.expiresAt <= Date.now()
            )
                throw new Error('Conflicting native workload')

            return this.status(cell)
        }

        if (this.workloads.size >= this.configuration.capacity)
            throw new Error('Native environment capacity reached')

        const id = randomBytes(32).toString('hex')
        const directory = join(this.configuration.root, id)
        const identity = this.configuration.allocateIdentity(
            uid,
            Array.from(
                this.workloads.values(),
                cell => cell.environment,
            ),
        )
        const environment: NativeEnvironment = {
            id,
            name,
            state: 'created',
            labels: labels as Record<string, string>,
            host: this.host,
            workspace: join(directory, 'workspace'),
            home: join(directory, 'home'),
            ...identity,
            profile,
        }
        mkdirSync(directory, { mode: 0o700 })

        try {
            chownSync(
                directory,
                0,
                environment.gid,
            )
            chmodSync(directory, 0o710)
            makePrivate(
                environment.workspace,
                environment.uid,
                environment.gid,
            )
            makePrivate(
                environment.home,
                environment.uid,
                environment.gid,
            )
            this.configuration.prepare?.(environment)
        } catch (error) {
            rmSync(
                directory,
                {
                    recursive: true,
                    force: true,
                },
            )

            throw error
        }

        const cell = {
            environment,
            directory,
            requestedUid: uid,
            expiresAt,
        }
        this.workloads.set(id, cell)
        this.schedule(cell)

        return this.status(cell)
    }

    private isCurrent = (cell: Reservation): boolean => this.workloads.get(cell.environment.id) === cell && cell.expiresAt > Date.now()

    private start = async (cell: Reservation): Promise<void> => {
        if (cell.environment.state === 'running')
            return

        if (cell.environment.state === 'paused') {
            for (const group of this.groups(cell))
                group.signal('SIGCONT')
        } else if (this.configuration.start) {
            const startup = this.configuration.start(cell.environment)
            cell.executor = startup.group
            void this.observeExecutor(cell, startup.group)

            try {
                cell.endpoint = await startup.endpoint

                if (
                    startup.group.child.exitCode !== null
                    || startup.group.child.signalCode !== null
                )
                    throw new Error('Native executor stopped during startup')
            } catch (error) {
                await startup.group.stop()

                throw error
            }
        }

        cell.environment.state = 'running'
    }

    private observeExecutor = async (
        cell: Reservation,
        group: NativeProcessGroup,
    ): Promise<void> => {
        await group.closed

        if (cell.executor === group) {
            cell.environment.state = 'exited'
            cell.endpoint = undefined
        }
    }

    private quiesce = async (cell: Reservation): Promise<void> => {
        // Block attachments before stopping the old identity. Keep workspace and transcript paths.
        cell.environment.state = 'created'
        cell.endpoint = undefined
        const groups = this.groups(cell)
        cell.executor = undefined
        cell.attach = undefined
        cell.probe = undefined

        await Promise.all(
            groups.map(group => group.stop()),
        )
        await this.configuration.reap?.(cell.environment)
    }

    private remove = async (
        cell: Reservation,
        expectedExpiry?: number,
    ): Promise<void> =>
        this.through(cell, async () => {
            if (
                !this.workloads.has(cell.environment.id)
                || (expectedExpiry !== undefined && expectedExpiry !== cell.expiresAt)
            )
                return

            clearTimeout(cell.timer)
            cell.environment.state = 'exited'
            cell.endpoint = undefined
            const groups = this.groups(cell).map(group => group.stop())
            await Promise.all([...groups, this.configuration.reap?.(cell.environment)])
            await this.configuration.reap?.(cell.environment)
            this.configuration.cleanup?.(cell.environment)
            rmSync(
                cell.directory,
                {
                    recursive: true,
                    force: true,
                },
            )
            this.workloads.delete(cell.environment.id)
        })

    private request = async (request: Record<string, unknown>): Promise<unknown> => {
        if (this.closing)
            throw new Error('Native supervisor closing')

        if (request.kind === 'status')
            return { host: this.host }

        if (request.kind === 'list')
            return Array.from(
                this.workloads.values(),
                this.status,
            )

        if (request.kind === 'create')
            return this.create(request)

        const cell = this.find(request.target)

        if (request.kind === 'inspect')
            return cell ? this.status(cell) : null

        if (request.kind === 'remove') {
            if (cell)
                await this.remove(cell)

            return null
        }

        if (!cell)
            throw new Error('Native workload missing')

        await this.through(cell, async () => {
            if (
                !this.isCurrent(cell)
                || (cell.environment.state === 'exited' && request.kind !== 'quiesce')
            )
                throw new Error('Native workload expired')

            switch (request.kind) {
                case 'start':
                    await this.start(cell)

                    break
                case 'pause':
                    if (cell.environment.state === 'running') {
                        for (const group of this.groups(cell))
                            group.signal('SIGSTOP')

                        cell.environment.state = 'paused'
                    }

                    break
                case 'quiesce':
                    await this.quiesce(cell)

                    break
                case 'interrupt':
                    for (const group of this.groups(cell))
                        group.signal('SIGINT')

                    break
                case 'renew':
                    cell.expiresAt = expiration(request.expiresAt)
                    this.schedule(cell)

                    break
                default:
                    throw new Error('Invalid native control command')
            }
        })

        return null
    }

    private attach = (
        socket: Socket,
        request: Record<string, unknown>,
    ): NativeProcessGroup => {
        const cell = this.find(request.target)
        const { args } = request

        if (
            this.closing
            || !cell
            || !this.isCurrent(cell)
            || cell.environment.state !== 'running'
            || !this.configuration.attach
            || !Array.isArray(args)
            || !args.every(value => typeof value === 'string' && !value.includes('\0'))
        )
            throw new Error('Invalid native attachment')

        const slot = args[0] === 'auth' ? 'probe' : 'attach'

        if (cell[slot])
            throw new Error('Native attachment already started')

        const group = this.configuration.attach(cell.environment, args)
        cell[slot] = group
        writeLine(
            socket,
            {
                ok: true,
                value: null,
            },
        )
        group.child.stdout.on('data', (bytes: Buffer) => {
            if (!writeLine(
                socket,
                {
                    type: 'stdout',
                    data: bytes.toString('base64'),
                },
            ))
                group.child.stdout.pause()
        })
        socket.on('drain', () => group.child.stdout.resume())

        void this.finishAttachment(
            cell,
            slot,
            group,
            socket,
        )

        return group
    }

    private finishAttachment = async (
        cell: Reservation,
        slot: 'attach' | 'probe',
        group: NativeProcessGroup,
        socket: Socket,
    ): Promise<void> => {
        try {
            const code = await group.closed
            await group.stop()

            if (cell[slot] === group)
                cell[slot] = undefined

            if (!socket.destroyed)
                socket.end(`${JSON.stringify({
                    type: 'exit',
                    code,
                })}\n`)
        } catch {
            socket.destroy()
        }
    }

    private connection = (socket: Socket): void => {
        this.sockets.add(socket)
        socket.setEncoding('utf8')
        socket.setTimeout(5_000, () => socket.destroy())
        let buffer = ''
        let requestAccepted = false
        let attachment: NativeProcessGroup | undefined

        socket.on('error', () => socket.destroy())
        socket.on('close', async () => {
            this.sockets.delete(socket)

            try {
                await attachment?.stop()
            } catch {
                // The reservation remains registered for lease cleanup.
            }
        })
        socket.on('data', async (chunk: string) => {
            buffer += chunk

            try {
                for (let newline = buffer.indexOf('\n'); newline >= 0; newline = buffer.indexOf('\n')) {
                    if (newline > MAX_LINE_LENGTH)
                        throw new Error('Native control line too large')

                    const message: unknown = JSON.parse(
                        buffer.slice(0, newline),
                    )
                    buffer = buffer.slice(newline + 1)

                    if (!isRecord(message))
                        throw new Error('Invalid native control message')

                    if (!requestAccepted) {
                        requestAccepted = true

                        if (message.kind === 'attach') {
                            attachment = this.attach(socket, message)
                            socket.setTimeout(0)

                            continue
                        }

                        socket.pause()
                        const value = await this.request(message)
                        socket.end(`${JSON.stringify({
                            ok: true,
                            value,
                        })}\n`)

                        return
                    }

                    this.input(
                        socket,
                        attachment,
                        message,
                    )
                }

                if (buffer.length > MAX_LINE_LENGTH)
                    throw new Error('Native control line too large')
            } catch {
                socket.end('{"ok":false}\n')
            }
        })
    }

    private input = (
        socket: Socket,
        attachment: NativeProcessGroup | undefined,
        message: Record<string, unknown>,
    ): void => {
        if (!attachment)
            throw new Error('Native attachment missing')

        if (message.type === 'end') {
            attachment.child.stdin.end()

            return
        }

        if (
            message.type !== 'stdin'
            || typeof message.data !== 'string'
        )
            throw new Error('Invalid native attachment input')

        if (!attachment.child.stdin.write(
            Buffer.from(message.data, 'base64'),
        )) {
            socket.pause()
            attachment.child.stdin.once('drain', () => socket.resume())
        }
    }
}

export const runNativeEnvironment = async (configuration: Configuration): Promise<void> => {
    const service = new NativeEnvironmentSupervisor(configuration)
    await service.listen()

    const stop = async () => {
        try {
            await service.close()
            process.exit(0)
        } catch {
            process.exit(1)
        }
    }
    process.once('SIGTERM', stop)
    process.once('SIGINT', stop)
}
