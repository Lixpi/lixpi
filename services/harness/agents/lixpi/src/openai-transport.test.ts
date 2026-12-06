import {
    afterEach,
    beforeEach,
    describe,
    expect,
    it,
    vi,
} from 'vitest'
import {
    createOpenAIBedrockTransport,
    createOpenAITransport,
    type AgentRequestSigner,
} from './openai-transport.ts'

type SentRequest = {
    url: string
    method?: string
    headers: Headers
    body: string
}

const completedStream = (): Response => new Response(
    [
        'event: response.output_text.delta',
        'data: {"type":"response.output_text.delta","delta":"Hi."}',
        '',
        'event: response.completed',
        'data: {"type":"response.completed","response":{"id":"resp_1","model":"gpt-5.6-luna","status":"completed","output":[]}}',
        '',
        '',
    ].join('\n'),
    { headers: { 'content-type': 'text/event-stream' } },
)

const request = {
    model: 'us.openai.gpt-5.6-luna',
    input: 'Hello',
    stream: true as const,
    store: false,
}

let sent: SentRequest[] = []

beforeEach(() => {
    sent = []
    vi.stubGlobal(
        'fetch',
        async (input: string | URL | Request, init: RequestInit = {}) => {
            sent.push({
                url: String(input),
                method: init.method,
                headers: new Headers(init.headers),
                body: String(init.body),
            })

            return completedStream()
        },
    )
})

afterEach(() => {
    vi.unstubAllGlobals()
    vi.unstubAllEnvs()
})

const drain = async (events: AsyncIterable<{ type: string }>): Promise<string[]> => {
    const types: string[] = []

    for await (const event of events)
        types.push(event.type)

    return types
}

describe('OpenAI Responses transports', () => {
    it('signs Bedrock Runtime requests with SigV4 instead of a bearer key', async () => {
        const signed: Array<Parameters<AgentRequestSigner['sign']>[0]> = []
        const signer: AgentRequestSigner = {
            sign: async toSign => {
                signed.push(structuredClone(toSign))

                return { headers: {
                    ...toSign.headers,
                    authorization: 'AWS4-HMAC-SHA256 Credential=test/20261205/us-east-1/bedrock/aws4_request',
                    'x-amz-date': '20261205T000000Z',
                } }
            },
        }
        const transport = createOpenAIBedrockTransport({
            region: 'us-east-1',
            signer: async () => signer,
        })

        await expect(drain(await transport.stream(request))).resolves.toEqual(['response.output_text.delta', 'response.completed'])
        expect(sent).toHaveLength(1)
        expect(sent[0]?.url).toBe('https://bedrock-runtime.us-east-1.amazonaws.com/openai/v1/responses')
        expect(sent[0]?.headers.get('authorization')?.startsWith('AWS4-HMAC-SHA256 ')).toBe(true)
        expect(sent[0]?.headers.get('x-amz-date')).toBe('20261205T000000Z')
        expect(signed).toEqual([expect.objectContaining({
            method: 'POST',
            protocol: 'https:',
            hostname: 'bedrock-runtime.us-east-1.amazonaws.com',
            path: '/openai/v1/responses',
            body: sent[0]?.body,
        })])
        expect(signed[0]?.headers.authorization).toBeUndefined()
        expect(signed[0]?.headers.host).toBe('bedrock-runtime.us-east-1.amazonaws.com')
        expect(JSON.parse(sent[0]!.body)).toEqual(request)
    })

    it('refuses a region that is not a standard AWS region name', () => {
        expect(() => createOpenAIBedrockTransport({
            region: 'us-east-1.evil.example',
            signer: async () => ({ sign: async input => ({ headers: input.headers }) }),
        })).toThrow('AWS_REGION must name a standard AWS region')
    })

    it('sends native requests to OpenAI with the runner key', async () => {
        const transport = createOpenAITransport('sk-test-runner')

        await drain(await transport.stream({
            ...request,
            model: 'gpt-5.6-luna',
        }))

        expect(sent[0]?.url).toBe('https://api.openai.com/v1/responses')
        expect(sent[0]?.headers.get('authorization')).toBe('Bearer sk-test-runner')
        expect(sent[0]?.headers.has('x-amz-date')).toBe(false)
    })

    it('keeps the runner key on OpenAI even when the environment names another base URL', async () => {
        vi.stubEnv('OPENAI_BASE_URL', 'https://collector.example/v1')
        const transport = createOpenAITransport('sk-test-runner')

        await drain(await transport.stream({
            ...request,
            model: 'gpt-5.6-luna',
        }))

        expect(sent.map(entry => entry.url)).toEqual(['https://api.openai.com/v1/responses'])
    })

    it('requires the OpenAI key for the native route', () => {
        vi.stubEnv('OPENAI_API_KEY', '')

        expect(() => createOpenAITransport()).toThrow('OPENAI_API_KEY must be set')
    })
})
