import {
    HumanMessage,
    SystemMessage,
    ToolMessage,
    type AIMessage,
    type BaseMessage,
} from '@langchain/core/messages'
import { info } from '@lixpi/debug-tools'
import {
    createOpenAIBedrockModelRoute,
    createOpenAIModelRoute,
    type AgentModelRoute,
} from './model-invoker.ts'
import {
    type AgentGraphCall,
    type AgentGraphCallback,
    type AgentGraphModelSpec,
    type AgentModelProfile,
} from './wire.ts'

// Live proof for the built-in agent's OpenAI routes. It sends real, billed
// requests through each route with the runner's own credentials, using the ids
// the application pins before dispatch: a function call, its result sent back
// with any encrypted reasoning, and the final answer that must use the tool's
// data. It also checks the refusals that need no request. It prints timings,
// ids, usage and verdicts, never credentials. Run it in an image that has those
// credentials, for example:
// node --experimental-transform-types src/openai-routes.fixture.ts gpt-5.6-luna gpt-5.6-terra

type OpenAIRoute = 'openai' | 'openai-bedrock'

const carrierCode = `PARCELFOX-${Math.floor(Math.random() * 9000 + 1000)}`

// The native route must keep its key on OpenAI even if the environment names
// another address. A live call that succeeds proves the override was ignored.
process.env.OPENAI_BASE_URL = 'https://127.0.0.1:9/v1'

const tools = [
    {
        type: 'function' as const,
        function: {
            name: 'lookup_order',
            description: 'Return the shipping status of one order.',
            parameters: {
                type: 'object',
                additionalProperties: false,
                required: ['orderId'],
                properties: { orderId: {
                    type: 'string',
                    description: 'Order id such as A-17.',
                } },
            },
        },
    },
    {
        type: 'function' as const,
        function: {
            name: 'schedule_callback',
            description: 'Schedule a phone callback. Only use when the user asks for a callback.',
            parameters: {
                type: 'object',
                properties: {
                    phone: { type: 'string' },
                    email: { type: 'string' },
                },
                oneOf: [
                    { required: ['phone'] },
                    { required: ['email'] },
                ],
            },
        },
    },
]

const control = (
    key: string,
    values: string[],
) => ({
    key,
    options: values.map(
        value => ({
            value,
            label: value,
        }),
    ),
    defaultValue: values[0],
})

// The profile the application sends for each route. Bedrock's has no mode
// control because Bedrock Runtime does not serve Pro mode.
const profile = (
    modelVersion: string,
    route: OpenAIRoute,
): AgentModelProfile => ({
    model: modelVersion,
    modelVersion,
    contextWindow: 200_000,
    maxCompletionSize: 32_000,
    inferenceProviderCalledByThePlatform: route === 'openai' ? 'openai' : 'aws-bedrock',
    inferenceCapabilities: {
        thinkingMode: 'none',
        requiresAutoToolChoiceWithThinking: false,
        supportsTemperature: false,
        supportsSystemPrompt: true,
        requiresClosedJsonSchema: false,
        supportedInputKinds: ['image'],
    },
    reasoningGenerationControls: [
        control('reasoningEffort', ['low']),
        control('reasoningVerbosity', ['low', 'high']),
        ...(route === 'openai' ? [control('reasoningMode', ['standard', 'pro'])] : []),
    ] as unknown as AgentModelProfile['reasoningGenerationControls'],
})

const spec = (
    modelVersion: string,
    route: OpenAIRoute,
    selection: Partial<Pick<AgentGraphModelSpec, 'reasoningMode' | 'reasoningVerbosity'>> = {},
): AgentGraphModelSpec => ({
    route,
    profile: profile(modelVersion, route),
    maxTokens: 2048,
    reasoningEffort: 'low',
    reasoningVerbosity: 'low',
    ...(route === 'openai' && { reasoningMode: 'standard' }),
    ...selection,
})

// The application side of one run, kept in memory. It returns the id it pinned
// before dispatch, admits each request and records what the runner reports.
class ProofAuthority {
    readonly receipts: Array<Record<string, unknown>> = []
    readonly operations: string[] = []
    private calls = 0
    private startedAt = 0
    firstTextMs?: number

    constructor(readonly pinned: string) {}

    begin(): void {
        this.startedAt = performance.now()
        this.firstTextMs = undefined
    }

    readonly call: AgentGraphCall = async <T>(callback: AgentGraphCallback): Promise<T> => {
        this.operations.push(callback.operation)

        switch (callback.operation) {
            case 'model-route':
                return { resolvedModelId: this.pinned } as T
            case 'model-begin':
                this.calls++

                return {
                    status: 'submitted',
                    callId: `proof-${this.calls}`,
                } as T
            case 'model-text':
                this.firstTextMs ??= Math.round(performance.now() - this.startedAt)

                return undefined as T
            case 'model-observe':
                return undefined as T
            case 'model-complete':
            case 'model-fail':
                this.receipts.push({
                    operation: callback.operation,
                    usage: callback.usage,
                })

                return (callback.operation === 'model-fail' ? { code: 'AGENT_MODEL_CALL_FAILED' } : undefined) as T
            default:
                throw new Error(`Unexpected callback ${callback.operation}`)
        }
    }
}

const conversation: BaseMessage[] = [
    new SystemMessage('You are a support assistant. Use tools for order facts and never guess them.'),
    new HumanMessage({
        id: 'proof-question',
        content: 'What is the shipping status of order A-17, and which carrier code is it on?',
    }),
]

const nativeOutput = (message: AIMessage) =>
    message.additional_kwargs.openaiResponses as
        | {
            model?: string
            output?: Array<{ type: string }>
        }
        | undefined

const prove = async (
    route: OpenAIRoute,
    open: AgentModelRoute['open'],
    modelVersion: string,
    pinned: string,
): Promise<boolean> => {
    const authority = new ProofAuthority(pinned)
    const selected = spec(modelVersion, route)
    const invoke = open({
        model: selected,
        call: authority.call,
        signal: AbortSignal.timeout(90_000),
    })

    authority.begin()
    const callStartedAt = performance.now()
    const first = (await invoke({
        operation: 'invoke-model',
        messages: conversation,
        tools,
    })) as AIMessage
    const callMs = Math.round(performance.now() - callStartedAt)
    const toolCall = first.tool_calls?.[0]
    const calledCorrectly = first.tool_calls?.length === 1
        && toolCall?.name === 'lookup_order'
        && toolCall.args.orderId === 'A-17'
    const native = nativeOutput(first)
    const replayedReasoning = (native?.output ?? []).filter(item => item.type === 'reasoning').length

    if (!calledCorrectly) {
        info(
            '[OpenAIRouteProof] result',
            {
                route,
                modelVersion,
                pinned,
                passed: false,
                stage: 'tool-call',
                toolCalls: first.tool_calls?.map(
                    call => ({
                        name: call.name,
                        args: call.args,
                    }),
                ),
            },
        )

        return false
    }

    authority.begin()
    const answerStartedAt = performance.now()
    const answer = (await invoke({
        operation: 'invoke-model',
        messages: [
            ...conversation,
            first,
            new ToolMessage({
                tool_call_id: toolCall.id!,
                content: JSON.stringify({
                    orderId: 'A-17',
                    status: 'shipped',
                    carrierCode,
                }),
            }),
        ],
        tools,
    })) as AIMessage
    const answerMs = Math.round(performance.now() - answerStartedAt)
    const storedExactId = native?.model === pinned && nativeOutput(answer)?.model === pinned
    const neverDiscovered = !authority.operations.includes('model-route-resolved')
    const passed = !answer.tool_calls?.length
        && answer.text.includes(carrierCode)
        && /shipped/iu.test(answer.text)
        && storedExactId
        && neverDiscovered

    info(
        '[OpenAIRouteProof] result',
        {
            route,
            modelVersion,
            pinned,
            selection: {
                reasoningEffort: selected.reasoningEffort,
                reasoningMode: selected.reasoningMode,
                reasoningVerbosity: selected.reasoningVerbosity,
            },
            responseModel: answer.response_metadata.model,
            passed,
            storedExactId,
            neverDiscovered,
            toolCall: {
                name: toolCall.name,
                args: toolCall.args,
                callMs,
            },
            reasoningItemsReturnedWithToolResult: replayedReasoning,
            answer: {
                firstTextMs: authority.firstTextMs,
                completeMs: answerMs,
                text: answer.text.slice(0, 300),
            },
            receipts: authority.receipts,
        },
    )

    return passed
}

// Refusals that must happen before any request leaves the runner.
const refuses = async (
    name: string,
    open: AgentModelRoute['open'],
    model: AgentGraphModelSpec,
    pinned: string,
    code: string,
): Promise<boolean> => {
    const authority = new ProofAuthority(pinned)
    let message = 'no error'

    try {
        await open({
            model,
            call: authority.call,
            signal: AbortSignal.timeout(10_000),
        })({
            operation: 'invoke-model',
            messages: conversation,
            tools,
        })
    } catch (error) {
        message = error instanceof Error ? error.message : 'Unknown error'
    }

    const passed = message === code && !authority.operations.includes('model-begin')
    info(
        '[OpenAIRouteProof] refusal',
        {
            name,
            passed,
            error: message,
        },
    )

    return passed
}

const models = process.argv.slice(2)
const routes: Record<OpenAIRoute, AgentModelRoute> = {
    openai: createOpenAIModelRoute(),
    'openai-bedrock': createOpenAIBedrockModelRoute(),
}
let failed = false

for (const modelVersion of models.length ? models : ['gpt-5.6-luna']) {
    const pins: Record<OpenAIRoute, string> = {
        openai: modelVersion,
        'openai-bedrock': `us.openai.${modelVersion}`,
    }

    for (const route of ['openai', 'openai-bedrock'] as const) {
        try {
            failed = !await prove(
                route,
                routes[route].open,
                modelVersion,
                pins[route],
            ) || failed
        } catch (error) {
            failed = true
            info(
                '[OpenAIRouteProof] result',
                {
                    route,
                    modelVersion,
                    passed: false,
                    error: error instanceof Error ? `${error.name}: ${error.message}`.slice(0, 400) : 'Unknown error',
                    status: (error as { status?: number }).status,
                },
            )
        }
    }

    const bedrockWithMode = spec(
        modelVersion,
        'openai-bedrock',
        { reasoningMode: 'pro' },
    )
    bedrockWithMode.profile = {
        ...bedrockWithMode.profile,
        reasoningGenerationControls: profile(modelVersion, 'openai').reasoningGenerationControls,
    }
    const checks = await Promise.all([
        refuses(
            'bedrock-pro-mode',
            routes['openai-bedrock'].open,
            bedrockWithMode,
            pins['openai-bedrock'],
            'AGENT_MODEL_REASONING_MODE_UNSUPPORTED',
        ),
        refuses(
            'native-route-with-bedrock-pin',
            routes.openai.open,
            spec(modelVersion, 'openai'),
            pins['openai-bedrock'],
            'AGENT_MODEL_ROUTE_INVALID',
        ),
        refuses(
            'bedrock-route-with-native-pin',
            routes['openai-bedrock'].open,
            spec(modelVersion, 'openai-bedrock'),
            pins.openai,
            'AGENT_MODEL_ROUTE_INVALID',
        ),
    ])

    failed = checks.includes(false) || failed
}

process.exitCode = failed ? 1 : 0
