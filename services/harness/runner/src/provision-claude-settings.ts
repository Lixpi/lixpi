import { updateRunnerConfigFile } from './runner-config-file.ts'
import { validateSandboxRunnerConfig } from './sandbox/sandbox-container-spec.ts'
import {
    type SandboxRunnerConfig,
} from './sandbox/sandbox-types.ts'

// Moves Claude Settings and the customer Claude Code profiles that use it to
// another workload image. Accounts stay in the existing Settings volumes.
export const provisionClaudeSettings = (
    config: SandboxRunnerConfig,
    image: string,
): SandboxRunnerConfig => {
    const settings = config.claudeSettings

    if (!settings)
        throw new Error('Claude Settings must already be configured.')

    if (
        image === config.codexSettings?.image
        || config.profiles.some(profile => profile.harness === 'codex' && profile.image === image)
    )
        throw new Error('Claude Code needs its own workload image, separate from Codex.')

    const settingsProfile = (profile: SandboxRunnerConfig['profiles'][number]): boolean => profile.harness === 'claude-code'
        && profile.owner === 'customer'
        && profile.image === settings.image
        && !!profile.authModes?.includes('customer-sign-in')

    const updated = {
        ...config,
        claudeSettings: {
            ...settings,
            image,
        },
        profiles: config.profiles.map(
            profile => settingsProfile(profile) ? {
                ...profile,
                image,
            } : profile,
        ),
    }
    validateSandboxRunnerConfig(updated)

    return updated
}

const provision = async () => {
    const [file, image] = process.argv.slice(2)

    if (
        !file
        || !image
    )
        throw new Error('Supply the absolute runner.json path and pinned Claude Code workload image.')

    await updateRunnerConfigFile(file, config => provisionClaudeSettings(config, image))
}

if (import.meta.main)
    await provision()
