import { randomUUID } from 'node:crypto'
import {
    lstat,
    open,
    readFile,
    rename,
    unlink,
} from 'node:fs/promises'
import {
    dirname,
    isAbsolute,
    join,
} from 'node:path'
import {
    type SandboxRunnerConfig,
} from './sandbox/sandbox-types.ts'

// Replaces runner.json atomically with the same owner and mode, and refuses
// to overwrite a configuration that changed while the update was prepared.
export const updateRunnerConfigFile = async (
    file: string,
    update: (config: SandboxRunnerConfig) => SandboxRunnerConfig,
): Promise<void> => {
    if (!isAbsolute(file))
        throw new Error('Supply the absolute runner.json path.')

    const stat = await lstat(file)

    if (
        !stat.isFile()
        || stat.nlink !== 1
    )
        throw new Error('The runner JSON must be a regular file.')

    const before = await readFile(file, 'utf8')
    const config = JSON.parse(before) as SandboxRunnerConfig
    const next = update(config)

    if (JSON.stringify(config) === JSON.stringify(next))
        return

    const temp = join(
        dirname(file),
        `.runner-config-${randomUUID()}`,
    )
    const output = await open(
        temp,
        'wx',
        0o600,
    )

    try {
        try {
            await output.writeFile(`${JSON.stringify(
                next,
                null,
                2,
            )}\n`)
            await output.chown(stat.uid, stat.gid)
            await output.chmod(stat.mode & 0o777)
            await output.sync()
        } finally {
            await output.close()
        }

        const current = await lstat(file)

        if (
            current.dev !== stat.dev
            || current.ino !== stat.ino
            || before !== (await readFile(file, 'utf8'))
        )
            throw new Error('Runner configuration changed concurrently.')

        await rename(temp, file)
        const directory = await open(
            dirname(file),
            'r',
        )

        try {
            await directory.sync()
        } finally {
            await directory.close()
        }
    } finally {
        await unlink(temp).catch((error:NodeJS.ErrnoException) => { if (error.code !== 'ENOENT')
            throw error })
    }
}
