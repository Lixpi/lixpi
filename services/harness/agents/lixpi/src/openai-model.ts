import {
    type CallbackManagerForLLMRun,
} from '@langchain/core/callbacks/manager'
import {
    BaseChatModel,
    type BindToolsInput,
} from '@langchain/core/language_models/chat_models'
import {
    AIMessage,
    type BaseMessage,
    type ToolMessage,
} from '@langchain/core/messages'
import {
    type ChatResult,
} from '@langchain/core/outputs'
import { convertToOpenAITool } from '@langchain/core/utils/function_calling'
import {
    type FunctionTool,
    type ResponseCreateParamsStreaming,
    type ResponseInputContent,
    type ResponseInputItem,
    type ResponseOutputItem,
    type ResponseUsage,
} from 'openai/resources/responses/responses'
import {
    type AgentModelCall,
} from './bedrock-model.ts'
import {
    type AgentModelCallOptions,
} from './harness.ts'
import { estimateInputTokens } from './input-tokens.ts'
import {
    modelRequestKey,
    objectRootSchema,
} from './model-request.ts'
import {
    type AgentOpenAITransport,
} from './openai-transport.ts'
import {
    type AgentModelProfile,
    type AgentModelUsage,
} from './wire.ts'

// The provider endpoints that serve the OpenAI Responses API to the agent.
export type AgentOpenAIEndpoint = 'openai' | 'aws-bedrock'

export type AgentOpenAICallOptions = AgentModelCallOptions & { responseTools?: FunctionTool[] }

// The part of a response the application keeps on its model receipt. A
// recovered run rebuilds its message from this, never from the provider again.
export type AgentOpenAIResponse = {
    id: string
    model: string
    status: string
    incompleteReason?: string
    output: ResponseOutputItem[]
    usage?: ResponseUsage
}

// The provider items a reply was made of, with the exact endpoint and model id
// the request named. A later request to that same endpoint and id sends them
// back unchanged, which keeps encrypted reasoning attached to the tool calls it
// led to.
type AgentOpenAINativeOutput = {
    endpoint: AgentOpenAIEndpoint
    model: string
    output: ResponseOutputItem[]
}

// The reasoning selections a run made from its profile's controls.
export type AgentOpenAIReasoning = {
    reasoningEffort?: string
    reasoningMode?: string
    reasoningVerbosity?: string
}

export type AgentOpenAIModelOptions = AgentOpenAIReasoning & {
    endpoint: AgentOpenAIEndpoint
    profile: AgentModelProfile
    calls: { execute: <T>(input: AgentModelCall<T>) => Promise<T> }
    maxTokens: number
    transport: AgentOpenAITransport
    resolveModelId: (modelVersion: string) => Promise<string>
    onTextDelta?: (text: string) => Promise<void> | void
}

type RequestReasoning = NonNullable<ResponseCreateParamsStreaming['reasoning']>
type RequestVerbosity = NonNullable<NonNullable<ResponseCreateParamsStreaming['text']>['verbosity']>

// The catalog prices each endpoint at its standard tier, so every request asks
// for that tier instead of leaving the choice to the project's default.
const standardServiceTier = 'default'

const imageDataUrl = /^data:(image\/(?:png|jpeg|gif|webp));base64,([a-zA-Z0-9+/=]+)$/u

export class AgentOpenAIModel extends BaseChatModel<AgentOpenAICallOptions> {
    readonly modelName: string
    readonly profile: AgentModelProfile
    readonly maxTokens: number

    constructor(private readonly options: AgentOpenAIModelOptions) {
        super({
            maxRetries: 0,
            cache: false,
        })
        this.profile = structuredClone(options.profile)
        this.modelName = options.profile.modelVersion
        this.maxTokens = options.maxTokens

        if (this.profile.inferenceProviderCalledByThePlatform !== options.endpoint)
            throw new Error('AGENT_MODEL_ROUTE_ENDPOINT_MISMATCH')

        if (
            !Number.isSafeInteger(options.maxTokens)
            || options.maxTokens < 1
            || options.maxTokens > this.profile.maxCompletionSize
        )
            throw new Error('AGENT_MODEL_COMPLETION_LIMIT_INVALID')

        if (
            !Number.isSafeInteger(this.profile.contextWindow)
            || this.profile.contextWindow <= options.maxTokens
        )
            throw new Error('AGENT_MODEL_CONTEXT_LIMIT_INVALID')

        if (!this.profile.inferenceCapabilities)
            throw new Error('AGENT_MODEL_CAPABILITIES_REQUIRED')

        // Responses models reason through `reasoning.effort`. A thinking mode
        // belongs to another vendor's API and cannot be honoured here.
        if (this.profile.inferenceCapabilities.thinkingMode !== 'none')
            throw new Error('AGENT_MODEL_THINKING_MODE_UNSUPPORTED')

        if (!this.offers('reasoningEffort', options.reasoningEffort))
            throw new Error('AGENT_MODEL_REASONING_EFFORT_UNSUPPORTED')

        // Bedrock Runtime does not serve Pro mode, so a mode selection there
        // is refused even if a profile lists it.
        if (
            options.reasoningMode !== undefined
            && (options.endpoint !== 'openai' || !this.offers('reasoningMode', options.reasoningMode))
        )
            throw new Error('AGENT_MODEL_REASONING_MODE_UNSUPPORTED')

        if (!this.offers('reasoningVerbosity', options.reasoningVerbosity))
            throw new Error('AGENT_MODEL_REASONING_VERBOSITY_UNSUPPORTED')
    }

    private offers(
        key: string,
        value: string | undefined,
    ): boolean {
        return value === undefined || this.profile.reasoningGenerationControls?.find(control => control.key === key)?.options.some(
            option => option.value === value,
        ) === true
    }

    private reasoning(): RequestReasoning | undefined {
        const reasoning: RequestReasoning = {
            ...(this.options.reasoningEffort !== undefined && { effort: this.options.reasoningEffort as RequestReasoning['effort'] }),
            ...(this.options.reasoningMode !== undefined && { mode: this.options.reasoningMode }),
        }

        return Object.keys(reasoning).length ? reasoning : undefined
    }

    _llmType(): string {
        return 'lixpi-openai-responses'
    }

    override get callKeys(): string[] {
        return [...super.callKeys, 'responseTools', 'emitText']
    }

    override bindTools(
        tools: BindToolsInput[],
        kwargs: Partial<AgentOpenAICallOptions> = {},
    ) {
        const responseTools = tools.map(tool => {
            const formatted = convertToOpenAITool(tool)
            const parameters = objectRootSchema(
                structuredClone(formatted.function.parameters ?? {
                    type: 'object',
                    properties: {},
                }),
            )

            // Responses function tools use non-strict schemas. Strict structured
            // output is a separate request mode that still needs closed objects.
            return {
                type: 'function' as const,
                name: formatted.function.name,
                ...(formatted.function.description ? { description: formatted.function.description } : {}),
                parameters,
                strict: false,
            }
        })

        return this.withConfig({
            ...kwargs,
            responseTools,
        })
    }

    async _generate(
        messages: BaseMessage[],
        options: this['ParsedCallOptions'],
        runManager?: CallbackManagerForLLMRun,
    ): Promise<ChatResult> {
        options.signal?.throwIfAborted()

        if (options.stop?.length)
            throw new Error('AGENT_MODEL_STOP_SEQUENCES_UNSUPPORTED')

        // Replay depends on the exact id this request will name, so resolve it
        // before converting the history.
        const model = await this.options.resolveModelId(this.modelName)
        const converted = convertOpenAIMessages(
            messages,
            this.profile,
            this.options.endpoint,
            model,
        )
        const tools = options.responseTools ?? []
        const reasoning = this.reasoning()
        const request: ResponseCreateParamsStreaming = {
            model,
            input: converted.input,
            ...(converted.instructions ? { instructions: converted.instructions } : {}),
            max_output_tokens: this.maxTokens,
            store: false,
            stream: true,
            service_tier: standardServiceTier,
            include: ['reasoning.encrypted_content'],
            ...(tools.length ? { tools } : {}),
            ...(tools.length
                && options.tool_choice !== undefined
                ? { tool_choice: this.toolChoice(options.tool_choice) }
                : {}),
            ...(reasoning && { reasoning }),
            ...(this.options.reasoningVerbosity !== undefined && { text: { verbosity: this.options.reasoningVerbosity as RequestVerbosity } }),
        }
        const estimatedUnits = estimateInputTokens(request).inputTokens + this.maxTokens

        if (estimatedUnits > this.profile.contextWindow)
            throw new Error('MODEL_INPUT_CONTEXT_EXCEEDED')

        const response = await this.options.calls.execute<AgentOpenAIResponse>({
            requestKey: modelRequestKey(request, messages),
            modelId: this.profile.modelVersion,
            estimatedUnits,
            invoke: async observe => {
                options.signal?.throwIfAborted()
                const stream = await this.options.transport.stream(request, options.signal)
                let completed: AgentOpenAIResponse | undefined

                for await (const event of stream) {
                    options.signal?.throwIfAborted()

                    if (
                        event.type === 'response.output_text.delta'
                        && event.delta
                    ) {
                        if (options.emitText !== false)
                            await this.options.onTextDelta?.(event.delta)

                        await runManager?.handleLLMNewToken(event.delta)

                        continue
                    }

                    if (
                        event.type === 'response.completed'
                        || event.type === 'response.incomplete'
                        || event.type === 'response.failed'
                    ) {
                        completed = {
                            id: event.response.id,
                            model: event.response.model,
                            status: event.response.status ?? event.type.slice('response.'.length),
                            ...(event.response.incomplete_details?.reason ? { incompleteReason: event.response.incomplete_details.reason } : {}),
                            output: event.response.output,
                            ...(event.response.usage ? { usage: event.response.usage } : {}),
                        }
                        observe(completed.usage ? measuredUsage(completed.usage) : {}, completed.id)

                        // A failed response still reports what it consumed.
                        if (event.type === 'response.failed')
                            throw new Error('MODEL_PROVIDER_RESPONSE_FAILED', { cause: event.response.error })
                    }
                }

                if (!completed)
                    throw new Error('MODEL_PROVIDER_RESPONSE_INCOMPLETE')

                return completed
            },
        })
        const message = toAgentMessage(
            response,
            this.options.endpoint,
            model,
        )

        return {
            generations: [{
                text: message.text,
                message,
            }],
            llmOutput: {
                tokenUsage: response.usage ? measuredUsage(response.usage) : {},
                status: response.status,
            },
        }
    }

    // LangChain names a forced call `any` or by tool name; the Responses API
    // calls it `required` or a function choice.
    private toolChoice(choice: unknown): NonNullable<ResponseCreateParamsStreaming['tool_choice']> {
        const requested = choice as
            | {
                name?: unknown
                function?: { name?: unknown }
            }
            | string
            | null
        const named = typeof requested === 'string' ? requested : (requested?.name ?? requested?.function?.name)

        if (
            typeof named !== 'string'
            || !named
        )
            throw new Error('AGENT_MODEL_TOOL_CHOICE_INVALID')

        const resolved = named === 'any' ? 'required' : named

        if (
            this.profile.inferenceCapabilities.requiresAutoToolChoiceWithThinking
            && resolved !== 'auto'
            && resolved !== 'none'
        )
            throw new Error('AGENT_MODEL_FORCED_TOOL_CHOICE_UNSUPPORTED')

        if (
            resolved === 'auto'
            || resolved === 'none'
            || resolved === 'required'
        )
            return resolved

        return {
            type: 'function',
            name: resolved,
        }
    }
}

export const convertOpenAIMessages = (
    messages: BaseMessage[],
    profile: AgentModelProfile,
    endpoint: AgentOpenAIEndpoint,
    model: string,
): {
    instructions: string
    input: ResponseInputItem[]
} => {
    const instructions: string[] = []
    const input: ResponseInputItem[] = []
    const pendingTools = new Set<string>()
    const openTool = (callId: string | undefined): void => {
        if (
            !callId
            || pendingTools.has(callId)
        )
            throw new Error('AGENT_MODEL_TOOL_CALL_ID_INVALID')

        pendingTools.add(callId)
    }

    for (const message of messages) {
        const type = message.getType()

        if (type === 'system') {
            if (!profile.inferenceCapabilities.supportsSystemPrompt)
                throw new Error('AGENT_MODEL_SYSTEM_PROMPT_UNSUPPORTED')

            if (typeof message.content !== 'string')
                throw new Error('AGENT_MODEL_SYSTEM_CONTENT_INVALID')

            instructions.push(message.content)

            continue
        }

        if (type === 'tool') {
            const result = message as ToolMessage

            if (!pendingTools.delete(result.tool_call_id))
                throw new Error('AGENT_MODEL_TOOL_RESULT_UNPAIRED')

            input.push({
                type: 'function_call_output',
                call_id: result.tool_call_id,
                output: typeof message.content === 'string' ? message.content : JSON.stringify(message.content),
            })

            continue
        }

        if (pendingTools.size)
            throw new Error('AGENT_MODEL_TOOL_RESULT_MISSING')

        if (type === 'ai') {
            const reply = message as AIMessage
            const native = reply.additional_kwargs.openaiResponses as AgentOpenAINativeOutput | undefined

            // Encrypted reasoning only decrypts on the endpoint and exact model
            // id that produced it. Any other reply is rebuilt from its text and calls.
            if (
                native?.endpoint === endpoint
                && native.model === model
            ) {
                for (const item of native.output) {
                    if (item.type === 'function_call')
                        openTool(item.call_id)

                    input.push(structuredClone(item) as ResponseInputItem)
                }

                continue
            }

            if (reply.text)
                input.push({
                    role: 'assistant',
                    content: reply.text,
                })

            for (const call of reply.tool_calls ?? []) {
                openTool(call.id)
                input.push({
                    type: 'function_call',
                    call_id: call.id!,
                    name: call.name,
                    arguments: JSON.stringify(call.args),
                })
            }

            continue
        }

        if (type !== 'human')
            throw new Error('AGENT_MODEL_MESSAGE_ROLE_UNSUPPORTED')

        input.push({
            role: 'user',
            content: userContent(message.content, profile),
        })
    }

    if (pendingTools.size)
        throw new Error('AGENT_MODEL_TOOL_RESULT_MISSING')

    return {
        instructions: instructions.join('\n\n'),
        input,
    }
}

const userContent = (
    content: BaseMessage['content'],
    profile: AgentModelProfile,
): ResponseInputContent[] => {
    if (typeof content === 'string')
        return [{
            type: 'input_text',
            text: content,
        }]

    return content.map(block => {
        if (
            block.type === 'text'
            && typeof block.text === 'string'
        )
            return {
                type: 'input_text',
                text: block.text,
            }

        const source = block.source as Record<string, unknown> | undefined
        const url = block.type === 'image_url'
            ? typeof block.image_url === 'string'
                ? block.image_url
                : (block.image_url as { url?: unknown } | undefined)?.url
            : block.type === 'image'
                && source?.type === 'base64'
                && typeof source.media_type === 'string'
                && typeof source.data === 'string'
                ? `data:${source.media_type};base64,${source.data}`
                : undefined

        if (url !== undefined) {
            if (
                typeof url !== 'string'
                || !imageDataUrl.test(url)
            )
                throw new Error('AGENT_MODEL_IMAGE_MUST_BE_RESOLVED')

            if (!profile.inferenceCapabilities.supportedInputKinds.includes('image'))
                throw new Error('AGENT_MODEL_IMAGE_UNSUPPORTED')

            return {
                type: 'input_image',
                image_url: url,
                detail: 'auto',
            }
        }

        if (
            block.type === 'document'
            && source?.type === 'text'
            && typeof source.data === 'string'
            && source.media_type === 'text/plain'
        ) {
            if (!profile.inferenceCapabilities.supportedInputKinds.includes('document-text'))
                throw new Error('AGENT_MODEL_DOCUMENT_UNSUPPORTED')

            return {
                type: 'input_text',
                text: source.data,
            }
        }

        throw new Error(`AGENT_MODEL_CONTENT_BLOCK_UNSUPPORTED:${block.type}`)
    })
}

// OpenAI counts cached and reasoning tokens inside the input and output totals.
const measuredUsage = (usage: ResponseUsage): AgentModelUsage => ({
    promptTokens: usage.input_tokens,
    completionTokens: usage.output_tokens,
    ...(usage.input_tokens_details?.cached_tokens ? { cachedTokens: usage.input_tokens_details.cached_tokens } : {}),
})

const toAgentMessage = (
    response: AgentOpenAIResponse,
    endpoint: AgentOpenAIEndpoint,
    model: string,
): AIMessage => {
    const text: string[] = []
    const toolCalls: NonNullable<AIMessage['tool_calls']> = []

    for (const item of response.output) {
        if (item.type === 'message') {
            for (const part of item.content)
                text.push(part.type === 'output_text' ? part.text : part.refusal)

            continue
        }

        if (item.type === 'function_call') {
            const args: unknown = item.arguments.trim() ? JSON.parse(item.arguments) : {}

            if (
                !args
                || typeof args !== 'object'
                || Array.isArray(args)
                || !item.call_id
            )
                throw new Error('AGENT_MODEL_TOOL_CALL_INVALID')

            toolCalls.push({
                id: item.call_id,
                name: item.name,
                args: args as Record<string, unknown>,
                type: 'tool_call',
            })

            continue
        }

        if (item.type !== 'reasoning')
            throw new Error(`AGENT_MODEL_OUTPUT_UNSUPPORTED:${item.type}`)
    }

    const native: AgentOpenAINativeOutput = {
        endpoint,
        model,
        output: response.output,
    }

    return new AIMessage({
        id: response.id,
        content: text.join(''),
        tool_calls: toolCalls,
        additional_kwargs: { openaiResponses: native },
        response_metadata: {
            model: response.model,
            status: response.status,
            ...(response.incompleteReason ? { incomplete_reason: response.incompleteReason } : {}),
        },
        ...(response.usage ? { usage_metadata: {
            input_tokens: response.usage.input_tokens,
            output_tokens: response.usage.output_tokens,
            total_tokens: response.usage.total_tokens,
            input_token_details: { cache_read: response.usage.input_tokens_details?.cached_tokens ?? 0 },
            output_token_details: { reasoning: response.usage.output_tokens_details?.reasoning_tokens ?? 0 },
        } } : {}),
    })
}
