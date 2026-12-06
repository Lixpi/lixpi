import * as process from 'process'
import OpenAI from 'openai'
import {
    type ResponseCreateParamsStreaming,
    type ResponseStreamEvent,
} from 'openai/resources/responses/responses'
import { BedrockRuntimeClient } from '@aws-sdk/client-bedrock-runtime'
import { bedrockInference } from './bedrock-inference.ts'

// One streamed Responses API request. Both OpenAI routes speak the same API,
// so the model adapter is identical and only the endpoint and its signing differ.
export type AgentOpenAITransport = {
    stream: (
        request: ResponseCreateParamsStreaming,
        signal?: AbortSignal,
    ) => Promise<AsyncIterable<ResponseStreamEvent>>
}

type SignableRequest = {
    method: string
    protocol: string
    hostname: string
    path: string
    headers: Record<string, string>
    body?: string
}

export type AgentRequestSigner = {
    sign: (request: SignableRequest) => Promise<{ headers: Record<string, string> }>
}

// The only address that receives the runner's OpenAI key. The client would
// otherwise read `OPENAI_BASE_URL` from the environment.
const openAIBaseURL = 'https://api.openai.com/v1'

// A request leaves this process with exactly one credential. The native route
// sends the runner's OpenAI key and never an AWS signature.
export const createOpenAITransport = (apiKey = process.env.OPENAI_API_KEY?.trim()): AgentOpenAITransport => {
    if (!apiKey)
        throw new Error('OPENAI_API_KEY must be set to use the OpenAI route')

    const client = new OpenAI({
        apiKey,
        organization: null,
        project: null,
        baseURL: openAIBaseURL,
        maxRetries: 0,
    })

    return { stream: async (request, signal) => await client.responses.create(request, { signal }) }
}

// The OpenAI client authenticates with a bearer header. Bedrock Runtime takes
// SigV4 instead, so this placeholder bearer is replaced by the signature on
// every request before it is sent.
const unsignedBearer = 'aws-sigv4'

class BedrockRuntimeResponsesClient extends OpenAI {
    constructor(
        baseURL: string,
        private readonly signer: () => Promise<AgentRequestSigner>,
    ) {
        super({
            apiKey: unsignedBearer,
            organization: null,
            project: null,
            baseURL,
            maxRetries: 0,
        })
    }

    protected override async prepareRequest(
        request: RequestInit,
        context: { url: string },
    ): Promise<void> {
        const url = new URL(context.url)

        if (url.origin !== new URL(this.baseURL).origin)
            throw new Error('AGENT_MODEL_ENDPOINT_INVALID')

        if (
            request.body !== undefined
            && request.body !== null
            && typeof request.body !== 'string'
        )
            throw new Error('AGENT_MODEL_REQUEST_BODY_UNSIGNABLE')

        const headers = new Headers(request.headers)
        headers.delete('authorization')
        headers.set('host', url.host)
        const signed = await (await this.signer()).sign({
            method: (request.method ?? 'GET').toUpperCase(),
            protocol: url.protocol,
            hostname: url.hostname,
            path: url.pathname,
            headers: Object.fromEntries(
                headers.entries(),
            ),
            ...(typeof request.body === 'string' && { body: request.body }),
        })
        request.headers = new Headers(signed.headers)
        request.redirect = 'manual'
    }
}

// Bedrock Runtime serves the OpenAI Responses API under `/openai/v1`. The AWS
// SDK's own signer signs each request with the runner's AWS identity.
export const createOpenAIBedrockTransport = (options: {
    region?: string
    signer?: () => Promise<AgentRequestSigner>
} = {}): AgentOpenAITransport => {
    const region = options.region ?? bedrockInference.region

    if (!/^[a-z]{2,8}(?:-[a-z0-9]+)+-\d+$/u.test(region))
        throw new Error('AWS_REGION must name a standard AWS region to use the OpenAI Bedrock route')

    // The client's config memoizes and refreshes the credentials each signer uses.
    const runtime = options.signer ? undefined : new BedrockRuntimeClient({
        region,
        ...bedrockInference.credentials(),
    })
    const client = new BedrockRuntimeResponsesClient(
        `https://bedrock-runtime.${region}.amazonaws.com/openai/v1`,
        options.signer ?? (async () => await runtime!.config.signer() as AgentRequestSigner),
    )

    return { stream: async (request, signal) => await client.responses.create(request, { signal }) }
}
