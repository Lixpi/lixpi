import {
    spawn,
    type ChildProcessWithoutNullStreams,
} from 'node:child_process'
import { createInterface } from 'node:readline'
import {
    deserialize,
    serialize,
} from 'node:v8'
import {
    createHash,
    randomUUID,
} from 'node:crypto'
import {
    chmod,
    mkdir,
    open,
    readFile,
    readdir,
    rename,
    rm,
    stat,
} from 'node:fs/promises'
import {
    createServer,
    type Server,
    type Socket,
} from 'node:net'
import {
    basename,
    dirname,
    join,
} from 'node:path'
import {
    type RunnerTarget,
} from '../runner-protocol.ts'
import {
    SandboxLaunchError,
    type SandboxGrant,
} from './sandbox-types.ts'
import {
    requestSandboxFileLock,
    releaseSandboxFileLock,
    sandboxFileLockHolder,
    type SandboxFileLockClaim,
} from './sandbox-file-locks.ts'
import {
    Workspace9p,
    WORKSPACE_MSIZE,
} from './workspace-9p.ts'
import {
    filesystemError,
    validFileName,
    type FileCommand,
    type FileStat,
} from './workspace-file-io.ts'

export type WorkspaceLockOperation = {
    action: 'list' | 'acquire' | 'release'
    cursor?: string
    resourceId?: string
    path?: string
    requestId?: string
}
export type WorkspaceLockRow = {
    claimId: string
    fileLockId: string
    resourceId: string
    path: string
    participantId: string
    requestId: string
    state: 'held' | 'waiting' | 'released'
    requestedAt?: number
    acquiredAt?: number
    releasedAt?: number
}
type Claim = SandboxFileLockClaim & {
    fileLockId: string
    scope: string
    resourceId: string
    path: string
    participantId: string
}
type Grant = SandboxGrant & {
    identity: string
    rootFileKey?: string
}
type Export = {
    target: RunnerTarget
    grants: Map<string, Grant>
    user: string
    sockets: Set<Socket>
    server: Server
    expiresAt: number
    suspended: boolean
}
const scope = (t: RunnerTarget) => JSON.stringify([t.customerId, t.organizationId, t.workspaceId, t.conversationId, t.sessionGeneration])
const validPath = (path: unknown): path is string =>
    typeof path === 'string' && Buffer.byteLength(path) <= 4095 && (path === '' || path.split('/').every(validFileName))
const invalid = () => new SandboxLaunchError('invalid-request', 'The file lock needs a selected resource, a relative file path and a request ID.')
const denied = () => new SandboxLaunchError('grant-invalid', 'This file is outside the selected writable resources.')

export type WorkspaceWorkerLauncher = (
    grant: Grant,
    user: string,
    instanceId: string,
) => ChildProcessWithoutNullStreams

export const launchWorkspaceWorker = (
    dockerSocket: string,
    image: string,
    runnerId: string,
): WorkspaceWorkerLauncher =>
(
    grant,
    user,
    instanceId,
) =>
    spawn(
        '/usr/bin/docker',
        [
            '--host', `unix://${dockerSocket}`, 'run', '--rm', '--interactive', '--pull', 'never',
            '--name', `lixpi-file-io-${randomUUID()}`, '--label', 'lixpi.sandbox=true',
            '--label', `lixpi.sandbox.runner-id=${runnerId}`, '--label', `lixpi.sandbox.instance-id=${instanceId}`, '--label', 'lixpi.sandbox.file-worker=true',
            '--user', user, '--network', 'none', '--read-only', '--restart', 'no', '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges',
            '--no-healthcheck', '--pids-limit', '16', '--memory', '64m', '--log-driver', 'none',
            '--mount', `type=bind,source=${grant.hostPath},target=/grant,bind-recursive=disabled,bind-propagation=rprivate${grant.access === 'read-only' ? ',readonly' : ''}`,
            '--entrypoint', '/usr/local/bin/node', image, '--experimental-transform-types', '/usr/src/agent-runner/src/sandbox/workspace-file-worker.ts', grant.identity, user,
        ],
        {
            env: { PATH: '/usr/bin:/bin' },
            stdio: ['pipe', 'pipe', 'pipe'],
        },
    )

class FileWorker {
    private readonly child: ChildProcessWithoutNullStreams
    private pending?: {
        resolve: (value: unknown) => void
        reject: (reason: unknown) => void
    }
    constructor(
        launch: WorkspaceWorkerLauncher,
        grant: Grant,
        user: string,
        instanceId: string,
    ) {
        this.child = launch(
            grant,
            user,
            instanceId,
        )
        this.child.stderr.resume()
        this.child.stdin.on('error', () => this.stop())
        const output = createInterface({ input: this.child.stdout })
        output.on('line', line => {
            let message: {
                error?: string
                value?: unknown
            }

            try { message = deserialize(
                Buffer.from(line, 'base64'),
            ) } catch { this.stop()

                return }

            const pending = this.pending
            this.pending = undefined

            if (message.error)
                pending?.reject(
                    filesystemError(message.error),
                )
            else
                pending?.resolve(message.value)
        })
        const failed = () => {
            this.pending?.reject(
                filesystemError('EIO'),
            )
            this.pending = undefined
        }
        this.child.on('error', failed)
        this.child.on('exit', failed)
    }
    execute<T>(command: FileCommand): Promise<T> {
        if (
            this.pending
            || this.child.exitCode !== null
            || this.child.signalCode !== null
            || this.child.stdin.destroyed
        )
            return Promise.reject(
                filesystemError('EIO'),
            )

        return new Promise((resolve, reject) => {
            this.pending = {
                resolve: value => resolve(value as T),
                reject,
            }
            this.child.stdin.write(`${serialize(command).toString('base64')}\n`, error => { if (error)
                this.stop() })
        })
    }
    stop() {
        this.child.stdin.end()
    }
}

export class WorkspaceFilesystem {
    private readonly exports = new Map<string, Export>()
    private queues = new Map<string, Claim[]>()
    private operations = Promise.resolve()
    private healthy = true

    constructor(
        private readonly directory: string,
        private readonly engineDirectory: string,
        private readonly launchWorker: WorkspaceWorkerLauncher,
        private readonly now = Date.now,
    ) {}

    private async serial<T>(operation: () => Promise<T>): Promise<T> {
        const previous = this.operations
        const pending = Promise.withResolvers<void>()
        this.operations = pending.promise
        await previous

        try {
            return await operation()
        } finally {
            pending.resolve()
        }
    }

    async initialize() {
        await mkdir(
            join(this.directory, 'fs'),
            {
                recursive: true,
                mode: 0o700,
            },
        )

        try {
            const state = JSON.parse(await readFile(
                join(this.directory, 'file-locks.json'),
                'utf8',
            ))

            if (
                state.version !== 1
                || !Array.isArray(state.files)
            )
                throw filesystemError('EINVAL')

            this.queues = new Map(state.files)
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'ENOENT')
                throw error
        }
    }

    private async save(queues: Map<string, Claim[]>) {
        const path = join(this.directory, 'file-locks.json')

        try {
            const file = await open(
                `${path}.pending`,
                'w',
                0o600,
            )

            try {
                await file.writeFile(
                    JSON.stringify({
                        version: 1,
                        files: [...queues],
                    }),
                )
                await file.sync()
            } finally {
                await file.close()
            }

            await rename(`${path}.pending`, path)
            const dir = await open(this.directory, 'r')

            try {
                await dir.sync()
            } finally {
                await dir.close()
            }

            this.queues = queues
        } catch (error) {
            this.healthy = false

            throw error
        }
    }

    socketPath(
        instanceId: string,
        engine = false,
    ) {
        const name = createHash('sha256').update(instanceId).digest('hex').slice(0, 24)

        return join(
            engine ? this.engineDirectory : this.directory,
            'fs',
            name,
        )
    }

    async mount(
        target: RunnerTarget,
        grants: SandboxGrant[],
        identities: string[],
        user: string,
        expiresAt: number,
    ) {
        const instanceId = target.instanceId
        const existing = this.exports.get(instanceId)

        if (existing)
            return this.socketPath(instanceId, true)

        if (Buffer.byteLength(
            this.socketPath(instanceId, true),
        ) >= 108)
            throw filesystemError('ENAMETOOLONG')

        const path = this.socketPath(instanceId)
        await rm(path, { force: true })
        const server = createServer(socket => void this.serve(instanceId, socket))
        const resources = await Promise.all(
            grants.map(async (grant, index): Promise<[string, Grant]> => {
                const source = await stat(grant.hostPath, { bigint: true })
                const entry: Grant = {
                    ...grant,
                    identity: identities[index],
                }

                if (source.isFile()) {
                    const parent = await stat(
                        dirname(grant.hostPath),
                        { bigint: true },
                    )
                    const name = basename(grant.hostPath)

                    if (
                        !(await readdir(
                            dirname(grant.hostPath),
                        )).includes(name)
                        || source.nlink !== 1n
                    )
                        throw denied()

                    entry.rootFileKey = `${parent.dev}:${parent.ino}/${name}`
                }

                return [basename(grant.containerPath), entry]
            }),
        )
        const exp: Export = {
            target,
            grants: new Map(resources),
            user,
            expiresAt,
            sockets: new Set(),
            server,
            suspended: false,
        }
        this.exports.set(instanceId, exp)

        try {
            await new Promise<void>((resolve, reject) => {
                server.once('error', reject)
                server.listen(path, resolve)
            })
            await chmod(path, 0o600)
        } catch (error) {
            this.exports.delete(instanceId)
            server.close()

            throw error
        }

        return this.socketPath(instanceId, true)
    }

    private live(exp: Export) {
        if (
            !this.healthy
            || exp.suspended
            || exp.expiresAt <= this.now()
            || this.exports.get(exp.target.instanceId) !== exp
        )
            throw filesystemError('ESTALE')
    }

    private change(
        queues: Map<string, Claim[]>,
        key: string,
        exp: Export,
        resourceId: string,
        path: string,
        requestId: string,
        action: 'acquire' | 'release',
    ) {
        const grant = exp.grants.get(resourceId)

        if (
            !grant
            || grant.access !== 'read-write'
            || !validPath(path)
        )
            throw denied()

        const current = queues.get(key) ?? []
        const ticket = {
            instanceId: exp.target.instanceId,
            requestId,
        }
        const next = action === 'acquire' ? requestSandboxFileLock(
            current,
            ticket,
            this.now(),
        ) : releaseSandboxFileLock(
            current,
            ticket,
            this.now(),
        )

        if (next === current)
            return false

        queues.set(
            key,
            next.map(
                (row, i) => ({
                    ...(current[i] ?? {
                        fileLockId: current[0]?.fileLockId ?? randomUUID(),
                        scope: scope(exp.target),
                        participantId: exp.target.participantId,
                        resourceId,
                        path,
                    }),
                    ...row,
                }),
            ),
        )

        return true
    }

    private rows(target: RunnerTarget): WorkspaceLockRow[] {
        const result: WorkspaceLockRow[] = []

        for (const queue of this.queues.values())
            for (const {
                scope: session,
                instanceId: _id,
                ...row
            } of queue)
                if (session === scope(target))
                    result.push({
                        ...row,
                        claimId: createHash('sha256').update(
                            JSON.stringify([session, row.fileLockId, _id, row.requestId]),
                        ).digest('hex'),
                        fileLockId: createHash('sha256').update(
                            JSON.stringify([session, row.fileLockId]),
                        ).digest('hex'),
                        state: row.releasedAt !== undefined
                            ? 'released'
                            : row.acquiredAt !== undefined
                                ? 'held'
                                : 'waiting',
                    })

        return result
    }

    async control(
        target: RunnerTarget,
        input: WorkspaceLockOperation,
    ): Promise<WorkspaceLockRow[]> {
        return this.serial(async () => {
            if (input.action === 'list')
                return this.rows(target)

            const exp = this.exports.get(target.instanceId)

            if (
                !exp
                || scope(exp.target) !== scope(target)
                || exp.target.participantId !== target.participantId
            )
                throw denied()

            this.live(exp)
            const {
                resourceId,
                path,
                requestId,
            } = input

            if (
                !resourceId
                || !validPath(path)
                || !requestId
                || !/^[A-Za-z0-9][A-Za-z0-9_.:@-]{0,127}$/u.test(requestId)
                || !['acquire','release'].includes(input.action)
            )
                throw invalid()

            const grant = exp.grants.get(resourceId)

            if (
                !grant
                || grant.access !== 'read-write'
            )
                throw denied()

            const prior = [...this.queues].find(
                ([, rows]) => rows.some(
                    row => row.instanceId === target.instanceId && row.resourceId === resourceId && row.path === path && row.requestId === requestId,
                ),
            )
            let key = prior?.[0]

            if (!key) {
                const worker = new FileWorker(
                    this.launchWorker,
                    grant,
                    exp.user,
                    exp.target.instanceId,
                )

                try { key = await this.fileKey(
                    worker,
                    grant,
                    path,
                ) } finally { worker.stop() }
            }

            const next = new Map(this.queues)

            if (this.change(
                next,
                key,
                exp,
                resourceId,
                path,
                requestId,
                input.action,
            ))
                await this.save(next)

            return this.rows(target).filter(
                row => row.participantId === target.participantId && row.resourceId === resourceId && row.path === path && row.requestId === requestId,
            )
        })
    }

    private async fileKey(
        worker: FileWorker,
        grant: Grant,
        path: string,
    ): Promise<string> {
        try {
            const s = await worker.execute<FileStat>({
                op: 'stat',
                path,
            })

            if (
                (Number(s.mode) & 0o170000) !== 0o100000
                || s.nlink !== 1n
            )
                throw denied()
        } catch (error) {
            if (
                (error as NodeJS.ErrnoException).code !== 'ENOENT'
                || !path
            )
                throw error

            // A missing leaf may be locked before creation. Its parent must exist.
            const parent = path.split('/').slice(0, -1).join('/')
            const s = await worker.execute<FileStat>({
                op: 'stat',
                path: parent,
            })

            if ((Number(s.mode) & 0o170000) !== 0o040000)
                throw denied()
        }

        if (!path) {
            if (!grant.rootFileKey)
                throw denied()

            return grant.rootFileKey
        }

        return worker.execute<string>({
            op: 'lock-key',
            path,
        })
    }

    private async serve(
        instanceId: string,
        socket: Socket,
    ) {
        const exp = this.exports.get(instanceId)

        if (
            !exp
            || exp.sockets.size >= 4
        ) {
            socket.destroy()

            return
        }

        const workers = new Map<string, FileWorker>()
        const worker = (resourceId: string) => {
            const grant = exp.grants.get(resourceId)

            if (!grant)
                throw denied()

            let result = workers.get(resourceId)

            if (!result) {
                result = new FileWorker(
                    this.launchWorker,
                    grant,
                    exp.user,
                    exp.target.instanceId,
                )
                workers.set(resourceId, result)
            }

            return result
        }
        const protocol = new Workspace9p({
            resources: [...exp.grants.keys()],
            writable: resource => exp.grants.get(resource)?.access === 'read-write',
            io: async (resource, command) => {
                this.live(exp)

                if (
                    command.op === 'mkdir'
                    || command.op === 'rmdir'
                ) {
                    const key = await worker(resource).execute<string>({
                        op: 'lock-key',
                        path: command.path,
                    })

                    if (sandboxFileLockHolder(this.queues.get(key) ?? []))
                        throw filesystemError('EBUSY')

                    if (command.op === 'rmdir') {
                        const parent = await worker(resource).execute<string>({
                            op: 'directory-key',
                            path: command.path,
                        })

                        for (const [child, queue] of this.queues)
                            if (
                                child.startsWith(`${parent}/`)
                                && sandboxFileLockHolder(queue)
                            )
                                throw filesystemError('EBUSY')
                    }
                }

                return worker(resource).execute(command)
            },
            write: async (
                resource,
                paths,
                expected,
            ) => {
                this.live(exp)
                const next = new Map(this.queues)
                const grant = exp.grants.get(resource)!
                let ticket = ''
                let changed = false

                for (const path of paths) {
                    const key = await this.fileKey(
                        worker(resource),
                        grant,
                        path,
                    )
                    const holder = sandboxFileLockHolder(next.get(key) ?? [])

                    if (
                        expected
                        && (!holder || holder.instanceId !== instanceId || holder.requestId !== expected)
                    )
                        throw filesystemError('ESTALE')

                    if (
                        holder
                        && holder.instanceId !== instanceId
                    )
                        throw filesystemError('EBUSY')

                    ticket = holder?.requestId ?? randomUUID()

                    if (!holder)
                        changed = this.change(
                            next,
                            key,
                            exp,
                            resource,
                            path,
                            ticket,
                            'acquire',
                        ) || changed
                }

                if (changed)
                    await this.save(next)

                return ticket
            },
        })
        exp.sockets.add(socket)

        try {
            let pending = Buffer.alloc(0)

            for await (const chunk of socket) {
                pending = Buffer.concat([pending, chunk])

                while (pending.length >= 4) {
                    const size = pending.readUInt32LE()

                    if (
                        size < 7
                        || size > WORKSPACE_MSIZE
                    )
                        throw filesystemError('EINVAL')

                    if (pending.length < size)
                        break

                    const frame = pending.subarray(0, size)
                    pending = pending.subarray(size)
                    const result = await this.serial(async () => {
                        this.live(exp)

                        return protocol.handle(frame)
                    })

                    if (!socket.write(result))
                        await new Promise<void>((resolve, reject) => {
                            const cleanup = () => {
                                socket.off('drain', drained)
                                socket.off('close', closed)
                            }
                            const drained = () => {
                                cleanup()
                                resolve()
                            }
                            const closed = () => {
                                cleanup()
                                reject(
                                    filesystemError('EIO'),
                                )
                            }
                            socket.once('drain', drained)
                            socket.once('close', closed)
                        })
                }
            }
        } catch {
            socket.destroy()
        } finally {
            exp.sockets.delete(socket)

            for (const child of workers.values())
                child.stop()
        }
    }

    async lease(
        instanceId: string,
        expiresAt: number,
        suspended: boolean,
    ) {
        await this.serial(async () => {
            const exp = this.exports.get(instanceId)

            if (exp) { exp.expiresAt = expiresAt; exp.suspended = suspended }
        })
    }

    async stop(instanceId: string) {
        await this.serial(async () => {
            const exp = this.exports.get(instanceId)

            if (exp) {
                this.exports.delete(instanceId)

                for (const socket of exp.sockets)
                    socket.destroy()

                await new Promise<void>(resolve => exp.server.close(() => resolve()))
            }

            const next = new Map(this.queues)
            let changed = false

            for (const [key, original] of next) {
                let q = original

                for (const row of original)
                    if (
                        row.instanceId === instanceId
                        && row.releasedAt === undefined
                    ) {
                        q = releaseSandboxFileLock(
                            q,
                            row,
                            this.now(),
                        ) as Claim[]
                        changed = true
                    }

                if (q !== original)
                    next.set(key, q)
            }

            if (changed)
                await this.save(next)
        })
    }
}
