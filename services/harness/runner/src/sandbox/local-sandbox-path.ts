import {
    lstat,
    realpath,
} from 'node:fs/promises'
import { posix } from 'node:path'

export const resolveLocalSandboxPath = async (path: string): Promise<string | null> => {
    try {
        return await realpath(path)
    } catch (error) {
        const { code } = error as NodeJS.ErrnoException

        if (
            code === 'ENOENT'
            || code === 'ENOTDIR'
        )
            return null

        throw error
    }
}

// Run only with the same path view as the dedicated daemon. Parent directories
// must be controlled by trusted host operators throughout a workspace grant.
export const readLocalSandboxSourceIdentity = async (path: string): Promise<string | null> => {
    const source = await lstat(path, { bigint: true })

    if (
        !source.isDirectory()
        && !source.isFile()
    )
        return null

    let parent = posix.dirname(path)

    while (parent !== '/') {
        const stat = await lstat(parent)

        if (
            !stat.isDirectory()
            || (stat.mode & 0o022) !== 0
        )
            return null

        parent = posix.dirname(parent)
    }

    return path === (await realpath(path)) ? `${source.dev}:${source.ino}` : null
}
