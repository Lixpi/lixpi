import { spawnSync } from 'node:child_process'
import {
    homeDirectory,
    mountedProfile,
    reportClaudeSignInRequired,
} from './account-profile-storage.ts'
import { prepareNativeProfile } from './prepare-native-profile.ts'

try {
    prepareNativeProfile(mountedProfile)
    const result = spawnSync(
        '/usr/bin/claude',
        ['auth', 'status'],
        {
            env: {
                PATH: '/usr/local/bin:/usr/bin:/bin',
                HOME: homeDirectory,
                CLAUDE_CONFIG_DIR: mountedProfile,
                DISABLE_UPDATES: '1',
            },
            stdio: ['ignore', 'pipe', 'ignore'],
            encoding: 'utf8',
            // The native CLI can need just over five seconds to report the
            // local state. Keep the probe inside the runner’s Docker deadline.
            timeout: 7_500,
            maxBuffer: 16_384,
        },
    )

    if (
        result.error
        || result.signal
        || (result.status !== 0 && result.status !== 1)
    )
        throw new Error('Native authentication status unavailable')

    const auth = JSON.parse(result.stdout) as {
        loggedIn?: boolean
        authMethod?: string
        apiProvider?: string
    }

    if (
        result.status === 1
        && auth.loggedIn === false
        && auth.authMethod === 'none'
        && auth.apiProvider === 'firstParty'
    )
        reportClaudeSignInRequired()
    else if (
        result.status !== 0
        || auth.loggedIn !== true
        || auth.authMethod !== 'claude.ai'
        || auth.apiProvider !== 'firstParty'
    )
        throw new Error('Native authentication status unavailable')
} catch {
    process.exitCode = 1
}
