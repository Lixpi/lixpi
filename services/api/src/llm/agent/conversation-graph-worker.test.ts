import {
    createAgentGraphNonce,
    decodeAgentGraphFrame,
    maxGraphFrameBytes,
    maxToolAuthorizationNames,
    publishGraphFrame,
    type AgentInferenceManifest,
} from '@lixpi/agent-runtime/wire'
import {
    type Msg,
    type NatsConnection,
} from '@nats-io/transport-node'
import { expect, it, vi } from 'vitest'
import { ConversationGraphWorkerUnavailable, type ConversationGraphOwnerPorts } from './conversation-graph-driver.ts'
import { createConversationAgentDriver } from './conversation-graph-worker.ts'
import { ConversationRunAuthority } from './conversation-graph-worker-ports.ts'
import { RunnerInferenceSettlementRetry } from './runner-inference-dispatch.ts'

const manifest: AgentInferenceManifest = {
    kind: 'inference',
    route: 'bedrock-discovery',
    request: {
        operation: 'bedrock-model-route',
        input: {
            provider: 'anthropic',
            modelVersion: 'synthetic',
        },
    },
}
const result = {
    operation: 'bedrock-model-route',
    value: { resolvedModelId: 'synthetic' },
}
const mediaManifest: AgentInferenceManifest = {
    kind: 'inference',
    route: 'media-workflow',
    request: {
        operation: 'media-workflow',
        input: {
            kind: 'matrix',
            data: {
                workspaceId: 'workspace',
                organizationId: 'organization',
                aiChatThreadId: 'thread',
            },
        },
    },
}

class InferenceBroker {
    readonly connection = this as unknown as NatsConnection
    readonly launch = Promise.withResolvers<{
        subject: string
        nonce: string
    }>()
    readonly executionNonce = createAgentGraphNonce()
    readonly responses: Array<Record<string, unknown>> = []
    private readonly handlers = new Map<string, (error: null, message: Msg) => void>()

    async flush(): Promise<void> {}
    isClosed(): boolean { return false }

    subscribe(subject: string, options: { callback: (error: null, message: Msg) => void }) {
        this.handlers.set(subject, options.callback)

        return { unsubscribe: () => this.handlers.delete(subject) }
    }

    publish(subject: string, data: Uint8Array): void {
        this.handlers.get(subject)?.(null, { data } as Msg)

        if (
            subject.endsWith('.dispatch')
            || subject.endsWith('.response')
        )
            void this.observe(subject, data)
    }

    private async observe(subject: string, data: Uint8Array): Promise<void> {
        const frame = await decodeAgentGraphFrame(data, maxGraphFrameBytes)

        if (frame.kind === 'run')
            this.launch.resolve({
                subject: subject.replace(/\.dispatch$/u, ''),
                nonce: frame.nonce as string,
            })
        else if (subject.endsWith('.response'))
            this.responses.push(frame)
    }

    async emit(suffix: 'callback' | 'done', frame: Record<string, unknown>): Promise<void> {
        const {
            subject,
            nonce,
        } = await this.launch.promise
        await publishGraphFrame(this.connection, `${subject}.${nonce}.${suffix}`, {
            nonce,
            executionNonce: this.executionNonce,
            ...frame,
        })
    }

    async admit(): Promise<void> {
        await this.emit('callback', {
            kind: 'callback',
            sequence: 1,
            callback: { operation: 'admit-run' },
        })
        await vi.waitFor(() => expect(this.responses[0]).toMatchObject({
            kind: 'ok',
            sequence: 1,
        }))
    }
}

const scope = () => ({
    authority: {
        key: 'job',
        customerId: 'customer',
    },
    signal: new AbortController().signal,
})

it('accepts legacy per-tool callbacks and validates one advertisement batch', async () => {
    const authorizeTools = vi.fn(async (names: string[]) => names.filter(name => name === 'read'))
    const authorizeTool = vi.fn(async () => true)
    const owner = {
        model: {},
        assertCurrent: vi.fn(async () => {}),
        authorizeTools,
        authorizeTool,
    } as unknown as ConversationGraphOwnerPorts
    const authority = new ConversationRunAuthority(owner, 'thread', new AbortController().signal)

    await expect(authority.apply({
        operation: 'authorize-tool',
        name: 'read',
        input: {},
    })).resolves.toBe(true)
    expect(authorizeTool).toHaveBeenCalledExactlyOnceWith('read', {})
    await expect(authority.apply({
        operation: 'authorize-tool-list',
        names: ['read', 'read', 'denied'],
    })).resolves.toEqual(['read'])
    expect(authorizeTools).toHaveBeenCalledExactlyOnceWith(['read', 'denied'])
    await expect(authority.apply({
        operation: 'authorize-tool-list',
        names: Array(maxToolAuthorizationNames + 1).fill('read'),
    })).rejects.toThrow('AGENT_TOOL_SCOPE_DENIED')
    expect(authorizeTools).toHaveBeenCalledOnce()
})

it('keeps admitted terminal work joined when the runner cannot confirm exit', async () => {
    const broker = new InferenceBroker()
    const driver = createConversationAgentDriver(broker.connection, async () => ['test'])
    const started = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const abandon = vi.fn()
    const pending = driver.inference(manifest, scope(), {
        assertCurrent: async () => {},
        apply: async () => {
            started.resolve()
            await release.promise
        },
        abandon,
    })
    const rejected = expect(pending).rejects.toBeInstanceOf(ConversationGraphWorkerUnavailable)

    await broker.admit()
    await broker.emit('callback', {
        kind: 'callback',
        sequence: 2,
        callback: {
            operation: 'inference-result',
            result,
        },
    })
    await started.promise
    await broker.emit('done', { kind: 'unsettled' })
    await new Promise<void>(resolve => setImmediate(resolve))
    expect(abandon).not.toHaveBeenCalled()

    release.resolve()
    await rejected
    expect(abandon).toHaveBeenCalledOnce()
})

it('retries the same terminal sequence following a recoverable persistence error', async () => {
    const broker = new InferenceBroker()
    const driver = createConversationAgentDriver(broker.connection, async () => ['test'])
    const apply = vi.fn()
        .mockRejectedValueOnce(new RunnerInferenceSettlementRetry(new Error('Write timed out')))
        .mockResolvedValueOnce(undefined)
    const pending = driver.inference(manifest, scope(), {
        assertCurrent: async () => {},
        apply,
    })
    await broker.admit()

    const reply = {
        kind: 'callback',
        sequence: 2,
        callback: {
            operation: 'inference-result',
            result,
        },
    }
    await broker.emit('callback', reply)
    await vi.waitFor(() => expect(apply).toHaveBeenCalledOnce())
    expect(broker.responses).toHaveLength(1)
    await broker.emit('callback', reply)
    await vi.waitFor(() => expect(broker.responses[1]).toMatchObject({
        kind: 'ok',
        sequence: 2,
    }))
    await broker.emit('done', { kind: 'complete' })

    await expect(pending).resolves.toEqual(result)
    expect(apply).toHaveBeenCalledTimes(2)
})

it('blocks fallback when a runner sends a capacity refusal after admission', async () => {
    const broker = new InferenceBroker()
    const driver = createConversationAgentDriver(broker.connection, async () => ['first', 'fallback'])
    const pending = driver.inference(manifest, scope(), {
        assertCurrent: async () => {},
        apply: async () => {},
    })
    const rejected = expect(pending).rejects.toBeInstanceOf(ConversationGraphWorkerUnavailable)
    await broker.admit()
    await broker.emit('done', { kind: 'unavailable' })
    await broker.emit('done', { kind: 'unsettled' })
    await rejected
})

it('rejects media callbacks on a Bedrock discovery attempt before they reach authority', async () => {
    const broker = new InferenceBroker()
    const driver = createConversationAgentDriver(broker.connection, async () => ['test'])
    const apply = vi.fn()
    const pending = driver.inference(manifest, scope(), {
        assertCurrent: async () => {},
        apply,
    })
    const rejected = expect(pending).rejects.toThrow('MODEL_INFERENCE_CALLBACK_DENIED')
    await broker.admit()

    await broker.emit('callback', {
        kind: 'callback',
        sequence: 2,
        callback: {
            operation: 'media-image-cleanup',
            outputId: 'foreign-output',
        },
    })
    await vi.waitFor(() => expect(broker.responses[1]).toMatchObject({
        kind: 'failed',
        sequence: 2,
    }))
    await broker.emit('done', {
        kind: 'failed',
        sequence: 2,
    })
    await rejected
    expect(apply).not.toHaveBeenCalled()
})

it('forwards terminal media cleanup only to the media workflow authority after cancellation', async () => {
    const broker = new InferenceBroker()
    const driver = createConversationAgentDriver(broker.connection, async () => ['test'])
    const stop = new AbortController()
    const assertCurrent = vi.fn(async () => stop.signal.throwIfAborted())
    const apply = vi.fn()
    const pending = driver.inference(mediaManifest, {
        ...scope(),
        signal: stop.signal,
    }, {
        assertCurrent,
        apply,
    })
    const rejected = expect(pending).rejects.toThrow('Cancelled')
    await broker.admit()

    await broker.emit('callback', {
        kind: 'callback',
        sequence: 2,
        callback: { operation: 'assert-current' },
    })
    await vi.waitFor(() => expect(broker.responses[1]).toMatchObject({
        kind: 'ok',
        sequence: 2,
    }))
    stop.abort(new Error('Cancelled'))
    const callback = {
        operation: 'media-image-cleanup',
        outputId: 'prepared-output',
    }
    await broker.emit('callback', {
        kind: 'callback',
        sequence: 3,
        callback,
    })
    await vi.waitFor(() => expect(broker.responses[2]).toMatchObject({
        kind: 'ok',
        sequence: 3,
    }))
    await broker.emit('done', { kind: 'stopped' })
    await rejected
    expect(assertCurrent).toHaveBeenCalledTimes(2)
    expect(apply).toHaveBeenCalledExactlyOnceWith(callback)
})
