import {
    createHash,
    randomBytes,
} from 'node:crypto'
import { createInterface } from 'node:readline'
import {
    NativeProcessGroup,
    reapNativeUid,
} from '../../lixpi/src/native-environments/process-group.ts'
import {
    allocateNativeId,
    nativeEnvironmentCapacity,
    runNativeEnvironment,
    type NativeEnvironment,
} from '../../lixpi/src/native-environments/supervisor.ts'

const firstUid = 200_000
const readyUrl = /^ws:\/\/127\.0\.0\.1:(\d{1,5})$/u

const waitForPort = async (group: NativeProcessGroup): Promise<number> => {
    const output = createInterface({
        input: group.child.stdout,
        terminal: false,
    })
    const startup = setTimeout(() => output.close(), 3_000)

    try {
        for await (const line of output) {
            const match = readyUrl.exec(line)
            const port = Number(match?.[1])

            if (
                port > 0
                && port <= 65_535
            )
                return port
        }

        throw new Error('Codex executor failed to listen')
    } finally {
        clearTimeout(startup)
        output.close()
        group.child.stdout.resume()
    }
}

const start = (environment: NativeEnvironment) => {
    const token = randomBytes(32).toString('hex')
    const digest = createHash('sha256').update(token).digest('hex')
    const group = new NativeProcessGroup(
        '/usr/local/bin/codex',
        [
            'exec-server',
            '--listen',
            'ws://127.0.0.1:0',
            '--ws-auth',
            'capability-token',
            '--ws-token-sha256',
            digest,
        ],
        {
            uid: environment.uid,
            gid: environment.gid,
            cwd: environment.workspace,
            environment: {
                PATH: '/usr/local/bin:/usr/bin:/bin',
                HOME: environment.home,
                CODEX_HOME: environment.home,
            },
        },
    )

    const endpoint = async () => {
        const port = await waitForPort(group)

        return {
            port,
            token,
        }
    }

    return {
        group,
        endpoint: endpoint(),
    }
}

await runNativeEnvironment({
    socket: '/run/lixpi-native-environments/codex.sock',
    root: '/run/lixpi-codex-workspaces',
    capacity: nativeEnvironmentCapacity(),
    allocateIdentity: (_uid, allocated) => {
        const uid = allocateNativeId(
            firstUid,
            allocated.map(environment => environment.uid),
        )

        return {
            uid,
            gid: uid,
        }
    },
    reap: environment => reapNativeUid(environment.uid),
    start,
})
