import {
    chmodSync,
    chownSync,
    closeSync,
    constants,
    fstatSync,
    lstatSync,
    openSync,
    rmSync,
} from 'node:fs'
import { join } from 'node:path'
import {
    NativeProcessGroup,
    reapNativeGid,
} from '../../lixpi/src/native-environments/process-group.ts'
import {
    allocateNativeId,
    nativeEnvironmentCapacity,
    runNativeEnvironment,
    type NativeEnvironment,
} from '../../lixpi/src/native-environments/supervisor.ts'

const settingsProfiles = '/var/lib/lixpi-shared-claude-profiles/profiles'
const privateState = '/home/claude'
const firstParticipantGid = 300_000
const directoryFlags = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW

const accountProfile = (environment: NativeEnvironment): string => {
    if (!environment.profile)
        throw new Error('Claude account profile required')

    const directory = join(settingsProfiles, environment.profile)
    const info = lstatSync(directory)

    if (
        !info.isDirectory()
        || info.uid !== environment.uid
        || info.gid !== environment.uid
        || (info.mode & 0o777) !== 0o700
    )
        throw new Error('Invalid Claude account profile')

    return directory
}

const prepare = (environment: NativeEnvironment): void => {
    accountProfile(environment)
    const state = lstatSync(privateState)

    if (!state.isDirectory())
        throw new Error('Invalid Claude service home')

    if (
        state.uid === environment.uid
        && state.gid === environment.uid
    )
        return

    if (
        state.uid !== 0
        || state.gid !== 0
    )
        throw new Error('Claude service home belongs to another account')

    chmodSync(privateState, 0o700)
    chownSync(
        privateState,
        environment.uid,
        environment.uid,
    )
}

const toolOptions = new Set([
    '--tools',
    '--allowedTools',
    '--allowed-tools',
    '--disallowedTools',
    '--disallowed-tools',
])

// The runner may end participant arguments with one --tools choice: none, or
// Claude Code's subagent tool. Every other built-in tool stays off.
const participantOptions = (args: string[]): string[] => {
    const selected = args.at(-2) === '--tools'
    const requested = selected ? args.slice(0, -2) : args
    const tools = selected ? args.at(-1) : ''

    if (
        requested.some(arg => toolOptions.has(arg))
        || (tools !== '' && tools !== 'Agent')
    )
        throw new Error('Unsupported Claude process')

    return [...requested, '--restricted', '--tools', tools, '--strict-mcp-config']
}

const attach = (
    environment: NativeEnvironment,
    args: string[],
): NativeProcessGroup => {
    const profile = accountProfile(environment)
    const authProbe = args.length === 2
        && args[0] === 'auth'
        && args[1] === 'status'

    if (
        !authProbe
        && args[0] !== '-p'
    )
        throw new Error('Unsupported Claude process')

    const options = authProbe ? args : participantOptions(args)

    return new NativeProcessGroup(
        process.execPath,
        [new URL('./exec-claude.ts', import.meta.url).pathname, ...options],
        {
            uid: environment.uid,
            gid: environment.gid,
            cwd: environment.workspace,
            environment: {
                PATH: '/usr/local/bin:/usr/bin:/bin',
                HOME: environment.home,
                CLAUDE_CONFIG_DIR: profile,
                DISABLE_UPDATES: '1',
                CLAUDE_CODE_SKIP_PROMPT_HISTORY: '1',
                CLAUDE_CODE_DISABLE_FILE_CHECKPOINTING: '1',
                CLAUDE_CODE_SDK_READS_SESSION_STATE: '1',
            },
        },
    )
}

const cleanup = (environment: NativeEnvironment): void => {
    let config: number | undefined
    let projects: number | undefined

    try {
        config = openSync(
            join(privateState, '.claude'),
            directoryFlags,
        )
        projects = openSync(`/proc/self/fd/${config}/projects`, directoryFlags)

        if (
            fstatSync(config).uid !== environment.uid
            || fstatSync(projects).uid !== environment.uid
        )
            throw new Error('Invalid Claude transcript directory')

        // Claude Code 2.1.323 encodes this short, absolute cwd into a project directory.
        // The workspace id is unique, so neither resume nor cleanup selects a sibling project.
        const project = environment.workspace.replace(/[^a-zA-Z0-9]/gu, '-')
        rmSync(
            join(`/proc/self/fd/${projects}`, project),
            {
                recursive: true,
                force: true,
            },
        )
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT')
            throw error
    } finally {
        if (projects !== undefined)
            closeSync(projects)

        if (config !== undefined)
            closeSync(config)
    }
}

await runNativeEnvironment({
    socket: '/run/lixpi-native-environments/claude-code.sock',
    root: '/run/lixpi-claude-workspaces',
    capacity: nativeEnvironmentCapacity(),
    allocateIdentity: (uid, allocated) => {
        if (
            !Number.isInteger(uid)
            || uid < 100_000
            || uid > 2_147_483_647
        )
            throw new Error('Invalid Claude account UID')

        return {
            uid,
            gid: allocateNativeId(
                firstParticipantGid,
                allocated.map(environment => environment.gid),
            ),
        }
    },
    prepare,
    attach,
    reap: async environment => await reapNativeGid(environment.gid),
    cleanup,
})
