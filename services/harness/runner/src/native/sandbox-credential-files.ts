import {
    lstat,
    realpath,
} from 'node:fs/promises'
import { posix } from 'node:path'
import { supportsAgentRunnerAuthMode } from '@lixpi/constants'
import { normalizeAbsolutePath } from '../sandbox/sandbox-grants.ts'
import {
    SandboxLaunchError,
    type SandboxLaunchRequest,
    type SandboxProfile,
} from '../sandbox/sandbox-types.ts'

export const SANDBOX_PROVIDER_KEY_PATH = '/run/lixpi/provider-key'

export type SandboxCredential = {
    source: string
    identity: string
}

export const supportsManagedAuthMode = (
    profile: Pick<SandboxProfile, 'harness'>,
    mode: NonNullable<SandboxProfile['authModes']>[number],
): boolean => supportsAgentRunnerAuthMode(profile.harness, mode)

export class SandboxCredentialFiles {
    constructor(private readonly root?: string) {}

    resolve = async (
        profile: SandboxProfile,
        request: SandboxLaunchRequest,
    ): Promise<SandboxCredential | undefined> => {
        if (!supportsManagedAuthMode(profile, request.authMode))
            throw this.unavailable()

        if (
            profile.harness !== 'claude-code'
            && profile.harness !== 'codex'
        )
            return undefined

        if (
            profile.harness === 'codex'
            && request.authMode === 'customer-sign-in'
        )
            return undefined

        if (!this.root)
            throw this.unavailable()

        const root = normalizeAbsolutePath(this.root, 'Runner credential directory')
        const source = posix.join(
            root,
            request.customerId,
            request.organizationId,
            request.authMode,
            request.billingPrincipalId,
            `${profile.harness}.key`,
        )

        try {
            const canonical = await realpath(source)

            if (canonical !== source)
                throw this.unavailable()

            const file = await lstat(source, { bigint: true })

            if (
                !file.isFile()
                || (file.mode & 0o077n) !== 0n
                || file.nlink !== 1n
            )
                throw this.unavailable()

            const parent = await lstat(
                posix.dirname(source),
            )

            if ((parent.mode & 0o022) !== 0)
                throw this.unavailable()

            return {
                source,
                identity: `${file.dev}:${file.ino}`,
            }
        } catch {
            throw this.unavailable()
        }
    }

    private unavailable = (): SandboxLaunchError => new SandboxLaunchError(
        'auth-mode-unavailable',
        'The selected provider credential is unavailable in this runner.',
    )
}
