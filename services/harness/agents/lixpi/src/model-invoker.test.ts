import { HumanMessage } from '@langchain/core/messages'
import {
    describe,
    expect,
    it,
    vi,
} from 'vitest'
import {
    type ResponseCreateParamsStreaming,
    type ResponseStreamEvent,
} from 'openai/resources/responses/responses'
import {
    AuthorizedModelCall,
    createBedrockModelRoute,
    createOpenAIBedrockModelRoute,
    createOpenAIModelRoute,
} from './model-invoker.ts'
import {
    type AgentOpenAITransport,
} from './openai-transport.ts'
import {
    type AgentGraphCall,
    type AgentGraphCallback,
    type AgentGraphModelSpec,
} from './wire.ts'

const usage = {
    promptTokens: 11,
    completionTokens: 3,
}
const model: AgentGraphModelSpec = {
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
            requiresClosedJsonSchema: false,
            supportedInputKinds: [],
        },
    },
    maxTokens: 4096,
}

describe('Authorized model calls', () => {
    it('flushes the first text on the next tick and batches later text', async () => {
        vi.useFakeTimers()
        const textBuffered = Promise.withResolvers<void>()
        const finish = Promise.withResolvers<void>()
        const delivered: string[] = []
        const call: AgentGraphCall = async <T>(callback: AgentGraphCallback): Promise<T> => {
            if (callback.operation === 'model-begin')
                return {
                    status: 'submitted',
                    callId: 'submitted-call',
                } as T

            if (callback.operation === 'model-text')
                delivered.push(callback.text)

            return undefined as T
        }
        const authorized = new AuthorizedModelCall(call)
        const done = authorized.execute({
            requestKey: 'request',
            modelId: model.profile.modelVersion,
            estimatedUnits: 20,
            invoke: async () => {
                await authorized.text('first')
                textBuffered.resolve()
                await finish.promise

                return { id: 'provider-request' }
            },
        })

        try {
            await textBuffered.promise
            await vi.advanceTimersByTimeAsync(0)
            expect(delivered).toEqual(['first'])

            await authorized.text(' second')
            await authorized.text(' third')
            await vi.advanceTimersByTimeAsync(39)
            expect(delivered).toEqual(['first'])

            await vi.advanceTimersByTimeAsync(1)
            expect(delivered).toEqual(['first', ' second third'])
        } finally {
            finish.resolve()
            vi.useRealTimers()
            await done
        }
    })

    it('records the successful response even if text delivery fails', async () => {
        const textError = new Error('Text projection failed')
        const callbacks: AgentGraphCallback[] = []
        const call: AgentGraphCall = async <T>(callback: AgentGraphCallback): Promise<T> => {
            callbacks.push(callback)

            if (callback.operation === 'model-begin')
                return {
                    status: 'submitted',
                    callId: 'submitted-call',
                } as T

            if (callback.operation === 'model-text')
                throw textError

            return undefined as T
        }
        const authorized = new AuthorizedModelCall(call)
        const response = { id: 'provider-request' }

        await expect(authorized.execute({
            requestKey: 'request',
            modelId: model.profile.modelVersion,
            estimatedUnits: 20,
            invoke: async observe => {
                await authorized.text('Still finish the provider call.')
                observe(usage, response.id)

                return response
            },
        })).rejects.toBe(textError)
        expect(callbacks.at(-1)).toEqual({
            operation: 'model-complete',
            callId: 'submitted-call',
            providerRequestId: response.id,
            response,
            usage,
        })
        expect(callbacks.some(callback => callback.operation === 'model-fail')).toBe(false)
    })

    it('repeats measured usage in failure settlement and clears unsent text', async () => {
        const callbacks: AgentGraphCallback[] = []
        const call: AgentGraphCall = async <T>(callback: AgentGraphCallback): Promise<T> => {
            callbacks.push(callback)

            if (callback.operation === 'model-begin')
                return {
                    status: 'submitted',
                    callId: 'submitted-call',
                } as T

            if (callback.operation === 'model-observe')
                throw new Error('Observation transport failed')

            return { code: 'AGENT_MODEL_CALL_OUTCOME_UNKNOWN' } as T
        }
        const authorized = new AuthorizedModelCall(call)

        await expect(authorized.execute({
            requestKey: 'request',
            modelId: model.profile.modelVersion,
            estimatedUnits: 20,
            invoke: async observe => {
                await authorized.text('Discard unpublished text.')
                observe(usage, 'provider-request')

                throw new Error('Provider stream failed')
            },
        })).rejects.toThrow('AGENT_MODEL_CALL_OUTCOME_UNKNOWN')
        expect(callbacks).toEqual([
            expect.objectContaining({ operation: 'model-begin' }),
            expect.objectContaining({ operation: 'model-observe' }),
            {
                operation: 'model-fail',
                callId: 'submitted-call',
                providerRequestId: 'provider-request',
                usage,
            },
        ])
    })

    it('rejects a discovered route before it can pin the invalid ID', async () => {
        const request = vi.fn()
        const discovered = Promise.withResolvers<void>()
        const operations: string[] = []
        const call: AgentGraphCall = async <T>(callback: AgentGraphCallback): Promise<T> => {
            operations.push(callback.operation)

            return {} as T
        }
        const invoke = createBedrockModelRoute({
            resolveModelId: async () => {
                discovered.resolve()

                return 'unsuitable-profile'
            },
            transport: {
                create: request,
                stream: request,
            },
        }).open({
            call,
            model,
            signal: new AbortController().signal,
        })

        await discovered.promise
        expect(operations).toEqual(['model-route'])
        expect(request).not.toHaveBeenCalled()

        await expect(invoke({
            operation: 'invoke-model',
            messages: [new HumanMessage('Hello')],
            tools: [],
        })).rejects.toThrow('AGENT_MODEL_ROUTE_INVALID')
        expect(operations).toEqual(['model-route'])
        expect(request).not.toHaveBeenCalled()
    })
})

// =============================================================================
// OPENAI ROUTES
// =============================================================================

const openAIModel = (
    route: 'openai' | 'openai-bedrock',
    modelVersion = 'gpt-5.6-luna',
): AgentGraphModelSpec => ({
    ...model,
    route,
    profile: {
        ...model.profile,
        model: modelVersion,
        modelVersion,
        inferenceProviderCalledByThePlatform: route === 'openai' ? 'openai' : 'aws-bedrock',
    },
})

class RecordingAuthority {
    readonly callbacks: AgentGraphCallback[] = []

    constructor(private readonly saved?: string) {}

    readonly call: AgentGraphCall = async <T>(callback: AgentGraphCallback): Promise<T> => {
        this.callbacks.push(callback)

        switch (callback.operation) {
            case 'model-route':
                return { resolvedModelId: this.saved } as T
            case 'model-route-resolved':
                return { resolvedModelId: callback.resolvedModelId } as T
            case 'model-begin':
                return {
                    status: 'submitted',
                    callId: 'call-1',
                } as T
            default:
                return undefined as T
        }
    }

    operations(): string[] {
        return this.callbacks.map(callback => callback.operation)
    }
}

class RecordingTransport implements AgentOpenAITransport {
    readonly requests: ResponseCreateParamsStreaming[] = []

    stream = async (request: ResponseCreateParamsStreaming): Promise<AsyncIterable<ResponseStreamEvent>> => {
        this.requests.push(request)

        return (async function* () {
            yield {
                type: 'response.output_text.delta',
                delta: 'Hi.',
            } as unknown as ResponseStreamEvent
            yield {
                type: 'response.completed',
                response: {
                    id: 'resp_1',
                    model: request.model,
                    status: 'completed',
                    output: [{
                        type: 'message',
                        id: 'msg_1',
                        role: 'assistant',
                        status: 'completed',
                        content: [{
                            type: 'output_text',
                            text: 'Hi.',
                            annotations: [],
                        }],
                    }],
                    usage: {
                        input_tokens: 5,
                        input_tokens_details: { cached_tokens: 0 },
                        output_tokens: 2,
                        output_tokens_details: { reasoning_tokens: 0 },
                        total_tokens: 7,
                    },
                },
            } as unknown as ResponseStreamEvent
        })()
    }
}

const invokeOnce = async (
    open: ReturnType<typeof createOpenAIModelRoute>['open'],
    spec: AgentGraphModelSpec,
    authority: RecordingAuthority,
) => await open({
    model: spec,
    call: authority.call,
    signal: new AbortController().signal,
})({
    operation: 'invoke-model',
    messages: [new HumanMessage('Hello')],
    tools: [],
})

describe('OpenAI model routes', () => {
    it('calls the model id the application pinned on the native route', async () => {
        const transport = new RecordingTransport()
        const authority = new RecordingAuthority('gpt-5.6-luna')
        const reply = await invokeOnce(
            createOpenAIModelRoute({ transport }).open,
            openAIModel('openai'),
            authority,
        )

        expect(reply.content).toBe('Hi.')
        expect(transport.requests.map(request => request.model)).toEqual(['gpt-5.6-luna'])
        expect(authority.operations()).toEqual(['model-route', 'model-begin', 'model-observe', 'model-text', 'model-complete'])
    })

    it('calls the inference profile the application pinned on Bedrock', async () => {
        const transport = new RecordingTransport()

        await invokeOnce(
            createOpenAIBedrockModelRoute({ transport }).open,
            openAIModel('openai-bedrock'),
            new RecordingAuthority('us.openai.gpt-5.6-luna'),
        )

        expect(transport.requests.map(request => request.model)).toEqual(['us.openai.gpt-5.6-luna'])
    })

    it('refuses to run without a pinned id instead of finding one', async () => {
        for (const [open, route] of [
            [createOpenAIModelRoute({ transport: new RecordingTransport() }).open, 'openai'],
            [createOpenAIBedrockModelRoute({ transport: new RecordingTransport() }).open, 'openai-bedrock'],
        ] as const) {
            const authority = new RecordingAuthority()

            await expect(invokeOnce(
                open,
                openAIModel(route),
                authority,
            )).rejects.toThrow('AGENT_MODEL_ROUTE_UNPINNED')
            expect(authority.operations()).toEqual(['model-route'])
        }
    })

    it('rejects a pinned id that belongs to another route or model before sending', async () => {
        const cases = [
            {
                route: 'openai',
                saved: 'us.openai.gpt-5.6-luna',
            },
            {
                route: 'openai-bedrock',
                saved: 'us.anthropic.claude-sonnet-5',
            },
            {
                route: 'openai-bedrock',
                saved: 'us.openai.gpt-5.6-terra',
            },
            {
                route: 'openai-bedrock',
                saved: 'openai.gpt-5.6-luna',
            },
        ] as const

        for (const testCase of cases) {
            const transport = new RecordingTransport()
            const authority = new RecordingAuthority(testCase.saved)
            const created = testCase.route === 'openai' ? createOpenAIModelRoute({ transport }) : createOpenAIBedrockModelRoute({ transport })

            await expect(invokeOnce(
                created.open,
                openAIModel(testCase.route),
                authority,
            )).rejects.toThrow('AGENT_MODEL_ROUTE_INVALID')
            expect(authority.operations()).toEqual(['model-route'])
            expect(transport.requests).toEqual([])
        }
    })

    it('sends every reasoning selection the run made, and refuses Pro mode on Bedrock', async () => {
        const controls = [
            {
                key: 'reasoningMode',
                options: [{
                    value: 'pro',
                    label: 'Pro',
                }],
                defaultValue: 'pro',
            },
            {
                key: 'reasoningVerbosity',
                options: [{
                    value: 'high',
                    label: 'High',
                }],
                defaultValue: 'high',
            },
        ] as unknown as AgentGraphModelSpec['profile']['reasoningGenerationControls']
        const selected = (route: 'openai' | 'openai-bedrock'): AgentGraphModelSpec => ({
            ...openAIModel(route),
            profile: {
                ...openAIModel(route).profile,
                reasoningGenerationControls: controls,
            },
            reasoningMode: 'pro',
            reasoningVerbosity: 'high',
        })
        const transport = new RecordingTransport()

        await invokeOnce(
            createOpenAIModelRoute({ transport }).open,
            selected('openai'),
            new RecordingAuthority('gpt-5.6-luna'),
        )
        expect(transport.requests[0]).toMatchObject({
            reasoning: { mode: 'pro' },
            text: { verbosity: 'high' },
            service_tier: 'default',
        })

        const bedrock = new RecordingTransport()

        await expect(invokeOnce(
            createOpenAIBedrockModelRoute({ transport: bedrock }).open,
            selected('openai-bedrock'),
            new RecordingAuthority('us.openai.gpt-5.6-luna'),
        )).rejects.toThrow('AGENT_MODEL_REASONING_MODE_UNSUPPORTED')
        expect(bedrock.requests).toEqual([])
    })

    it('refuses reasoning selections the Anthropic route cannot send', () => {
        expect(() => createBedrockModelRoute({
            resolveModelId: async () => 'us.anthropic.claude-sonnet-5',
            transport: {
                create: vi.fn(),
                stream: vi.fn(),
            },
        }).open({
            model: {
                ...model,
                reasoningVerbosity: 'high',
            },
            call: new RecordingAuthority().call,
            signal: new AbortController().signal,
        })).toThrow('AGENT_MODEL_REASONING_CONTROL_UNSUPPORTED')
    })

    it('refuses a profile priced for a different endpoint than the route calls', () => {
        expect(() => createOpenAIModelRoute({ transport: new RecordingTransport() }).open({
            model: openAIModel('openai-bedrock'),
            call: new RecordingAuthority().call,
            signal: new AbortController().signal,
        })).toThrow('AGENT_MODEL_ROUTE_ENDPOINT_MISMATCH')
    })
})
