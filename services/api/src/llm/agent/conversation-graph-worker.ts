import { AsyncLocalStorage } from 'node:async_hooks'
import {
    randomBytes,
    randomInt,
} from 'node:crypto'
import {
    CONVERSATION_GRAPH_EXIT_STREAM,
    DEFAULT_AGENT_ATTEMPT_HEARTBEAT,
    conversationGraphScope,
    type AgentAttemptHeartbeat,
} from '@lixpi/constants'
import { BaseMessage } from '@langchain/core/messages'
import {
    type NatsConnection,
} from '@nats-io/transport-node'
import {
    ConversationGraphWorkerUnavailable,
    type ConversationGraphDriver,
} from './conversation-graph-driver.ts'
import {
    applyConversationGraphCallback,
    describeConversationGraph,
    type ConversationGraphCallback,
    type ConversationGraphCall,
    type ConversationGraphManifest,
} from './conversation-graph-worker-ports.ts'
import {
    decodeConversationGraphFrame,
    encodeConversationGraphFrame,
    validConversationGraphNonce,
} from './conversation-graph-wire.ts'
import { runConversationGraphIsolate } from './conversation-graph-isolate.ts'

const callbackFailure = 'CONVERSATION_GRAPH_CALLBACK_FAILED:'
const graphDeadlineMs = 20 * 60 * 1000
const graphStartMs = 3_000
const maxCallbacks = 8192
const maxPending = 512

type GraphOutcome<T> = {
    ok: true
    value: T
} | {
    ok: false
    error: unknown
}

export type ConversationGraphExit = {
    nonce: string
    exitedAt: number
}

const persistGraphExit = async (
    connection: NatsConnection,
    scope: string,
    receipt: ConversationGraphExit,
): Promise<boolean> => {
    const subject = `${scope}.${receipt.nonce}.exit`

    try {
        const reply = await connection.request(
            subject,
            Buffer.from(
                JSON.stringify(receipt),
            ),
            {
                noMux: true,
                reply: `${subject}-ack`,
                timeout: 1_000,
            },
        )
        const acknowledgement = JSON.parse(
            new TextDecoder().decode(reply.data),
        ) as {
            stream?: string
            seq?: number
        }

        return acknowledgement.stream === CONVERSATION_GRAPH_EXIT_STREAM && Number.isSafeInteger(acknowledgement.seq)
    } catch {
        return false
    }
}

export const stopConversationGraphHost = async (
    connection: NatsConnection,
    scope: string,
    nonce: string,
): Promise<void> =>
    publish(
        connection,
        `${scope}.dispatch`,
        {
            kind: 'cancel',
            nonce,
            receiptRequired: true,
        },
    )

const graphHeartbeat = (settings: AgentAttemptHeartbeat | undefined): AgentAttemptHeartbeat => {
    if (
        !settings
        || !Number.isSafeInteger(settings.intervalMs)
        || settings.intervalMs < 1
        || !Number.isSafeInteger(settings.missedThreshold)
        || settings.missedThreshold < 1
        || settings.intervalMs * settings.missedThreshold > 2_147_483_647
    )
        return DEFAULT_AGENT_ATTEMPT_HEARTBEAT

    return settings
}

const sendInterval = (heartbeat: AgentAttemptHeartbeat): number => heartbeat.missedThreshold === 1
    ? Math.max(
        1,
        Math.floor(heartbeat.intervalMs / 2),
    )
    : heartbeat.intervalMs

const sequence = (value: unknown): value is number => typeof value === 'number'
    && Number.isSafeInteger(value)
    && value >= 1
    && value <= maxCallbacks

const frameLimit = (connection: NatsConnection): number => Math.min(connection.info?.max_payload ?? 1024 * 1024, 1024 * 1024)

const publish = async (
    connection: NatsConnection,
    subject: string,
    frame: object,
): Promise<void> => {
    connection.publish(subject, await encodeConversationGraphFrame(
        {
            protocolVersion: 1,
            ...frame,
        },
        frameLimit(connection),
    ))
}

const frameFor = async (
    connection: NatsConnection,
    bytes: Uint8Array,
    nonce?: string,
): Promise<Record<string, unknown> | undefined> => {
    try {
        const frame = await decodeConversationGraphFrame(
            bytes,
            frameLimit(connection),
        )

        return frame.protocolVersion === 1
            && validConversationGraphNonce(frame.nonce)
            && (nonce === undefined || nonce === frame.nonce)
            ? frame
            : undefined
    } catch {
        return undefined
    }
}

const callbackSequence = (error: unknown): number | undefined => {
    for (
        let depth = 0;
        depth < 12
        && error instanceof Error;
        depth++
    ) {
        if (error.message.startsWith(callbackFailure)) {
            const value = Number(
                error.message.slice(callbackFailure.length),
            )

            return sequence(value) ? value : undefined
        }

        error = error.cause
    }

    return undefined
}

export const createRemoteConversationGraphDriver = (
    connection: NatsConnection,
    workerInstanceId: string,
): ConversationGraphDriver => {
    const scope = conversationGraphScope(workerInstanceId)

    return async (invocation, owner) => {
        const manifest = describeConversationGraph(invocation, owner)
        const heartbeat = graphHeartbeat(invocation.heartbeat)

        return async () => {
            const nonce = randomBytes(24).toString('hex')
            const attempt = `${scope}.${nonce}`
            const active = new AbortController()
            const signal = AbortSignal.any([active.signal, invocation.signal, AbortSignal.timeout(graphDeadlineMs)])
            const runInOwnerScope = AsyncLocalStorage.snapshot()
            const outcome = Promise.withResolvers<GraphOutcome<BaseMessage[]>>()
            const seen = new Set<number>()
            const errors = new Map<number, unknown>()
            const toolPermits = new Map<string, string>()
            let liveness: ReturnType<typeof setTimeout> | undefined
            let keepAlive: ReturnType<typeof setInterval> | undefined
            let exitConfirmed = false
            const watchWorker = (duration: number): void => {
                clearTimeout(liveness)
                liveness = setTimeout(
                    () => active.abort(
                        new ConversationGraphWorkerUnavailable(),
                    ),
                    duration,
                )
                liveness.unref()
            }
            const aborted = (): void =>
                void outcome.resolve({
                    ok: false,
                    error: signal.reason,
                })
            signal.throwIfAborted()
            signal.addEventListener(
                'abort',
                aborted,
                { once: true },
            )

            const callbacks = connection.subscribe(
                `${attempt}.callback`,
                {
                    callback: async (error, message) => {
                        if (
                            error
                            || signal.aborted
                        )
                            return

                        const frame = await frameFor(
                            connection,
                            message.data,
                            nonce,
                        )

                        if (
                            frame?.kind !== 'callback'
                            || !sequence(frame.sequence)
                            || seen.has(frame.sequence)
                            || !frame.callback
                            || typeof frame.callback !== 'object'
                            || signal.aborted
                        )
                            return

                        const id = frame.sequence
                        seen.add(id)

                        try {
                            const value = await runInOwnerScope(
                                async () => await applyConversationGraphCallback(
                                    owner,
                                    {
                                        ...invocation,
                                        signal,
                                    },
                                    frame.callback as ConversationGraphCallback,
                                    toolPermits,
                                ),
                            )

                            if (!signal.aborted)
                                await publish(
                                    connection,
                                    `${attempt}.response`,
                                    {
                                        kind: 'ok',
                                        nonce,
                                        sequence: id,
                                        value,
                                    },
                                )
                        } catch (failure) {
                            errors.set(id, failure)

                            if (!signal.aborted)
                                await publish(
                                    connection,
                                    `${attempt}.response`,
                                    {
                                        kind: 'failed',
                                        nonce,
                                        sequence: id,
                                    },
                                ).catch(() => undefined)
                        }
                    },
                },
            )
            const results = connection.subscribe(
                `${attempt}.done`,
                {
                    callback: async (error, message) => {
                        if (
                            error
                            || signal.aborted
                        )
                            return

                        const frame = await frameFor(
                            connection,
                            message.data,
                            nonce,
                        )

                        if (
                            frame?.kind === 'failed'
                            || frame?.kind === 'complete'
                            || frame?.kind === 'unavailable'
                        )
                            exitConfirmed = true

                        if (frame?.kind === 'running')
                            watchWorker(heartbeat.intervalMs * heartbeat.missedThreshold)
                        else if (frame?.kind === 'unavailable')
                            outcome.resolve({
                                ok: false,
                                error: new ConversationGraphWorkerUnavailable(),
                            })
                        else if (frame?.kind === 'failed') {
                            const original = sequence(frame.sequence) ? errors.get(frame.sequence) : undefined
                            outcome.resolve({
                                ok: false,
                                error: original ?? new Error('CONVERSATION_GRAPH_WORKER_FAILED'),
                            })
                        } else if (
                            frame?.kind === 'complete'
                            && Array.isArray(frame.messages)
                            && frame.messages.every(BaseMessage.isInstance)
                        ) {
                            try {
                                await runInOwnerScope(owner.assertCurrent)
                                signal.throwIfAborted()
                                outcome.resolve({
                                    ok: true,
                                    value: frame.messages,
                                })
                            } catch (failure) {
                                outcome.resolve({
                                    ok: false,
                                    error: failure,
                                })
                            }
                        }
                    },
                },
            )
            let submitted = false

            try {
                await connection.flush()
                signal.throwIfAborted()
                await invocation.host?.assigned(nonce, scope)
                watchWorker(graphStartMs)
                await publish(
                    connection,
                    `${scope}.dispatch`,
                    {
                        kind: 'run',
                        nonce,
                        manifest,
                        receiptRequired: Boolean(invocation.host),
                    },
                )
                submitted = true
                keepAlive = setInterval(
                    async () => {
                        if (signal.aborted)
                            return

                        try {
                            await publish(
                                connection,
                                `${scope}.dispatch`,
                                {
                                    kind: 'heartbeat',
                                    nonce,
                                },
                            )
                        } catch {
                            // The execution host stops at its last confirmed deadline.
                        }
                    },
                    sendInterval(heartbeat),
                )
                keepAlive.unref()

                const result = await outcome.promise

                if (!result.ok)
                    throw result.error

                return result.value
            } finally {
                signal.removeEventListener('abort', aborted)
                clearTimeout(liveness)
                clearInterval(keepAlive)
                active.abort()
                callbacks.unsubscribe()
                results.unsubscribe()

                if (
                    submitted
                    && !exitConfirmed
                    && !connection.isClosed()
                )
                    await publish(
                        connection,
                        `${scope}.dispatch`,
                        {
                            kind: 'cancel',
                            nonce,
                            receiptRequired: Boolean(invocation.host),
                        },
                    ).catch(() => undefined)

                if (exitConfirmed)
                    await invocation.host?.exited(nonce)
            }
        }
    }
}

export const createEnrolledConversationGraphDriver = (
    connection: NatsConnection,
    instanceIds: readonly string[],
): ConversationGraphDriver => {
    if (!instanceIds.length)
        throw new Error('Native graph worker selection requires an enrolled instance')

    const drivers = instanceIds.map(instanceId => createRemoteConversationGraphDriver(connection, instanceId))
    let next = randomInt(drivers.length)

    return async (invocation, owner) => {
        const selected = drivers[next]!
        next = (next + 1) % drivers.length

        return await selected(invocation, owner)
    }
}

const runGraph = async (
    connection: NatsConnection,
    attempt: string,
    nonce: string,
    manifest: ConversationGraphManifest,
    signal: AbortSignal,
): Promise<void> => {
    const pending = new Map<number, ReturnType<typeof Promise.withResolvers<GraphOutcome<unknown>>>>()
    const stop = (): void => {
        for (const operation of pending.values())
            operation.resolve({
                ok: false,
                error: signal.reason,
            })
    }
    let next = 0
    let heartbeat: ReturnType<typeof setInterval> | undefined

    const responses = connection.subscribe(
        `${attempt}.response`,
        {
            callback: async (error, message) => {
                if (
                    error
                    || signal.aborted
                )
                    return

                const frame = await frameFor(
                    connection,
                    message.data,
                    nonce,
                )

                if (
                    !frame
                    || !sequence(frame.sequence)
                )
                    return

                const operation = pending.get(frame.sequence)

                if (frame.kind === 'ok')
                    operation?.resolve({
                        ok: true,
                        value: frame.value,
                    })
                else if (frame.kind === 'failed')
                    operation?.resolve({
                        ok: false,
                        error: new Error(`${callbackFailure}${frame.sequence}`),
                    })
            },
        },
    )
    signal.addEventListener(
        'abort',
        stop,
        { once: true },
    )

    const call: ConversationGraphCall = async <T>(callback: ConversationGraphCallback): Promise<T> => {
        signal.throwIfAborted()

        if (
            next >= maxCallbacks
            || pending.size >= maxPending
        )
            throw new Error('CONVERSATION_GRAPH_CALLBACK_LIMIT')

        const id = ++next
        const operation = Promise.withResolvers<GraphOutcome<unknown>>()
        pending.set(id, operation)

        try {
            await publish(
                connection,
                `${attempt}.callback`,
                {
                    kind: 'callback',
                    nonce,
                    sequence: id,
                    callback,
                },
            )

            const result = await operation.promise

            if (!result.ok)
                throw result.error

            return result.value as T
        } finally {
            pending.delete(id)
        }
    }

    try {
        await connection.flush()
        signal.throwIfAborted()
        const reportRunning = async (): Promise<void> => {
            if (!signal.aborted)
                await publish(
                    connection,
                    `${attempt}.done`,
                    {
                        kind: 'running',
                        nonce,
                    },
                )
        }
        await reportRunning()
        heartbeat = setInterval(
            async () => {
                try {
                    await reportRunning()
                } catch {
                    // The owner's watchdog handles a lost broker connection.
                }
            },
            sendInterval(
                graphHeartbeat(manifest.heartbeat),
            ),
        )
        heartbeat.unref()
        const messages = await runConversationGraphIsolate(
            manifest,
            call,
            signal,
        )
        signal.throwIfAborted()
        await publish(
            connection,
            `${attempt}.done`,
            {
                kind: 'complete',
                nonce,
                messages,
            },
        )
    } catch (error) {
        if (!signal.aborted)
            await publish(
                connection,
                `${attempt}.done`,
                {
                    kind: 'failed',
                    nonce,
                    sequence: callbackSequence(error),
                },
            ).catch(() => undefined)
    } finally {
        clearInterval(heartbeat)
        signal.removeEventListener('abort', stop)
        responses.unsubscribe()
    }
}

export const openConversationGraphWorker = async (
    connection: NatsConnection,
    workerInstanceId: string,
    stop: AbortSignal,
): Promise<{ closed: Promise<void> }> => {
    const scope = conversationGraphScope(workerInstanceId)
    const jobs = connection.subscribe(`${scope}.dispatch`, { queue: 'lixpi-native-graph-worker' })
    const active = new Map<string, {
        abort: AbortController
        renew: () => void
    }>()
    const exits = new Map<string, ConversationGraphExit>()
    const writing = new Set<string>()
    const runs = new Set<Promise<void>>()
    const recordExit = async (nonce: string): Promise<void> => {
        if (writing.has(nonce))
            return

        const receipt = exits.get(nonce) ?? {
            nonce,
            exitedAt: Date.now(),
        }
        exits.set(nonce, receipt)
        writing.add(nonce)

        try {
            if (await persistGraphExit(
                connection,
                scope,
                receipt,
            ))
                exits.delete(nonce)
        } finally {
            writing.delete(nonce)
        }
    }
    const receipts = setInterval(() => {
        for (const nonce of exits.keys())
            void recordExit(nonce)
    }, 2_000)
    receipts.unref()
    const close = (): void => {
        jobs.unsubscribe()

        for (const invocation of active.values())
            invocation.abort.abort()
    }
    stop.addEventListener(
        'abort',
        close,
        { once: true },
    )

    const closed = (async () => {
        try {
            for await (const job of jobs) {
                const frame = await frameFor(connection, job.data)

                if (
                    !frame
                    || !validConversationGraphNonce(frame.nonce)
                )
                    continue

                const nonce = frame.nonce

                if (frame.kind === 'cancel') {
                    const invocation = active.get(nonce)

                    if (invocation)
                        invocation.abort.abort()
                    else if (frame.receiptRequired === true)
                        void recordExit(nonce)

                    continue
                }

                if (frame.kind === 'heartbeat') {
                    active.get(nonce)?.renew()

                    continue
                }

                if (
                    frame.kind !== 'run'
                    || !frame.manifest
                    || typeof frame.manifest !== 'object'
                    || stop.aborted
                )
                    continue

                if (active.has(nonce))
                    continue

                if (active.size) {
                    await publish(
                        connection,
                        `${scope}.${nonce}.done`,
                        {
                            kind: 'unavailable',
                            nonce,
                        },
                    )

                    continue
                }

                const invocation = new AbortController()
                const incoming = frame.manifest as ConversationGraphManifest
                const heartbeat = graphHeartbeat(incoming.heartbeat)
                const manifest = {
                    ...incoming,
                    heartbeat,
                }
                const timeout = heartbeat.intervalMs * heartbeat.missedThreshold
                let expiresAt = Date.now() + timeout
                let expires: ReturnType<typeof setTimeout>
                const renew = () => {
                    const now = Date.now()

                    if (expiresAt <= now) {
                        invocation.abort(
                            new Error('CONVERSATION_HEARTBEAT_EXPIRED'),
                        )

                        return
                    }

                    expiresAt = now + timeout
                    clearTimeout(expires)
                    expires = setTimeout(
                        () => invocation.abort(
                            new Error('CONVERSATION_HEARTBEAT_EXPIRED'),
                        ),
                        timeout,
                    )
                    expires.unref()
                }
                active.set(
                    nonce,
                    {
                        abort: invocation,
                        renew,
                    },
                )
                renew()
                const done: Promise<void> = (async () => {
                    try {
                        await runGraph(
                            connection,
                            `${scope}.${nonce}`,
                            nonce,
                            manifest,
                            AbortSignal.any([stop, invocation.signal, AbortSignal.timeout(graphDeadlineMs)]),
                        )
                    } finally {
                        clearTimeout(expires)
                        active.delete(nonce)
                        runs.delete(done)

                        if (frame.receiptRequired === true)
                            await recordExit(nonce)
                    }
                })()
                runs.add(done)
            }
        } finally {
            close()
            clearInterval(receipts)
            await Promise.allSettled(runs)
            stop.removeEventListener('abort', close)
        }
    })()
    await connection.flush()

    return { closed }
}
