import {
    afterEach,
    describe,
    expect,
    it,
    vi,
} from 'vitest'
import {
    AIMessage,
    HumanMessage,
    SystemMessage,
    ToolMessage,
} from '@langchain/core/messages'
import { LocalChatModel } from './local-chat-model.ts'

const endpoint = {
    baseUrl: 'http://local-model:11434/v1',
    model: 'actual-server-model',
    contextWindow: 8192,
    maxCompletionTokens: 1024,
}

const completion = (message: Record<string, unknown>) => ({
    id: 'local-response',
    object: 'chat.completion',
    created: 1,
    model: endpoint.model,
    choices: [{
        index: 0,
        finish_reason: message.tool_calls ? 'tool_calls' : 'stop',
        message: {
            role: 'assistant',
            ...message,
        },
    }],
    usage: {
        prompt_tokens: 20,
        completion_tokens: 5,
        total_tokens: 25,
    },
})

afterEach(() => vi.unstubAllGlobals())

describe('LocalChatModel', () => {
    it('keeps the local response identity when the server omits token usage', async () => {
        const response = completion({ content: 'Local answer.' })
        const {
            usage: _usage,
            ...withoutUsage
        } = response
        vi.stubGlobal('fetch', vi.fn(async () => Response.json(withoutUsage)))
        const observe = vi.fn()
        const model = new LocalChatModel({
            modelId: 'local:my-runner/model-a',
            endpoint,
            maxTokens: 128,
            supportsImages: false,
            calls: { execute: async input => await input.invoke(observe) },
        })
        expect((await model.invoke([new HumanMessage('Answer.')])).text).toBe('Local answer.')
        expect(observe).toHaveBeenCalledWith({}, 'local-response')
    })

    it('rejects an unpaired tool result before reserving a model call', async () => {
        const execute = vi.fn()
        const model = new LocalChatModel({
            modelId: 'local:my-runner/model-a',
            endpoint,
            maxTokens: 128,
            supportsImages: false,
            calls: { execute },
        })
        await expect(model.invoke([new ToolMessage({
            tool_call_id: 'unknown',
            content: 'Unexpected content.',
        })])).rejects.toThrow('AGENT_MODEL_TOOL_RESULT_UNPAIRED')
        expect(execute).not.toHaveBeenCalled()
    })

    it('normalizes the authorized conversation image block for a local vision model', async () => {
        const fetch = vi.fn(async () => Response.json(completion({ content: 'Image received.' })))
        vi.stubGlobal('fetch', fetch)
        const model = new LocalChatModel({
            modelId: 'local:my-runner/model-a',
            endpoint,
            maxTokens: 128,
            supportsImages: true,
            calls: { execute: async input => await input.invoke(() => undefined) },
        })
        await model.invoke([new HumanMessage({ content: [{
            type: 'image',
            source: {
                type: 'base64',
                media_type: 'image/png',
                data: 'aGVsbG8=',
            },
        }] })])
        const [, options] = fetch.mock.calls[0] as unknown as [string, RequestInit]
        expect(JSON.parse(options.body as string).messages[0].content).toEqual([{
            type: 'image_url',
            image_url: { url: 'data:image/png;base64,aGVsbG8=' },
        }])
    })

    it('preserves tool IDs and usage while using the canonical local receipt identity', async () => {
        const fetch = vi.fn(async () => Response.json(completion({
            content: null,
            tool_calls: [{
                id: 'read-1',
                type: 'function',
                function: {
                    name: 'read_source',
                    arguments: '{"assetId":"allowed"}',
                },
            }],
        })))
        vi.stubGlobal('fetch', fetch)
        const observe = vi.fn()
        const execute = vi.fn(async input => await input.invoke(observe))
        const model = new LocalChatModel({
            modelId: 'local:my-runner/model-a',
            endpoint,
            maxTokens: 128,
            supportsImages: false,
            calls: { execute },
        })
        const result = await model.bindTools([{
            type: 'function',
            function: {
                name: 'read_source',
                parameters: { type: 'object' },
            },
        }]).invoke([
            new SystemMessage('Use authorized tools.'),
            new HumanMessage('Read the document.'),
        ])
        expect(result.tool_calls).toEqual([{
            id: 'read-1',
            name: 'read_source',
            args: { assetId: 'allowed' },
            type: 'tool_call',
        }])
        expect(execute.mock.calls[0][0]).toMatchObject({ modelId: 'local:my-runner/model-a' })
        expect(observe).toHaveBeenCalledWith({
            promptTokens: 20,
            completionTokens: 5,
        }, 'local-response')
        const [, options] = fetch.mock.calls[0] as unknown as [string, RequestInit]
        expect(JSON.parse(options.body as string)).toMatchObject({
            model: endpoint.model,
            tools: [{ function: { name: 'read_source' } }],
        })
    })

    it('replays a saved completion without submitting again', async () => {
        const fetch = vi.fn()
        vi.stubGlobal('fetch', fetch)
        const model = new LocalChatModel({
            modelId: 'local:my-runner/model-a',
            endpoint,
            maxTokens: 128,
            supportsImages: false,
            calls: { execute: async () => completion({ content: 'Saved response.' }) as never },
        })
        const result = await model.invoke([new HumanMessage('Continue.')])
        expect(result.text).toBe('Saved response.')
        expect(fetch).not.toHaveBeenCalled()
    })

    it('sends tool results with their original tool IDs', async () => {
        const fetch = vi.fn(async () => Response.json(completion({ content: 'Document read.' })))
        vi.stubGlobal('fetch', fetch)
        const model = new LocalChatModel({
            modelId: 'local:my-runner/model-a',
            endpoint,
            maxTokens: 128,
            supportsImages: false,
            calls: { execute: async input => await input.invoke(() => undefined) },
        })
        await model.invoke([
            new HumanMessage('Read it.'),
            new AIMessage({
                content: '',
                tool_calls: [{
                    id: 'read-1',
                    name: 'read_source',
                    args: { assetId: 'allowed' },
                }],
            }),
            new ToolMessage({
                tool_call_id: 'read-1',
                content: 'Authorized content.',
            }),
        ])
        const [, options] = fetch.mock.calls[0] as unknown as [string, RequestInit]
        const body = JSON.parse(options.body as string)
        expect(body.messages[1].tool_calls[0].id).toBe('read-1')
        expect(body.messages[2]).toEqual({
            role: 'tool',
            tool_call_id: 'read-1',
            content: 'Authorized content.',
        })
    })

    it('rejects unsupported image inputs before reserving a model call', async () => {
        const execute = vi.fn()
        const model = new LocalChatModel({
            modelId: 'local:my-runner/model-a',
            endpoint,
            maxTokens: 128,
            supportsImages: false,
            calls: { execute },
        })
        await expect(model.invoke([new HumanMessage({ content: [{
            type: 'image_url',
            image_url: { url: 'data:image/png;base64,aGVsbG8=' },
        }] })])).rejects.toThrow('MODEL_INPUT_KIND_UNSUPPORTED')
        expect(execute).not.toHaveBeenCalled()
    })

    it('streams visible text and keeps internal compaction text hidden', async () => {
        const chunks = [
            { choices: [{
                index: 0,
                delta: {
                    role: 'assistant',
                    content: 'Local ',
                },
                finish_reason: null,
            }] },
            { choices: [{
                index: 0,
                delta: { content: 'answer.' },
                finish_reason: 'stop',
            }] },
            {
                choices: [],
                usage: {
                    prompt_tokens: 20,
                    completion_tokens: 5,
                    total_tokens: 25,
                },
            },
        ]
        const body = `${chunks.map(chunk => `data: ${JSON.stringify({
            id: 'stream-1',
            object: 'chat.completion.chunk',
            created: 1,
            model: endpoint.model,
            ...chunk,
        })}\n\n`).join('')}data: [DONE]\n\n`
        vi.stubGlobal('fetch', vi.fn(async () => new Response(body, { headers: { 'content-type': 'text/event-stream' } })))
        const text: string[] = []
        const model = new LocalChatModel({
            modelId: 'local:my-runner/model-a',
            endpoint,
            maxTokens: 128,
            supportsImages: false,
            calls: { execute: async input => await input.invoke(() => undefined) },
            onTextDelta: delta => void text.push(delta),
        })
        const visible = await model.invoke([new HumanMessage('Answer.')])
        expect(visible.text).toBe('Local answer.')
        expect(text).toEqual(['Local ', 'answer.'])
        text.length = 0
        const hidden = await model.invoke([new HumanMessage('Summarize.')], { emitText: false })
        expect(hidden.text).toBe('Local answer.')
        expect(text).toEqual([])
    })
})
