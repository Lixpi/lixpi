import {
    HumanMessage,
    SystemMessage,
} from '@langchain/core/messages'
import {
    expect,
    it,
    vi,
} from 'vitest'
import { createPipelinePromptInferenceRoutes } from './pipeline-prompt.ts'
import {
    isTerminalRunnerCallback,
    type AgentGraphCall,
    type AgentGraphCallback,
    type RunnerInferenceRequest,
} from './wire.ts'

const send = vi.hoisted(() => vi.fn())
vi.mock('./bedrock-inference.ts', () => ({ bedrockInference: { isEnabledFor: () => true } }))
vi.mock('./bedrock-transport.ts', () => ({
    createAgentBedrockTransport: () => ({ create: send }),
}))

it('settles a measured native response before returning the prepared prompt after cancellation', async () => {
    const stop = new AbortController()
    const complete = Promise.withResolvers<AgentGraphCallback>()
    const release = Promise.withResolvers<void>()
    const callbacks: AgentGraphCallback[] = []
    const providerResponse = {
        id: 'provider-prompt',
        model: 'pinned',
        content: [{
            type: 'tool_use',
            id: 'prepared',
            name: 'prepared_image_prompt',
            input: { prompt: 'A sphere in a dark room.' },
        }],
        stop_reason: 'tool_use',
        usage: {
            input_tokens: 101,
            output_tokens: 27,
        },
    }
    send.mockImplementationOnce(async (_request, signal: AbortSignal) => {
        expect(signal).toBe(stop.signal)
        stop.abort(new Error('Cancelled'))

        return providerResponse
    })
    const call: AgentGraphCall = async <T>(callback: AgentGraphCallback): Promise<T> => {
        callbacks.push(callback)

        if (callback.operation !== 'inference-model-receipt')
            throw new Error('Unexpected pipeline callback')

        if (callback.callback.operation === 'model-begin')
            return {
                status: 'submitted',
                callId: 'call',
            } as T

        if (callback.callback.operation === 'model-complete') {
            complete.resolve(callback)
            await release.promise
        }

        return undefined as T
    }
    const request: RunnerInferenceRequest = {
        operation: 'pipeline-prompt',
        input: {
            model: {
                route: 'bedrock',
                profile: {
                    inferenceProviderCalledByThePlatform: 'aws-bedrock',
                    model: 'claude-sonnet-5',
                    modelVersion: 'claude-sonnet-5',
                    contextWindow: 200_000,
                    maxCompletionSize: 4096,
                    inferenceCapabilities: {
                        thinkingMode: 'none',
                        requiresAutoToolChoiceWithThinking: false,
                        supportsTemperature: true,
                        supportsSystemPrompt: true,
                        requiresClosedJsonSchema: true,
                        supportedInputKinds: [],
                    },
                },
                maxTokens: 4096,
            },
            resolvedModelId: 'us.anthropic.claude-sonnet-5',
            messages: [
                new SystemMessage('Prepare a prompt.'),
                new HumanMessage({
                    id: 'preparation',
                    content: 'A sphere.',
                }),
            ],
        },
    }
    const route = createPipelinePromptInferenceRoutes().get('bedrock-pipeline-prompt')!
    const finished = vi.fn()
    const result = (async () => {
        const value = await route(request, call, stop.signal)
        finished()

        return value
    })()
    const settlement = await Promise.race([
        complete.promise,
        (async () => {
            await result

            throw new Error('Expected model settlement before the result')
        })(),
    ])
    expect(isTerminalRunnerCallback(settlement)).toBe(true)
    expect(settlement).toMatchObject({
        operation: 'inference-model-receipt',
        callback: {
            operation: 'model-complete',
            usage: {
                promptTokens: 101,
                completionTokens: 27,
            },
            providerRequestId: 'provider-prompt',
            response: providerResponse,
        },
    })
    expect(finished).not.toHaveBeenCalled()
    expect(send).toHaveBeenCalledWith(expect.objectContaining({
        model: 'us.anthropic.claude-sonnet-5',
        tool_choice: { type: 'auto' },
        tools: [expect.objectContaining({ name: 'prepared_image_prompt' })],
    }), stop.signal)
    expect(callbacks).toHaveLength(3)

    release.resolve()
    await expect(result).resolves.toEqual({
        operation: 'pipeline-prompt',
        value: {
            status: 'completed',
            prompt: 'A sphere in a dark room.',
        },
    })
})
