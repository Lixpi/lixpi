import { approvalUrl } from './claude-approval-url.ts'
import {
    spawn,
    spawnSync,
    type CommonSpawnOptions,
} from 'node:child_process'
import {
    chmodSync,
    readFileSync,
    readdirSync,
} from 'node:fs'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import {
    errorCode,
    homeDirectory,
    mountedProfile,
    opaqueId,
    workDirectory,
} from './account-profile-storage.ts'
import { prepareNativeProfile } from './prepare-native-profile.ts'

const [, , uidArgument, id, mode] = process.argv
const uid = Number(uidArgument)

if (
    !Number.isSafeInteger(uid)
    || uid < 100_000
    || uid > 2_147_483_647
    || typeof id !== 'string'
    || !opaqueId.test(id)
    || (mode !== 'login' && mode !== 'session')
)
    process.exit(1)

if (
    !process.setgroups
    || !process.setgid
    || !process.setuid
    || !process.getuid
    || !process.getgid
)
    process.exit(1)

process.setgroups([])
process.setgid(uid)
process.setuid(uid)

const status = readFileSync('/proc/self/status', 'utf8')

if (
    process.getuid() !== uid
    || process.getgid() !== uid
    || !/^Groups:[\t ]*$/m.test(status)
    || !/^NoNewPrivs:[\t ]+1$/m.test(status)
    || !['CapInh', 'CapPrm', 'CapEff', 'CapAmb'].every(name => new RegExp(`^${name}:[\\t ]+0+$`, 'm').test(status))
)
    process.exit(1)

prepareNativeProfile(mountedProfile)

const ttyd = '/usr/bin/ttyd'
const tmux = '/usr/bin/tmux'
const tmuxSocket = join(homeDirectory, '.lixpi-tmux.sock')
const tmuxOptions = [
    '-f',
    '/opt/agent-sandbox/config/tmux.conf',
    '-S',
    tmuxSocket,
]
const ttydSocket = '/tmp/lixpi-ttyd.sock'
const args = [
    '--interface',
    ttydSocket,
    '--base-path',
    `/api/browser-claude/t/${id}`,
    '--cwd',
    workDirectory,
    '--max-clients',
    '1',
    '--writable',
    '--check-origin',
    '--debug',
    '0',
    tmux,
    ...tmuxOptions,
    'attach-session',
    '-t',
    '=claude',
]
const environment = {
    PATH: '/usr/local/bin:/usr/bin:/bin',
    HOME: homeDirectory,
    USER: 'claude',
    LOGNAME: 'claude',
    SHELL: '/bin/bash',
    TERM: 'xterm-256color',
    LANG: 'C.UTF-8',
    CLAUDE_CONFIG_DIR: mountedProfile,
    DISABLE_UPDATES: '1',
    CLAUDE_CODE_SKIP_PROMPT_HISTORY: '1',
    CLAUDE_CODE_DISABLE_FILE_CHECKPOINTING: '1',
}

const localProcess: CommonSpawnOptions = {
    cwd: workDirectory,
    env: environment,
    stdio: 'ignore',
}
const start = spawnSync(
    tmux,
    [
        ...tmuxOptions,
        'new-session',
        '-d',
        '-s',
        'claude',
        '/opt/agent-sandbox/scripts/start-claude-code.sh',
        mode,
    ],
    {
        ...localProcess,
        timeout: 5_000,
    },
)

if (start.status !== 0)
    process.exit(1)

// The pinned CLI prints a separate manual-return URL when the sandbox has no browser.
// Join tmux's soft-wrapped lines. Stop inspecting output before anyone enters a code.
if (mode === 'login') {
    const captureDeadline = Date.now() + 30_000
    const capture = setInterval(
        () => {
            if (Date.now() >= captureDeadline) {
                clearInterval(capture)

                return
            }

            const pane = spawnSync(
                tmux,
                [
                    ...tmuxOptions,
                    'capture-pane',
                    '-p',
                    '-J',
                    '-S',
                    '-100',
                    '-t',
                    '=claude:',
                ],
                {
                    cwd: workDirectory,
                    env: environment,
                    stdio: [
                        'ignore',
                        'pipe',
                        'ignore',
                    ],
                    encoding: 'utf8',
                    timeout: 500,
                    maxBuffer: 65_536,
                },
            ).stdout

            if (!pane?.includes('Paste code here if prompted'))
                return

            const candidate = pane.match(/https:\/\/claude\.com\/cai\/oauth\/authorize\?[^\s]+/u)?.[0]
            const url = approvalUrl(candidate)

            if (url) {
                clearInterval(capture)

                if (!process.send)
                    throw new Error('Missing supervisor channel')

                process.send({ approvalUrl: url })
            }
        },
        200,
    )
}

let retiring = false

const sessionProcesses = (): number[] => {
    const pids: number[] = []

    for (const name of readdirSync('/proc')) {
        const pid = Number(name)

        if (
            !Number.isInteger(pid)
            || pid < 1
            || pid === process.pid
        )
            continue

        try {
            const processStatus = readFileSync(`/proc/${pid}/status`, 'utf8')

            if (
                Number(/^Uid:\s+(\d+)/m.exec(processStatus)?.[1]) === uid
                && !/^State:\s+[ZX]/m.test(processStatus)
            )
                pids.push(pid)
        } catch (error) {
            const code = errorCode(error)

            if (
                code !== 'ENOENT'
                && code !== 'ESRCH'
            )
                throw error
        }
    }

    return pids
}

const retire = async (code: number): Promise<void> => {
    if (retiring)
        return

    retiring = true
    const started = Date.now()

    while (Date.now() - started < 1_200) {
        const remaining = sessionProcesses()

        if (!remaining.length)
            process.exit(code)

        const signal = Date.now() - started < 250 ? 'SIGTERM' : 'SIGKILL'

        for (const pid of remaining) {
            try {
                process.kill(pid, signal)
            } catch (error) {
                if (errorCode(error) !== 'ESRCH')
                    throw error
            }
        }

        await delay(40)
    }

    process.exit(1)
}

const server = spawn(
    ttyd,
    args,
    localProcess,
)
server.once('error', () => void retire(1))
server.once('exit', (code: number | null) => void retire(code ?? 1))
process.on(
    'message',
    (message: unknown) => {
        if (message === 'retire')
            void retire(0)
    },
)

// libwebsockets binds this socket as 0660. The root supervisor has no DAC override,
// so grant it access through the mode. The socket lives in this container's private tmpfs.
const startupDeadline = Date.now() + 4_000

while (true) {
    try {
        chmodSync(ttydSocket, 0o606)

        break
    } catch (error) {
        if (
            errorCode(error) !== 'ENOENT'
            || Date.now() >= startupDeadline
        )
            process.exit(1)

        await delay(25)
    }
}

setInterval(
    () => {
        if (retiring)
            return

        const running = spawnSync(
            tmux,
            [
                ...tmuxOptions,
                'has-session',
                '-t',
                '=claude',
            ],
            {
                ...localProcess,
                timeout: 1_000,
            },
        )

        if (running.status !== 0)
            void retire(0)
    },
    1_000,
)
