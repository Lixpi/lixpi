import { updateRunnerConfigFile } from './runner-config-file.ts'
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

    if (
        image === config.claudeSettings?.image
        || config.profiles.some(profile => profile.harness === 'claude-code' && profile.image === image)
    )
        throw new Error('Codex needs its own workload image, separate from Claude Code.')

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
        || !image
    )
        throw new Error('Supply the absolute runner.json path and pinned Codex workload image.')

    await updateRunnerConfigFile(
        file,
        config => provisionCodexSettings(
            config,
            image,
            profileId,
        ),
    )
}

if (import.meta.main)
    await provision()
