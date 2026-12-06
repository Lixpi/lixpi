import { createHash } from 'node:crypto'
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
    type CallbackManagerForLLMRun,
} from '@langchain/core/callbacks/manager'
import {
    type ChatResult,
} from '@langchain/core/outputs'
import { convertToOpenAITool } from '@langchain/core/utils/function_calling'
import {
    type ChatCompletion,
    type ChatCompletionMessageParam,
    type ChatCompletionContentPart,
} from 'openai/resources/chat/completions'
import {
    type AgentModelCall,
} from '@lixpi/agent-runtime/bedrock-model'
import {
    type AgentModelCallOptions,
} from '@lixpi/agent-runtime/harness'
import { estimateInputTokens } from '@lixpi/agent-runtime/input-tokens'
import {
    LocalChatClient,
    type LocalChatEndpoint,
    type LocalChatRequest,
} from './local-chat-client.ts'

type LocalModelCallOptions = AgentModelCallOptions & {
    localTools?: ReturnType<typeof convertToOpenAITool>[]
}

export type LocalChatModelOptions = {
    modelId: string
    endpoint: LocalChatEndpoint
    maxTokens: number
    supportsImages: boolean
    calls: { execute: <T>(input: AgentModelCall<T>) => Promise<T> }
    onTextDelta?: (text: string) => Promise<void> | void
}

export class LocalChatModel extends BaseChatModel<LocalModelCallOptions> {
    readonly profile: { contextWindow: number }
    readonly maxTokens: number
    private readonly client: LocalChatClient

    constructor(private readonly options: LocalChatModelOptions) {
        super({
            maxRetries: 0,
            cache: false,
        })

        if (
            !options.modelId.startsWith('local:')
            || !Number.isSafeInteger(options.maxTokens)
            || options.maxTokens < 1
            || options.maxTokens > options.endpoint.maxCompletionTokens
        )
            throw new Error('LOCAL_MODEL_CONFIGURATION_INVALID')

        this.client = new LocalChatClient(options.endpoint)
        this.profile = { contextWindow: options.endpoint.contextWindow }
        this.maxTokens = options.maxTokens
    }

    _llmType(): string {
        return 'lixpi-local-chat'
    }

    override get callKeys(): string[] {
        return [...super.callKeys, 'localTools', 'emitText']
    }

    override bindTools(
        tools: BindToolsInput[],
        options: Partial<LocalModelCallOptions> = {},
    ) {
        if (
            options.tool_choice
            && !['auto', 'none'].includes(
                String(options.tool_choice),
            )
        )
            throw new Error('LOCAL_MODEL_FORCED_TOOL_CHOICE_UNSUPPORTED')

        return this.withConfig({
            ...options,
            localTools: options.tool_choice === 'none' ? [] : tools.map(tool => convertToOpenAITool(tool)),
        })
    }

    async _generate(
        messages: BaseMessage[],
        options: this['ParsedCallOptions'],
        runManager?: CallbackManagerForLLMRun,
    ): Promise<ChatResult> {
        options.signal?.throwIfAborted()
        const request: LocalChatRequest = {
            messages: this.messages(messages),
            max_tokens: this.maxTokens,
            ...(options.localTools?.length ? { tools: options.localTools } : {}),
            ...(options.stop?.length ? { stop: options.stop } : {}),
        }
        const estimatedUnits = estimateInputTokens(request).inputTokens + this.maxTokens

        if (estimatedUnits > this.profile.contextWindow)
            throw new Error('MODEL_INPUT_CONTEXT_EXCEEDED')

        const requestKey = createHash('sha256').update(
            JSON.stringify({
                modelId: this.options.modelId,
                request,
                messageIds: messages.map(message => message.id ?? null),
            }),
        ).digest('hex')
        const response = await this.options.calls.execute({
            modelId: this.options.modelId,
            requestKey,
            estimatedUnits,
            invoke: async observe => {
                let result: ChatCompletion

                if (
                    this.options.onTextDelta
                    || runManager
                ) {
                    const stream = this.client.stream(request, options.signal)

                    for await (const chunk of stream) {
                        const text = chunk.choices[0]?.delta.content

                        if (text) {
                            if (options.emitText !== false)
                                await this.options.onTextDelta?.(text)

                            await runManager?.handleLLMNewToken(text)
                        }

                        if (chunk.usage)
                            observe(
                                {
                                    promptTokens: chunk.usage.prompt_tokens,
                                    completionTokens: chunk.usage.completion_tokens,
                                },
                                chunk.id,
                            )
                    }

                    result = await stream.finalChatCompletion()
                } else
                    result = await this.client.complete(request, options.signal)

                observe(
                    result.usage ? {
                            promptTokens: result.usage.prompt_tokens,
                            completionTokens: result.usage.completion_tokens,
                        } : {},
                    result.id,
                )

                return result
            },
        })
        const choice = response.choices[0]

        if (!choice)
            throw new Error('LOCAL_MODEL_RESPONSE_INVALID')

        const tools = choice.message.tool_calls ?? []
        const toolIds = new Set<string>()
        const message = new AIMessage({
            id: response.id,
            content: choice.message.content ?? '',
            tool_calls: tools.map(tool => {
                if (
                    tool.type !== 'function'
                    || !tool.id
                    || !tool.function.name
                    || toolIds.has(tool.id)
                )
                    throw new Error('LOCAL_MODEL_TOOL_CALL_INVALID')

                toolIds.add(tool.id)
                const args: unknown = JSON.parse(tool.function.arguments)

                if (
                    !args
                    || typeof args !== 'object'
                    || Array.isArray(args)
                )
                    throw new Error('LOCAL_MODEL_TOOL_CALL_INVALID')

                return {
                    id: tool.id,
                    name: tool.function.name,
                    args: args as Record<string, unknown>,
                    type: 'tool_call' as const,
                }
            }),
            response_metadata: {
                finish_reason: choice.finish_reason,
                model: this.options.modelId,
            },
            ...(response.usage ? { usage_metadata: {
                input_tokens: response.usage.prompt_tokens,
                output_tokens: response.usage.completion_tokens,
                total_tokens: response.usage.total_tokens,
            } } : {}),
        })

        return { generations: [{
            text: message.text,
            message,
        }] }
    }

    private messages(messages: BaseMessage[]): ChatCompletionMessageParam[] {
        const pending = new Set<string>()
        const converted = messages.map(message => {
            const role = message.getType()

            if (role === 'tool') {
                if (!pending.delete((message as ToolMessage).tool_call_id))
                    throw new Error('AGENT_MODEL_TOOL_RESULT_UNPAIRED')
            } else {
                if (pending.size)
                    throw new Error('AGENT_MODEL_TOOL_RESULT_MISSING')

                if (role === 'ai') for (const tool of (message as AIMessage).tool_calls ?? []) {
                    if (
                        !tool.id
                        || pending.has(tool.id)
                    )
                        throw new Error('LOCAL_MODEL_TOOL_CALL_INVALID')

                    pending.add(tool.id)
                }
            }

            return this.message(message)
        })

        if (pending.size)
            throw new Error('AGENT_MODEL_TOOL_RESULT_MISSING')

        return converted
    }

    private message(message: BaseMessage): ChatCompletionMessageParam {
        const role = message.getType()

        if (role === 'tool')
            return {
                role: 'tool',
                tool_call_id: (message as ToolMessage).tool_call_id,
                content: typeof message.content === 'string' ? message.content : JSON.stringify(message.content),
            }

        if (role === 'ai') {
            const tools = (message as AIMessage).tool_calls ?? []

            return {
                role: 'assistant',
                content: message.text || null,
                ...(tools.length ? { tool_calls: tools.map(
                    tool => ({
                        id: tool.id!,
                        type: 'function' as const,
                        function: {
                            name: tool.name,
                            arguments: JSON.stringify(tool.args),
                        },
                    }),
                ) } : {}),
            }
        }

        if (role === 'system')
            return {
                role: 'system',
                content: message.text,
            }

        if (role !== 'human')
            throw new Error('LOCAL_MODEL_MESSAGE_KIND_UNSUPPORTED')

        if (typeof message.content === 'string')
            return {
                role: 'user',
                content: message.content,
            }

        const content: ChatCompletionContentPart[] = message.content.map(part => {
            if (
                part.type === 'text'
                && typeof part.text === 'string'
            )
                return {
                    type: 'text',
                    text: part.text,
                }

            if (
                part.type === 'image_url'
                && this.options.supportsImages
            ) {
                const image = typeof part.image_url === 'string' ? { url: part.image_url } : part.image_url

                if (
                    image
                    && typeof image.url === 'string'
                    && /^data:image\/(?:png|jpeg|webp|gif);base64,[A-Za-z0-9+/=]+$/u.test(image.url)
                )
                    return {
                        type: 'image_url',
                        image_url: { url: image.url },
                    }
            }

            if (
                part.type === 'image'
                && this.options.supportsImages
            ) {
                const source = part.source as Record<string, unknown> | undefined

                if (
                    source?.type === 'base64'
                    && typeof source.media_type === 'string'
                    && /^image\/(?:png|jpeg|webp|gif)$/u.test(source.media_type)
                    && typeof source.data === 'string'
                    && /^[A-Za-z0-9+/=]+$/u.test(source.data)
                )
                    return {
                        type: 'image_url',
                        image_url: { url: `data:${source.media_type};base64,${source.data}` },
                    }
            }

            throw new Error('MODEL_INPUT_KIND_UNSUPPORTED')
        })

        return {
            role: 'user',
            content,
        }
    }
}
