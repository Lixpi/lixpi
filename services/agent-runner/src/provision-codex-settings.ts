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
import { validateSandboxRunnerConfig } from './sandbox/sandbox-container-spec.ts'
import {
    type SandboxRunnerConfig,
} from './sandbox/sandbox-types.ts'

export const provisionCodexSettings = (
    config: SandboxRunnerConfig,
    image: string,
    profileId: string,
): SandboxRunnerConfig => {
    const accountScope = config.codexSettings?.accountScope ?? config.claudeSettings?.accountScope

    if (!accountScope)
        throw new Error('A configured Settings account scope is required.')

    const existing = config.profiles.find(profile => profile.profileId === profileId)

    if (
        existing
        && (existing.harness !== 'codex' || existing.owner !== 'customer' || !existing.authModes?.includes('customer-sign-in'))
    )
        throw new Error('The selected profile ID belongs to another configuration.')

    const profile = existing ? {
        ...existing,
        image,
    } : {
        profileId,
        harness:'codex' as const,
        owner:'customer' as const,
        image,
        command:[],
        environment:{},
        authModes:['customer-sign-in' as const],
        mcpRelay:true,
    }
    const updated = {
        ...config,
        codexSettings:{
            accountScope,
            image,
        },
        profiles: existing ? config.profiles.map(saved => saved.profileId === profileId ? profile : saved) : [...config.profiles,profile],
    }
    validateSandboxRunnerConfig(updated)

    return updated
}

const provision = async () => {
    const [file, image, profileId = 'codex-local'] = process.argv.slice(2)

    if (
        !file
        || !isAbsolute(file)
        || !image
    )
        throw new Error('Supply the absolute runner.json path and pinned Codex workload image.')

    const stat = await lstat(file)

    if (
        !stat.isFile()
        || stat.nlink !== 1
    )
        throw new Error('The runner JSON must be a regular file.')

    const before = await readFile(file, 'utf8')
    const config = JSON.parse(before) as SandboxRunnerConfig
    const next = provisionCodexSettings(
        config,
        image,
        profileId,
    )

    if (JSON.stringify(config) === JSON.stringify(next))
        return

    const temp = join(
        dirname(file),
        `.codex-settings-${randomUUID()}`,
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

if (import.meta.main)
    await provision()
