import {
    beforeEach,
    describe,
    expect,
    it,
    vi,
} from 'vitest'

const mocks = vi.hoisted(() => ({
    dispatch: vi.fn(),
    apply: vi.fn(),
    abandon: vi.fn(async () => {}),
    assertCurrent: vi.fn(async () => {}),
    settleCanvas: vi.fn(),
    settleTranscript: vi.fn(),
    scopes: [] as unknown[],
}))
vi.mock('../installed-capabilities.ts', () => ({ createDefaultCapabilityModuleCatalog: () => ({
    registerActions: vi.fn(),
    seedAll: vi.fn(),
}) }))
vi.mock('../capability-system/capability-runtime.ts', () => ({ capabilityActionRegistry: {} }))
vi.mock('../services/asset-canvas-projection.ts', () => ({ settleMediaGenerationRequestOnCanvas: mocks.settleCanvas }))
vi.mock('../prosemirror/ai-chat-stream-assembler.ts', () => ({ settlePersistedAiChatGenerationRequest: mocks.settleTranscript }))
vi.mock('./agent/runner-inference-dispatch.ts', () => ({
    createRunnerInferenceScope: (signal: AbortSignal, customerId: string) => ({
        signal,
        authority: {
            key: 'scope',
            customerId,
        },
    }),
    dispatchRunnerInference: (...args: unknown[]) => mocks.dispatch(...args),
}))
vi.mock('./media-workflow-authority.ts', () => ({ MediaWorkflowAuthority: class {
    constructor(_nats: unknown, scope: unknown) { mocks.scopes.push(scope) }
    apply = mocks.apply
    abandon = mocks.abandon
    assertCurrent = mocks.assertCurrent
} }))

import {
    createLlmModule,
    type LlmModule,
} from './index.ts'
import { type default as NatsService } from '@lixpi/nats-service'

const data = {
    workspaceId: 'workspace',
    aiChatThreadId: 'conversation',
    organizationId: 'organization',
    eventMeta: { userId: 'owner' },
    assetLeaseId: 'private-lease',
    assetLeaseHolderId: 'private-holder',
}

const location = {
    workspaceId: data.workspaceId,
    aiChatThreadId: data.aiChatThreadId,
}

const startMatrix = async (
    module: LlmModule,
    generationRequestId: string,
    scope = location,
) => {
    const started = Promise.withResolvers<AbortSignal>()
    mocks.dispatch.mockImplementationOnce(async (_manifest, { signal }: { signal: AbortSignal }) => {
        const outcome = new Promise<never>((_resolve, reject) => void signal.addEventListener('abort', () => reject(signal.reason), { once: true }))
        started.resolve(signal)

        return await outcome
    })
    const request: Parameters<LlmModule['processMediaGenerationMatrix']>[0] = {
        ...data,
        ...scope,
        mediaGenerationRequest: {
            requestVersion: 'media-generation-matrix-v1',
            generationRequestId,
            reasoningModelIds: ['OpenAI:gpt-5'],
            imageModelIds: ['OpenAI:gpt-image-2'],
            videoModelIds: [],
        },
    }
    const completion = (async () => {
        try {
            await module.processMediaGenerationMatrix(request)
        } catch (error) {
            started.reject(error)

            return error
        }
    })()

    return {
        signal: await started.promise,
        completion,
    }
}

describe('API media dispatch facade', () => {
    beforeEach(() => void vi.clearAllMocks())

    it('dispatches provider execution without exposing application lease authority', async () => {
        mocks.dispatch.mockResolvedValueOnce({
            operation: 'media-workflow',
            value: { status: 'completed' },
        })
        const module = createLlmModule({ natsService: {} as NatsService })
        await module.process('instance', 'OpenAI', data)
        const [manifest] = mocks.dispatch.mock.calls.at(-1)!
        expect(manifest.route).toBe('media-workflow')
        expect(manifest.request.input.kind).toBe('single')
        expect(manifest.request.input.data.eventMeta.generationRequestId).toMatch(/^media-[a-f0-9-]{36}$/u)
        expect(manifest.request.input.data).not.toHaveProperty('assetLeaseId')
        expect(manifest.request.input.data).not.toHaveProperty('assetLeaseHolderId')
        expect(mocks.scopes.at(-1)).toMatchObject({
            assetLeaseId: 'private-lease',
            userId: 'owner',
        })
    })

    it('cancels the dispatched request and waits for its settlement', async () => {
        let started!: () => void
        const ready = new Promise<void>(resolve => void (started = resolve))
        mocks.dispatch.mockImplementationOnce(async (_manifest, scope) => await new Promise((_resolve, reject) => {
            scope.signal.addEventListener('abort', () => reject(scope.signal.reason), { once: true })
            started()
        }))
        const module = createLlmModule({ natsService: {} as NatsService })
        const running = module.process('cancel-instance', 'OpenAI', data)
        const rejected = expect(running).rejects.toThrow('MEDIA_WORKFLOW_STOPPED')
        await ready
        await module.stop('cancel-instance')
        await rejected
        expect(mocks.abandon).toHaveBeenCalled()
    })

    it('cancels only the requested matrix and removes its pending projection after runner settlement', async () => {
        const module = createLlmModule({ natsService: {} as NatsService })
        const requested = await startMatrix(module, 'request-one')
        const sibling = await startMatrix(module, 'request-two')
        const request = {
            ...location,
            generationRequestId: 'request-one',
        }

        try {
            await module.stopMediaGenerationMatrix({
                ...request,
                placementCanvasId: 'canvas-1',
            })

            expect(requested.signal.aborted).toBe(true)
            expect(await requested.completion).toMatchObject({ message: 'MEDIA_WORKFLOW_STOPPED' })
            expect(sibling.signal.aborted).toBe(false)
            expect(mocks.abandon).toHaveBeenCalledOnce()
            expect(mocks.settleTranscript).toHaveBeenCalledExactlyOnceWith(request)
            expect(mocks.settleCanvas).toHaveBeenCalledExactlyOnceWith({
                ...request,
                removeProjectedPendingNodes: true,
            })
            expect(mocks.abandon.mock.invocationCallOrder[0]).toBeLessThan(mocks.settleCanvas.mock.invocationCallOrder[0]!)
        } finally {
            await module.shutdown()
        }
    })

    it('attempts pending canvas cleanup even when transcript settlement fails', async () => {
        const module = createLlmModule({ natsService: {} as NatsService })
        const failure = new Error('transcript settlement failed')
        const request = {
            ...location,
            generationRequestId: 'request-one',
        }
        mocks.settleTranscript.mockRejectedValueOnce(failure)

        await expect(module.stopMediaGenerationMatrix({
            ...request,
            placementCanvasId: 'canvas-1',
        })).rejects.toMatchObject({
            name: 'AggregateError',
            message: 'MEDIA_CANCELLATION_SETTLEMENT_FAILED',
            errors: [failure],
        })
        expect(mocks.settleCanvas).toHaveBeenCalledExactlyOnceWith({
            ...request,
            removeProjectedPendingNodes: true,
        })
    })

    it('cancels all matrices in the addressed workspace conversation when no request ID is provided', async () => {
        const module = createLlmModule({ natsService: {} as NatsService })
        const first = await startMatrix(module, 'request-one')
        const second = await startMatrix(module, 'request-two')
        const differentConversation = await startMatrix(module, 'request-one', {
            ...location,
            aiChatThreadId: 'another-conversation',
        })
        const differentWorkspace = await startMatrix(module, 'request-one', {
            ...location,
            workspaceId: 'another-workspace',
        })

        try {
            await module.stopMediaGenerationMatrix(location)

            expect(first.signal.aborted).toBe(true)
            expect(second.signal.aborted).toBe(true)
            expect(await first.completion).toMatchObject({ message: 'MEDIA_WORKFLOW_STOPPED' })
            expect(await second.completion).toMatchObject({ message: 'MEDIA_WORKFLOW_STOPPED' })
            expect(differentConversation.signal.aborted).toBe(false)
            expect(differentWorkspace.signal.aborted).toBe(false)
            expect(mocks.abandon).toHaveBeenCalledTimes(2)
        } finally {
            await module.shutdown()
        }
    })

    it('fails without an inline provider fallback when the runner is unavailable', async () => {
        mocks.dispatch.mockRejectedValueOnce(new Error('MODEL_INFERENCE_RUNNER_UNAVAILABLE'))
        const module = createLlmModule({ natsService: {} as NatsService })
        await expect(module.process('unavailable', 'OpenAI', data)).rejects.toThrow('MODEL_INFERENCE_RUNNER_UNAVAILABLE')
    })
})
