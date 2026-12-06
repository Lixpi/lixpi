import { randomUUID } from 'node:crypto'
import {
    chmod,
    lstat,
    mkdir,
    readFile,
    readdir,
    rename,
    rm,
    writeFile,
} from 'node:fs/promises'
import { join } from 'node:path'
import {
    type AgentEnvironment as GraphClient,
} from '@lixpi/agent-runtime/environment/client'
import {
    type AgentGraphExecutor,
    type AgentInputExecutor,
} from '@lixpi/agent-runtime/run'
import {
    isAgentEnvironment,
    type AgentEnvironment,
    type AgentEnvironmentControl,
} from '@lixpi/agent-runtime/wire'
import {
    type DockerSandboxEngine,
} from './sandbox-engine.ts'
import {
    type SandboxRunnerConfig,
} from './sandbox-types.ts'

type Options = {
    engine: Pick<DockerSandboxEngine, 'workspaceFilesystemRuntime' | 'graphEnvironmentImage' | 'launchGraphEnvironment' | 'removeGraphEnvironment'>
    runnerId: string
    directory: string
    sharedSocket?: string
    image: string
    limits: SandboxRunnerConfig['limits']
    capacity: number
    leaseMs: number
    stop: AbortSignal
    connect: (
        socket: string,
        stop: AbortSignal,
    ) => GraphClient
}

type Lease = {
    expiresAt: number
    active: number
    confirmed?: true
    preparing?: true
    retiring?: true
    client?: Promise<GraphClient>
    pendingWrite?: Promise<void>
    cleanup?: Promise<void>
}

const participantKey = /^[a-f0-9]{64}$/u
const graphSocket = 'agent.sock'
const startupTimeoutMs = 12_000
const unavailable = () => new Error('AGENT_ENVIRONMENT_UNAVAILABLE')

const existingFile = async (path: string) => {
    try {
        return await lstat(path)
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT')
            throw error

        return undefined
    }
}

// The runner owns leases and the Docker boundary. The service owns graph workers.
export class GraphEnvironments {
    private readonly leases = new Map<string, Lease>()
    private readonly root: string
    private image?: Promise<string>
    private sharedClient?: GraphClient

    constructor(private readonly options: Options) {
        if (
            !Number.isSafeInteger(options.capacity)
            || options.capacity < 1
            || options.capacity > 32
        )
            throw new Error('AGENT_ENVIRONMENT_CAPACITY_INVALID')

        this.root = join(options.directory, 'graph-environments')
    }

    initialize = async (): Promise<void> => {
        await this.ensureDirectory(this.root)

        for (const entry of await readdir(this.root, { withFileTypes: true })) {
            if (
                !entry.isDirectory()
                || !participantKey.test(entry.name)
            )
                continue

            const file = join(
                this.root,
                entry.name,
                'lease',
            )
            const info = await existingFile(file)
            const confirm = await existingFile(
                join(
                    this.root,
                    entry.name,
                    'confirmed',
                ),
            )

            const savedExpiry = info?.isFile()
                && info.uid === 0
                && info.gid === 0
                && (info.mode & 0o777) === 0o640
                ? Number(await readFile(file, 'utf8'))
                : 0
            const expiresAt = Number.isSafeInteger(savedExpiry)
                && savedExpiry <= Date.now() + this.options.leaseMs
                ? savedExpiry
                : 0
            this.leases.set(
                entry.name,
                {
                    expiresAt,
                    active: 0,
                    ...(confirm?.isFile() && confirm.uid === 0 && confirm.gid === 0 && (confirm.mode & 0o777) === 0o600 && { confirmed: true }),
                },
            )
        }

        await this.maintain()
    }

    ready = async (signal: AbortSignal): Promise<void> => {
        this.sharedClient = this.options.sharedSocket
            ? await this.openClient(this.options.sharedSocket, signal)
            : await this.launch('shared', signal)
    }

    get sharedReady(): boolean {
        return this.sharedClient !== undefined
    }

    get dedicatedFreeSlots(): number {
        return this.options.capacity - this.leases.size
    }

    control = async (
        request: AgentEnvironmentControl,
        accepting: boolean,
    ): Promise<{ ok: boolean }> => {
        if (!isAgentEnvironment(request.environment))
            return { ok: false }

        try {
            if (request.kind !== 'agent-environment-release') {
                if (!accepting)
                    return { ok: false }

                const { lease } = await this.acquire(
                    request.environment,
                    AbortSignal.timeout(startupTimeoutMs),
                )

                if (
                    lease
                    && request.kind === 'agent-environment-confirm'
                )
                    await this.confirm(request.environment.participantKey, lease)

                return { ok: true }
            }

            if (request.environment.isolation === 'shared')
                return { ok: true }

            const key = request.environment.participantKey
            const lease = this.leases.get(key)

            if (!lease) {
                await this.options.engine.removeGraphEnvironment(this.options.runnerId, key)

                return { ok: true }
            }

            lease.retiring = true

            if (
                lease.active
                || lease.preparing
                || lease.pendingWrite
            )
                return { ok: false }

            await this.expire(key, lease)

            return { ok: true }
        } catch {
            return { ok: false }
        }
    }

    prepare = async (
        environment: AgentEnvironment,
        signal: AbortSignal,
    ): Promise<void> => void (await this.acquire(environment, signal))

    readonly graph: AgentGraphExecutor = (
        manifest,
        call,
        signal,
    ) => this.execute(
        manifest.environment,
        signal,
        client => client.graph(
            manifest,
            call,
            signal,
        ),
    )

    readonly input: AgentInputExecutor = (
        manifest,
        call,
        signal,
    ) => this.execute(
        manifest.environment,
        signal,
        client => client.input(
            manifest,
            call,
            signal,
        ),
    )

    maintain = async (keepIdle = false): Promise<void> => {
        await Promise.all(
            [...this.leases.entries()].map(async ([key, lease]) => {
                if (
                    keepIdle
                    && lease.confirmed
                    && !lease.client
                    && !lease.retiring
                    && lease.expiresAt > Date.now()
                ) {
                    await this.acquire(
                        {
                            participantKey: key,
                            isolation: 'dedicated',
                        },
                        this.options.stop,
                    )

                    return
                }

                if (
                    lease.active
                    || lease.preparing
                    || (keepIdle && lease.confirmed && lease.client && !lease.retiring && lease.expiresAt > Date.now())
                ) {
                    await this.renew(key, lease)

                    return
                }

                if (
                    !lease.pendingWrite
                    && (lease.retiring || lease.expiresAt <= Date.now())
                )
                    await this.expire(key, lease)
            }),
        )
    }

    private async execute<T>(
        environment: AgentEnvironment,
        signal: AbortSignal,
        invoke: (client: GraphClient) => Promise<T>,
    ): Promise<T> {
        const {
            client,
            lease,
        } = await this.acquire(environment, signal)
        signal.throwIfAborted()

        if (lease)
            lease.active++

        try {
            if (lease)
                await this.confirm(environment.participantKey, lease)

            return await invoke(client)
        } catch (error) {
            if (
                lease
                && !signal.aborted
                && error instanceof Error
                && error.message === 'AGENT_ENVIRONMENT_UNAVAILABLE'
            )
                lease.client = undefined
            else if (
                environment.isolation === 'shared'
                && !signal.aborted
                && error instanceof Error
                && error.message === 'AGENT_ENVIRONMENT_UNAVAILABLE'
            )
                this.sharedClient = undefined

            throw error
        } finally {
            if (lease)
                lease.active--
        }
    }

    private async confirm(
        key: string,
        lease: Lease,
    ): Promise<void> {
        if (lease.confirmed)
            return

        if (lease.retiring)
            throw unavailable()

        lease.active++

        try {
            const file = join(
                this.root,
                key,
                'confirmed',
            )

            try {
                await writeFile(
                    file,
                    '',
                    {
                        flag: 'wx',
                        mode: 0o600,
                    },
                )
            } catch (error) {
                if ((error as NodeJS.ErrnoException).code !== 'EEXIST')
                    throw error

                const info = await lstat(file)

                if (
                    !info.isFile()
                    || info.uid !== 0
                    || info.gid !== 0
                    || (info.mode & 0o777) !== 0o600
                )
                    throw unavailable()
            }

            lease.confirmed = true
        } finally {
            lease.active--
        }
    }

    private async acquire(
        environment: AgentEnvironment,
        signal: AbortSignal,
    ): Promise<{
        client: GraphClient
        lease?: Lease
    }> {
        signal.throwIfAborted()

        if (environment.isolation === 'shared') {
            if (!this.sharedClient)
                throw unavailable()

            return { client: this.sharedClient }
        }

        const key = environment.participantKey

        if (!participantKey.test(key))
            throw unavailable()

        let lease = this.leases.get(key)

        if (lease?.retiring)
            throw unavailable()

        if (
            lease?.cleanup
            || (lease && !lease.active && !lease.preparing && lease.expiresAt <= Date.now())
        ) {
            await lease.pendingWrite
            await this.expire(key, lease)

            return await this.acquire(environment, signal)
        }

        if (!lease) {
            if (this.leases.size >= this.options.capacity)
                throw unavailable()

            lease = {
                expiresAt: Date.now() + this.options.leaseMs,
                active: 0,
            }
            this.leases.set(key, lease)
        }

        const owned = lease

        if (!owned.client) {
            owned.preparing = true
            owned.client = (async () => {
                try {
                    await this.ensureDirectory(
                        join(this.root, key),
                    )
                    await this.renew(
                        key,
                        owned,
                        true,
                    )

                    return await this.launch(key, this.options.stop)
                } catch (error) {
                    owned.client = undefined

                    throw error
                } finally {
                    owned.preparing = undefined
                }
            })()
        }

        const client = await owned.client
        signal.throwIfAborted()
        await this.renew(key, owned)

        return {
            client,
            lease: owned,
        }
    }

    private async ensureDirectory(
        path: string,
        mode = 0o750,
    ): Promise<void> {
        await mkdir(
            path,
            {
                recursive: true,
                mode,
            },
        )
        const info = await lstat(path)

        if (
            !info.isDirectory()
            || info.uid !== 0
            || info.gid !== 0
        )
            throw unavailable()

        await chmod(path, mode)
    }

    private async launch(
        key: string,
        signal: AbortSignal,
    ): Promise<GraphClient> {
        const directory = join(this.root, key)
        await this.ensureDirectory(directory)
        await this.ensureDirectory(
            join(directory, 'control'),
            0o770,
        )
        const pendingImage = (this.image ??= this.options.engine.graphEnvironmentImage(this.options.image))
        let image: string

        try {
            image = await pendingImage
        } catch (error) {
            if (this.image === pendingImage)
                this.image = undefined

            throw error
        }

        const { engineDirectory } = await this.options.engine.workspaceFilesystemRuntime(directory)
        await this.options.engine.launchGraphEnvironment({
            runnerId: this.options.runnerId,
            key,
            image,
            engineDirectory,
            limits: this.options.limits,
            capacity: this.options.capacity,
        })

        return await this.openClient(
            join(
                directory,
                'control',
                graphSocket,
            ),
            signal,
        )
    }

    private async openClient(
        socket: string,
        signal: AbortSignal,
    ): Promise<GraphClient> {
        signal.throwIfAborted()
        const startup = new AbortController()
        const abort = (): void => void startup.abort(signal.reason)
        const timeout = setTimeout(
            () => startup.abort(
                unavailable(),
            ),
            startupTimeoutMs,
        )
        signal.addEventListener(
            'abort',
            abort,
            { once: true },
        )
        const client = this.options.connect(
            socket,
            AbortSignal.any([this.options.stop, startup.signal]),
        )

        try {
            await client.ready

            return client
        } finally {
            clearTimeout(timeout)
            signal.removeEventListener('abort', abort)
        }
    }

    private async renew(
        key: string,
        lease: Lease,
        force = false,
    ): Promise<void> {
        if (lease.pendingWrite) {
            await lease.pendingWrite

            return
        }

        if (
            !force
            && lease.expiresAt - Date.now() >= this.options.leaseMs / 2
        )
            return

        const expiry = Date.now() + this.options.leaseMs
        const directory = join(this.root, key)
        const temp = join(directory, `lease-${randomUUID()}`)
        lease.pendingWrite = (async () => {
            try {
                await writeFile(
                    temp,
                    String(expiry),
                    {
                        flag: 'wx',
                        mode: 0o640,
                    },
                )
                await chmod(temp, 0o640)
                await rename(
                    temp,
                    join(directory, 'lease'),
                )
                lease.expiresAt = expiry
            } finally {
                await rm(temp, { force: true })
                lease.pendingWrite = undefined
            }
        })()

        await lease.pendingWrite
    }

    private async expire(
        key: string,
        lease: Lease,
    ): Promise<void> {
        if (
            lease.active
            || lease.preparing
            || lease.pendingWrite
        )
            return

        lease.cleanup ??= (async () => {
            try {
                await this.options.engine.removeGraphEnvironment(this.options.runnerId, key)
                await rm(
                    join(this.root, key),
                    {
                        recursive: true,
                        force: true,
                    },
                )
                this.leases.delete(key)
            } finally {
                lease.cleanup = undefined
            }
        })()

        await lease.cleanup
    }
}
