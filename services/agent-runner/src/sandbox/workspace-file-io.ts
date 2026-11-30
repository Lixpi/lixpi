import {
    closeSync,
    constants,
    fchmodSync,
    fstatSync,
    fsyncSync,
    ftruncateSync,
    futimesSync,
    lstatSync,
    readFileSync,
    mkdirSync,
    openSync,
    readdirSync,
    readSync,
    renameSync,
    rmdirSync,
    unlinkSync,
    writeSync,
    type BigIntStats,
} from 'node:fs'

class FilesystemError extends Error {
    constructor(readonly code: string) {
        super(code)
    }
}
const mountId = (fd: number) => /^mnt_id:\s*(\d+)$/mu.exec(
    readFileSync(`/proc/self/fdinfo/${fd}`, 'utf8'),
)?.[1]

export const filesystemError = (code: string): Error => new FilesystemError(code)

export const validFileName = (name: string): boolean => name !== '' && name !== '.' && name !== '..' && !/[\/\0]/u.test(name)

type FileHandle = {
    fd: number
    path: string
    writable: boolean
}
export type FileCommand =
    | {
        op: 'directory-key' | 'lock-key' | 'root' | 'stat' | 'list' | 'mkdir' | 'unlink' | 'rmdir'
        path: string
    }
    | {
        op: 'open'
        path: string
        flags: number
        create: boolean
        mode: number
    }
    | {
        op: 'read'
        handle: number
        length: number
        offset: number
    }
    | {
        op: 'write'
        handle: number
        data: Buffer
        offset: number
    }
    | {
        op: 'close' | 'sync'
        handle: number
    }
    | {
        op: 'rename'
        path: string
        destination: string
    }
    | {
        op: 'setattr'
        path: string
        handle?: number
        size?: number
        mode?: number
        atime?: number
        mtime?: number
    }

export type FileStat = {
    ino: bigint
    mode: bigint
    uid: bigint
    gid: bigint
    nlink: bigint
    size: bigint
    blocks: bigint
    atimeNs: bigint
    mtimeNs: bigint
    ctimeNs: bigint
}

const metadata = (s: BigIntStats): FileStat => ({
    ino: s.ino,
    mode: s.mode,
    uid: s.uid,
    gid: s.gid,
    nlink: s.nlink,
    size: s.size,
    blocks: s.blocks,
    atimeNs: s.atimeNs,
    mtimeNs: s.mtimeNs,
    ctimeNs: s.ctimeNs,
})

const directoryFlags = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW
const noFollow = constants.O_NOFOLLOW | constants.O_NONBLOCK

// Runs in a child with the workload's uid/gid, no supplementary groups and
// no capabilities. Pin every directory while resolving a name, including
// during rename. Agents never receive these host file descriptors.
export class WorkspaceFileIO {
    private readonly root: number
    private readonly rootStat: BigIntStats
    private readonly mount: string
    private readonly handles = new Map<number, FileHandle>()

    constructor(
        source: string,
        identity: string,
    ) {
        this.root = openSync(source, constants.O_RDONLY | noFollow)
        const mount = mountId(this.root)

        if (!mount)
            throw filesystemError('EIO')

        this.mount = mount
        this.rootStat = fstatSync(this.root, { bigint: true })

        if (`${this.rootStat.dev}:${this.rootStat.ino}` !== identity)
            throw filesystemError('ESTALE')
    }

    private entry<T>(
        path: string,
        operation: (at: string) => T,
    ): T {
        if (path === '')
            return operation(`/proc/self/fd/${this.root}`)

        const parts = path.split('/')

        if (
            !this.rootStat.isDirectory()
            || !parts.every(validFileName)
        )
            throw filesystemError('EINVAL')

        let parent = this.root

        try {
            for (const part of parts.slice(0, -1)) {
                if (!readdirSync(`/proc/self/fd/${parent}`).includes(part))
                    throw filesystemError('ENOENT')

                const child = openSync(`/proc/self/fd/${parent}/${part}`, directoryFlags)

                if (parent !== this.root)
                    closeSync(parent)

                parent = child

                if (mountId(parent) !== this.mount)
                    throw filesystemError('EXDEV')
            }

            const name = parts.at(-1)!
            const at = `/proc/self/fd/${parent}/${name}`
            const stat = lstatSync(
                at,
                {
                    bigint: true,
                    throwIfNoEntry: false,
                },
            )

            if (
                stat
                && (stat.dev !== this.rootStat.dev || (!stat.isFile() && !stat.isDirectory()) || (stat.isFile() && stat.nlink !== 1n))
            )
                throw filesystemError('EACCES')

            // Reject alternate spellings on case-folding backing filesystems.
            if (stat) {
                // Linux O_PATH pins the entry without reading or opening a special device.
                const pin = openSync(at, 0x200000 | constants.O_NOFOLLOW)

                try {
                    if (mountId(pin) !== this.mount)
                        throw filesystemError('EXDEV')
                } finally {
                    closeSync(pin)
                }
            }

            if (
                stat
                && !readdirSync(`/proc/self/fd/${parent}`).includes(name)
            )
                throw filesystemError('ENOENT')

            return operation(at)
        } finally {
            if (parent !== this.root)
                closeSync(parent)
        }
    }

    private stat(path: string): BigIntStats {
        return path === '' ? fstatSync(this.root, { bigint: true })
            : this.entry(path, at => lstatSync(at, { bigint: true }))
    }

    private opened(
        id: number,
        forWrite = false,
    ): FileHandle {
        const file = this.handles.get(id)

        if (!file)
            throw filesystemError('EBADF')

        if (forWrite) {
            const current = this.stat(file.path)
            const opened = fstatSync(file.fd, { bigint: true })

            if (
                !file.writable
                || opened.nlink !== 1n
                || current.dev !== opened.dev
                || current.ino !== opened.ino
            )
                throw filesystemError('ESTALE')
        }

        return file
    }

    execute(command: FileCommand): unknown {
        switch (command.op) {
            case 'directory-key': {
                const stat = this.stat(command.path)

                if (!stat.isDirectory())
                    throw filesystemError('ENOTDIR')

                return `${stat.dev}:${stat.ino}`
            }
            case 'lock-key': {
                if (!command.path)
                    throw filesystemError('EINVAL')

                return this.entry(command.path, at => {
                    const parent = fstatSync(
                        Number(at.split('/')[4]),
                        { bigint: true },
                    )

                    return `${parent.dev}:${parent.ino}/${command.path.split('/').at(-1)}`
                })
            }
            case 'root':
            case 'stat':
                return metadata(
                    this.stat(command.path),
                )
            case 'list':
                return this.entry(
                    command.path,
                    at => readdirSync(at).flatMap(name => {
                        const path = command.path ? `${command.path}/${name}` : name

                        try { return [{
                            name,
                            stat: metadata(
                                this.stat(path),
                            ),
                        }] } catch { return [] }
                    }),
                )
            case 'open': {
                if (this.handles.size >= 1024)
                    throw filesystemError('EMFILE')

                const writable = (command.flags & 3) !== 0
                const flags = command.flags & (3 | constants.O_APPEND | constants.O_DIRECTORY)

                if (
                    (!writable && command.flags & constants.O_TRUNC)
                    || (flags & 3) === 3
                )
                    throw filesystemError('EINVAL')

                const fd = this.entry(
                    command.path,
                    at => openSync(
                        at,
                        flags | (command.path ? noFollow : 0) | (command.create ? constants.O_CREAT | constants.O_EXCL : 0),
                        command.mode & 0o777,
                    ),
                )

                try {
                    const stat = fstatSync(fd, { bigint: true })

                    if (
                        !(stat.isFile() || (stat.isDirectory() && !writable))
                        || (stat.isFile() && stat.nlink !== 1n)
                        || mountId(fd) !== this.mount
                    )
                        throw filesystemError('EACCES')

                    if (command.flags & constants.O_TRUNC)
                        ftruncateSync(fd, 0)

                    this.handles.set(
                        fd,
                        {
                            fd,
                            path: command.path,
                            writable,
                        },
                    )

                    return {
                        handle: fd,
                        stat: metadata(stat),
                    }
                } catch (error) {
                    closeSync(fd)

                    throw error
                }
            }
            case 'read': {
                const result = Buffer.alloc(command.length)

                return result.subarray(
                    0,
                    readSync(
                        this.opened(command.handle).fd,
                        result,
                        0,
                        result.length,
                        command.offset,
                    ),
                )
            }
            case 'write':
                return writeSync(
                    this.opened(command.handle, true).fd,
                    command.data,
                    0,
                    command.data.length,
                    command.offset,
                )
            case 'sync':
                return fsyncSync(this.opened(command.handle).fd)
            case 'close': {
                const file = this.opened(command.handle)
                this.handles.delete(command.handle)

                return closeSync(file.fd)
            }
            case 'mkdir':
                return this.entry(command.path, at => mkdirSync(at, { mode: 0o755 }))
            case 'rmdir':
                return this.entry(command.path, at => rmdirSync(at))
            case 'unlink':
                return this.entry(command.path, at => unlinkSync(at))
            case 'rename': {
                if (!this.stat(command.path).isFile())
                    throw filesystemError('EISDIR')

                return this.entry(command.path, source => this.entry(command.destination, target => renameSync(source, target)))
            }
            case 'setattr': {
                const ownFd = command.handle === undefined
                const fd = command.handle !== undefined ? this.opened(command.handle, true).fd
                    : this.entry(command.path, at => openSync(at, constants.O_WRONLY | (command.path ? noFollow : 0)))

                try {
                    const s = fstatSync(fd)

                    if (
                        !s.isFile()
                        || s.nlink !== 1
                    )
                        throw filesystemError('EACCES')

                    if (command.size !== undefined)
                        ftruncateSync(fd, command.size)

                    if (command.mode !== undefined)
                        fchmodSync(fd, command.mode & 0o777)

                    if (
                        command.atime !== undefined
                        || command.mtime !== undefined
                    )
                        futimesSync(
                            fd,
                            command.atime ?? s.atimeMs / 1000,
                            command.mtime ?? s.mtimeMs / 1000,
                        )
                } finally {
                    if (ownFd)
                        closeSync(fd)
                }
            }
        }
    }
}
