import { Worker } from 'node:worker_threads'
import {
    type BaseMessage,
} from '@langchain/core/messages'
import { DEFAULT_AGENT_ATTEMPT_HEARTBEAT } from '@lixpi/constants'
import { logAgentTurnTiming } from './turn-timing.ts'
import {
    createAgentGraphNonce,
    decodeAgentGraphFrame,
    encodeAgentGraphFrame,
    maxGraphFrameBytes,
    sendInterval,
    type AgentGraphCall,
    type AgentGraphCallback,
    type AgentGraphManifest,
} from './wire.ts'

type IsolateResult = { messages: BaseMessage[] } | { error: unknown }

class GraphIsolateWorker {
    readonly worker = new Worker(
        new URL('./graph-isolate-worker.ts', import.meta.url),
        {
            env: {},
            execArgv: ['--experimental-transform-types'],
        },
    )
    readonly exit: Promise<void>
    error?: Error
    private readonly startup = Promise.withResolvers<Error | undefined>()
    private exited = false
    private terminating = false

    constructor() {
        this.worker.once(
            'message',
            message => void this.startup.resolve(message === 'ready' ? undefined : new Error('CONVERSATION_GRAPH_WORKER_FAILED')),
        )
        this.worker.once('error', error => {
            this.error = error
            this.startup.resolve(error)
        })
        this.exit = new Promise(resolve => {
            this.worker.once('exit', () => {
                this.exited = true
                this.startup.resolve(this.error ?? new Error('CONVERSATION_GRAPH_WORKER_FAILED'))
                resolve()
            })
        })
    }

    async ready(): Promise<void> {
        const error = await this.startup.promise

        if (error)
            throw error
    }

    get available(): boolean {
        return !this.exited && !this.terminating && !this.error
    }

    terminate = (): void => {
        if (
            this.exited
            || this.terminating
        )
            return

        this.terminating = true
        void this.worker.terminate()
    }
}

// The agent loop reaches models, checkpoints, and tools only through `call`.
const executeOnGraphIsolate = async (
    isolate: GraphIsolateWorker,
    manifest: AgentGraphManifest,
    call: AgentGraphCall,
    signal: AbortSignal,
): Promise<BaseMessage[]> => {
    const {
        worker,
        terminate,
    } = isolate
    const nonce = createAgentGraphNonce()
    const heartbeat = manifest.heartbeat ?? DEFAULT_AGENT_ATTEMPT_HEARTBEAT
    const failures = new Map<number, unknown>()
    let result: IsolateResult | undefined
    let keepAlive: ReturnType<typeof setInterval> | undefined
    const traceToolAuthorization = process.env.AGENT_TURN_TIMING_DEBUG === 'true'
    let toolAuthorization: {
        started?: number
        finished?: number
    } | undefined
    signal.addEventListener(
        'abort',
        terminate,
        { once: true },
    )
    const send = async (frame: Record<string, unknown>): Promise<void> => {
        const bytes = await encodeAgentGraphFrame(
            {
                nonce,
                ...frame,
            },
            maxGraphFrameBytes,
        )

        if (
            isolate.available
            && !signal.aborted
        )
            worker.postMessage(bytes)
    }
    const handle = async (data: Uint8Array): Promise<void> => {
        const frame = await decodeAgentGraphFrame(data, maxGraphFrameBytes)

        if (
            !isolate.available
            || frame.nonce !== nonce
            || signal.aborted
        )
            return

        if (
            frame.kind === 'complete'
            && Array.isArray(frame.messages)
        ) {
            result = { messages: frame.messages as BaseMessage[] }
            terminate()

            return
        }

        if (frame.kind === 'failed') {
            result = { error: failures.get(
                Number(frame.sequence),
            ) ?? new Error(typeof frame.code === 'string' ? frame.code : 'CONVERSATION_GRAPH_WORKER_FAILED') }
            terminate()

            return
        }

        if (
            frame.kind !== 'callback'
            || typeof frame.sequence !== 'number'
            || !frame.callback
        )
            return

        const sequence = frame.sequence
        const callback = frame.callback as AgentGraphCallback
        const authorization = traceToolAuthorization
            && (callback.operation === 'authorize-tool' || callback.operation === 'authorize-tool-list')
            ? toolAuthorization
            : undefined

        if (authorization)
            authorization.started ??= performance.now()

        if (
            traceToolAuthorization
            && callback.operation === 'invoke-model'
        ) {
            const started = toolAuthorization?.started
            const finished = toolAuthorization?.finished
            toolAuthorization = undefined

            if (
                started !== undefined
                && finished !== undefined
            )
                logAgentTurnTiming(
                    'graph-tools-authorized',
                    {},
                    finished - started,
                )
        }

        let reply: Record<string, unknown>

        try {
            reply = {
                kind: 'ok',
                sequence,
                value: await call(callback),
            }

            if (
                traceToolAuthorization
                && callback.operation === 'before-model'
            )
                toolAuthorization = {}
        } catch (error) {
            failures.set(sequence, error)
            reply = {
                kind: 'failed',
                sequence,
            }
        }

        if (authorization)
            authorization.finished = performance.now()

        await send(reply)
    }
    const receive = async (data: Uint8Array): Promise<void> => {
        try {
            await handle(data)
        } catch (error) {
            if (isolate.available) {
                result = { error }
                terminate()
            }
        }
    }

    try {
        signal.throwIfAborted()
        const waitingSince = performance.now()
        await isolate.ready()
        logAgentTurnTiming(
            'graph-isolate-ready',
            {},
            performance.now() - waitingSince,
        )
        signal.throwIfAborted()
        worker.on('message', receive)
        worker.postMessage({
            nonce,
            manifest,
        })
        keepAlive = setInterval(
            () => {
                if (
                    !signal.aborted
                    && isolate.available
                )
                    worker.postMessage('heartbeat')
            },
            sendInterval(heartbeat),
        )
        keepAlive.unref()

        await isolate.exit
        signal.throwIfAborted()

        if (!result)
            throw isolate.error ?? new Error('CONVERSATION_GRAPH_WORKER_FAILED')

        if ('error' in result)
            throw result.error

        return result.messages
    } catch (error) {
        signal.throwIfAborted()

        throw error
    } finally {
        clearInterval(keepAlive)
        signal.removeEventListener('abort', terminate)
        terminate()
        await isolate.exit
    }
}

export const runAgentGraphIsolate = async (
    manifest: AgentGraphManifest,
    call: AgentGraphCall,
    signal: AbortSignal,
): Promise<BaseMessage[]> => {
    signal.throwIfAborted()

    return await executeOnGraphIsolate(
        new GraphIsolateWorker(),
        manifest,
        call,
        signal,
    )
}

// A runner keeps one spare with its imports loaded. Each isolate receives one
// manifest during its lifetime, so module state cannot cross invocations.
export class AgentGraphIsolatePool {
    private reserve?: GraphIsolateWorker
    private closed?: Promise<void>

    constructor(private readonly stop: AbortSignal) {
        stop.throwIfAborted()
        this.reserve = new GraphIsolateWorker()
        stop.addEventListener(
            'abort',
            this.onStop,
            { once: true },
        )
    }

    async ready(): Promise<void> {
        await this.reserve?.ready()
        this.stop.throwIfAborted()
    }

    async run(
        manifest: AgentGraphManifest,
        call: AgentGraphCall,
        signal: AbortSignal,
    ): Promise<BaseMessage[]> {
        signal.throwIfAborted()
        this.stop.throwIfAborted()

        if (this.closed)
            throw new Error('CONVERSATION_GRAPH_WORKER_FAILED')

        const isolate = this.reserve?.available ? this.reserve : new GraphIsolateWorker()
        this.reserve = undefined

        try {
            this.reserve = new GraphIsolateWorker()
        } catch {
            // A failed refill leaves this invocation with its reserved thread.
        }

        return await executeOnGraphIsolate(
            isolate,
            manifest,
            call,
            signal,
        )
    }

    async close(): Promise<void> {
        if (!this.closed) {
            this.stop.removeEventListener('abort', this.onStop)
            const reserve = this.reserve
            this.reserve = undefined
            reserve?.terminate()
            this.closed = reserve?.exit ?? Promise.resolve()
        }

        await this.closed
    }

    private readonly onStop = (): void => void this.close()
}
