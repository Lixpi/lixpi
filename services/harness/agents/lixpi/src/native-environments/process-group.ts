import {
    spawn,
    type ChildProcessWithoutNullStreams,
} from 'node:child_process'
import {
    readdirSync,
    readFileSync,
} from 'node:fs'
import { setTimeout as delay } from 'node:timers/promises'

type ChildOptions = {
    uid: number
    gid: number
    cwd: string
    environment: Record<string, string>
}

export class NativeProcessGroup {
    readonly child: ChildProcessWithoutNullStreams
    readonly closed: Promise<number | null>
    private stopping?: Promise<void>

    constructor(
        program: string,
        args: string[],
        options: ChildOptions,
    ) {
        this.child = spawn(
            process.execPath,
            [new URL('./run-as.ts', import.meta.url).pathname, String(options.uid), String(options.gid), program, ...args],
            {
                cwd: options.cwd,
                env: options.environment,
                detached: true,
                stdio: 'pipe',
            },
        )
        this.child.stderr.resume()
        this.child.stdin.on('error', () => {})
        this.closed = new Promise(resolve => {
            this.child.once('error', () => resolve(null))
            this.child.once('close', resolve)
        })
    }

    signal = (signal: NodeJS.Signals | 0): boolean => {
        const pid = this.child.pid

        if (pid === undefined)
            return false

        try {
            process.kill(-pid, signal)

            return true
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code === 'ESRCH')
                return false

            throw error
        }
    }

    stop = async (): Promise<void> => {
        this.stopping ??= this.reap()

        try {
            await this.stopping
        } catch (error) {
            this.stopping = undefined

            throw error
        }
    }

    private reap = async (): Promise<void> => {
        this.child.stdout.resume()
        this.signal('SIGKILL')

        while (this.signal(0))
            await delay(20)

        await this.closed
    }
}

const belongsToIdentity = (
    pid: number,
    identity: number,
    kind: 'uid' | 'gid',
): boolean => {
    try {
        const status = readFileSync(`/proc/${pid}/status`, 'utf8')
        const pattern = kind === 'uid' ? /^Uid:\s+(\d+)\s+(\d+)\s+(\d+)\s+(\d+)$/mu : /^Gid:\s+(\d+)\s+(\d+)\s+(\d+)\s+(\d+)$/mu
        const ids = pattern.exec(status)

        return ids?.slice(1).every(id => Number(id) === identity) ?? false
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT')
            return false

        throw error
    }
}

// Call inside the service's PID namespace while the participant identity is still reserved.
const reapNativeIdentity = async (
    identity: number,
    kind: 'uid' | 'gid',
): Promise<void> => {
    if (
        !Number.isInteger(identity)
        || identity < 100_000
        || identity > 2_147_483_647
    )
        throw new Error('Invalid native execution identity')

    for (;;) {
        const processes = readdirSync('/proc').filter(entry => /^[1-9]\d*$/u.test(entry)).map(Number)
        let remaining = false

        for (const pid of processes) {
            if (!belongsToIdentity(
                pid,
                identity,
                kind,
            ))
                continue

            remaining = true

            try {
                process.kill(pid, 'SIGKILL')
            } catch (error) {
                if ((error as NodeJS.ErrnoException).code !== 'ESRCH')
                    throw error
            }
        }

        if (!remaining)
            return

        await delay(20)
    }
}

export const reapNativeUid = async (uid: number): Promise<void> => await reapNativeIdentity(uid, 'uid')

export const reapNativeGid = async (gid: number): Promise<void> => await reapNativeIdentity(gid, 'gid')
