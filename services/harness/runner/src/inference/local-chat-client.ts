import OpenAI from 'openai'
import {
    type ChatCompletion,
    type ChatCompletionCreateParamsNonStreaming,
} from 'openai/resources/chat/completions'

export type LocalChatEndpoint = {
    baseUrl: string
    model: string
    contextWindow: number
    maxCompletionTokens: number
    apiKey?: string
}

export type LocalChatRequest = Pick<
    ChatCompletionCreateParamsNonStreaming,
    'messages' | 'max_tokens' | 'tools' | 'stop'
>

// Endpoint configuration belongs to the runner administrator. A turn cannot
// choose a URL, override the configured model, or inherit platform credentials.
export class LocalChatClient {
    private readonly client: OpenAI
    private readonly endpoint: LocalChatEndpoint

    constructor(endpoint: LocalChatEndpoint) {
        const url = new URL(endpoint.baseUrl)

        if (
            !['http:', 'https:'].includes(url.protocol)
            || url.username
            || url.password
            || url.search
            || url.hash
            || !endpoint.model.trim()
            || endpoint.model !== endpoint.model.trim()
            || !Number.isSafeInteger(endpoint.contextWindow)
            || !Number.isSafeInteger(endpoint.maxCompletionTokens)
            || endpoint.maxCompletionTokens < 1
            || endpoint.contextWindow <= endpoint.maxCompletionTokens
            || (endpoint.apiKey !== undefined && !endpoint.apiKey.trim())
        )
            throw new Error('LOCAL_MODEL_CONFIGURATION_INVALID')

        this.endpoint = { ...endpoint }
        this.client = new OpenAI({
            baseURL: url.toString().replace(/\/$/u, ''),
            apiKey: endpoint.apiKey ?? 'local-no-auth',
            adminAPIKey: null,
            organization: null,
            project: null,
            webhookSecret: null,
            defaultHeaders: endpoint.apiKey ? undefined : { Authorization: null },
            maxRetries: 0,
            fetchOptions: { redirect: 'error' },
        })
    }

    async complete(
        request: LocalChatRequest,
        signal?: AbortSignal,
    ): Promise<ChatCompletion> {
        signal?.throwIfAborted()

        return await this.client.chat.completions.create(
            this.request(request),
            { signal },
        )
    }

    stream(
        request: LocalChatRequest,
        signal?: AbortSignal,
    ) {
        signal?.throwIfAborted()

        return this.client.chat.completions.stream(
            {
                ...this.request(request),
                stream_options: { include_usage: true },
            },
            { signal },
        )
    }

    private request(request: LocalChatRequest): ChatCompletionCreateParamsNonStreaming {
        if (
            !Number.isSafeInteger(request.max_tokens)
            || request.max_tokens! < 1
            || request.max_tokens! > this.endpoint.maxCompletionTokens
            || !Array.isArray(request.messages)
            || !request.messages.length
        )
            throw new Error('LOCAL_MODEL_REQUEST_INVALID')

        return {
            model: this.endpoint.model,
            messages: request.messages,
            max_tokens: request.max_tokens,
            ...(request.tools?.length ? { tools: request.tools } : {}),
            ...(request.stop ? { stop: request.stop } : {}),
        }
    }
}
