import { spawn } from 'node:child_process'
import { createConnection } from 'node:net'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import { NativeJsonLinesProcess } from './native-json-lines.ts'
import {
    SandboxLaunchError,
    type SandboxContainerState,
} from '../sandbox/sandbox-types.ts'

export const SHARED_RELAY_DIRECTORY = '/run/lixpi-native-relays'
export type SharedNativeHarness = 'claude-code' | 'codex'

export type SharedNativeLocator = {
    harness: SharedNativeHarness
    host: string
    id: string
}

export type SharedNativeWorkload = {
    id: string
    name: string
    state: SandboxContainerState
    labels: Record<string, string>
    host: string
    workspace: string
    port?: number
    token?: string
    uid: number
    gid: number
}

export type SharedNativeLaunch = {
    harness: SharedNativeHarness
    name: string
    labels: Record<string, string>
    expiresAt: number
    uid: number
    profile?: string
    profilesVolume?: string
}

const missingService = (error: unknown): boolean => (error as NodeJS.ErrnoException)?.code === 'ENOENT'
    || (error as NodeJS.ErrnoException)?.code === 'ECONNREFUSED'

export class SharedNativeEnvironments {
    readonly harnesses: SharedNativeHarness[] = ['claude-code', 'codex']

    constructor(readonly directory: string) {}

    private socket = (harness: SharedNativeHarness): string => join(this.directory, `${harness}.sock`)

    private async request<Result>(
        harness: SharedNativeHarness,
        body: Record<string, unknown>,
    ): Promise<Result> {
        const socket = createConnection(
            this.socket(harness),
        )
        const lines = createInterface({ input: socket })
        const response = Promise.withResolvers<Result>()
        const timeout = setTimeout(
            () => response.reject(
                new Error('The native environment did not confirm the operation.'),
            ),
            10_000,
        )
        socket.on('error', response.reject)
        socket.once(
            'close',
            () => response.reject(
                new Error('The native environment connection ended.'),
            ),
        )
        socket.once('connect', () => socket.write(`${JSON.stringify(body)}\n`))
        lines.once('line', line => {
            try {
                const reply = JSON.parse(line) as {
                    ok?: boolean
                    value: Result
                }

                if (reply.ok !== true)
                    throw new SandboxLaunchError('engine-failure', `The ${harness} environment refused ${body.kind}.`)

                response.resolve(reply.value)
            } catch (error) {
                response.reject(error)
            }
        })

        try {
            return await response.promise
        } finally {
            clearTimeout(timeout)
            lines.close()
            socket.destroy()
        }
    }

    list = async (harness: SharedNativeHarness): Promise<SharedNativeWorkload[] | null> => {
        try {
            return await this.request(harness, { kind: 'list' })
        } catch (error) {
            if (missingService(error))
                return null

            throw error
        }
    }

    status = async (harness: SharedNativeHarness): Promise<{ host: string } | null> => {
        try {
            return await this.request(harness, { kind: 'status' })
        } catch (error) {
            if (missingService(error))
                return null

            throw error
        }
    }

    inspect = async (
        harness: SharedNativeHarness,
        target: string,
    ): Promise<SharedNativeWorkload | null> =>
        this.request(
            harness,
            {
                kind: 'inspect',
                target,
            },
        )

    create = async ({
        harness,
        profilesVolume: _profilesVolume,
        ...spec
    }: SharedNativeLaunch): Promise<SharedNativeWorkload> =>
        this.request(
            harness,
            {
                kind: 'create',
                ...spec,
            },
        )

    control = async (
        harness: SharedNativeHarness,
        target: string,
        kind: 'start' | 'pause' | 'interrupt' | 'quiesce' | 'remove' | 'renew',
        expiresAt?: number,
    ): Promise<void> =>
        void (await this.request(
            harness,
            {
                kind,
                target,
                expiresAt,
            },
        ))

    openClaude = (
        target: string,
        args: string[],
        format?: 'json',
        acceptedJsonExit?: ConstructorParameters<typeof NativeJsonLinesProcess>[2],
    ): NativeJsonLinesProcess =>
        new NativeJsonLinesProcess(
            spawn(
                process.execPath,
                [
                    '--experimental-transform-types',
                    fileURLToPath(
                        new URL('./native-environment-bridge.ts', import.meta.url),
                    ),
                    this.socket('claude-code'), target, ...args,
                ],
                { stdio: ['pipe', 'pipe', 'pipe'] },
            ),
            format,
            acceptedJsonExit,
        )
}
