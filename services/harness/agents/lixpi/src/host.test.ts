import {
    CONVERSATION_GRAPH_EXIT_STREAM,
    conversationGraphScope,
} from '@lixpi/constants'
import { HumanMessage } from '@langchain/core/messages'
import {
    type Msg,
    type NatsConnection,
} from '@nats-io/transport-node'
import {
    expect,
    it,
    vi,
} from 'vitest'
import { AgentGraphIsolatePool } from './graph-isolate.ts'
import { AgentRuntimeHost } from './host.ts'
import { connectCallbackPorts } from './callback-ports.ts'
import {
    createAgentGraphNonce,
    decodeAgentGraphFrame,
    graphDispatchLifetimeMs,
    maxGraphFrameBytes,
    publishGraphFrame,
    type AgentGraphCall,
    type AgentGraphCallback,
    type AgentGraphManifest,
    type AgentModelBegin,
} from './wire.ts'

class TestSubscription {
    private readonly queue: Msg[] = []
    private ready = Promise.withResolvers<void>()
    private closed = false

    constructor(private readonly callback?: (error: null, message: Msg) => void) {}

    send(message: Msg): void {
        if (this.callback)
            this.callback(null, message)
        else {
            this.queue.push(message)
            this.ready.resolve()
        }
    }

    unsubscribe(): void {
        this.closed = true
        this.ready.resolve()
    }

    async *[Symbol.asyncIterator](): AsyncGenerator<Msg> {
        while (!this.closed) {
            const message = this.queue.shift()

            if (message)
                yield message
            else {
                await this.ready.promise
                this.ready = Promise.withResolvers<void>()
            }
        }
    }
}

class TestBroker {
    readonly connection = this as unknown as NatsConnection
    readonly scope = conversationGraphScope('runtime-test')
    readonly exits: string[] = []
    readonly outcomes: Array<Record<string, unknown>> = []
    readonly subscriptions = new Map<string, TestSubscription>()
    readonly admission = Promise.withResolvers<Record<string, unknown>>()
    readonly settlement = Promise.withResolvers<Record<string, unknown>>()
    readonly proof = Promise.withResolvers<void>()
    readonly proofStarted = Promise.withResolvers<void>()

    constructor(private readonly holdAdmission = false) {}

    async flush(): Promise<void> {}

    subscribe(subject: string, options?: { callback: (error: null, message: Msg) => void }): TestSubscription {
        const subscription = new TestSubscription(options?.callback)
        this.subscriptions.set(subject, subscription)

        return subscription
    }

    publish(subject: string, data: Uint8Array): void {
        const subscription = this.subscriptions.get(subject)

        if (subscription)
            subscription.send({ data } as Msg)

        if (
            subject.endsWith('.callback')
            || subject.endsWith('.done')
        )
            void this.receive(subject, data)
    }

    async request(subject: string): Promise<Msg> {
        this.exits.push(subject)
        this.proofStarted.resolve()
        await this.proof.promise

        return { data: Buffer.from(JSON.stringify({
            stream: CONVERSATION_GRAPH_EXIT_STREAM,
            seq: 1,
        })) } as Msg
    }

    async dispatch(frame: Record<string, unknown>): Promise<void> {
        await publishGraphFrame(this.connection, `${this.scope}.dispatch`, frame)
    }

    async reply(frame: Record<string, unknown>, value: unknown, kind: 'ok' | 'failed' = 'ok'): Promise<void> {
        await publishGraphFrame(this.connection, `${this.scope}.${frame.nonce}.response`, {
            kind,
            nonce: frame.nonce,
            executionNonce: frame.executionNonce,
            sequence: frame.sequence,
            value,
        })
    }

    private async receive(subject: string, data: Uint8Array): Promise<void> {
        const frame = await decodeAgentGraphFrame(data, maxGraphFrameBytes)

        if (subject.endsWith('.done')) {
            this.outcomes.push(frame)

            return
        }

        const callback = frame.callback as { operation: string }

        if (callback.operation === 'admit-run') {
            this.admission.resolve(frame)

            if (this.holdAdmission)
                return
        }

        if (callback.operation === 'model-fail')
            this.settlement.resolve(frame)
        else
            await this.reply(frame, callback.operation === 'model-begin' ? {
                status: 'submitted',
                callId: 'call',
            } : undefined)
    }
}

const manifest: AgentGraphManifest = {
    kind: 'agent',
    environment: {
        participantKey: 'a'.repeat(64),
        isolation: 'shared',
    },
    checkpointThreadId: 'thread',
    systemPrompt: '',
    pinnedContext: '',
    multiStep: false,
    maxGraphSteps: 20,
    tools: [],
    model: {
        route: 'test-route',
        maxTokens: 1024,
        profile: {
            model: 'test-model',
            modelVersion: 'test-model',
            contextWindow: 16_384,
            maxCompletionSize: 1024,
            inferenceProviderCalledByThePlatform: 'local',
            inferenceCapabilities: {
                thinkingMode: 'none',
                requiresAutoToolChoiceWithThinking: false,
                supportsTemperature: true,
                supportsSystemPrompt: true,
                requiresClosedJsonSchema: false,
                supportedInputKinds: [],
            },
        },
    },
}

const dispatchRun = async (broker: TestBroker, nonce: string): Promise<void> => await broker.dispatch({
    kind: 'run',
    nonce,
    manifest,
    expiresAt: Date.now() + graphDispatchLifetimeMs,
    receiptRequired: true,
})

it.each([true, false])('uses tool-list authorization only when the API advertises it: %s', async enabled => {
    const call = vi.fn(async (callback: AgentGraphCallback) => callback.operation === 'authorize-tool-list' ? callback.names : true)
    const ports = connectCallbackPorts({
        ...manifest,
        ...(enabled && { toolListAuthorization: true }),
    }, call as AgentGraphCall)

    if (enabled) {
        await expect(ports.authorizeTools?.(['read', 'write'])).resolves.toEqual(['read', 'write'])
        expect(call).toHaveBeenCalledWith({
            operation: 'authorize-tool-list',
            names: ['read', 'write'],
        })
    } else
        expect(ports.authorizeTools).toBeUndefined()

    await expect(ports.authorizeTool('read', { target: 'fixture' })).resolves.toBe(true)
    expect(call).toHaveBeenLastCalledWith({
        operation: 'authorize-tool',
        name: 'read',
        input: { target: 'fixture' },
    })
})

it('runs an admitted model graph through the host isolate reserve', async () => {
    const broker = new TestBroker()
    const stop = new AbortController()
    const reserve = vi.spyOn(AgentGraphIsolatePool.prototype, 'run').mockResolvedValue([])
    let host: AgentRuntimeHost | undefined

    try {
        host = await AgentRuntimeHost.open({
            connection: broker.connection,
            runnerId: 'runtime-test',
            capacity: 1,
            stop: stop.signal,
            routes: new Map([['test-route', { open: () => async () => new HumanMessage('unused') }]]),
        })
        const nonce = createAgentGraphNonce()
        await dispatchRun(broker, nonce)
        await vi.waitFor(() => expect(reserve).toHaveBeenCalledExactlyOnceWith(
            expect.objectContaining({ checkpointThreadId: manifest.checkpointThreadId }),
            expect.any(Function),
            expect.any(AbortSignal),
        ))
    } finally {
        broker.proof.resolve()
        stop.abort()
        await host?.closed
        reserve.mockRestore()
    }
})

it('does not accept an admission reply for a competing execution', async () => {
    const broker = new TestBroker(true)
    const stop = new AbortController()
    const executeGraph = vi.fn(async () => [])
    const host = await AgentRuntimeHost.open({
        connection: broker.connection,
        runnerId: 'runtime-test',
        capacity: 1,
        stop: stop.signal,
        routes: new Map([['test-route', { open: () => async () => new HumanMessage('unused') }]]),
        executeGraph,
    })
    const nonce = createAgentGraphNonce()

    try {
        await dispatchRun(broker, nonce)
        const requested = await broker.admission.promise
        const competing = createAgentGraphNonce()
        await broker.reply({
            ...requested,
            executionNonce: competing,
        }, undefined)
        await broker.dispatch({
            kind: 'cancel',
            nonce,
            executionNonce: competing,
            receiptRequired: true,
        })
        expect(executeGraph).not.toHaveBeenCalled()
        await broker.reply(requested, undefined)
        await broker.proofStarted.promise
        await vi.waitFor(() => expect(broker.outcomes).toContainEqual(expect.objectContaining({
            kind: 'complete',
            nonce,
            executionNonce: requested.executionNonce,
        })))
        expect(executeGraph).toHaveBeenCalledTimes(1)
    } finally {
        broker.proof.resolve()
        stop.abort()
        await host.closed
    }
})

it.each(['ok', 'failed'] as const)('drains cancelled model work and receives a %s settlement reply', async replyKind => {
    const broker = new TestBroker()
    const stop = new AbortController()
    const started = Promise.withResolvers<void>()
    const cancelled = Promise.withResolvers<void>()
    const allowProviderExit = Promise.withResolvers<void>()
    const releaseSlot = vi.fn()
    const host = await AgentRuntimeHost.open({
        connection: broker.connection,
        runnerId: 'runtime-test',
        capacity: 1,
        acquireSlot: () => releaseSlot,
        stop: stop.signal,
        routes: new Map([['test-route', {
            open: ({
                call,
                signal,
            }) => async () => {
                const aborted = Promise.withResolvers<void>()
                signal.addEventListener('abort', () => aborted.resolve(), { once: true })
                const request = await call<AgentModelBegin>({
                    operation: 'model-begin',
                    requestKey: 'request',
                    estimatedUnits: 2048,
                })

                if (request.status !== 'submitted')
                    throw new Error('Model receipt was not submitted')

                started.resolve()
                await aborted.promise
                cancelled.resolve()
                await allowProviderExit.promise
                await call({
                    operation: 'model-fail',
                    callId: request.callId,
                    providerRequestId: 'provider',
                    usage: { promptTokens: 10 },
                })

                return new HumanMessage('ignored')
            },
        }]]),
        executeGraph: async (_manifest, call, signal) => {
            const aborted = Promise.withResolvers<void>()
            signal.addEventListener('abort', () => aborted.resolve(), { once: true })
            const invoke = async (): Promise<void> => {
                try {
                    await call({
                        operation: 'invoke-model',
                        messages: [],
                        tools: [],
                    })
                } catch {
                    // The graph has already exited when the provider finishes.
                }
            }
            void invoke()
            await aborted.promise

            return []
        },
    })
    const nonce = createAgentGraphNonce()

    try {
        await dispatchRun(broker, nonce)
        await started.promise
        await broker.dispatch({
            kind: 'cancel',
            nonce,
            receiptRequired: true,
        })
        await cancelled.promise
        expect(host.status().active).toBe(1)
        expect(releaseSlot).not.toHaveBeenCalled()
        expect(broker.exits).toEqual([])
        allowProviderExit.resolve()
        const terminal = await broker.settlement.promise
        expect(terminal.callback).toEqual({
            operation: 'model-fail',
            callId: 'call',
            providerRequestId: 'provider',
            usage: { promptTokens: 10 },
        })
        expect(broker.exits).toEqual([])
        await broker.reply(terminal, { code: 'AGENT_MODEL_CALL_OUTCOME_UNKNOWN' }, replyKind)
        const expected = replyKind === 'ok' ? 'stopped' : 'unsettled'
        await vi.waitFor(() => expect(broker.outcomes).toContainEqual(expect.objectContaining({
            kind: expected,
            nonce,
        })))
        expect(host.status().active).toBe(0)
        expect(releaseSlot).toHaveBeenCalledTimes(1)

        if (replyKind === 'failed') {
            await broker.dispatch({
                kind: 'cancel',
                nonce,
                receiptRequired: true,
            })
            await vi.waitFor(() => expect(broker.outcomes.filter(outcome => outcome.kind === 'unsettled')).toHaveLength(2))
            expect(broker.exits).toEqual([])

            return
        }

        await broker.proofStarted.promise
        stop.abort()
        const closed = vi.fn()
        const shutdown = (async () => {
            await host.closed
            closed()
        })()
        await Promise.resolve()
        expect(closed).not.toHaveBeenCalled()
        broker.proof.resolve()
        await shutdown
    } finally {
        allowProviderExit.resolve()
        broker.proof.resolve()
        stop.abort()
        await host.closed
    }
})

it('rejects a dispatch after acknowledging cancellation of its nonce', async () => {
    const broker = new TestBroker()
    const stop = new AbortController()
    const acquireSlot = vi.fn(() => vi.fn())
    const host = await AgentRuntimeHost.open({
        connection: broker.connection,
        runnerId: 'runtime-test',
        capacity: 1,
        acquireSlot,
        stop: stop.signal,
        routes: new Map(),
    })
    const nonce = createAgentGraphNonce()

    try {
        await broker.dispatch({
            kind: 'cancel',
            nonce,
            receiptRequired: true,
        })
        await broker.proofStarted.promise
        await dispatchRun(broker, nonce)
        await vi.waitFor(() => expect(broker.outcomes).toContainEqual(expect.objectContaining({
            kind: 'unavailable',
            nonce,
        })))
        expect(acquireSlot).not.toHaveBeenCalled()
    } finally {
        broker.proof.resolve()
        stop.abort()
        await host.closed
    }
})
