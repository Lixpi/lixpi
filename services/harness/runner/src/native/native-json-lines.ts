import {
    spawn,
    type ChildProcessWithoutNullStreams,
} from 'node:child_process'
import { StringDecoder } from 'node:string_decoder'
import { setTimeout } from 'node:timers/promises'
import {
    nativeObject,
    type NativeJsonLines,
    type NativeMessage,
} from '@lixpi/agent-runtime/native-harness'

const MAX_LINE_SIZE = 2 * 1024 * 1024
const MAX_QUEUED_LINES = 128

type AcceptedJsonExit = (
    status: number,
    message: NativeMessage,
) => boolean

export class NativeJsonLinesProcess implements NativeJsonLines {
    private buffer = ''
    private readonly decoder = new StringDecoder('utf8')
    private readonly frames: NativeMessage[] = []
    private pending?: PromiseWithResolvers<NativeMessage | null>
    private ended = false
    private error?: Error
    private readonly exited = Promise.withResolvers<number | null>()
    private endingInput = false

    constructor(
        private readonly process: ChildProcessWithoutNullStreams,
        private readonly format?: 'json',
        private readonly acceptedJsonExit?: AcceptedJsonExit,
    ) {
        process.stdout.on('data', this.read)
        process.stderr.resume()
        process.stdin.on('error', this.fail)
        process.once('error', this.fail)
        process.once('close', this.finish)
        process.once('close', this.exited.resolve)
    }

    static inSandbox = (
        socketPath: string,
        containerId: string,
        command: readonly string[],
        format?: 'json',
        acceptedJsonExit?: AcceptedJsonExit,
    ): NativeJsonLinesProcess => {
        if (!/^[a-f0-9]{64}$/.test(containerId))
            throw new Error('The runner could not resolve the native sandbox instance.')

        const process = spawn(
            '/usr/bin/docker',
            [
                '--host',
                `unix://${socketPath}`,
                'container',
                'exec',
                '--interactive',
                '--workdir',
                '/workspace',
                containerId,
                ...command,
            ],
            { env: { PATH: '/usr/bin:/bin' } },
        )

        return new NativeJsonLinesProcess(
            process,
            format,
            acceptedJsonExit,
        )
    }

    private read = (data: Buffer): void => {
        this.buffer += this.decoder.write(data)

        if (this.format === 'json') {
            if (this.buffer.length > MAX_LINE_SIZE)
                this.fail()

            return
        }

        for (let newline = this.buffer.indexOf('\n'); newline >= 0; newline = this.buffer.indexOf('\n')) {
            const line = this.buffer.slice(0, newline).trim()
            this.buffer = this.buffer.slice(newline + 1)

            if (
                line.length > MAX_LINE_SIZE
                || this.frames.length >= MAX_QUEUED_LINES
            ) {
                this.fail()

                return
            }

            if (line)
                this.decode(line)
        }

        if (this.buffer.length > MAX_LINE_SIZE)
            this.fail()
    }

    private decode = (line: string): NativeMessage | undefined => {
        try {
            const value = nativeObject(
                JSON.parse(line),
            )

            if (!value) {
                this.fail()

                return
            }

            if (this.pending) {
                this.pending.resolve(value)
                this.pending = undefined

                return value
            }

            this.frames.push(value)

            return value
        } catch {
            this.fail()
        }
    }

    private finish = (status: number | null): void => {
        this.buffer += this.decoder.end()

        const lastLine = this.buffer.trim()
        const message = lastLine ? this.decode(lastLine) : undefined
        this.buffer = ''

        if (
            status !== 0
            && !(status !== null && this.format === 'json' && message && this.acceptedJsonExit?.(status, message))
        ) {
            this.fail()

            return
        }

        this.ended = true
        this.pending?.resolve(null)
        this.pending = undefined
    }

    private fail = (): void => {
        if (this.ended)
            return

        this.error = new Error('The native harness connection ended unexpectedly.')
        this.close()
    }

    next = async (): Promise<NativeMessage | null> => {
        const frame = this.frames.shift()

        if (frame)
            return frame

        if (this.error)
            throw this.error

        if (this.ended)
            return null

        if (this.pending)
            throw new Error('A native protocol reader is already active.')

        const pending = Promise.withResolvers<NativeMessage | null>()
        this.pending = pending

        return pending.promise
    }

    send = async (message: NativeMessage): Promise<void> => this.sendText(`${JSON.stringify(message)}\n`)

    sendText = async (text: string): Promise<void> => {
        if (this.ended)
            throw new Error('The native harness connection is closed.')

        await new Promise<void>((resolve, reject) => {
            this.process.stdin.write(text, error => {
                if (error)
                    reject(
                        new Error('The native harness could not receive a request.'),
                    )
                else
                    resolve()
            })
        })
    }

    endInput = (): void => void this.process.stdin.end()

    closeGracefully = async (): Promise<boolean> => {
        if (!this.endingInput) {
            this.endingInput = true
            this.endInput()
        }

        const timeout = new AbortController()

        try {
            const code = await Promise.race([
                this.exited.promise,
                setTimeout(
                    5000,
                    null,
                    { signal: timeout.signal },
                ),
            ])

            return code === 0
        } finally {
            timeout.abort()
        }
    }

    close = (): void => {
        this.ended = true

        if (this.error)
            this.pending?.reject(this.error)
        else
            this.pending?.resolve(null)

        this.pending = undefined
        this.process.stdin.destroy()
        this.process.stdout.destroy()
        this.process.kill()
    }
}
