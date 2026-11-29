import { randomBytes } from 'node:crypto'
import {
    chmodSync,
    closeSync,
    fsyncSync,
    lchownSync,
    linkSync,
    lstatSync,
    mkdirSync,
    openSync,
    readFileSync,
    readlinkSync,
    symlinkSync,
    unlinkSync,
    writeFileSync,
} from 'node:fs'
import { join } from 'node:path'

export type ProfileAllocation = {
    uid: number
    path: string
}

export const profileRoot = '/var/lib/lixpi-interactive'
export const mountedProfile = '/var/lib/lixpi-claude-profile'
export const homeDirectory = '/home/claude'
export const workDirectory = '/workspace'
export class ClaudeProfileNotAllocated extends Error {}

export const reportClaudeSignInRequired = (): void => {
    // The trusted controller checks the exact stdout marker alongside the reserved exit status.
    process.stdout.write('claude-sign-in-required\n')
    process.exitCode = 42
}

export const opaqueId = /^[a-f0-9]{64}$/

const firstUid = 100_000
const uidCount = 2_147_483_648 - firstUid

export const privateProfileDirectories: string[] = [
    'agent-memory',
    'agents',
    'backups',
    'cache',
    'commands',
    'daemon',
    'debug',
    'dev-mods',
    'feedback',
    'feedback-bundles',
    'file-history',
    'image-cache',
    'jobs',
    'logs',
    'output-styles',
    'paste-cache',
    'plans',
    'plugins',
    'projects',
    'rules',
    'seed-admin',
    'session-env',
    'sessions',
    'shell-snapshots',
    'skills',
    'statsig',
    'tasks',
    'teams',
    'themes',
    'todos',
    'uploads',
    'usage-data',
    'workflows',
]

export const privateProfileEntries: string[] = [
    ...privateProfileDirectories,
    '.claude.json',
    'AGENTS.md',
    'CLAUDE.md',
    'history.jsonl',
    'keybindings.json',
    'policy-limits.json',
    'policy-limits.json.stamp.json',
    'remote-settings.json',
    'settings.json',
    'stats-cache.json',
]

// Reads the Node system error code from a thrown value without assuming its shape.
export const errorCode = (error: unknown): unknown => typeof error === 'object'
    && error !== null
    && 'code' in error
    ? error.code
    : undefined

export const linkPrivateEntry = (
    profile: string,
    name: string,
): void => {
    const target = join(
        homeDirectory,
        '.claude',
        name,
    )
    const link = join(profile, name)

    try {
        symlinkSync(target, link)
    } catch (error) {
        if (
            errorCode(error) !== 'EEXIST'
            || readlinkSync(link) !== target
        )
            throw error
    }
}

const rootDirectory = (
    path: string,
    mode: number,
): void => {
    mkdirSync(
        path,
        {
            recursive: true,
            mode,
        },
    )
    const metadata = lstatSync(path)

    if (
        !metadata.isDirectory()
        || metadata.uid !== 0
        || metadata.gid !== 0
    )
        throw new Error('Invalid root-owned slot directory')

    chmodSync(path, mode)
}

export const prepareProfileRoot = (root: string): void => {
    rootDirectory(root, 0o711)
    rootDirectory(
        join(root, 'profiles'),
        0o711,
    )
    rootDirectory(
        join(root, 'allocations'),
        0o700,
    )
}

const flushDirectory = (path: string): void => {
    const fd = openSync(path, 'r')

    try {
        fsyncSync(fd)
    } finally {
        closeSync(fd)
    }
}

const reserveUid = (
    allocations: string,
    scope: string,
    uid: number,
): string => {
    const destination = join(
        allocations,
        String(uid),
    )
    const temporary = join(allocations, `.new-${randomBytes(32).toString('hex')}`)
    const fd = openSync(
        temporary,
        'wx',
        0o600,
    )

    try {
        writeFileSync(
            fd,
            JSON.stringify({
                scope,
                profile: randomBytes(32).toString('hex'),
            }),
        )
        fsyncSync(fd)

        try {
            linkSync(temporary, destination)
        } catch (error) {
            if (errorCode(error) !== 'EEXIST')
                throw error
        }
    } finally {
        closeSync(fd)
        unlinkSync(temporary)
    }

    const profile = readAllocation(
        allocations,
        scope,
        uid,
    )
    flushDirectory(allocations)

    return profile
}

const readAllocation = (
    allocations: string,
    scope: string,
    uid: number,
): string => {
    const destination = join(
        allocations,
        String(uid),
    )
    const metadata = lstatSync(destination, { throwIfNoEntry: false })

    if (!metadata)
        throw new ClaudeProfileNotAllocated('No Claude profile was allocated for this account.')

    if (
        !metadata.isFile()
        || metadata.uid !== 0
        || metadata.gid !== 0
        || (metadata.mode & 0o777) !== 0o600
    )
        throw new Error('Invalid UID allocation')

    const record: unknown = JSON.parse(
        readFileSync(destination, 'utf8'),
    )

    if (
        typeof record !== 'object'
        || record === null
    )
        throw new Error('Profile UID collision')

    const recordScope = 'scope' in record ? record.scope : undefined
    const recordProfile = 'profile' in record ? record.profile : undefined

    if (
        recordScope !== scope
        || typeof recordProfile !== 'string'
        || !opaqueId.test(recordProfile)
    )
        throw new Error('Profile UID collision')

    return recordProfile
}

const seedProfile = (
    path: string,
    uid: number,
): void => {
    const owned = (): boolean => {
        const metadata = lstatSync(path)

        if (
            !metadata.isDirectory()
            || (metadata.mode & 0o777) !== 0o700
        )
            throw new Error('Invalid profile directory')

        if (
            metadata.uid === 0
            && metadata.gid === 0
        )
            return false

        if (
            metadata.uid === uid
            && metadata.gid === uid
        )
            return true

        throw new Error('Unexpected profile owner')
    }

    mkdirSync(
        path,
        {
            recursive: true,
            mode: 0o700,
        },
    )

    if (owned())
        return

    // Hand off an initialized directory in one ownership change. A second slot can finish the
    // initialization if the first exits before that handoff.
    try {
        for (const name of privateProfileEntries) {
            linkPrivateEntry(path, name)
        }

        flushDirectory(path)
        lchownSync(
            path,
            uid,
            uid,
        )
    } catch (error) {
        if (
            errorCode(error) !== 'EACCES'
            || !owned()
        )
            throw error
    }
}

const accountUid = (scope: string): number => {
    if (!opaqueId.test(scope))
        throw new Error('Invalid account scope')

    return firstUid + (Number.parseInt(
        scope.slice(0, 8),
        16,
    ) % uidCount)
}

export const existingProfile = (
    root: string,
    scope: string,
): ProfileAllocation => {
    const uid = accountUid(scope)
    const allocations = join(root, 'allocations')
    const profiles = join(root, 'profiles')

    const rootInfo = lstatSync(root)
    const rootMode = rootInfo.mode & 0o777

    if (
        rootInfo.isDirectory()
        && rootInfo.uid === 0
        && rootInfo.gid === 0
        && (rootMode === 0o711 || rootMode === 0o755)
        && !lstatSync(allocations, { throwIfNoEntry: false })
        && !lstatSync(profiles, { throwIfNoEntry: false })
    )
        throw new ClaudeProfileNotAllocated('The Claude profile store is uninitialized.')

    for (const [directory, mode] of [
        [root, 0o711],
        [allocations, 0o700],
        [profiles, 0o711],
    ] as const) {
        const info = lstatSync(directory)

        if (
            !info.isDirectory()
            || info.uid !== 0
            || info.gid !== 0
            || (info.mode & 0o777) !== mode
        )
            throw new Error('Invalid account profile storage')
    }

    const path = join(
        profiles,
        readAllocation(
            allocations,
            scope,
            uid,
        ),
    )
    const info = lstatSync(path)

    if (
        !info.isDirectory()
        || info.uid !== uid
        || info.gid !== uid
        || (info.mode & 0o777) !== 0o700
    )
        throw new Error('Invalid account profile owner')

    return {
        uid,
        path,
    }
}

export const allocateProfile = (
    root: string,
    scope: unknown,
): ProfileAllocation => {
    if (
        typeof scope !== 'string'
        || !opaqueId.test(scope)
    )
        throw new Error('Invalid account scope')

    const uid = firstUid + (Number.parseInt(
        scope.slice(0, 8),
        16,
    ) % uidCount)
    const profile = reserveUid(
        join(root, 'allocations'),
        scope,
        uid,
    )
    const path = join(
        root,
        'profiles',
        profile,
    )
    seedProfile(path, uid)

    return {
        uid,
        path,
    }
}
