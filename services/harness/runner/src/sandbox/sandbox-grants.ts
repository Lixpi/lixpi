import { posix } from 'node:path'
import {
    SandboxLaunchError,
    type SandboxGrant,
    type SandboxGrantRequest,
} from './sandbox-types.ts'

// Every grant mounts below this directory, so a grant can never shadow the
// sandbox home, its scratch volume or a system directory in the image.
export const SANDBOX_WORKSPACE_ROOT = '/workspace'

// Container engine sockets and state, and host system directories. A grant
// equal to, inside or containing one of these would give the sandbox control
// of the host or of other sandboxes.
export const BUILT_IN_PROTECTED_PATHS: readonly string[] = [
    '/var/run/docker.sock',
    '/run/docker.sock',
    '/var/run/docker',
    '/run/docker',
    '/var/run/containerd',
    '/run/containerd',
    '/var/lib/docker',
    '/var/lib/containerd',
    '/run/user',
    '/proc',
    '/sys',
    '/dev',
    '/etc',
    '/boot',
    '/root',
]

// Cloud credentials and engine contexts, including the Docker Desktop socket
// under ~/.docker. Granting the home directory itself is therefore refused.
export const PROTECTED_HOME_ENTRIES: readonly string[] = [
    '.aws',
    '.docker',
    '.ssh',
    '.kube',
    '.gnupg',
    '.config/gcloud',
    '.git-credentials',
]

// Commas and quotes would let a path inject options into a Docker mount
// specification. Line breaks and NUL never belong in a selected path.
const UNSAFE_PATH_CHARACTERS = /[,"\n\r\0]/

// Returns the canonical path with every symlink resolved, or null when the
// path does not exist. Only the trusted runner implements this.
export type SandboxPathResolver = (path: string) => Promise<string | null>

export type ResolveSandboxGrantsInput = {
    requests: readonly SandboxGrantRequest[]
    grantRoots: readonly string[]
    protectedPaths: readonly string[]
    resolvePath: SandboxPathResolver
}

export const isPathWithin = (
    path: string,
    root: string,
): boolean => path === root || path.startsWith(root === '/' ? '/' : `${root}/`)

export const pathsOverlap = (
    first: string,
    second: string,
): boolean => isPathWithin(first, second) || isPathWithin(second, first)

export const protectedHomePaths = (homeDirectory: string): string[] => PROTECTED_HOME_ENTRIES.map(entry => posix.join(homeDirectory, entry))

export const normalizeAbsolutePath = (
    path: unknown,
    label: string,
): string => {
    if (
        typeof path !== 'string'
        || !path.startsWith('/')
        || UNSAFE_PATH_CHARACTERS.test(path)
    )
        throw new SandboxLaunchError('grant-invalid', `${label} must be an absolute path without commas, quotes or line breaks.`)

    const normalized = posix.normalize(path)

    return normalized.length > 1
        && normalized.endsWith('/')
        ? normalized.slice(0, -1)
        : normalized
}

const protectedHomePathsFor = (path: string): string[] => {
    const home = /^\/(?:home|Users)\/[^/]+/.exec(path)?.[0]

    return home ? protectedHomePaths(home) : []
}

const normalizeContainerPath = (
    path: unknown,
    label: string,
): string => {
    const normalized = normalizeAbsolutePath(path, label)

    if (!isPathWithin(normalized, SANDBOX_WORKSPACE_ROOT))
        throw new SandboxLaunchError('grant-invalid', `${label} must be inside ${SANDBOX_WORKSPACE_ROOT}.`)

    return normalized
}

// Missing entries are skipped. A protected path that does not exist cannot be
// reached, and one created later is still caught by its literal form.
const resolveExistingPaths = async (
    paths: readonly string[],
    resolvePath: SandboxPathResolver,
): Promise<string[]> => {
    const resolved: string[] = []

    for (const path of paths) {
        const normalized = normalizeAbsolutePath(path, 'Configured path')
        const canonical = await resolvePath(normalized)

        resolved.push(normalized)

        if (canonical)
            resolved.push(
                normalizeAbsolutePath(canonical, 'Configured path'),
            )
    }

    return [...new Set(resolved)]
}

// Within one sandbox no two grants may overlap on the host or in the
// container. Overlap would make the effective access of a file depend on
// mount order instead of what the user selected.
const assertGrantsDisjoint = (grants: readonly SandboxGrant[]): void => {
    for (const [index, grant] of grants.entries()) {
        for (const other of grants.slice(index + 1)) {
            if (
                pathsOverlap(grant.hostPath, other.hostPath)
                || pathsOverlap(grant.containerPath, other.containerPath)
            )
                throw new SandboxLaunchError('grant-overlap', 'Two selected folders overlap. Select each folder once.')
        }
    }
}

export const resolveSandboxGrants = async ({
    requests,
    grantRoots,
    protectedPaths,
    resolvePath,
}: ResolveSandboxGrantsInput): Promise<SandboxGrant[]> => {
    if (!Array.isArray(requests))
        throw new SandboxLaunchError('invalid-request', 'Grants must be a list.')

    const roots = (await resolveExistingPaths(grantRoots, resolvePath)).filter(root => root !== '/')
    const protectedSet = await resolveExistingPaths(protectedPaths, resolvePath)
    const grants: SandboxGrant[] = []

    for (const [index, request] of requests.entries()) {
        const label = `Grant ${index + 1}`
        const access = request?.access ?? 'read-only'

        if (
            access !== 'read-only'
            && access !== 'read-write'
        )
            throw new SandboxLaunchError('grant-invalid', `${label} access must be read-only or read-write.`)

        const containerPath = normalizeContainerPath(request?.containerPath, `${label} container path`)
        const requestedHostPath = normalizeAbsolutePath(request?.hostPath, `${label} host path`)
        const resolvedHostPath = await resolvePath(requestedHostPath)

        if (!resolvedHostPath)
            throw new SandboxLaunchError('grant-missing', `${label} does not exist.`)

        const hostPath = normalizeAbsolutePath(resolvedHostPath, `${label} host path`)

        if (
            roots.includes(hostPath)
            || !roots.some(root => isPathWithin(hostPath, root))
        )
            throw new SandboxLaunchError('grant-outside-roots', `${label} is outside the folders this runner may share.`)

        const protectedLocations = [...protectedSet, ...protectedHomePathsFor(hostPath), ...protectedHomePathsFor(requestedHostPath)]

        if (protectedLocations.some(path => pathsOverlap(hostPath, path) || pathsOverlap(requestedHostPath, path)))
            throw new SandboxLaunchError('grant-protected-path', `${label} is or contains a location that cannot be shared with an agent.`)

        grants.push({
            hostPath,
            containerPath,
            access,
        })
    }

    assertGrantsDisjoint(grants)

    return grants.toSorted((first, second) => first.containerPath.localeCompare(second.containerPath))
}

// A child can narrow its parent's access but never widen it. Writes are only
// possible below a folder the parent itself can write.
export const assertGrantsWithinParent = (
    childGrants: readonly SandboxGrant[],
    parentGrants: readonly SandboxGrant[],
): void => {
    for (const grant of childGrants) {
        const covered = parentGrants.some(
            parent =>
                isPathWithin(grant.hostPath, parent.hostPath)
                && (grant.access === 'read-only' || parent.access === 'read-write'),
        )

        if (!covered)
            throw new SandboxLaunchError('grant-exceeds-parent', 'A helper agent cannot receive access its parent does not have.')
    }
}
