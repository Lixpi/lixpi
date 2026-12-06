import {
    SandboxLaunchError,
    type ClaudeSettingsConfig,
    type SandboxLaunchRequest,
    type SandboxProfile,
    type SandboxRunnerConfig,
} from '../sandbox/sandbox-types.ts'

export const CLAUDE_ACCOUNT_PATH = '/var/lib/lixpi-claude-profile'
export const CLAUDE_HOME_PATH = '/home/claude'
export const CLAUDE_TERMINAL_SOCKET_DIRECTORY = '/run/lixpi-claude'
export const CLAUDE_SANDBOX_SOURCE = '/opt/agent-sandbox/src'
export const CLAUDE_SCOPE = /^[a-f0-9]{64}$/
export const CLAUDE_DOCKER_VOLUME = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/

export type ClaudeSettingsProfile = {
    uid: number
    volume: string
    profile: string
}

export const claudeSettingsMount = (profile: ClaudeSettingsProfile): string =>
    `type=volume,source=${profile.volume},target=${CLAUDE_ACCOUNT_PATH},volume-subpath=profiles/${profile.profile},volume-nocopy`

export const isClaudeSettingsLaunch = (
    profile: Pick<SandboxProfile, 'harness'>,
    mode: SandboxLaunchRequest['authMode'],
): boolean => profile.harness === 'claude-code' && mode === 'customer-sign-in'

export const authorizeSettingsProfile = (
    config: SandboxRunnerConfig,
    customerId: string,
    scope?: string,
): ClaudeSettingsConfig => {
    const settings = config.claudeSettings

    if (
        config.location !== 'customer'
        || !settings
        || !config.allowedCustomerIds.includes(customerId)
        || scope !== settings.accountScope
    )
        throw new SandboxLaunchError('auth-mode-unavailable', 'This runner cannot use the selected Claude Code sign-in.')

    return settings
}
