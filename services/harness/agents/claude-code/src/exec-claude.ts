import { prepareNativeProfile } from './prepare-native-profile.ts'

const profile = process.env.CLAUDE_CONFIG_DIR

if (
    !profile
    || !process.execve
)
    process.exit(1)

prepareNativeProfile(profile, true)

const program = '/usr/bin/claude'
process.execve(
    program,
    [program, ...process.argv.slice(2)],
    process.env,
)
