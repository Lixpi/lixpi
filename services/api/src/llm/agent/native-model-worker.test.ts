import { info as debugInfo } from '@lixpi/debug-tools'
import { performance } from 'node:perf_hooks'
import { setTimeout } from 'node:timers/promises'
import { connect } from '@nats-io/transport-node'
import {
    type Message,
    type MessageCreateParamsNonStreaming,
    type RawMessageStreamEvent,
} from '@anthropic-ai/sdk/resources/messages'
import {
    describe,
    expect,
    it,
    vi,
} from 'vitest'
import { type AgentBedrockTransport } from './agent-bedrock-transport.ts'
import {
    createNativeModelWorkerTransport,
    nativeModelWorkerAvailable,
    openNativeModelWorker,
} from './native-model-worker.ts'

const url = 'nats://lixpi-nats-native-storage-test:4222'
const request: MessageCreateParamsNonStreaming = {
    model: 'anthropic.claude-example',
    max_tokens: 32,
    messages: [{
        role: 'user',
        content: 'Recorded prompt',
    }],
}
const response: Message = {
    id: 'recorded-provider-result',
    type: 'message',
    role: 'assistant',
    model: request.model,
    content: [{
        type: 'text',
        text: 'Recorded response',
        citations: null,
    }],
    stop_reason: 'end_turn',
    stop_sequence: null,
    usage: {
        input_tokens: 8,
        output_tokens: 4,
        cache_creation_input_tokens: null,
        cache_read_input_tokens: null,
    },
} as Message
const event: RawMessageStreamEvent = {
    type: 'content_block_delta',
    index: 0,
    delta: {
        type: 'text_delta',
        text: 'Recorded response',
    },
}
const replay: AgentBedrockTransport = {
    create: async () => response,
    stream: () => ({
        async *[Symbol.asyncIterator]() {
            yield event
        },
        finalMessage: async () => response,
    }),
}

describe.runIf(process.env.NATIVE_NATS_TEST_SERVER === url)('native model worker on disposable NATS', () => {
    it('streams on the registered lane and does not redispatch a canceled call after a worker restart', async () => {
        const api = await connect({ servers: url })
        const worker = await connect({ servers: url })
        const stop = new AbortController()
        const workerRestarted = new AbortController()
        const providerStarted = Promise.withResolvers<void>()
        const providerCanceled = Promise.withResolvers<void>()
        const create = vi.fn(async (_request, signal?: AbortSignal) => {
            providerStarted.resolve()

            try {
                await setTimeout(30000, undefined, { signal })
            } finally {
                providerCanceled.resolve()
            }

            return response
        })
        const service = openNativeModelWorker(worker, {
            ...replay,
            create,
        }, 1, stop.signal)
        const adapter = createNativeModelWorkerTransport(() => api)
        let replacement: Awaited<ReturnType<typeof connect>> | undefined
        let replacementService: Promise<void> | undefined

        try {
            expect(await nativeModelWorkerAvailable(api)).toBe(true)
            const stream = adapter.stream(request)
            const streamEvents: RawMessageStreamEvent[] = []

            for await (const item of stream)
                streamEvents.push(item)

            expect(streamEvents).toEqual([event])
            expect(await stream.finalMessage()).toEqual(response)
            const cancellation = new AbortController()
            const pending = adapter.create(request, cancellation.signal)
            await providerStarted.promise
            cancellation.abort()
            await expect(pending).rejects.toThrow('aborted')
            await providerCanceled.promise
            expect(create).toHaveBeenCalledTimes(1)

            stop.abort()
            await service
            await worker.close()
            expect(await nativeModelWorkerAvailable(api)).toBe(false)
            replacement = await connect({ servers: url })
            const nextCreate = vi.fn(replay.create)
            replacementService = openNativeModelWorker(replacement, {
                ...replay,
                create: nextCreate,
            }, 1, workerRestarted.signal)
            expect(await nativeModelWorkerAvailable(api)).toBe(true)
            expect(nextCreate).not.toHaveBeenCalled()
            expect(await adapter.create(request)).toEqual(response)
            expect(nextCreate).toHaveBeenCalledTimes(1)
        } finally {
            stop.abort()
            workerRestarted.abort()
            await Promise.allSettled([service, replacementService, worker.close(), replacement?.close(), api.close()])
        }
    }, 10000)

    it('compares deterministic replay in process and across warm and newly connected workers', async () => {
        const api = await connect({ servers: url })
        const adapter = createNativeModelWorkerTransport(() => api)
        const measure = async (transport: AgentBedrockTransport, started = performance.now()) => {
            const stream = transport.stream(request)
            let firstDeltaMs = 0

            for await (const item of stream) {
                expect(item).toEqual(event)
                firstDeltaMs = performance.now() - started
            }

            expect(await stream.finalMessage()).toEqual(response)

            return {
                firstDeltaMs,
                completeMs: performance.now() - started,
            }
        }
        const withWorker = async <T>(fn: (started: number) => Promise<T>): Promise<T> => {
            const started = performance.now()
            const worker = await connect({ servers: url })
            const stop = new AbortController()
            const service = openNativeModelWorker(worker, replay, 1, stop.signal)

            try {
                await worker.flush()
                expect(await nativeModelWorkerAvailable(api)).toBe(true)

                return await fn(started)
            } finally {
                stop.abort()
                await Promise.allSettled([service, worker.close()])
            }
        }
        const samples = async <T>(fn: () => Promise<T>): Promise<T[]> => {
            const values: T[] = []

            for (let i = 0; i < 30; i++)
                values.push(await fn())

            return values
        }
        const percentiles = (values: number[]) => {
            const sorted = values.toSorted((left, right) => left - right)

            return {
                p50: sorted[14],
                p95: sorted[28],
            }
        }
        const summarize = (cases: {
            firstDeltaMs: number
            completeMs: number
        }[]) => ({
            firstDeltaMs: percentiles(cases.map(item => item.firstDeltaMs)),
            completeMs: percentiles(cases.map(item => item.completeMs)),
        })

        try {
            const direct = await samples(() => measure(replay))
            const warm = await withWorker(async () => await samples(() => measure(adapter)))
            const newConnection = await samples(() => withWorker(started => measure(adapter, started)))
            debugInfo('Native inference replay (ms)', JSON.stringify({
                direct: summarize(direct),
                warm: summarize(warm),
                newConnection: summarize(newConnection),
            }))
        } finally {
            await api.close()
        }
    }, 10000)
})
