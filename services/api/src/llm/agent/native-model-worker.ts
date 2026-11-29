import { randomUUID } from 'node:crypto'
import {
    type Message,
    type MessageCreateParamsNonStreaming,
    type RawMessageStreamEvent,
} from '@anthropic-ai/sdk/resources/messages'
import { NATS_SUBJECTS } from '@lixpi/constants'
import NatsService from '@lixpi/nats-service'
import {
    type AgentBedrockTransport,
} from './agent-bedrock-model.ts'

const {
    NATIVE_MODEL_INVOKE,
    NATIVE_MODEL_CANCEL,
    NATIVE_MODEL_REPLY,
} = NATS_SUBJECTS.CONVERSATION_SUBJECTS
const callTimeoutMs = 1_200_000
const readinessTimeoutMs = 1000
const acceptanceTimeoutMs = 3000
const decoder = new TextDecoder()
const encoder = new TextEncoder()
const requestIdPattern = /^[0-9a-f]{32}$/

type Connection = NonNullable<ReturnType<NatsService['getConnection']>>
type Invocation = {
    kind: 'invoke'
    id: string
    deadline: number
    acceptBy: number
    streaming: boolean
    request: MessageCreateParamsNonStreaming
}
type Request = Invocation | {
    kind: 'ready'
    id: string
}
type Frame =
    | { kind: 'ready' }
    | { kind: 'accepted' }
    | {
        kind: 'events'
        events: RawMessageStreamEvent[]
    }
    | {
        kind: 'complete'
        message: Message
    }
    | {
        kind: 'rejected'
        status?: number
    }

class NativeModelWorkerError extends Error {
    constructor(
        message: string,
        readonly status?: number,
    ) {
        super(message)
    }
}

const replySubject = (id: string): string => `${NATIVE_MODEL_REPLY}.${id}`

const publish = (
    connection: Connection,
    subject: string,
    data: unknown,
): void => {
    const payload = encoder.encode(
        JSON.stringify(data),
    )

    if (payload.byteLength > (connection.info?.max_payload ?? 1024 * 1024))
        throw new NativeModelWorkerError('AGENT_MODEL_WORKER_PAYLOAD_TOO_LARGE', 413)

    connection.publish(subject, payload)
}

const parse = <T>(data: Uint8Array): T => JSON.parse(
    decoder.decode(data),
) as T

async function* exchange(
    connection: Connection,
    input: Omit<Invocation, 'id'> | { kind: 'ready' },
    signal: AbortSignal,
): AsyncGenerator<Frame> {
    signal.throwIfAborted()
    const id = randomUUID().replaceAll('-', '')
    const replies = connection.subscribe(
        replySubject(id),
    )
    const stop = (): void => void replies.unsubscribe()
    let submitted = false
    let done = false
    const acceptance = input.kind === 'invoke' ? setTimeout(stop, acceptanceTimeoutMs) : undefined
    signal.addEventListener(
        'abort',
        stop,
        { once: true },
    )

    try {
        publish(
            connection,
            NATIVE_MODEL_INVOKE,
            {
                ...input,
                id,
            },
        )
        submitted = true

        for await (const reply of replies) {
            signal.throwIfAborted()
            const frame = parse<Frame>(reply.data)
            clearTimeout(acceptance)
            done = frame.kind !== 'accepted' && frame.kind !== 'events'
            yield frame

            if (done)
                return
        }

        signal.throwIfAborted()

        throw new Error('AGENT_MODEL_WORKER_DISCONNECTED')
    } finally {
        clearTimeout(acceptance)
        replies.unsubscribe()
        signal.removeEventListener('abort', stop)

        if (
            submitted
            && !done
            && input.kind === 'invoke'
            && !connection.isClosed()
        ) {
            try {
                publish(
                    connection,
                    NATIVE_MODEL_CANCEL,
                    { id },
                )
            } catch {
                // The worker still has a deadline if the cancellation cannot be delivered.
            }
        }
    }
}

export const nativeModelWorkerAvailable = async (connection = NatsService.getInstance()?.getConnection()): Promise<boolean> => {
    if (
        !connection
        || connection.isClosed()
    )
        return false

    try {
        for await (const frame of exchange(
            connection,
            { kind: 'ready' },
            AbortSignal.timeout(readinessTimeoutMs),
        ))
            return frame.kind === 'ready'
    } catch {
        return false
    }

    return false
}

export const createNativeModelWorkerTransport = (connection: () => Connection | null | undefined = () => NatsService.getInstance()?.getConnection()): AgentBedrockTransport => {
    const invoke = (
        request: MessageCreateParamsNonStreaming,
        streaming: boolean,
        signal?: AbortSignal,
    ) => {
        const broker = connection()

        if (
            !broker
            || broker.isClosed()
        )
            throw new Error('AGENT_MODEL_WORKER_UNAVAILABLE')

        const timeout = AbortSignal.timeout(callTimeoutMs)
        const now = Date.now()

        return exchange(
            broker,
            {
                kind: 'invoke',
                request,
                streaming,
                deadline: now + callTimeoutMs,
                acceptBy: now + acceptanceTimeoutMs,
            },
            signal ? AbortSignal.any([signal, timeout]) : timeout,
        )
    }

    const reject = (frame: Extract<Frame, { kind: 'rejected' }>): never => {
        throw new NativeModelWorkerError('AGENT_MODEL_WORKER_REJECTED', frame.status)
    }

    return {
        create: async (request, signal) => {
            for await (const frame of invoke(
                request,
                false,
                signal,
            )) {
                if (frame.kind === 'complete')
                    return frame.message

                if (frame.kind === 'rejected')
                    reject(frame)
            }

            throw new Error('AGENT_MODEL_WORKER_RESPONSE_MISSING')
        },
        stream: (request, signal) => {
            let message: Message | undefined
            const events = async function* () {
                for await (const frame of invoke(
                    request,
                    true,
                    signal,
                )) {
                    if (frame.kind === 'events')
                        yield* frame.events
                    else if (frame.kind === 'complete')
                        message = frame.message
                    else if (frame.kind === 'rejected')
                        reject(frame)
                }
            }

            return {
                [Symbol.asyncIterator]: events,
                finalMessage: async () => {
                    if (!message)
                        throw new Error('AGENT_MODEL_WORKER_RESPONSE_MISSING')

                    return message
                },
            }
        },
    }
}

export const openNativeModelWorker = async (
    connection: Connection,
    transport: AgentBedrockTransport,
    concurrency: number,
    stop: AbortSignal,
): Promise<void> => {
    const active = new Map<string, AbortController>()
    const jobs = connection.subscribe(NATIVE_MODEL_INVOKE, { queue: 'lixpi-native-model-workers' })
    const cancellations = connection.subscribe(NATIVE_MODEL_CANCEL)
    const send = (
        id: string,
        frame: Frame,
    ): void => {
        if (
            !connection.isClosed()
            && !stop.aborted
        )
            publish(
                connection,
                replySubject(id),
                frame,
            )
    }
    const onStop = (): void => {
        jobs.unsubscribe()
        cancellations.unsubscribe()

        for (const controller of active.values())
            controller.abort()
    }
    stop.addEventListener(
        'abort',
        onStop,
        { once: true },
    )

    if (stop.aborted)
        onStop()

    const run = async (
        job: Invocation,
        remainingMs: number,
    ): Promise<void> => {
        const controller = new AbortController()
        active.set(job.id, controller)

        try {
            const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(remainingMs)])
            send(job.id, { kind: 'accepted' })

            if (!job.streaming) {
                send(
                    job.id,
                    {
                        kind: 'complete',
                        message: await transport.create(job.request, signal),
                    },
                )

                return
            }

            const stream = transport.stream(job.request, signal)
            let queued: RawMessageStreamEvent[] = []
            let timer: ReturnType<typeof setTimeout> | undefined
            let sentTextEvent = false
            const flush = (): void => {
                clearTimeout(timer)
                timer = undefined

                if (queued.length) {
                    try {
                        send(
                            job.id,
                            {
                                kind: 'events',
                                events: queued,
                            },
                        )
                    } catch {
                        controller.abort()
                    }

                    queued = []
                }
            }

            try {
                for await (const event of stream) {
                    signal.throwIfAborted()
                    queued.push(event)

                    if (
                        !sentTextEvent
                        && event.type === 'content_block_delta'
                        && event.delta.type === 'text_delta'
                    ) {
                        sentTextEvent = true
                        flush()
                    } else if (queued.length >= 16)
                        flush()
                    else
                        timer ??= setTimeout(flush, 25)
                }

                flush()
                signal.throwIfAborted()
                send(
                    job.id,
                    {
                        kind: 'complete',
                        message: await stream.finalMessage(),
                    },
                )
            } finally {
                clearTimeout(timer)
            }
        } catch (error) {
            const status = (error as { status?: unknown })?.status
            // A failed result publication happens after possible billing and is ambiguous.
            const knownProviderStatus = !(error instanceof NativeModelWorkerError)
                && typeof status === 'number'
                && [400, 401, 403, 404, 413, 422, 429].includes(status)

            try {
                send(job.id, knownProviderStatus ? {
                    kind: 'rejected',
                    status,
                } : { kind: 'rejected' })
            } catch {
                // The request owner will treat the missing terminal frame as ambiguous.
            }
        } finally {
            active.delete(job.id)
        }
    }

    const receive = async (): Promise<void> => {
        for await (const incoming of jobs) {
            const job = readRequest<Request>(incoming.data)

            if (
                !job
                || !requestIdPattern.test(job.id)
            )
                continue

            if (job.kind === 'ready') {
                if (active.size < concurrency)
                    send(job.id, { kind: 'ready' })

                continue
            }

            const now = Date.now()
            const remainingMs = job.deadline - now

            if (
                job.kind !== 'invoke'
                || !Number.isSafeInteger(job.acceptBy)
                || now >= job.acceptBy
                || !Number.isSafeInteger(remainingMs)
                || remainingMs < 1
                || remainingMs > callTimeoutMs + acceptanceTimeoutMs
                || !job.request
                || typeof job.request.model !== 'string'
                || !/^(?:[a-z]{2,8}\.)?anthropic\.claude[-a-z0-9.:]+$/i.test(job.request.model)
                || !Array.isArray(job.request.messages)
            ) {
                send(
                    job.id,
                    {
                        kind: 'rejected',
                        status: 400,
                    },
                )

                continue
            }

            if (active.has(job.id))
                continue

            if (active.size >= concurrency) {
                send(
                    job.id,
                    {
                        kind: 'rejected',
                        status: 429,
                    },
                )

                continue
            }

            void run(
                job,
                Math.min(remainingMs, callTimeoutMs),
            )
        }
    }

    const cancel = async (): Promise<void> => {
        for await (const incoming of cancellations) {
            const request = readRequest<{ id: string }>(incoming.data)

            if (
                request
                && requestIdPattern.test(request.id)
            )
                active.get(request.id)?.abort()
        }
    }

    try {
        await connection.flush()
        await Promise.race([receive(), cancel()])
    } finally {
        onStop()
        stop.removeEventListener('abort', onStop)
    }
}

const readRequest = <T>(data: Uint8Array): T | undefined => {
    try {
        return parse<T>(data)
    } catch {
        return undefined
    }
}
