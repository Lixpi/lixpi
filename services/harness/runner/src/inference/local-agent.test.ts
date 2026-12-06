import {
    afterEach,
    describe,
    expect,
    it,
    vi,
} from 'vitest'
import { HumanMessage } from '@langchain/core/messages'
import { DynamicStructuredTool } from '@langchain/core/tools'
import { MemorySaver } from '@langchain/langgraph-checkpoint'
import { prepareAgentGraph } from '@lixpi/agent-runtime/graph'
import { LocalChatModel } from './local-chat-model.ts'

afterEach(() => vi.unstubAllGlobals())

describe('built-in agent with a local model', () => {
    it.each([true, false])('runs the shared graph and enforces tool authorization = %s', async allowed => {
        const requests: Array<Record<string, any>> = []
        vi.stubGlobal('fetch', vi.fn(async (_url: unknown, options: RequestInit) => {
            const request = JSON.parse(options.body as string)
            requests.push(request)
            const first = requests.length === 1
            const message = first ? {
                role: 'assistant',
                content: null,
                tool_calls: [{
                    id: 'read-1',
                    type: 'function',
                    function: {
                        name: 'read_source',
                        arguments: '{"assetId":"allowed"}',
                    },
                }],
            } : {
                role: 'assistant',
                content: allowed ? 'Read completed.' : 'Access denied.',
            }
            const result = {
                id: `response-${requests.length}`,
                object: 'chat.completion',
                created: 1,
                model: 'local-test-model',
                choices: [{
                    index: 0,
                    message,
                    finish_reason: first ? 'tool_calls' : 'stop',
                }],
                usage: {
                    prompt_tokens: 30,
                    completion_tokens: 5,
                    total_tokens: 35,
                },
            }

            if (!request.stream)
                return Response.json(result)

            const delta = {
                ...message,
                ...(message.tool_calls ? { tool_calls: message.tool_calls.map((tool, index) => ({
                    ...tool,
                    index,
                })) } : {}),
            }
            const chunk = {
                ...result,
                object: 'chat.completion.chunk',
                choices: [{
                    index: 0,
                    delta,
                    finish_reason: first ? 'tool_calls' : 'stop',
                }],
            }

            return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, { headers: { 'content-type': 'text/event-stream' } })
        }))
        const performed = vi.fn(async () => 'Authorized document content.')
        const authorizeTool = vi.fn(async () => allowed)
        const assertCurrent = vi.fn(async () => undefined)
        const consumeToolBudget = vi.fn(async () => undefined)
        const model = new LocalChatModel({
            modelId: 'local:runner/model',
            endpoint: {
                baseUrl: 'http://local-model:11434/v1',
                model: 'local-test-model',
                contextWindow: 32768,
                maxCompletionTokens: 1024,
            },
            maxTokens: 256,
            supportsImages: false,
            calls: { execute: async input => await input.invoke(() => undefined) },
        })
        const run = await prepareAgentGraph({
            checkpointThreadId: `local-agent-${allowed}`,
            signal: new AbortController().signal,
            skillSources: [],
            systemPrompt: 'Use only the authorized source tool.',
            pinnedContext: '',
            multiStep: false,
            maxGraphSteps: 20,
        }, {
            model,
            tools: [new DynamicStructuredTool({
                name: 'read_source',
                description: 'Read an authorized source.',
                schema: {
                    type: 'object',
                    properties: { assetId: { type: 'string' } },
                    required: ['assetId'],
                },
                func: performed,
            })],
            checkpointer: new MemorySaver(),
            assertCurrent,
            authorizeTool,
            consumeToolBudget,
            beforeModel: async messages => messages,
            beforeTool: async () => undefined,
            seed: async () => [new HumanMessage('Read the document.')],
            scratch: {
                assertCurrent,
                list: async () => [],
                read: async () => undefined,
                write: async () => { throw new Error('Unexpected scratch write') },
            },
        })
        const messages = await run()
        expect(requests).toHaveLength(2)
        expect(authorizeTool).toHaveBeenCalledWith('read_source', { assetId: 'allowed' })
        expect(performed).toHaveBeenCalledTimes(allowed ? 1 : 0)
        expect(messages.at(-1)?.text).toBe(allowed ? 'Read completed.' : 'Access denied.')
        expect(requests[1].messages.some((message: Record<string, unknown>) => message.role === 'tool' && message.tool_call_id === 'read-1')).toBe(true)
    })
})
