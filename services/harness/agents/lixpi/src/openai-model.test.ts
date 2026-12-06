import {
    AIMessage,
    HumanMessage,
    SystemMessage,
    ToolMessage,
    type BaseMessage,
} from '@langchain/core/messages'
import {
    type ResponseCreateParamsStreaming,
    type ResponseStreamEvent,
} from 'openai/resources/responses/responses'
import {
    describe,
    expect,
    it,
    vi,
} from 'vitest'
import {
    type AgentModelCall,
} from './bedrock-model.ts'
import {
    AgentOpenAIModel,
    type AgentOpenAIEndpoint,
    type AgentOpenAIReasoning,
} from './openai-model.ts'
import {
    type AgentOpenAITransport,
} from './openai-transport.ts'
import {
    type AgentModelProfile,
    type AgentModelUsage,
} from './wire.ts'

// =============================================================================
// FIXTURES
// =============================================================================

const profile = (endpoint: AgentOpenAIEndpoint = 'openai'): AgentModelProfile => ({
    model: 'gpt-5.6-luna',
    modelVersion: 'gpt-5.6-luna',
    contextWindow: 200_000,
    maxCompletionSize: 32_000,
    inferenceProviderCalledByThePlatform: endpoint,
    inferenceCapabilities: {
        thinkingMode: 'none',
        requiresAutoToolChoiceWithThinking: false,
        supportsTemperature: false,
        supportsSystemPrompt: true,
        requiresClosedJsonSchema: true,
        supportedInputKinds: ['image'],
    },
    reasoningGenerationControls: [
        {
            key: 'reasoningEffort',
            options: [
                {
                    value: 'none',
                    label: 'None',
                },
                {
                    value: 'low',
                    label: 'Low',
                },
            ],
            defaultValue: 'none',
        },
        {
            key: 'reasoningVerbosity',
            options: [
                {
                    value: 'low',
                    label: 'Low',
                },
                {
                    value: 'high',
                    label: 'High',
                },
            ],
            defaultValue: 'low',
        },
        {
            key: 'reasoningMode',
            options: [
                {
                    value: 'standard',
                    label: 'Standard',
                },
                {
                    value: 'pro',
                    label: 'Pro',
                },
            ],
            defaultValue: 'standard',
        },
    ] as unknown as AgentModelProfile['reasoningGenerationControls'],
})

const usage = {
    input_tokens: 120,
    input_tokens_details: { cached_tokens: 20 },
    output_tokens: 30,
    output_tokens_details: { reasoning_tokens: 12 },
    total_tokens: 150,
}

const reasoningItem = {
    type: 'reasoning',
    id: 'rs_1',
    summary: [],
    encrypted_content: 'sealed-reasoning',
}

const functionCall = {
    type: 'function_call',
    id: 'fc_1',
    call_id: 'call_order',
    name: 'lookup_order',
    arguments: '{"orderId":"A-17"}',
    status: 'completed',
}

const textMessage = (text: string) => ({
    type: 'message',
    id: 'msg_1',
    role: 'assistant',
    status: 'completed',
    content: [{
        type: 'output_text',
        text,
        annotations: [],
    }],
})

const terminal = (
    output: unknown[],
    type: 'response.completed' | 'response.failed' = 'response.completed',
): ResponseStreamEvent => ({
    type,
    sequence_number: 9,
    response: {
        id: 'resp_1',
        model: 'gpt-5.6-luna-2026-11-01',
        status: type === 'response.completed' ? 'completed' : 'failed',
        output,
        usage,
        incomplete_details: null,
    },
}) as unknown as ResponseStreamEvent

const textDelta = (delta: string): ResponseStreamEvent => ({
    type: 'response.output_text.delta',
    delta,
}) as unknown as ResponseStreamEvent

class FakeTransport implements AgentOpenAITransport {
    readonly requests: ResponseCreateParamsStreaming[] = []
    readonly signals: Array<AbortSignal | undefined> = []

    constructor(private readonly replies: ResponseStreamEvent[][]) {}

    stream = async (
        request: ResponseCreateParamsStreaming,
        signal?: AbortSignal,
    ): Promise<AsyncIterable<ResponseStreamEvent>> => {
        this.requests.push(structuredClone(request))
        this.signals.push(signal)
        const events = this.replies.shift() ?? []

        return (async function* () {
            yield* events
        })()
    }
}

class Harness {
    readonly observed: Array<{
        usage: AgentModelUsage
        providerRequestId: string
    }> = []
    readonly calls: Array<Pick<AgentModelCall<unknown>, 'requestKey' | 'modelId' | 'estimatedUnits'>> = []
    readonly text: string[] = []
    readonly transport: FakeTransport
    readonly model: AgentOpenAIModel

    constructor(
        replies: ResponseStreamEvent[][],
        options: AgentOpenAIReasoning & {
            endpoint?: AgentOpenAIEndpoint
            resolvedModelId?: string
        } = {},
    ) {
        this.transport = new FakeTransport(replies)
        this.model = new AgentOpenAIModel({
            endpoint: options.endpoint ?? 'openai',
            profile: profile(options.endpoint),
            maxTokens: 4096,
            reasoningEffort: options.reasoningEffort,
            reasoningMode: options.reasoningMode,
            reasoningVerbosity: options.reasoningVerbosity,
            transport: this.transport,
            resolveModelId: async modelVersion => options.resolvedModelId ?? modelVersion,
            calls: {
                execute: async <T>(input: AgentModelCall<T>): Promise<T> => {
                    this.calls.push({
                        requestKey: input.requestKey,
                        modelId: input.modelId,
                        estimatedUnits: input.estimatedUnits,
                    })

                    return await input.invoke((measured, providerRequestId) => void this.observed.push({
                        usage: measured,
                        providerRequestId,
                    }))
                },
            },
            onTextDelta: text => void this.text.push(text),
        })
    }
}

// The graph sends its tools in OpenAI function format.
const lookupOrder = {
    type: 'function' as const,
    function: {
        name: 'lookup_order',
        description: 'Look up one order.',
        parameters: {
            type: 'object',
            additionalProperties: false,
            required: ['orderId'],
            properties: { orderId: { type: 'string' } },
        },
    },
}

// =============================================================================
// REQUESTS
// =============================================================================

describe('AgentOpenAIModel — request', () => {
    it('sends one stateless standard-tier request with instructions, tools, effort and verbosity', async () => {
        const harness = new Harness(
            [[terminal([textMessage('Done.')])]],
            {
                endpoint: 'aws-bedrock',
                reasoningEffort: 'low',
                reasoningVerbosity: 'high',
                resolvedModelId: 'us.openai.gpt-5.6-luna',
            },
        )

        await harness.model.bindTools(
            [{
                type: 'function',
                function: {
                    ...lookupOrder.function,
                    parameters: {
                        type: 'object',
                        oneOf: [{ required: ['orderId'] }],
                        properties: {
                            orderId: { type: 'string' },
                            filters: {
                                type: 'object',
                                properties: { region: { type: 'string' } },
                            },
                        },
                    },
                },
            }],
            { tool_choice: 'any' },
        ).invoke([
            new SystemMessage('Be brief.'),
            new HumanMessage('Where is A-17?'),
        ])

        expect(harness.transport.requests).toEqual([{
            model: 'us.openai.gpt-5.6-luna',
            instructions: 'Be brief.',
            input: [{
                role: 'user',
                content: [{
                    type: 'input_text',
                    text: 'Where is A-17?',
                }],
            }],
            max_output_tokens: 4096,
            store: false,
            stream: true,
            service_tier: 'default',
            include: ['reasoning.encrypted_content'],
            tools: [{
                type: 'function',
                name: 'lookup_order',
                description: 'Look up one order.',
                parameters: {
                    type: 'object',
                    properties: {
                        orderId: { type: 'string' },
                        filters: {
                            type: 'object',
                            properties: { region: { type: 'string' } },
                        },
                    },
                    if: { type: 'object' },
                    then: { oneOf: [{ required: ['orderId'] }] },
                },
                strict: false,
            }],
            tool_choice: 'required',
            reasoning: { effort: 'low' },
            text: { verbosity: 'high' },
        }])
        expect(harness.calls).toEqual([expect.objectContaining({ modelId: 'gpt-5.6-luna' })])
    })

    it('sends the selected reasoning mode on the native endpoint', async () => {
        const harness = new Harness(
            [[terminal([textMessage('Done.')])]],
            {
                reasoningEffort: 'low',
                reasoningMode: 'pro',
                reasoningVerbosity: 'low',
            },
        )

        await harness.model.invoke([new HumanMessage('Think hard.')])

        expect(harness.transport.requests[0]).toMatchObject({
            model: 'gpt-5.6-luna',
            service_tier: 'default',
            reasoning: {
                effort: 'low',
                mode: 'pro',
            },
            text: { verbosity: 'low' },
        })
    })

    it('omits reasoning and text settings that the run did not select', async () => {
        const harness = new Harness([[terminal([textMessage('Done.')])]])

        await harness.model.invoke([new HumanMessage('Hi')])

        expect(harness.transport.requests[0]).not.toHaveProperty('reasoning')
        expect(harness.transport.requests[0]).not.toHaveProperty('text')
    })

    it('maps a named tool choice and omits the choice when no tool is bound', async () => {
        const harness = new Harness([
            [terminal([textMessage('One.')])],
            [terminal([textMessage('Two.')])],
        ])

        await harness.model.bindTools([lookupOrder], { tool_choice: 'lookup_order' }).invoke([new HumanMessage('Look it up.')])
        await harness.model.bindTools([], { tool_choice: 'none' }).invoke([new HumanMessage('Summarize.')])

        expect(harness.transport.requests[0]?.tool_choice).toEqual({
            type: 'function',
            name: 'lookup_order',
        })
        expect(harness.transport.requests[1]).not.toHaveProperty('tool_choice')
        expect(harness.transport.requests[1]).not.toHaveProperty('tools')
    })

    it('sends resolved images as input images and refuses unresolved ones', async () => {
        const harness = new Harness([[terminal([textMessage('A square.')])]])
        const image = 'iVBORw0KGgo='

        await harness.model.invoke([
            new HumanMessage({ content: [
                {
                    type: 'text',
                    text: 'Describe it.',
                },
                {
                    type: 'image',
                    source: {
                        type: 'base64',
                        media_type: 'image/png',
                        data: image,
                    },
                },
            ] }),
        ])

        expect(harness.transport.requests[0]?.input).toEqual([{
            role: 'user',
            content: [
                {
                    type: 'input_text',
                    text: 'Describe it.',
                },
                {
                    type: 'input_image',
                    image_url: `data:image/png;base64,${image}`,
                    detail: 'auto',
                },
            ],
        }])
        await expect(harness.model.invoke([
            new HumanMessage({ content: [{
                type: 'image_url',
                image_url: { url: 'https://example.com/a.png' },
            }] }),
        ])).rejects.toThrow('AGENT_MODEL_IMAGE_MUST_BE_RESOLVED')
    })

    it('rejects a profile for another endpoint or another vendor thinking mode', () => {
        const options = {
            maxTokens: 4096,
            transport: new FakeTransport([]),
            resolveModelId: async (modelVersion: string) => modelVersion,
            calls: { execute: async <T>(input: AgentModelCall<T>) => await input.invoke(() => undefined) },
        }

        expect(() => new AgentOpenAIModel({
            ...options,
            endpoint: 'openai',
            profile: profile('aws-bedrock'),
        })).toThrow('AGENT_MODEL_ROUTE_ENDPOINT_MISMATCH')
        expect(() => new AgentOpenAIModel({
            ...options,
            endpoint: 'openai',
            profile: {
                ...profile(),
                inferenceCapabilities: {
                    ...profile().inferenceCapabilities,
                    thinkingMode: 'anthropic-adaptive',
                },
            },
        })).toThrow('AGENT_MODEL_THINKING_MODE_UNSUPPORTED')
        expect(() => new AgentOpenAIModel({
            ...options,
            endpoint: 'openai',
            profile: profile(),
            reasoningEffort: 'maximum',
        })).toThrow('AGENT_MODEL_REASONING_EFFORT_UNSUPPORTED')
    })

    it('refuses reasoning selections the endpoint or profile cannot honour', () => {
        const options = {
            maxTokens: 4096,
            transport: new FakeTransport([]),
            resolveModelId: async (modelVersion: string) => modelVersion,
            calls: { execute: async <T>(input: AgentModelCall<T>) => await input.invoke(() => undefined) },
        }

        // Bedrock Runtime has no Pro mode, even when the profile lists it.
        expect(() => new AgentOpenAIModel({
            ...options,
            endpoint: 'aws-bedrock',
            profile: profile('aws-bedrock'),
            reasoningMode: 'pro',
        })).toThrow('AGENT_MODEL_REASONING_MODE_UNSUPPORTED')
        expect(() => new AgentOpenAIModel({
            ...options,
            endpoint: 'openai',
            profile: profile(),
            reasoningMode: 'turbo',
        })).toThrow('AGENT_MODEL_REASONING_MODE_UNSUPPORTED')
        expect(() => new AgentOpenAIModel({
            ...options,
            endpoint: 'openai',
            profile: profile(),
            reasoningVerbosity: 'medium',
        })).toThrow('AGENT_MODEL_REASONING_VERBOSITY_UNSUPPORTED')
    })
})

// =============================================================================
// STREAMING AND TOOL CONTINUITY
// =============================================================================

describe('AgentOpenAIModel — responses', () => {
    it('streams visible text and records usage with cached tokens', async () => {
        const harness = new Harness([[
            textDelta('Hel'),
            textDelta('lo.'),
            terminal([
                reasoningItem,
                textMessage('Hello.'),
            ]),
        ]])
        const reply = await harness.model.invoke([new HumanMessage('Greet me.')])

        expect(harness.text).toEqual(['Hel', 'lo.'])
        expect(reply.content).toBe('Hello.')
        expect(harness.observed).toEqual([{
            usage: {
                promptTokens: 120,
                completionTokens: 30,
                cachedTokens: 20,
            },
            providerRequestId: 'resp_1',
        }])
        expect(reply.usage_metadata).toEqual({
            input_tokens: 120,
            output_tokens: 30,
            total_tokens: 150,
            input_token_details: { cache_read: 20 },
            output_token_details: { reasoning: 12 },
        })
    })

    it('keeps private text out of the transcript when emitText is false', async () => {
        const harness = new Harness([[
            textDelta('Summary'),
            terminal([textMessage('Summary')]),
        ]])

        await harness.model.bindTools([], { tool_choice: 'none' }).invoke(
            [new HumanMessage('Summarize.')],
            { emitText: false },
        )

        expect(harness.text).toEqual([])
    })

    it('returns function calls and sends the same reasoning and call back with the tool result', async () => {
        const harness = new Harness([
            [terminal([
                reasoningItem,
                functionCall,
            ])],
            [
                textDelta('Shipped.'),
                terminal([textMessage('Shipped.')]),
            ],
        ])
        const question = new HumanMessage({
            id: 'human-1',
            content: 'Where is A-17?',
        })
        const call = await harness.model.bindTools([lookupOrder]).invoke([question])

        expect(call.tool_calls).toEqual([{
            id: 'call_order',
            name: 'lookup_order',
            args: { orderId: 'A-17' },
            type: 'tool_call',
        }])

        const answer = await harness.model.bindTools([lookupOrder]).invoke([
            question,
            call,
            new ToolMessage({
                tool_call_id: 'call_order',
                content: '{"status":"shipped"}',
            }),
        ])

        expect(answer.content).toBe('Shipped.')
        expect(harness.transport.requests[1]?.input).toEqual([
            {
                role: 'user',
                content: [{
                    type: 'input_text',
                    text: 'Where is A-17?',
                }],
            },
            reasoningItem,
            functionCall,
            {
                type: 'function_call_output',
                call_id: 'call_order',
                output: '{"status":"shipped"}',
            },
        ])
    })

    it('rebuilds a reply from another endpoint without its encrypted reasoning', async () => {
        const fromOpenAI = await new Harness([[terminal([
            reasoningItem,
            functionCall,
        ])]]).model.bindTools([lookupOrder]).invoke([new HumanMessage('Where is A-17?')])
        const harness = new Harness(
            [[terminal([textMessage('Shipped.')])]],
            { endpoint: 'aws-bedrock' },
        )

        await harness.model.bindTools([lookupOrder]).invoke([
            new HumanMessage('Where is A-17?'),
            fromOpenAI,
            new ToolMessage({
                tool_call_id: 'call_order',
                content: 'shipped',
            }),
        ])

        expect(harness.transport.requests[0]?.input.slice(1)).toEqual([
            {
                type: 'function_call',
                call_id: 'call_order',
                name: 'lookup_order',
                arguments: '{"orderId":"A-17"}',
            },
            {
                type: 'function_call_output',
                call_id: 'call_order',
                output: 'shipped',
            },
        ])
    })

    it('replays native reasoning only to the exact model id that the request named', async () => {
        const call = await new Harness(
            [[terminal([
                reasoningItem,
                functionCall,
            ])]],
            {
                endpoint: 'aws-bedrock',
                resolvedModelId: 'us.openai.gpt-5.6-luna',
            },
        ).model.bindTools([lookupOrder]).invoke([new HumanMessage('Where is A-17?')])

        // The stored id is the one the request named, not the provider's dated echo.
        expect(call.additional_kwargs.openaiResponses).toMatchObject({
            endpoint: 'aws-bedrock',
            model: 'us.openai.gpt-5.6-luna',
        })
        expect(call.response_metadata.model).toBe('gpt-5.6-luna-2026-11-01')

        const continueWith = async (resolvedModelId: string) => {
            const harness = new Harness(
                [[terminal([textMessage('Shipped.')])]],
                {
                    endpoint: 'aws-bedrock',
                    resolvedModelId,
                },
            )

            await harness.model.bindTools([lookupOrder]).invoke([
                new HumanMessage('Where is A-17?'),
                call,
                new ToolMessage({
                    tool_call_id: 'call_order',
                    content: 'shipped',
                }),
            ])

            return harness.transport.requests[0]?.input.slice(1, 3)
        }

        await expect(continueWith('us.openai.gpt-5.6-luna')).resolves.toEqual([reasoningItem, functionCall])
        await expect(continueWith('global.openai.gpt-5.6-luna')).resolves.toEqual([
            {
                type: 'function_call',
                call_id: 'call_order',
                name: 'lookup_order',
                arguments: '{"orderId":"A-17"}',
            },
            {
                type: 'function_call_output',
                call_id: 'call_order',
                output: 'shipped',
            },
        ])
    })

    it('continues a conversation whose earlier replies came from another vendor', async () => {
        const harness = new Harness([[terminal([textMessage('Done.')])]])
        const earlier = new AIMessage({
            content: 'Checking.',
            tool_calls: [{
                id: 'toolu_01',
                name: 'lookup_order',
                args: { orderId: 'A-17' },
                type: 'tool_call',
            }],
            additional_kwargs: { anthropic: { content: [{ type: 'thinking' }] } },
        })

        await harness.model.bindTools([lookupOrder]).invoke([
            new HumanMessage('Where is A-17?'),
            earlier,
            new ToolMessage({
                tool_call_id: 'toolu_01',
                content: 'shipped',
            }),
        ])

        expect(harness.transport.requests[0]?.input.slice(1)).toEqual([
            {
                role: 'assistant',
                content: 'Checking.',
            },
            {
                type: 'function_call',
                call_id: 'toolu_01',
                name: 'lookup_order',
                arguments: '{"orderId":"A-17"}',
            },
            {
                type: 'function_call_output',
                call_id: 'toolu_01',
                output: 'shipped',
            },
        ])
    })

    it('refuses a tool result without its call and a call without its result', async () => {
        const harness = new Harness([])
        const earlier = new AIMessage({
            content: '',
            tool_calls: [{
                id: 'call_1',
                name: 'lookup_order',
                args: {},
                type: 'tool_call',
            }],
        })
        const messages: BaseMessage[][] = [
            [
                new HumanMessage('Hi'),
                new ToolMessage({
                    tool_call_id: 'call_1',
                    content: 'x',
                }),
            ],
            [
                new HumanMessage('Hi'),
                earlier,
            ],
        ]

        await expect(harness.model.invoke(messages[0]!)).rejects.toThrow('AGENT_MODEL_TOOL_RESULT_UNPAIRED')
        await expect(harness.model.invoke(messages[1]!)).rejects.toThrow('AGENT_MODEL_TOOL_RESULT_MISSING')
        expect(harness.transport.requests).toEqual([])
    })

    it('records usage of a failed response before failing the call', async () => {
        const harness = new Harness([[terminal([], 'response.failed')]])

        await expect(harness.model.invoke([new HumanMessage('Hi')])).rejects.toThrow('MODEL_PROVIDER_RESPONSE_FAILED')
        expect(harness.observed).toEqual([expect.objectContaining({ providerRequestId: 'resp_1' })])
    })

    it('fails a stream that ends without a terminal response', async () => {
        const harness = new Harness([[textDelta('partial')]])

        await expect(harness.model.invoke([new HumanMessage('Hi')])).rejects.toThrow('MODEL_PROVIDER_RESPONSE_INCOMPLETE')
    })

    it('passes the cancellation signal to the transport', async () => {
        const harness = new Harness([[terminal([textMessage('Hi.')])]])
        const controller = new AbortController()
        const spy = vi.spyOn(harness.transport, 'stream')

        await harness.model.invoke(
            [new HumanMessage('Hi')],
            { signal: controller.signal },
        )
        controller.abort()

        expect(spy).toHaveBeenCalledOnce()
        expect(harness.transport.signals[0]?.aborted).toBe(true)
    })
})
