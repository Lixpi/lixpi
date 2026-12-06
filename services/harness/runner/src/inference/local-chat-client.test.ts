import { createServer } from 'node:http'
import { once } from 'node:events'
import {
    afterEach,
    describe,
    expect,
    it,
    vi,
} from 'vitest'
import { LocalChatClient } from './local-chat-client.ts'

const endpoint = {
    baseUrl: 'http://local-model:11434/v1',
    model: 'configured-local-model',
    contextWindow: 8192,
    maxCompletionTokens: 1024,
}

const request = {
    messages: [{
        role: 'user' as const,
        content: 'Read the authorized document.',
    }],
    max_tokens: 128,
}

const completion = {
    id: 'local-response',
    object: 'chat.completion',
    created: 1,
    model: endpoint.model,
    choices: [{
        index: 0,
        finish_reason: 'stop',
        message: {
            role: 'assistant',
            content: 'Done.',
        },
    }],
    usage: {
        prompt_tokens: 10,
        completion_tokens: 2,
        total_tokens: 12,
    },
}

afterEach(() => {
    vi.unstubAllGlobals()
    vi.unstubAllEnvs()
})

describe('LocalChatClient', () => {
    it('uses only the configured endpoint and model without inheriting hosted credentials', async () => {
        vi.stubEnv('OPENAI_API_KEY', 'hosted-key-must-not-leak')
        vi.stubEnv('OPENAI_ORG_ID', 'hosted-organization')
        vi.stubEnv('OPENAI_PROJECT_ID', 'hosted-project')
        vi.stubEnv('OPENAI_BASE_URL', 'https://hosted.invalid/v1')
        const fetch = vi.fn(async () => Response.json(completion))
        vi.stubGlobal('fetch', fetch)
        const client = new LocalChatClient(endpoint)
        const result = await client.complete({
            ...request,
            ...{
                model: 'untrusted-model',
                baseURL: 'https://other.invalid',
            },
        })

        expect(result.choices[0].message.content).toBe('Done.')
        expect(fetch).toHaveBeenCalledOnce()
        const [url, options] = fetch.mock.calls[0] as unknown as [string, RequestInit]
        expect(String(url)).toBe('http://local-model:11434/v1/chat/completions')
        expect(JSON.parse(options.body as string).model).toBe(endpoint.model)
        const headers = new Headers(options.headers)
        expect(headers.has('authorization')).toBe(false)
        expect(headers.has('openai-organization')).toBe(false)
        expect(headers.has('openai-project')).toBe(false)
        expect(options.redirect).toBe('error')
    })

    it('uses an explicitly configured local credential', async () => {
        const fetch = vi.fn(async () => Response.json(completion))
        vi.stubGlobal('fetch', fetch)
        const client = new LocalChatClient({
            ...endpoint,
            apiKey: 'local-server-key',
        })
        await client.complete(request)
        const [, options] = fetch.mock.calls[0] as unknown as [string, RequestInit]
        expect(new Headers(options.headers).get('authorization')).toBe('Bearer local-server-key')
    })

    it('returns streamed tool calls and measured usage without losing fragments', async () => {
        const events = [
            { choices: [{
                index: 0,
                delta: {
                    role: 'assistant',
                    content: 'Reading. ',
                },
                finish_reason: null,
            }] },
            { choices: [{
                index: 0,
                delta: { tool_calls: [{
                    index: 0,
                    id: 'read-1',
                    type: 'function',
                    function: {
                        name: 'read_source',
                        arguments: '{"asset',
                    },
                }] },
                finish_reason: null,
            }] },
            { choices: [{
                index: 0,
                delta: { tool_calls: [{
                    index: 0,
                    function: { arguments: 'Id":"allowed"}' },
                }] },
                finish_reason: 'tool_calls',
            }] },
            {
                choices: [],
                usage: {
                    prompt_tokens: 10,
                    completion_tokens: 4,
                    total_tokens: 14,
                },
            },
        ]
        const body = `${events.map(event => `data: ${JSON.stringify({
            id: 'stream-1',
            object: 'chat.completion.chunk',
            created: 1,
            model: endpoint.model,
            ...event,
        })}\n\n`).join('')  }data: [DONE]\n\n`
        const fetch = vi.fn(async () => new Response(body, { headers: { 'content-type': 'text/event-stream' } }))
        vi.stubGlobal('fetch', fetch)
        const client = new LocalChatClient(endpoint)
        const stream = client.stream({
            ...request,
            tools: [{
                type: 'function',
                function: {
                    name: 'read_source',
                    parameters: { type: 'object' },
                },
            }],
        })
        const chunks = []

        for await (const chunk of stream)
            chunks.push(chunk)

        const result = await stream.finalChatCompletion()
        expect(chunks).toHaveLength(4)
        expect(result.choices[0].message.tool_calls).toEqual([{
            id: 'read-1',
            type: 'function',
            function: {
                name: 'read_source',
                arguments: '{"assetId":"allowed"}',
            },
        }])
        expect(result.usage?.total_tokens).toBe(14)
    })

    it('does not retry or switch endpoints after a local server failure', async () => {
        const fetch = vi.fn(async () => Response.json({ error: { message: 'Unavailable' } }, { status: 503 }))
        vi.stubGlobal('fetch', fetch)
        const client = new LocalChatClient(endpoint)
        await expect(client.complete(request)).rejects.toMatchObject({ status: 503 })
        expect(fetch).toHaveBeenCalledOnce()
    })

    it('does not submit an aborted request', async () => {
        const fetch = vi.fn()
        vi.stubGlobal('fetch', fetch)
        const client = new LocalChatClient(endpoint)
        const abort = new AbortController()
        abort.abort()
        await expect(client.complete(request, abort.signal)).rejects.toMatchObject({ name: 'AbortError' })
        expect(fetch).not.toHaveBeenCalled()
    })

    it('cancels an in-flight local request without retrying', async () => {
        let started: () => void = () => undefined
        const ready = new Promise<void>(resolve => void (started = resolve))
        const fetch = vi.fn(async (_url: unknown, options: RequestInit) => await new Promise<Response>((_resolve, reject) => {
            options.signal!.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), { once: true })
            started()
        }))
        vi.stubGlobal('fetch', fetch)
        const client = new LocalChatClient(endpoint)
        const abort = new AbortController()
        const pending = client.complete(request, abort.signal)
        const rejection = expect(pending).rejects.toThrow(/abort/iu)
        await ready
        abort.abort()
        await rejection
        expect(fetch).toHaveBeenCalledOnce()
    })

    it('completes a tool round trip with a local HTTP server', async () => {
        const received: Array<Record<string, any>> = []
        const server = createServer(async (incoming, outgoing) => {
            const parts: Buffer[] = []

            for await (const part of incoming)
                parts.push(Buffer.from(part))

            received.push(JSON.parse(Buffer.concat(parts).toString('utf8')))
            const first = received.length === 1
            outgoing.writeHead(200, { 'content-type': 'application/json' })
            outgoing.end(JSON.stringify({
                ...completion,
                choices: [{
                    index: 0,
                    finish_reason: first ? 'tool_calls' : 'stop',
                    message: first ? {
                        role: 'assistant',
                        content: null,
                        tool_calls: [{
                            id: 'tool-1',
                            type: 'function',
                            function: {
                                name: 'read_source',
                                arguments: '{"assetId":"allowed"}',
                            },
                        }],
                    } : completion.choices[0].message,
                }],
            }))
        })
        server.listen(0, '127.0.0.1')
        await once(server, 'listening')
        const address = server.address()

        if (
            !address
            || typeof address === 'string'
        )
            throw new Error('Local test server address unavailable')

        try {
            const client = new LocalChatClient({
                ...endpoint,
                baseUrl: `http://127.0.0.1:${address.port}/v1`,
            })
            const first = await client.complete({
                ...request,
                tools: [{
                    type: 'function',
                    function: {
                        name: 'read_source',
                        parameters: { type: 'object' },
                    },
                }],
            })
            const second = await client.complete({
                ...request,
                messages: [
                    ...request.messages,
                    {
                        role: 'assistant',
                        content: null,
                        tool_calls: first.choices[0].message.tool_calls,
                    },
                    {
                        role: 'tool',
                        tool_call_id: 'tool-1',
                        content: 'Authorized document content.',
                    },
                ],
            })
            expect(second.choices[0].message.content).toBe('Done.')
            expect(received).toHaveLength(2)
            expect(received[1].messages.at(-1)).toMatchObject({
                role: 'tool',
                tool_call_id: 'tool-1',
            })
        } finally {
            server.closeAllConnections()
            await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
        }
    })

    it('rejects invalid endpoints and output budgets before submission', async () => {
        const fetch = vi.fn()
        vi.stubGlobal('fetch', fetch)

        for (const baseUrl of ['file:///tmp/model', 'http://user:password@local-model/v1', 'http://local-model/v1?key=hidden'])
            expect(() => new LocalChatClient({
                ...endpoint,
                baseUrl,
            })).toThrow('LOCAL_MODEL_CONFIGURATION_INVALID')

        const client = new LocalChatClient(endpoint)
        await expect(client.complete({
            ...request,
            max_tokens: 1025,
        })).rejects.toThrow('LOCAL_MODEL_REQUEST_INVALID')
        expect(fetch).not.toHaveBeenCalled()
    })
})
