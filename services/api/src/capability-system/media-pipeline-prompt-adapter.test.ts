import { createHash } from 'node:crypto'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
    type AgentModelBegin,
    type RunnerInferenceResult,
} from '@lixpi/agent-runtime/wire'
import { type ProviderUsageClient } from '@lixpi/usage-reporter'
import { type MediaPipelineContext } from '@lixpi/capability-system/backend'
import { MediaPipelinePromptAdapter } from './media-pipeline-prompt-adapter.ts'
import { AgentExecutionScope, type AgentExecution } from '../llm/agent/agent-execution-scope.ts'
import { createConversationExecutionFixture } from '../llm/agent/conversation-test-support.ts'
import {
    type RunnerInferenceDispatcher,
} from '../llm/agent/runner-inference-dispatch.ts'
import { getAgentRunnerCustomerId } from '../services/account-orchestration-options.ts'

const mocks = vi.hoisted(() => ({
    model: vi.fn(),
    invoke: vi.fn(),
    payloads: vi.fn(),
    dispatch: vi.fn(),
    available: vi.fn(),
    resolve: vi.fn(),
}))
vi.mock('../models/ai-model.ts', () => ({ default: {
    getAiModel: mocks.model,
    getAvailableAiModels: mocks.available,
} }))
vi.mock('../llm/agent/agent-payload-store.ts', () => ({ AgentPayloadStore: class { constructor() { return mocks.payloads() } } }))
vi.mock('../llm/agent/agent-context.ts', () => ({ AgentContext: class { assertSources = async () => {}; pinned = async () => 'Frozen source content'; modelMessages = async messages => messages } }))
vi.mock('../llm/agent/agent-reasoning-options.ts', () => ({ resolveAgentReasoningOptions: () => ({ reasoningEffort: 'low' }) }))
vi.mock('../llm/agent/runner-inference-dispatch.ts', async importOriginal => {
    const original = await importOriginal<typeof import('../llm/agent/runner-inference-dispatch.ts')>()
    const dispatchRunnerInference: RunnerInferenceDispatcher = async (manifest, scope, authority) => {
        mocks.dispatch(manifest, scope)
        await authority.assertCurrent()
        let result: RunnerInferenceResult

        if (manifest.request.operation === 'bedrock-model-route') {
            await expect(authority.apply({
                operation: 'inference-model-receipt',
                callback: {
                    operation: 'model-begin',
                    requestKey: 'a'.repeat(64),
                    estimatedUnits: 4096,
                },
            })).rejects.toThrow('INFERENCE_OPERATION_SCOPE_DENIED')
            result = {
                operation: 'bedrock-model-route',
                value: { resolvedModelId: await mocks.resolve() },
            }
        } else if (manifest.request.operation === 'pipeline-prompt') {
            await expect(authority.apply({
                operation: 'inference-model-receipt',
                callback: {
                    operation: 'model-fail',
                    callId: 'another-attempt',
                },
            })).rejects.toThrow('AGENT_MODEL_CALL_SCOPE_DENIED')
            const begin = {
                operation: 'inference-model-receipt',
                callback: {
                    operation: 'model-begin',
                    requestKey: createHash('sha256').update(JSON.stringify(manifest.request.input)).digest('hex'),
                    estimatedUnits: manifest.request.input.model.maxTokens + 20,
                },
            } as const
            const receipt = await authority.apply(begin) as AgentModelBegin
            await expect(authority.apply(begin)).rejects.toThrow('INFERENCE_OPERATION_SCOPE_DENIED')
            let prompt: string

            if (receipt.status === 'completed')
                prompt = (receipt.response as { prompt: string }).prompt
            else {
                const usage = {
                    promptTokens: 10,
                    completionTokens: 10,
                }
                const providerRequestId = 'provider-prompt'

                try {
                    prompt = await mocks.invoke(manifest.request.input.messages, scope.signal)
                } catch (error) {
                    const terminal = await authority.apply({
                        operation: 'inference-model-receipt',
                        callback: {
                            operation: 'model-fail',
                            callId: receipt.callId,
                            ...(scope.signal.aborted && {
                                usage,
                                providerRequestId,
                            }),
                        },
                    }) as { code: string }

                    throw new Error(terminal.code, { cause: error })
                }

                await authority.apply({
                    operation: 'inference-model-receipt',
                    callback: {
                        operation: 'model-complete',
                        callId: receipt.callId,
                        usage,
                        providerRequestId,
                        response: { prompt },
                    },
                })
            }

            result = {
                operation: 'pipeline-prompt',
                value: {
                    status: 'completed',
                    prompt,
                },
            }
        } else
            throw new Error('Unexpected matrix operation')

        await authority.apply({
            operation: 'inference-result',
            result,
        })

        return result
    }

    return {
        ...original,
        dispatchRunnerInference,
    }
})
vi.mock('../services/account-request-context.ts', () => ({ AccountRequestContext: {
    assertActive: () => {},
    prepareCleanup: callback => callback,
} }))

const fixture = async () => {
    const durable = await createConversationExecutionFixture()
    mocks.payloads.mockReturnValue(durable.payloads)
    mocks.resolve.mockResolvedValue('anthropic.claude-reasoning')
    const scope: AgentExecution = {
        owner: durable.owner,
        turn: {
            ...durable.turn,
            settings: {
                ...durable.turn.settings,
                models: {
                    ...durable.turn.settings.models,
                    reasoningModelIds: ['Anthropic:reasoning'],
                },
            },
        },
        responseMessageId: 'response',
        continuationEpoch: 0,
        permissions: {
            readOnly: false,
            allowedOperationFamilies: [],
        },
        createdAssetIds: new Set(),
    }
    const context: MediaPipelineContext = {
        userId: 'user',
        organizationId: 'org',
        workspaceId: 'workspace',
        conversationAssetId: 'conversation',
        turnId: 'turn',
        runId: 'run-turn',
        responseMessageId: 'response',
        epoch: durable.owner.epoch,
        continuationEpoch: 0,
        authority: 'scope',
    }
    mocks.available.mockResolvedValue({
        models: [{
            provider: 'Anthropic',
            model: 'reasoning',
        }],
        defaultModels: { reasoning: 'Anthropic:reasoning' },
    })
    mocks.model.mockResolvedValue({
        model: 'reasoning',
        modelVersion: 'reasoning',
        contextWindow: 16384,
        maxCompletionSize: 8192,
        inferenceProviderCalledByThePlatform: 'aws-bedrock',
        inferenceProviders: { 'aws-bedrock': { pricing: {
            currency: 'USD',
            tokens: {
                measuringUnit: 'tokens',
                pricePer: '1000000',
                prompt: '1',
                completion: '2',
            },
        } } },
    })
    mocks.invoke.mockResolvedValue('A complete image prompt.')
    const metrics = {
        enabled: true,
        authorizeRequest: vi.fn(async () => ({
            authorized: true,
            authorizationId: 'auth',
        })),
        recordUsage: vi.fn(async () => {}),
        completeRequest: vi.fn(async () => {}),
    }
    const ports = new MediaPipelinePromptAdapter(durable.repository, metrics as unknown as ProviderUsageClient).ports()

    return {
        ...durable,
        scope,
        context,
        metrics,
        ports,
    }
}
beforeEach(() => vi.resetAllMocks())

describe('metered matrix prompt preparation', () => {
    it('retains a native result for replay and keeps internal prompt text out of the visible response', async () => {
        const f = await fixture()
        const request = {
            modelId: 'Anthropic:reasoning',
            preparationId: 'preparation',
            systemPrompt: 'Prepare a prompt.',
            userPrompt: 'A sphere.',
            sources: [],
        }
        await AgentExecutionScope.run(f.scope, async () => {
            await f.ports.validateModels(f.context, [request.modelId], {
                id: 'matrix',
                inputHash: 'input',
            })
            expect(await f.ports.prepare(f.context, request)).toBe('A complete image prompt.')
            expect(await f.ports.prepare(f.context, request)).toBe('A complete image prompt.')
        })
        expect(mocks.invoke).toHaveBeenCalledTimes(1)
        expect(mocks.dispatch.mock.calls[2][0]).toMatchObject({
            route: 'bedrock-pipeline-prompt',
            request: { input: { model: { reasoningEffort: 'low' } } },
        })
        expect(f.metrics.recordUsage).toHaveBeenCalledWith(expect.objectContaining({ providerRequestId: 'provider-prompt' }))
    })

    it('rejects an unselected model, a changed preparation ID and unauthorized source before inference', async () => {
        const f = await fixture()
        await AgentExecutionScope.run(f.scope, async () => {
            await expect(f.ports.validateModels(f.context, ['Anthropic:other'], {
                id: 'matrix',
                inputHash: 'input',
            })).rejects.toThrow('PIPELINE_REASONING_MODEL_NOT_SELECTED')
            await f.ports.validateModels(f.context, ['Anthropic:reasoning'], {
                id: 'matrix',
                inputHash: 'input',
            })
            await expect(f.ports.validateModels(f.context, ['Anthropic:reasoning'], {
                id: 'matrix',
                inputHash: 'different',
            })).rejects.toThrow('PIPELINE_PROMPT_PREPARATION_CONFLICT')
            await expect(f.ports.prepare(f.context, {
                modelId: 'Anthropic:reasoning',
                preparationId: 'preparation',
                systemPrompt: 'Prepare.',
                userPrompt: 'A sphere.',
                sources: [{
                    assetId: 'unavailable',
                    sourceId: 'source',
                    kind: 'image',
                    revision: 1,
                    blobHash: 'hash',
                }],
            })).rejects.toThrow('AGENT_READ_TARGET_NOT_IN_CONTEXT')
        })
        expect(mocks.invoke).not.toHaveBeenCalled()
    })

    it('does not repeat an uncertain call after route and model-control refreshes', async () => {
        const f = await fixture()
        const request = {
            modelId: 'Anthropic:reasoning',
            preparationId: 'preparation',
            systemPrompt: 'Prepare a prompt.',
            userPrompt: 'A sphere.',
            sources: [],
        }
        mocks.invoke.mockRejectedValueOnce(new Error('SOCKET_CLOSED'))
        await AgentExecutionScope.run(f.scope, async () => {
            await expect(f.ports.prepare(f.context, request)).rejects.toThrow('AGENT_MODEL_CALL_OUTCOME_UNKNOWN')
            mocks.resolve.mockResolvedValue('anthropic.claude-updated')
            mocks.model.mockResolvedValue({
                ...await mocks.model(),
                maxCompletionSize: 2048,
            })
            await expect(f.ports.prepare(f.context, request)).rejects.toThrow('AGENT_MODEL_CALL_OUTCOME_UNKNOWN')
        })
        expect(mocks.invoke).toHaveBeenCalledTimes(1)
        expect(mocks.resolve).toHaveBeenCalledTimes(1)
        expect(f.metrics.authorizeRequest).toHaveBeenCalledTimes(1)
        expect(mocks.dispatch.mock.calls[2][0]).toMatchObject({
            request: { input: {
                model: { maxTokens: 4096 },
                resolvedModelId: 'anthropic.claude-reasoning',
            } },
        })
    })

    it('rejects a changed model version before another prompt preparation call', async () => {
        const f = await fixture()
        const request = {
            modelId: 'Anthropic:reasoning',
            preparationId: 'preparation',
            systemPrompt: 'Prepare a prompt.',
            userPrompt: 'A sphere.',
            sources: [],
        }
        await AgentExecutionScope.run(f.scope, async () => {
            await f.ports.prepare(f.context, request)
            mocks.model.mockResolvedValue({
                ...await mocks.model(),
                modelVersion: 'updated-version',
            })
            await expect(f.ports.prepare(f.context, request)).rejects.toThrow('AGENT_REASONING_MODEL_CHANGED')
        })
        expect(mocks.dispatch).toHaveBeenCalledTimes(2)
        expect(mocks.invoke).toHaveBeenCalledTimes(1)
    })

    it('dispatches only from the accepted account and preserves measured usage after cancellation', async () => {
        const f = await fixture()
        f.owner.job.account = {
            identityKey: 'verified-account',
            issuer: 'https://issuer.example',
            subject: f.context.userId,
            epoch: 1,
            personalOrganizationId: f.context.organizationId,
            tokenExpiresAt: Date.now() + 60_000,
        }
        const request = {
            modelId: 'Anthropic:reasoning',
            preparationId: 'preparation',
            systemPrompt: 'Prepare a prompt.',
            userPrompt: 'A sphere.',
            sources: [],
        }
        mocks.invoke.mockImplementationOnce(async (_messages, signal: AbortSignal) => {
            f.owner.abort.abort(new Error('Cancelled'))
            signal.throwIfAborted()
        })
        await AgentExecutionScope.run(f.scope, async () => {
            await expect(f.ports.prepare({
                ...f.context,
                userId: 'different-account',
            }, request))
                .rejects.toThrow('PIPELINE_PROMPT_SCOPE_MISMATCH')
            expect(mocks.dispatch).not.toHaveBeenCalled()
            await expect(f.ports.prepare(f.context, request)).rejects.toThrow('AGENT_MODEL_CALL_OUTCOME_UNKNOWN')
        })
        expect(mocks.dispatch).toHaveBeenCalledTimes(2)

        for (const [, scope] of mocks.dispatch.mock.calls)
            expect(scope.authority.customerId).toBe(getAgentRunnerCustomerId('verified-account'))

        expect(f.metrics.recordUsage).toHaveBeenCalledWith(expect.objectContaining({
            providerRequestId: 'provider-prompt',
            usage: {
                promptTokens: 10,
                completionTokens: 10,
            },
        }))
    })
})
