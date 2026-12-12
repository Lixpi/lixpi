import { createHash } from 'node:crypto'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { type ProviderUsageClient } from '@lixpi/usage-reporter'
import { type MediaPipelineOperationRequest } from '@lixpi/capability-system/backend'
import { StabilityPipelineExecutor } from './stability-pipeline-executor.ts'
import { AgentExecutionScope, type AgentExecution } from '../llm/agent/agent-execution-scope.ts'
import { createConversationExecutionFixture } from '../llm/agent/conversation-test-support.ts'
import { type RunnerInferenceDispatcher } from '../llm/agent/runner-inference-dispatch.ts'
import { type RunnerInferenceResult } from '@lixpi/agent-runtime/wire'

const mocks = vi.hoisted(() => ({
    invoke: vi.fn(),
    model: vi.fn(),
    prepareCreate: vi.fn(),
    publish: vi.fn(),
    enqueue: vi.fn(),
    admit: vi.fn(),
    earlyResult: vi.fn(),
    afterResult: vi.fn(),
}))
vi.mock('../llm/agent/runner-inference-dispatch.ts', async importOriginal => {
    const original = await importOriginal<typeof import('../llm/agent/runner-inference-dispatch.ts')>()
    const dispatchRunnerInference: RunnerInferenceDispatcher = async (manifest, scope, authority) => {
        await authority.assertCurrent()
        await mocks.admit(manifest.request.operation, manifest.request.input)
        let result: RunnerInferenceResult

        if (manifest.request.operation === 'bedrock-model-route')
            result = {
                operation: 'bedrock-model-route',
                value: { resolvedModelId: 'bedrock-model' },
            }
        else if (manifest.request.operation === 'stability-image') {
            const early = await mocks.earlyResult()

            if (early) {
                await authority.apply({
                    operation: 'inference-result',
                    result: early,
                })

                return early
            }

            let submitted = false

            try {
                await authority.apply({
                    operation: 'inference-begin',
                    callId: 'a'.repeat(48),
                    estimatedUnits: 1,
                })
                scope.signal.throwIfAborted()
                submitted = true
                result = {
                    operation: 'stability-image',
                    value: {
                        status: 'completed',
                        output: await mocks.invoke(manifest.request.input, scope.signal),
                    },
                }
            } catch (error) {
                const status = (error as { $metadata?: { httpStatusCode?: number } }).$metadata?.httpStatusCode
                result = {
                    operation: 'stability-image',
                    value: !submitted
                        ? { status: 'not-submitted' }
                        : status
                            && [400, 401, 403, 404, 413, 422, 429].includes(status)
                            ? {
                                status: 'rejected',
                                httpStatusCode: status,
                            }
                            : { status: 'unknown' },
                }
            }
        } else
            throw new Error('Unexpected inference operation')

        const terminal = {
            operation: 'inference-result',
            result,
        } as const

        try {
            await authority.apply(terminal)
        } catch (error) {
            if (!(error instanceof original.RunnerInferenceSettlementRetry))
                throw error

            await authority.apply(terminal)
        }

        await mocks.afterResult(result)

        return result
    }

    return {
        ...original,
        dispatchRunnerInference,
    }
})
vi.mock('../models/ai-model.ts', () => ({ default: {
    getAiModel: mocks.model,
    getAvailableAiModels: async () => ({ models: [] }),
} }))
vi.mock('../models/asset.ts', () => ({
    default: { prepareCreate: mocks.prepareCreate },
    publishAssetEvent: mocks.publish,
}))
vi.mock('../models/blob.ts', () => ({ default: { store: async input => ({
    blobHash: createHash('sha256').update(input.bytes).digest('hex'),
    byteSize: input.bytes.byteLength,
}) } }))
vi.mock('../services/asset-maintenance-queue.ts', () => ({ enqueueRenditionRetry: mocks.enqueue }))
vi.mock('../services/account-request-context.ts', () => ({ AccountRequestContext: {
    assertActive: () => {},
    current: () => undefined,
    prepareCleanup: callback => callback,
} }))

const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a4VQAAAAASUVORK5CYII='
const fixture = async () => {
    const test = await createConversationExecutionFixture()
    const scope: AgentExecution = {
        owner: test.owner,
        turn: test.turn,
        permissions: {
            readOnly: false,
            allowedOperationFamilies: ['image'],
        },
        responseMessageId: 'response',
        continuationEpoch: 0,
        createdAssetIds: new Set(),
    }
    const request: MediaPipelineOperationRequest = {
        operationId: 'image-operation',
        inputHash: 'input-hash',
        executionId: 'execution',
        pipelineId: 'pipeline',
        pipelineRevision: 1,
        context: {
            userId: 'user',
            organizationId: 'org',
            workspaceId: 'workspace',
            conversationAssetId: 'conversation',
            turnId: 'turn',
            responseMessageId: 'response',
            runId: 'run-turn',
            epoch: test.owner.epoch,
            continuationEpoch: 0,
            authority: 'scope',
        },
        node: {
            nodeId: 'image',
            operationKey: 'image.generate',
            modelId: 'Stability:stability-ultra',
            parameters: {
                prompt: 'A red sphere.',
                imageSize: '1:1',
            },
            inputs: [],
            outputs: [{
                portId: 'image',
                kind: 'image',
                required: true,
            }],
        },
        inputs: {},
        inferenceProvider: 'aws-bedrock',
    }
    const metrics = {
        enabled: true,
        authorizeRequest: vi.fn(async () => ({
            authorized: true,
            authorizationId: 'authorization',
        })),
        recordUsage: vi.fn(async () => {}),
        completeRequest: vi.fn(async () => {}),
    }
    mocks.invoke.mockResolvedValue({
        imageBase64: png,
        seed: 42,
        providerRequestId: 'provider-request',
        filtered: false,
    })
    mocks.model.mockResolvedValue({
        provider: 'Stability',
        model: 'stability-ultra',
        modelVersion: 'stability-ultra-version',
        inferenceProviderCalledByThePlatform: 'aws-bedrock',
        imagePromptMaxChars: 10000,
        imageSizes: [{ value: '1:1' }],
        inferenceProviders: { 'aws-bedrock': { pricing: {
            currency: 'USD',
            image: {
                measuringUnit: 'images',
                pricePer: '1',
                prompt: '0',
                completion: '0.14',
            },
        } } },
    })
    mocks.prepareCreate.mockImplementation(async asset => ({
        asset: {
            ...asset,
            revision: 1,
        },
        operations: [test.repository.put('ASSETS', asset.assetId, asset)],
    }))
    const handler = new StabilityPipelineExecutor(test.repository, metrics as unknown as ProviderUsageClient).handler()

    return {
        ...test,
        scope,
        request,
        metrics,
        handler,
    }
}
beforeEach(() => vi.resetAllMocks())

describe('durable Stability pipeline executor', () => {
    it('requires usage authorization when resuming a standalone image receipt that never submitted', async () => {
        const f = await fixture()
        f.metrics.authorizeRequest.mockRejectedValueOnce(new Error('Usage authorization unavailable'))
        const execute = async () => await AgentExecutionScope.run(f.scope, () => f.handler.ensure(f.request))

        await expect(execute()).rejects.toThrow('Usage authorization unavailable')
        const receipt = f.database.rows.get(`${f.owner.partition}|OPERATION#image-operation`)!
        expect(receipt.state).toBe('prepared')
        receipt.state = 'authorized'
        f.metrics.authorizeRequest.mockRejectedValueOnce(new Error('Usage authorization unavailable'))

        await expect(execute()).rejects.toThrow('Usage authorization unavailable')
        expect(mocks.invoke).not.toHaveBeenCalled()
        await expect(execute()).resolves.toMatchObject({ state: 'succeeded' })
        expect(f.metrics.authorizeRequest).toHaveBeenCalledTimes(3)
        expect(f.metrics.recordUsage).toHaveBeenCalledWith(expect.objectContaining({ authorizationId: 'authorization' }))
    })

    it('settles zero usage when the runner refuses before admitting provider submission', async () => {
        const f = await fixture()
        mocks.admit.mockImplementation(async operation => {
            if (operation === 'stability-image')
                throw new Error('MODEL_INFERENCE_RUNNER_UNAVAILABLE')
        })
        const result = await AgentExecutionScope.run(f.scope, () => f.handler.ensure(f.request))
        expect(result).toMatchObject({
            state: 'failed',
            error: {
                code: 'STABILITY_REQUEST_NOT_SUBMITTED',
                recoverable: true,
            },
        })
        expect(mocks.invoke).not.toHaveBeenCalled()
        expect(f.metrics.recordUsage).toHaveBeenCalledWith(expect.objectContaining({ usage: { imageCount: 0 } }))
    })

    it('settles the returned image measurement after cancellation without publishing an output', async () => {
        const f = await fixture()
        mocks.invoke.mockImplementationOnce(async () => {
            f.owner.abort.abort(new Error('Stopped'))

            return {
                imageBase64: png,
                seed: 13,
                providerRequestId: 'cancelled-result',
                filtered: false,
            }
        })
        await expect(AgentExecutionScope.run(f.scope, () => f.handler.ensure(f.request))).rejects.toThrow()
        expect(f.metrics.recordUsage).toHaveBeenCalledWith(expect.objectContaining({
            providerRequestId: 'cancelled-result',
            usage: { imageCount: 1 },
        }))
        expect(mocks.prepareCreate).not.toHaveBeenCalled()
        expect(mocks.invoke).toHaveBeenCalledTimes(1)
    })

    it('rejects a completed runner result before the durable submission grant', async () => {
        const f = await fixture()
        mocks.earlyResult.mockResolvedValue({
            operation: 'stability-image',
            value: {
                status: 'completed',
                output: {
                    imageBase64: png,
                    seed: 42,
                    providerRequestId: 'unadmitted',
                    filtered: false,
                },
            },
        })

        const result = await AgentExecutionScope.run(f.scope, () => f.handler.ensure(f.request))

        expect(result).toMatchObject({
            state: 'failed',
            error: { code: 'STABILITY_REQUEST_NOT_SUBMITTED' },
        })
        expect(mocks.invoke).not.toHaveBeenCalled()
        expect(mocks.prepareCreate).not.toHaveBeenCalled()
        expect(f.metrics.recordUsage).toHaveBeenCalledWith(expect.objectContaining({ usage: { imageCount: 0 } }))
    })

    it('fences Asset publication if the continuation changes during the final transaction', async () => {
        const f = await fixture()
        f.database.beforeCommit = operations => {
            if (!operations.some(operation => operation.type === 'put' && operation.item.state === 'succeeded'))
                return

            const meta = f.database.rows.get(`${f.owner.partition}|META`)!
            const run = meta.run as { continuationEpoch: number }
            run.continuationEpoch++
        }

        await expect(AgentExecutionScope.run(f.scope, () => f.handler.ensure(f.request))).rejects.toThrow('Conditional transaction conflict')
        expect(mocks.prepareCreate).toHaveBeenCalledOnce()
        expect(mocks.publish).not.toHaveBeenCalled()
        expect(f.metrics.recordUsage).toHaveBeenCalledWith(expect.objectContaining({ usage: { imageCount: 1 } }))
        expect(await f.repository.read(f.owner.partition, 'OPERATION#image-operation')).toMatchObject({
            state: 'running',
            continuationEpoch: 0,
        })
    })

    it('resumes fenced output recovery using the current continuation and retains the original receipt metadata', async () => {
        const f = await fixture()
        mocks.prepareCreate.mockRejectedValueOnce(new Error('STORAGE_INTERRUPTED'))
        await expect(AgentExecutionScope.run(f.scope, () => f.handler.ensure(f.request))).rejects.toThrow('STORAGE_INTERRUPTED')
        const meta = f.database.rows.get(`${f.owner.partition}|META`)!
        const run = meta.run as { continuationEpoch: number }
        run.continuationEpoch++

        const result = await AgentExecutionScope.run({
            ...f.scope,
            continuationEpoch: 1,
        }, () => f.handler.ensure(f.request))

        expect(result.state).toBe('succeeded')
        expect(mocks.invoke).toHaveBeenCalledOnce()
        expect(await f.repository.read(f.owner.partition, 'OPERATION#image-operation')).toMatchObject({
            state: 'succeeded',
            continuationEpoch: 0,
        })
    })

    it('retains a durable provider rejection after the done frame is lost', async () => {
        const f = await fixture()
        mocks.invoke.mockRejectedValue({ $metadata: { httpStatusCode: 429 } })
        mocks.afterResult.mockImplementation(async result => {
            if (result.operation === 'stability-image')
                throw new Error('DONE_LOST')
        })

        await AgentExecutionScope.run(f.scope, async () => {
            const result = await f.handler.ensure(f.request)
            expect(result).toMatchObject({
                state: 'failed',
                error: { code: 'STABILITY_REQUEST_REJECTED' },
            })
            expect(await f.handler.ensure(f.request)).toEqual(result)
        })
        expect(mocks.invoke).toHaveBeenCalledOnce()
        expect(f.metrics.recordUsage).toHaveBeenCalledWith(expect.objectContaining({ usage: { imageCount: 0 } }))
        expect(await f.repository.read(f.owner.partition, 'OPERATION#image-operation')).toMatchObject({
            state: 'failed',
            usage: { imageCount: 0 },
        })
    })

    it('retries terminal settlement after the response is committed without reapplying the image result', async () => {
        const f = await fixture()
        f.metrics.recordUsage.mockRejectedValueOnce(new Error('USAGE_OUTBOX_UNAVAILABLE'))

        const result = await AgentExecutionScope.run(f.scope, () => f.handler.ensure(f.request))

        expect(result.state).toBe('succeeded')
        expect(mocks.invoke).toHaveBeenCalledOnce()
        expect(mocks.prepareCreate).toHaveBeenCalledOnce()
        expect(f.metrics.recordUsage).toHaveBeenCalledTimes(2)
        expect(f.metrics.completeRequest).toHaveBeenCalledOnce()
        const runningCommits = f.database.commits.flatMap(operations => operations.filter(
            operation => operation.type === 'put' && operation.item.sk === 'OPERATION#image-operation' && operation.item.state === 'running',
        ))
        expect(runningCommits).toHaveLength(1)
    })

    it('recovers the exact durable submission when its status event fails after the commit', async () => {
        const f = await fixture()
        const event = f.owner.event.bind(f.owner)
        vi.spyOn(f.owner, 'event').mockImplementation(async (kind, value) => {
            if (
                kind === 'operation.status'
                && (value as { state?: string }).state === 'submitted'
            )
                throw new Error('STATUS_EVENT_STORE_UNAVAILABLE')

            return await event(kind, value)
        })

        const result = await AgentExecutionScope.run(f.scope, () => f.handler.ensure(f.request))

        expect(result.state).toBe('succeeded')
        expect(mocks.invoke).toHaveBeenCalledOnce()
        expect(f.metrics.recordUsage).toHaveBeenCalledWith(expect.objectContaining({ usage: { imageCount: 1 } }))
        expect(await f.repository.read(f.owner.partition, 'OPERATION#image-operation')).toMatchObject({
            providerSubmissionId: 'a'.repeat(48),
            state: 'succeeded',
        })
    })

    it('closes a committed grant with zero usage if cancellation stops the paid send', async () => {
        const f = await fixture()
        const event = f.owner.event.bind(f.owner)
        vi.spyOn(f.owner, 'event').mockImplementation(async (kind, value) => {
            if (
                kind === 'operation.status'
                && (value as { state?: string }).state === 'submitted'
            ) {
                f.owner.abort.abort(new Error('STOPPED_BEFORE_SEND'))

                throw new Error('STATUS_EVENT_STORE_UNAVAILABLE')
            }

            return await event(kind, value)
        })

        const result = await AgentExecutionScope.run(f.scope, () => f.handler.ensure(f.request))

        expect(result).toMatchObject({
            state: 'failed',
            error: { code: 'STABILITY_REQUEST_NOT_SUBMITTED' },
        })
        expect(mocks.invoke).not.toHaveBeenCalled()
        expect(f.metrics.recordUsage).toHaveBeenCalledWith(expect.objectContaining({ usage: { imageCount: 0 } }))
        expect(f.metrics.completeRequest).toHaveBeenCalledOnce()
        expect(await f.repository.read(f.owner.partition, 'OPERATION#image-operation')).toMatchObject({
            providerSubmissionId: 'a'.repeat(48),
            state: 'failed',
        })
    })

    it('rejects silently changed image preferences before authorization or provider work', async () => {
        const f = await fixture()
        f.scope.turn.settings.models.imageModelIds = ['Stability:other']
        await AgentExecutionScope.run(f.scope, async () => {
            await expect(f.handler.ensure(f.request)).rejects.toThrow('PIPELINE_IMAGE_MODEL_NOT_SELECTED')
            f.scope.turn.settings.models.imageModelIds = []
            f.scope.turn.settings.models.imageOptions = { imageSize: '16:9' }
            await expect(f.handler.ensure(f.request)).rejects.toThrow('PIPELINE_IMAGE_PREFERENCE_CONFLICT')
            f.scope.turn.settings.models.imageOptions = {
                imageSize: 'auto',
                configGroups: [{
                    groupId: 'image',
                    modelIds: [f.request.node.modelId!],
                    values: { quality: 'high' },
                }],
            }
            await expect(f.handler.ensure(f.request)).rejects.toThrow('PIPELINE_IMAGE_CONTROL_UNSUPPORTED:quality')
        })
        expect(f.metrics.authorizeRequest).not.toHaveBeenCalled()
        expect(mocks.invoke).not.toHaveBeenCalled()
    })
    it('commits one output slot and replays without another provider call', async () => {
        const f = await fixture()
        f.request.sourceSnapshots = [{
            sourceId: 'brief',
            assetId: 'source-brief',
            kind: 'text',
            revision: 2,
            documentVersion: 2,
            blobHash: 'source-hash',
        }]
        await AgentExecutionScope.run(f.scope, async () => {
            const first = await f.handler.ensure(f.request)
            expect(first.state).toBe('succeeded')
            expect(await f.handler.ensure(f.request)).toEqual(first)
            expect(first.outputs.image.blobHash).toHaveLength(64)
        })
        expect(mocks.invoke).toHaveBeenCalledTimes(1)
        expect(mocks.prepareCreate).toHaveBeenCalledTimes(1)
        expect(JSON.stringify(mocks.prepareCreate.mock.calls[0])).toContain('source-brief')
        const operation = await f.repository.read<{ sources: unknown[] }>(f.owner.partition, 'OPERATION#image-operation')
        expect(operation?.sources).toEqual([expect.objectContaining({
            assetId: 'source-brief',
            role: 'content',
            documentVersion: 2,
        })])
        expect(f.metrics.recordUsage).toHaveBeenCalledWith(expect.objectContaining({
            model: 'stability-ultra-version',
            providerRequestId: 'provider-request',
            usage: { imageCount: 1 },
        }))
        expect(f.metrics.authorizeRequest).toHaveBeenCalledWith(expect.objectContaining({ model: 'stability-ultra-version' }))
        expect(operation).toMatchObject({
            modelId: 'Stability:stability-ultra',
            providerModelVersion: 'stability-ultra-version',
        })
        const events = [...f.database.rows.values()].filter(row => String(row.sk).startsWith('EVENT#'))
        expect(JSON.stringify(events)).not.toContain('imageBase64')
        expect(JSON.stringify(events)).not.toContain('inline')
    })

    it('rejects bound image inputs before provider authorization', async () => {
        const f = await fixture()
        f.request.inputs = { 'reference-1': {
            sourceId: 'source',
            assetId: 'source-image',
            kind: 'image',
            revision: 1,
            blobHash: 'source-hash',
        } }
        await AgentExecutionScope.run(f.scope, async () => await expect(f.handler.ensure(f.request)).rejects.toThrow('STABILITY_PIPELINE_REFERENCE_CONTROL_UNAVAILABLE'))
        expect(f.metrics.authorizeRequest).not.toHaveBeenCalled()
        expect(mocks.invoke).not.toHaveBeenCalled()
    })

    it('records an unknown outcome and never repeats a disconnected request', async () => {
        const f = await fixture()
        mocks.invoke.mockRejectedValue(new Error('SOCKET_CLOSED'))
        await AgentExecutionScope.run(f.scope, async () => {
            expect((await f.handler.ensure(f.request)).state).toBe('outcome-unknown')
            expect((await f.handler.ensure(f.request)).state).toBe('outcome-unknown')
        })
        expect(mocks.invoke).toHaveBeenCalledTimes(1)
        expect(f.metrics.recordUsage).not.toHaveBeenCalled()
        expect(mocks.prepareCreate).not.toHaveBeenCalled()
    })

    it('keeps the authorized provider model version when the registry changes before submission', async () => {
        const f = await fixture()
        f.database.beforeCommit = operations => {
            if (operations.some(operation => operation.type === 'put'
                && operation.item.sk === 'OPERATION#image-operation'
                && operation.item.state === 'submitted'))
                throw new Error('PROCESS_STOPPED_BEFORE_SUBMISSION')
        }
        await AgentExecutionScope.run(f.scope, async () => {
            await expect(f.handler.ensure(f.request)).rejects.toThrow('PROCESS_STOPPED_BEFORE_SUBMISSION')
            expect(mocks.invoke).not.toHaveBeenCalled()
            f.database.beforeCommit = undefined
            mocks.model.mockResolvedValue({
                ...await mocks.model(),
                modelVersion: 'stability-ultra-updated',
            })
            expect((await f.handler.ensure(f.request)).state).toBe('succeeded')
        })
        expect(f.metrics.authorizeRequest).toHaveBeenCalledTimes(1)
        expect(mocks.invoke).toHaveBeenCalledWith(expect.objectContaining({ modelVersion: 'stability-ultra-version' }), expect.any(AbortSignal))
        expect(mocks.admit.mock.calls.filter(([operation]) => operation === 'bedrock-model-route').map(([, input]) => input.modelVersion))
            .toEqual(['stability-ultra-version', 'stability-ultra-version'])
        expect(f.metrics.recordUsage).toHaveBeenCalledWith(expect.objectContaining({ model: 'stability-ultra-version' }))
    })

    it('recovers a saved provider result after output storage fails', async () => {
        const f = await fixture()
        mocks.prepareCreate.mockRejectedValueOnce(new Error('STORAGE_INTERRUPTED'))
        await AgentExecutionScope.run(f.scope, async () => {
            await expect(f.handler.ensure(f.request)).rejects.toThrow('STORAGE_INTERRUPTED')
            expect((await f.handler.ensure(f.request)).state).toBe('succeeded')
        })
        expect(mocks.invoke).toHaveBeenCalledTimes(1)
        expect(f.metrics.completeRequest).toHaveBeenCalled()
    })

    it('settles a known provider rejection with zero images', async () => {
        const f = await fixture()
        mocks.invoke.mockRejectedValue({ $metadata: { httpStatusCode: 400 } })
        await AgentExecutionScope.run(f.scope, async () => expect((await f.handler.ensure(f.request)).state).toBe('failed'))
        expect(f.metrics.recordUsage).toHaveBeenCalledWith(expect.objectContaining({ usage: { imageCount: 0 } }))
    })

    it('refuses a direct route and a read-only execution before authorization', async () => {
        const f = await fixture()
        mocks.model.mockResolvedValue({ inferenceProviderCalledByThePlatform: 'stability' })
        await AgentExecutionScope.run(f.scope, async () => await expect(f.handler.ensure(f.request)).rejects.toThrow('STABILITY_PIPELINE_ROUTE_UNAVAILABLE'))
        await AgentExecutionScope.run({
            ...f.scope,
            permissions: {
                ...f.scope.permissions,
                readOnly: true,
            },
        }, async () => await expect(f.handler.ensure(f.request)).rejects.toThrow('AGENT_EXECUTION_READ_ONLY'))
        expect(f.metrics.authorizeRequest).not.toHaveBeenCalled()
        expect(mocks.invoke).not.toHaveBeenCalled()
    })
})
