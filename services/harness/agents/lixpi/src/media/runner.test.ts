import {
    afterEach,
    describe,
    expect,
    it,
    vi,
} from 'vitest'
import { type AgentGraphCall } from '../wire.ts'
import { MediaApplication } from './application.ts'
import { MEDIA_WORKFLOW_ROUTE, type MediaWorkflowInput } from './contract.ts'
import { MEDIA_TRANSFER_CHUNK_BYTES, VideoPublisher } from './publishing.ts'
import { createMediaInferenceRoutes } from './runner.ts'

const vendor = vi.hoisted(() => vi.fn())

vi.mock('openai', () => ({
    default: class {
        responses = { create: vendor }
    },
    toFile: vi.fn(),
}))

const input: MediaWorkflowInput = {
    kind: 'single',
    provider: 'OpenAI',
    instanceKey: 'workspace:thread',
    data: {
        organizationId: 'organization',
        workspaceId: 'workspace',
        aiChatThreadId: 'thread',
        billing: { enabled: true },
        eventMeta: {
            userId: 'user',
            organizationId: 'organization',
            workspaceId: 'workspace',
            aiChatThreadId: 'thread',
        },
        aiModelMetaInfo: {
            provider: 'OpenAI',
            model: 'fixture',
            modelVersion: 'fixture-1',
            contextWindow: 2048,
            maxCompletionSize: 32,
            inferenceCapabilities: {
                supportedInputKinds: ['text'],
                supportsSystemPrompt: false,
                supportsReasoning: false,
                supportsTemperature: false,
                supportsToolCalling: true,
            },
        },
        messages: [{
            role: 'user',
            content: 'Test media graph',
        }],
    },
}

afterEach(() => {
    vi.unstubAllEnvs()
    vendor.mockReset()
})

describe('media runner', () => {
    it.each([false, true])('grants transport and settles measured usage for provider rejection=%s', async rejected => {
        vi.stubEnv('OPENAI_API_KEY', 'synthetic-provider-key')
        const effects: string[] = []
        const usage: unknown[] = []
        const completions: unknown[] = []
        const texts: string[] = []
        const call = vi.fn(async callback => {
            effects.push(callback.operation)

            switch (callback.operation) {
                case 'media-state':
                    return {}
                case 'media-resolve-images':
                    return callback.content
                case 'media-authorize':
                    return {
                        authorized: true,
                        authorizationId: 'admitted',
                    }
                case 'media-record-usage':
                    usage.push(callback.record)

                    return { recorded: true }
                case 'media-complete-usage':
                    completions.push(callback.request)

                    return { completed: true }
                case 'media-stream-action':
                    if (callback.action.method === 'chunk')
                        texts.push(callback.action.args[0])

                    return undefined
            }
        })
        vendor.mockImplementation(async () => {
            expect(effects.at(-1)).toBe('media-submitted')
            effects.push('vendor-request')

            if (rejected) {
                const error = new Error('rate limited') as Error & { status: number }
                error.status = 429

                throw error
            }

            return (async function* () {
                yield {
                    type: 'response.output_text.delta',
                    delta: 'runner response',
                }
                yield {
                    type: 'response.completed',
                    response: {
                        id: 'provider-response',
                        usage: {
                            input_tokens: 7,
                            output_tokens: 2,
                        },
                        output: [],
                    },
                }
            })()
        })
        const route = createMediaInferenceRoutes().get(MEDIA_WORKFLOW_ROUTE)!
        const result = await route(
            {
                operation: 'media-workflow',
                input,
            },
            call as AgentGraphCall,
            new AbortController().signal,
        )
        expect(result).toEqual({
            operation: 'media-workflow',
            value: { status: 'completed' },
        })
        expect(vendor).toHaveBeenCalledTimes(1)
        expect(effects.filter(effect => ['media-authorize', 'media-submitted', 'vendor-request', 'media-record-usage', 'media-complete-usage'].includes(effect)))
            .toEqual(['media-authorize', 'media-submitted', 'vendor-request', 'media-record-usage', 'media-complete-usage'])
        expect(usage).toEqual([expect.objectContaining({
            model: 'fixture-1',
            authorizationId: 'admitted',
            usage: expect.objectContaining({
                promptTokens: rejected ? 0 : 7,
                completionTokens: rejected ? 0 : 2,
            }),
        })])
        expect(completions).toEqual([expect.objectContaining({
            authorizationId: 'admitted',
            providerRequestIds: [expect.any(String)],
        })])
        expect(texts.join('')).toBe(rejected ? '' : 'runner response')
    })

    it('sends bounded video parts and completes only after every part is accepted', async () => {
        const call = vi.fn()
        const publisher = new VideoPublisher(call as AgentGraphCall, { provider: 'Google' })
        const video = Buffer.alloc(MEDIA_TRANSFER_CHUNK_BYTES + 3, 7)
        const poster = Buffer.from('poster')
        await publisher.complete({
            videoBuffer: video,
            posterBuffer: poster,
            durationSeconds: 8,
            aspectRatio: '16:9',
            hasAudio: false,
            responseId: 'response',
            revisedPrompt: 'prompt',
            videoModelId: 'Google:fixture',
        })
        const effects = call.mock.calls.map(([callback]) => callback)
        expect(effects.map(callback => callback.operation)).toEqual([
            'media-output-open',
            'media-video-transfer-open',
            'media-video-transfer-chunk',
            'media-video-transfer-chunk',
            'media-video-transfer-chunk',
            'media-video-complete',
        ])
        expect(effects[1].lengths).toEqual({
            video: video.length,
            poster: poster.length,
            frame: null,
        })
        expect(effects.slice(2, 5).map(({
            part,
            offset,
            data,
        }) => [part, offset, Buffer.from(data, 'base64').length])).toEqual([
            ['video', 0, MEDIA_TRANSFER_CHUNK_BYTES],
            ['video', MEDIA_TRANSFER_CHUNK_BYTES, 3],
            ['poster', 0, poster.length],
        ])
        expect(effects.at(-1).output).toEqual({
            durationSeconds: 8,
            aspectRatio: '16:9',
            hasAudio: false,
            responseId: 'response',
            revisedPrompt: 'prompt',
            videoModelId: 'Google:fixture',
        })
    })

    it('shares one validated extension transfer across parallel variants', async () => {
        const source = Buffer.alloc(MEDIA_TRANSFER_CHUNK_BYTES + 9, 3)
        const call = vi.fn(async callback => callback.operation === 'media-read-extension'
            ? {
                transferId: 'approved-transfer',
                byteLength: source.length,
            }
            : source.subarray(callback.offset, callback.offset + MEDIA_TRANSFER_CHUNK_BYTES).toString('base64'))
        const application = new MediaApplication(call as AgentGraphCall, new AbortController().signal, { enabled: false })
        const [a, b] = await Promise.all([
            application.readExtension('nats-obj://fixture/approved'),
            application.readExtension('nats-obj://fixture/approved'),
        ])
        expect(Buffer.compare(a!, source)).toBe(0)
        expect(b).toBe(a)
        expect(call.mock.calls.map(([callback]) => callback)).toEqual([
            {
                operation: 'media-read-extension',
                reference: 'nats-obj://fixture/approved',
            },
            {
                operation: 'media-read-extension-part',
                transferId: 'approved-transfer',
                offset: 0,
            },
            {
                operation: 'media-read-extension-part',
                transferId: 'approved-transfer',
                offset: MEDIA_TRANSFER_CHUNK_BYTES,
            },
        ])
    })
})
