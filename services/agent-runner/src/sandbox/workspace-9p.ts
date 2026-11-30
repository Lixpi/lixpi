import { constants } from 'node:fs'
import { constants as osConstants } from 'node:os'
import { createHash } from 'node:crypto'
import {
    filesystemError,
    validFileName,
    type FileCommand,
    type FileStat,
} from './workspace-file-io.ts'

// Linux 9P2000.L. Mount with cache=none,directio so every modifying syscall
// reaches this server, including writes through descriptors opened before a handoff.
export const WORKSPACE_MSIZE = 128 * 1024
const empty = Buffer.alloc(0)
const u8 = (v: number) => Buffer.from([v])
const u16 = (v: number) => {
    const b = Buffer.alloc(2)
    b.writeUInt16LE(v)

    return b
}
const u32 = (v: number | bigint) => {
    const b = Buffer.alloc(4)
    b.writeUInt32LE(
        Number(v),
    )

    return b
}
const u64 = (v: number | bigint) => {
    const b = Buffer.alloc(8)
    b.writeBigUInt64LE(
        BigInt(v),
    )

    return b
}
const str = (v: string) => Buffer.concat([u16(
    Buffer.byteLength(v),
), Buffer.from(v)])
const cat = (...parts: Buffer[]) => Buffer.concat(parts)
const directory = (s: FileStat) => (Number(s.mode) & 0o170000) === 0o040000
const virtualRoot: FileStat = {
    ino: 1n,
    mode: 0o40555n,
    uid: 0n,
    gid: 0n,
    nlink: 2n,
    size: 0n,
    blocks: 0n,
    atimeNs: 0n,
    mtimeNs: 0n,
    ctimeNs: 0n,
}
const MAX_FIDS = 4096

class Reader {
    private index = 7
    constructor(private readonly data: Buffer) {}
    u16() {
        const n = this.data.readUInt16LE(this.index)
        this.index += 2

        return n
    }
    u32() {
        const n = this.data.readUInt32LE(this.index)
        this.index += 4

        return n
    }
    u64() {
        const n = this.data.readBigUInt64LE(this.index)
        this.index += 8

        return n
    }
    bytes(n: number) {
        if (this.index + n > this.data.length)
            throw filesystemError('EINVAL')

        const value = this.data.subarray(this.index, this.index + n)
        this.index += n

        return value
    }
    string() {
        return new TextDecoder('utf-8', { fatal: true }).decode(
            this.bytes(
                this.u16(),
            ),
        )
    }
    offset() {
        const value = Number(
            this.u64(),
        )

        if (!Number.isSafeInteger(value))
            throw filesystemError('EOVERFLOW')

        return value
    }
}

type Fid = {
    resource?: string
    path: string
    handle?: number
    ticket?: string
}
export type WorkspaceConnection = {
    resources: string[]
    io: <T>(
        resource: string,
        command: FileCommand,
    ) => Promise<T>
    write: (
        resource: string,
        paths: string[],
        existingTicket?: string,
    ) => Promise<string>
    writable: (resource: string) => boolean
}

const qid = (
    resource: string | undefined,
    stat: FileStat,
) => cat(
    u8(directory(stat) ? 128 : 0),
    u32(0),
    resource
        ? createHash('sha256').update(`${resource}:${stat.ino}`).digest().subarray(0, 8) : u64(1),
)
const time = (ns: bigint) => cat(
    u64(ns / 1000000000n),
    u64(ns % 1000000000n),
)
const response = (
    type: number,
    tag: number,
    payload: Buffer,
) => cat(
    u32(payload.length + 7),
    u8(type),
    u16(tag),
    payload,
)

export class Workspace9p {
    private readonly fids = new Map<number, Fid>()
    private maxSize = WORKSPACE_MSIZE
    constructor(private readonly backend: WorkspaceConnection) {}

    private fid(id: number): Fid {
        const fid = this.fids.get(id)

        if (!fid)
            throw filesystemError('EBADF')

        return fid
    }

    private assign(
        id: number,
        node: Fid,
    ) {
        if (
            this.fids.has(id)
            || this.fids.size >= MAX_FIDS
        )
            throw filesystemError('EMFILE')

        this.fids.set(id, node)
    }

    private child(
        parent: Fid,
        name: string,
    ): Fid {
        if (!validFileName(name))
            throw filesystemError('EINVAL')

        if (parent.resource)
            return {
                resource: parent.resource,
                path: parent.path ? `${parent.path}/${name}` : name,
            }

        if (!this.backend.resources.includes(name))
            throw filesystemError('ENOENT')

        return {
            resource: name,
            path: '',
        }
    }

    private stat(fid: Fid): Promise<FileStat> {
        return fid.resource ? this.backend.io(
            fid.resource,
            {
                op: 'stat',
                path: fid.path,
            },
        ) : Promise.resolve(virtualRoot)
    }

    private async lock(
        fid: Fid,
        paths: string[],
        ticket?: string,
    ) {
        if (
            !fid.resource
            || !this.backend.writable(fid.resource)
        )
            throw filesystemError('EROFS')

        return this.backend.write(
            fid.resource,
            paths,
            ticket,
        )
    }

    async handle(frame: Buffer): Promise<Buffer> {
        const type = frame.readUInt8(4)
        const tag = frame.readUInt16LE(5)

        try {
            if (frame.length > this.maxSize)
                throw filesystemError('E2BIG')

            const bytes = await this.execute(
                type,
                new Reader(frame),
            )

            if (bytes.length + 7 > this.maxSize)
                throw filesystemError('E2BIG')

            return response(
                type + 1,
                tag,
                bytes,
            )
        } catch (error) {
            const code = (error as NodeJS.ErrnoException).code ?? 'EIO'
            const errno = osConstants.errno[code as keyof typeof osConstants.errno] ?? osConstants.errno.EIO

            return response(
                7,
                tag,
                u32(errno),
            )
        }
    }

    private async execute(
        type: number,
        r: Reader,
    ): Promise<Buffer> {
        if (type === 100) {
            if (this.fids.size)
                throw filesystemError('EBUSY')

            this.maxSize = Math.min(
                WORKSPACE_MSIZE,
                r.u32(),
            )

            return cat(
                u32(this.maxSize),
                str(r.string() === '9P2000.L' ? '9P2000.L' : 'unknown'),
            )
        }

        if (type === 108)
            return empty

        const id = r.u32()

        if (type === 104) {
            this.assign(id, { path: '' })

            return qid(undefined, virtualRoot)
        }

        const fid = this.fid(id)
        const resource = fid.resource

        switch (type) {
            case 110: {
                const nextId = r.u32()
                const count = r.u16()

                if (
                    count > 16
                    || fid.handle !== undefined
                )
                    throw filesystemError('EINVAL')

                let node: Fid = {
                    resource,
                    path: fid.path,
                }
                const ids = []

                for (let i = 0; i < count; i++) {
                    node = this.child(
                        node,
                        r.string(),
                    )
                    ids.push(
                        qid(node.resource, await this.stat(node)),
                    )
                }

                if (id === nextId)
                    this.fids.set(id, node)
                else
                    this.assign(nextId, node)

                return cat(
                    u16(count),
                    ...ids,
                )
            }
            case 24: {
                const s = await this.stat(fid)

                return cat(
                    u64(0x7ff),
                    qid(resource, s),
                    u32(s.mode),
                    u32(s.uid),
                    u32(s.gid),
                    u64(s.nlink),
                    u64(0),
                    u64(s.size),
                    u64(4096),
                    u64(s.blocks),
                    time(s.atimeNs),
                    time(s.mtimeNs),
                    time(s.ctimeNs),
                    Buffer.alloc(32),
                )
            }
            case 12:
            case 14: {
                if (fid.handle !== undefined)
                    throw filesystemError('EBADF')

                const create = type === 14
                const node = create ? this.child(
                    fid,
                    r.string(),
                ) : fid
                const flags = r.u32()
                const mode = create ? r.u32() : 0

                if (!node.resource) {
                    if (
                        create
                        || flags & (3 | constants.O_TRUNC)
                    )
                        throw filesystemError('EROFS')

                    return cat(
                        qid(undefined, virtualRoot),
                        u32(0),
                    )
                }

                if (
                    create
                    && !fid.resource
                )
                    throw filesystemError('EROFS')

                const writable = create || !!(flags & (3 | constants.O_TRUNC))
                const ticket = writable ? await this.lock(node, [node.path]) : undefined
                const opened = await this.backend.io<{
                    handle: number
                    stat: FileStat
                }>(
                    node.resource,
                    {
                        op: 'open',
                        path: node.path,
                        flags,
                        mode,
                        create,
                    },
                )
                this.fids.set(
                    id,
                    {
                        ...node,
                        handle: opened.handle,
                        ticket,
                    },
                )

                return cat(
                    qid(node.resource, opened.stat),
                    u32(0),
                )
            }
            case 116:
            case 118: {
                const offset = r.offset()
                const length = r.u32()

                if (
                    !resource
                    || fid.handle === undefined
                    || length > this.maxSize - 11
                )
                    throw filesystemError('EINVAL')

                if (type === 116) {
                    const data = await this.backend.io<Buffer>(
                        resource,
                        {
                            op: 'read',
                            handle: fid.handle,
                            length,
                            offset,
                        },
                    )

                    return cat(
                        u32(data.length),
                        data,
                    )
                }

                if (!fid.ticket)
                    throw filesystemError('EBADF')

                await this.lock(
                    fid,
                    [fid.path],
                    fid.ticket,
                )

                return u32(await this.backend.io<number>(
                    resource,
                    {
                        op: 'write',
                        handle: fid.handle,
                        data: r.bytes(length),
                        offset,
                    },
                ))
            }
            case 40: {
                const offset = r.offset()
                const max = Math.min(
                    r.u32(),
                    this.maxSize - 11,
                )
                const entries = resource ? await this.backend.io<Array<{
                    name: string
                    stat: FileStat
                }>>(
                    resource,
                    {
                        op: 'list',
                        path: fid.path,
                    },
                )
                    : await Promise.all(
                        this.backend.resources.map(
                            async name => ({
                                name,
                                stat: await this.stat({
                                    resource: name,
                                    path: '',
                                }),
                            }),
                        ),
                    )
                const data = []
                let bytes = 0

                for (let i = offset; i < entries.length; i++) {
                    const entry = entries[i]
                    const record = cat(
                        qid(resource ?? entry.name, entry.stat),
                        u64(i + 1),
                        u8(directory(entry.stat) ? 4 : 8),
                        str(entry.name),
                    )

                    if (bytes + record.length > max)
                        break

                    bytes += record.length
                    data.push(record)
                }

                return cat(
                    u32(bytes),
                    ...data,
                )
            }
            case 120:
                this.fids.delete(id)

                if (
                    resource
                    && fid.handle !== undefined
                )
                    await this.backend.io(
                        resource,
                        {
                            op: 'close',
                            handle: fid.handle,
                        },
                    )

                return empty
            case 50:
                if (
                    resource
                    && fid.handle !== undefined
                )
                    await this.backend.io(
                        resource,
                        {
                            op: 'sync',
                            handle: fid.handle,
                        },
                    )

                return empty
            case 26: {
                const mask = r.u32()
                const mode = r.u32()
                r.u32()
                r.u32()
                const size = r.offset()
                const atime = r.offset() + r.offset() / 1e9
                const mtime = r.offset() + r.offset() / 1e9

                if (
                    !resource
                    || (mask & ~0x1f9) !== 0
                )
                    throw filesystemError('EOPNOTSUPP')

                if (directory(await this.stat(fid)))
                    throw filesystemError('EISDIR')

                await this.lock(
                    fid,
                    [fid.path],
                    fid.ticket,
                )
                await this.backend.io(
                    resource,
                    {
                        op: 'setattr',
                        path: fid.path,
                        handle: fid.handle,
                        ...(mask & 1 && { mode }),
                        ...(mask & 8 && { size }),
                        ...(mask & 16 && { atime: mask & 128 ? atime : Date.now()/1000 }),
                        ...(mask & 32 && { mtime: mask & 256 ? mtime : Date.now()/1000 }),
                    },
                )

                return empty
            }
            case 72: {
                if (
                    !resource
                    || !this.backend.writable(resource)
                )
                    throw filesystemError('EROFS')

                const node = this.child(
                    fid,
                    r.string(),
                )
                await this.backend.io(
                    resource,
                    {
                        op: 'mkdir',
                        path: node.path,
                    },
                )

                return qid(resource, await this.stat(node))
            }
            case 74: {
                const source = this.child(
                    fid,
                    r.string(),
                )
                const destination = this.child(
                    this.fid(
                        r.u32(),
                    ),
                    r.string(),
                )

                if (
                    !resource
                    || destination.resource !== resource
                )
                    throw filesystemError('EXDEV')

                if (directory(await this.stat(source)))
                    throw filesystemError('EISDIR')

                await this.lock(source, [source.path, destination.path])
                await this.backend.io(
                    resource,
                    {
                        op: 'rename',
                        path: source.path,
                        destination: destination.path,
                    },
                )

                return empty
            }
            case 76: {
                if (
                    !resource
                    || !this.backend.writable(resource)
                )
                    throw filesystemError('EROFS')

                const child = this.child(
                    fid,
                    r.string(),
                )
                const isDir = !!(r.u32() & 0x200)

                if (!isDir) {
                    if (directory(await this.stat(child)))
                        throw filesystemError('EISDIR')

                    await this.lock(child, [child.path])
                }

                await this.backend.io(
                    resource,
                    {
                        op: isDir ? 'rmdir' : 'unlink',
                        path: child.path,
                    },
                )

                return empty
            }
            default:
                throw filesystemError('EOPNOTSUPP')
        }
    }
}
