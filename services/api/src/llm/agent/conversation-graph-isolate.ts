import { randomBytes } from 'node:crypto'
import {
    Worker,
    parentPort,
    workerData,
    type MessagePort,
} from 'node:worker_threads'
import { DEFAULT_AGENT_ATTEMPT_HEARTBEAT } from '@lixpi/constants'
import {
    prepareConversationGraph,
    ConversationGraphWorkerUnavailable,
    type ConversationGraphDriver,
} from './conversation-graph-driver.ts'
import {
    applyConversationGraphCallback,
    connectConversationGraphPorts,
    describeConversationGraph,
    type ConversationGraphCall,
    type ConversationGraphCallback,
    type ConversationGraphManifest,
} from './conversation-graph-worker-ports.ts'
import {
    decodeConversationGraphFrame,
    encodeConversationGraphFrame,
} from './conversation-graph-wire.ts'
import {
    type BaseMessage,
} from '@langchain/core/messages'

const frameLimit = 16 * 1024 * 1024
const callbackLimit = 8192

const send = async (
    port: Pick<MessagePort, 'postMessage'>,
    frame: Record<string, unknown>,
): Promise<void> => port.postMessage(await encodeConversationGraphFrame(frame, frameLimit))

type WorkerResult = { messages: BaseMessage[] } | { error: unknown }

export const runConversationGraphIsolate = async (
    manifest: ConversationGraphManifest,
    call: ConversationGraphCall,
    signal: AbortSignal,
): Promise<BaseMessage[]> => {
    signal.throwIfAborted()
    const nonce = randomBytes(24).toString('hex')
    const worker = new Worker(
        new URL(import.meta.url),
        {
            env: {},
            execArgv: ['--experimental-transform-types'],
            workerData: {
                nonce,
                manifest,
            },
        },
    )
    const exit = Promise.withResolvers<void>()
    const heartbeat = manifest.heartbeat ?? DEFAULT_AGENT_ATTEMPT_HEARTBEAT
    const failures = new Map<number, unknown>()
    let result: WorkerResult | undefined
    let exited = false
    const terminate = () => {
        if (!exited)
            void worker.terminate()
    }
    const keepAlive = setInterval(
        () => {
            if (
                !signal.aborted
                && !exited
            )
                worker.postMessage('heartbeat')
        },
        heartbeat.missedThreshold === 1 ? Math.max(
            1,
            Math.floor(heartbeat.intervalMs / 2),
        ) : heartbeat.intervalMs,
    )
    keepAlive.unref()
    signal.addEventListener(
        'abort',
        terminate,
        { once: true },
    )
    worker.on('error', error => void (result = { error }))
    worker.once('exit', () => {
        exited = true
        exit.resolve()
    })
    const handle = async (data: Uint8Array): Promise<void> => {
        const frame = await decodeConversationGraphFrame(data, frameLimit)

        if (
            frame.nonce !== nonce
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
            ) ?? new Error('CONVERSATION_GRAPH_WORKER_FAILED') }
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

        try {
            const value = await call(frame.callback as ConversationGraphCallback)

            if (
                !exited
                && !signal.aborted
            )
                await send(
                    worker,
                    {
                        nonce,
                        kind: 'ok',
                        sequence,
                        value,
                    },
                )
        } catch (error) {
            failures.set(sequence, error)

            if (
                !exited
                && !signal.aborted
            )
                await send(
                    worker,
                    {
                        nonce,
                        kind: 'failed',
                        sequence,
                    },
                )
        }
    }
    worker.on('message', async (data: Uint8Array) => {
        try {
            await handle(data)
        } catch (error) {
            result = { error }
            terminate()
        }
    })

    try {
        if (signal.aborted)
            terminate()

        await exit.promise
        signal.throwIfAborted()

        if (!result)
            throw new ConversationGraphWorkerUnavailable()

        if ('error' in result)
            throw result.error

        return result.messages
    } finally {
        clearInterval(keepAlive)
        signal.removeEventListener('abort', terminate)
    }
}

export const prepareIsolatedConversationGraph: ConversationGraphDriver = async (
    invocation,
    owner,
) => {
    const manifest = describeConversationGraph(invocation, owner)
    const permits = new Map<string, string>()
    const call: ConversationGraphCall = async <T>(callback: ConversationGraphCallback): Promise<T> => (await applyConversationGraphCallback(
        owner,
        invocation,
        callback,
        permits,
    )) as T

    return async () => {
        const nonce = randomBytes(24).toString('hex')
        await invocation.host?.assigned(nonce)

        try {
            return await runConversationGraphIsolate(
                manifest,
                call,
                invocation.signal,
            )
        } finally {
            await invocation.host?.exited(nonce)
        }
    }
}

const executeGraph = async (
    port: MessagePort,
    data: {
        nonce: string
        manifest: ConversationGraphManifest
    },
): Promise<void> => {
    const {
        nonce,
        manifest,
    } = data
    const pending = new Map<number, ReturnType<typeof Promise.withResolvers<unknown>>>()
    const heartbeat = manifest.heartbeat ?? DEFAULT_AGENT_ATTEMPT_HEARTBEAT
    const abort = new AbortController()
    const timeout = heartbeat.intervalMs * heartbeat.missedThreshold
    let expiresAt = Date.now() + timeout
    let timer: ReturnType<typeof setTimeout>
    let next = 0
    const arm = () => {
        const now = Date.now()

        if (expiresAt <= now)
            process.exit(1)

        expiresAt = now + timeout
        clearTimeout(timer)
        timer = setTimeout(() => process.exit(1), timeout)
    }
    const receive = async (message: Uint8Array): Promise<void> => {
        const response = await decodeConversationGraphFrame(message, frameLimit)

        if (
            response.nonce !== nonce
            || typeof response.sequence !== 'number'
        )
            return

        const awaited = pending.get(response.sequence)

        if (response.kind === 'ok')
            awaited?.resolve(response.value)
        else if (response.kind === 'failed')
            awaited?.reject(
                new Error(`CONVERSATION_GRAPH_CALLBACK_FAILED:${response.sequence}`),
            )
    }
    arm()
    port.on('message', async (message: string | Uint8Array) => {
        if (message === 'heartbeat')
            arm()
        else if (message instanceof Uint8Array) {
            try {
                await receive(message)
            } catch {
                process.exit(1)
            }
        }
    })
    const call: ConversationGraphCall = async <T>(callback: ConversationGraphCallback): Promise<T> => {
        if (expiresAt <= Date.now())
            process.exit(1)

        if (
            next >= callbackLimit
            || pending.size >= 512
        )
            throw new Error('CONVERSATION_GRAPH_CALLBACK_LIMIT')

        const sequence = ++next
        const awaited = Promise.withResolvers<unknown>()
        pending.set(sequence, awaited)

        try {
            await send(
                port,
                {
                    nonce,
                    kind: 'callback',
                    sequence,
                    callback,
                },
            )

            return (await awaited.promise) as T
        } finally {
            pending.delete(sequence)
        }
    }
    const {
        tools: _tools,
        contextWindow: _contextWindow,
        maxTokens: _maxTokens,
        ...invocation
    } = manifest
    const ports = connectConversationGraphPorts(manifest, call)

    try {
        await ports.assertCurrent()
        const invoke = await prepareConversationGraph(
            {
                ...invocation,
                signal: abort.signal,
            },
            ports,
        )
        await send(
            port,
            {
                nonce,
                kind: 'complete',
                messages: await invoke(),
            },
        )
    } catch (error) {
        let cause = error
        let sequence: number | undefined

        for (
            let depth = 0;
            depth < 12
            && cause instanceof Error;
            depth++
        ) {
            const matching = /^CONVERSATION_GRAPH_CALLBACK_FAILED:(\d+)$/u.exec(cause.message)

            if (matching) {
                sequence = Number(matching[1])

                break
            }

            cause = cause.cause
        }

        await send(
            port,
            {
                nonce,
                kind: 'failed',
                sequence,
            },
        )
    }
}

if (
    parentPort
    && workerData
)
    await executeGraph(parentPort, workerData)
