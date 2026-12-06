import * as process from 'node:process'
import {
    parentPort,
    type MessagePort,
} from 'node:worker_threads'
import { DEFAULT_AGENT_ATTEMPT_HEARTBEAT } from '@lixpi/constants'
import { connectCallbackPorts } from './callback-ports.ts'
import { prepareAgentGraph } from './graph.ts'
import {
    agentGraphFailureCode,
    decodeAgentGraphFrame,
    encodeAgentGraphFrame,
    maxCallbacks,
    maxGraphFrameBytes,
    type AgentGraphCall,
    type AgentGraphCallback,
    type AgentGraphManifest,
} from './wire.ts'

const maxPending = 512

const failedCallback = (error: unknown): number | undefined => {
    for (
        let depth = 0;
        depth < 12
        && error instanceof Error;
        depth++
    ) {
        const matching = /^CONVERSATION_GRAPH_CALLBACK_FAILED:(\d+)$/u.exec(error.message)

        if (matching)
            return Number(matching[1])

        error = error.cause
    }

    return undefined
}

const executeGraph = async (
    port: MessagePort,
    nonce: string,
    manifest: AgentGraphManifest,
): Promise<void> => {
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
    const send = async (frame: Record<string, unknown>): Promise<void> =>
        port.postMessage(
            await encodeAgentGraphFrame(
                {
                    nonce,
                    ...frame,
                },
                maxGraphFrameBytes,
            ),
        )
    const receive = async (message: Uint8Array): Promise<void> => {
        const response = await decodeAgentGraphFrame(message, maxGraphFrameBytes)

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
    const call: AgentGraphCall = async <T>(callback: AgentGraphCallback): Promise<T> => {
        if (expiresAt <= Date.now())
            process.exit(1)

        if (
            next >= maxCallbacks
            || pending.size >= maxPending
        )
            throw new Error('CONVERSATION_GRAPH_CALLBACK_LIMIT')

        const sequence = ++next
        const awaited = Promise.withResolvers<unknown>()
        pending.set(sequence, awaited)

        try {
            await send({
                kind: 'callback',
                sequence,
                callback,
            })

            return (await awaited.promise) as T
        } finally {
            pending.delete(sequence)
        }
    }

    try {
        const ports = connectCallbackPorts(manifest, call)
        await ports.assertCurrent()
        const invoke = await prepareAgentGraph(
            {
                ...manifest,
                signal: abort.signal,
            },
            ports,
        )
        await send({
            kind: 'complete',
            messages: await invoke(),
        })
    } catch (error) {
        await send({
            kind: 'failed',
            sequence: failedCallback(error),
            code: agentGraphFailureCode(error),
        })
    }
}

const port = parentPort

if (port) {
    port.once(
        'message',
        async (start: {
            nonce: string
            manifest: AgentGraphManifest
        }) => {
            await executeGraph(
                port,
                start.nonce,
                start.manifest,
            )
        },
    )
    port.postMessage('ready')
}
