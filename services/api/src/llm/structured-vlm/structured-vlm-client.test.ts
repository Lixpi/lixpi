import { ProviderUsageClient } from '@lixpi/usage-reporter'
import {
    afterEach,
    beforeEach,
    expect,
    it,
    vi,
} from 'vitest'
import { ProviderCallAccounting } from '../../services/provider-call-accounting.ts'
import { setRunnerInferenceDriver } from '../agent/runner-inference-dispatch.ts'
import {
    callStructuredVlm,
    type VlmCallArgs,
} from './structured-vlm-client.ts'

const { getAiModelByVersion } = vi.hoisted(() => ({ getAiModelByVersion: vi.fn() }))
vi.mock('../../models/ai-model.ts', () => ({ default: { getAiModelByVersion } }))

beforeEach(() => void getAiModelByVersion.mockReset().mockResolvedValue({ inferenceProviderCalledByThePlatform: 'openai' }))

const args: VlmCallArgs = {
    provider: 'OpenAI',
    modelVersion: 'synthetic',
    systemPrompt: 'Inspect this source.',
    userMessages: [{
        role: 'user',
        content: 'Report the result.',
    }],
    schema: {
        name: 'status',
        description: 'Structured status.',
        schema: { type: 'object' },
    },
    inferenceCapabilities: {
        thinkingMode: 'none',
        requiresAutoToolChoiceWithThinking: false,
        supportsTemperature: true,
        supportsSystemPrompt: true,
        requiresClosedJsonSchema: true,
        supportedInputKinds: ['image'],
    },
    natsService: {} as VlmCallArgs['natsService'],
    usageIdentity: {
        organizationId: 'org',
        userId: 'author',
        workspaceId: 'workspace',
    },
}

const result = {
    operation: 'structured-vlm',
    value: {
        parsed: { status: 'ok' },
        rawText: '{"status":"ok"}',
        modelName: 'synthetic',
        promptTokens: 10,
        completionTokens: 3,
    },
} as const

const metrics = (authorized = true) => {
    const request = vi.fn(async (subject: string, payload: { workflowId: string }) => {
        if (subject.endsWith('authorize'))
            return authorized ? {
                authorized,
                authorizationId: `auth:${payload.workflowId}`,
            } : { authorized }

        return {
            recorded: true,
            completed: true,
        }
    })
    ProviderCallAccounting.configure(new ProviderUsageClient({ request: request as never }, {
        enabled: true,
        requestTimeoutMs: 100,
        denyRequestWhenAuthorizationUnavailable: true,
    }))

    return request
}

afterEach(() => ProviderCallAccounting.configure())

it('rejects an OpenAI model configured for Bedrock before dispatch or accounting', async () => {
    getAiModelByVersion.mockResolvedValue({ inferenceProviderCalledByThePlatform: 'aws-bedrock' })
    const dispatch = vi.fn()
    setRunnerInferenceDriver(dispatch)
    const accounting = metrics()

    await expect(callStructuredVlm(args)).rejects.toThrow('MODEL_STRUCTURED_VLM_ENDPOINT_UNSUPPORTED:OpenAI:aws-bedrock')
    expect(getAiModelByVersion).toHaveBeenCalledWith({
        provider: 'OpenAI',
        modelVersion: args.modelVersion,
    })
    expect(dispatch).not.toHaveBeenCalled()
    expect(accounting).not.toHaveBeenCalled()
})

it('resolves scoped attachments in API and forwards only prepared model input', async () => {
    const getObject = vi.fn(async () => Buffer.from('89504e470d0a1a0a00', 'hex'))
    const chunks = vi.fn()
    setRunnerInferenceDriver(async (manifest, _scope, authority) => {
        expect(manifest.route).toBe('structured-vlm-openai')
        expect(manifest.request.input).not.toHaveProperty('usageIdentity')
        expect(manifest.request.input).not.toHaveProperty('natsService')
        expect(manifest.request).toEqual(expect.objectContaining({
            operation: 'structured-vlm',
            input: expect.objectContaining({
                streamText: true,
                userMessages: [{
                    role: 'user',
                    content: [{
                        type: 'input_image',
                        image_url: 'data:image/png;base64,iVBORw0KGgoA',
                    }],
                }],
            }),
        }))
        await authority.assertCurrent()
        await authority.apply({
            operation: 'inference-text',
            text: 'Working',
        })
        await authority.apply({
            operation: 'inference-result',
            result,
        })

        return result
    })
    const observed = await callStructuredVlm({
        ...args,
        natsService: { getObject } as unknown as VlmCallArgs['natsService'],
        userMessages: [{
            role: 'user',
            content: [{
                type: 'input_image',
                image_url: 'nats-obj://authorized/object',
            }],
        }],
        onTextChunk: chunks,
    })

    expect(getObject).toHaveBeenCalledWith('authorized', 'object')
    expect(chunks).toHaveBeenCalledWith('Working')
    expect(observed).toEqual(result.value)
})

it('authorizes each attempt for the API identity and rejects unknown receipts', async () => {
    const requests = metrics()
    setRunnerInferenceDriver(async (_manifest, _scope, authority) => {
        await expect(authority.apply({
            operation: 'inference-settle',
            callId: 'foreign',
            outcome: 'succeeded',
        })).rejects.toThrow('MODEL_INFERENCE_SETTLEMENT_DENIED')

        for (const requestId of ['first', 'second']) {
            const { callId } = await authority.apply({
                operation: 'inference-begin',
                callId: (requestId === 'first' ? 'a' : 'b').repeat(48),
                estimatedUnits: 100,
            }) as { callId: string }
            await authority.apply({
                operation: 'inference-settle',
                callId,
                outcome: 'succeeded',
                providerRequestId: requestId,
                usage: { promptTokens: 7 },
            })
        }

        await authority.apply({
            operation: 'inference-result',
            result,
        })

        return result
    })

    await expect(callStructuredVlm(args)).resolves.toEqual(result.value)
    expect(requests.mock.calls.map(([subject]) => subject.split('.').at(-1))).toEqual(['authorize', 'record', 'complete', 'authorize', 'record', 'complete'])
    expect(requests.mock.calls[0]?.[1]).toMatchObject({
        model: args.modelVersion,
        orgId: 'org',
        userId: 'author',
        workspaceId: 'workspace',
    })
    expect(requests.mock.calls[0]?.[1]?.workflowId).not.toBe(requests.mock.calls[3]?.[1]?.workflowId)
})

it('rejects denied spend and does not start a subsequent attempt after cancellation', async () => {
    metrics(false)
    setRunnerInferenceDriver(async (_manifest, _scope, authority) => {
        await authority.apply({
            operation: 'inference-begin',
            callId: 'a'.repeat(48),
            estimatedUnits: 100,
        })

        return result
    })
    await expect(callStructuredVlm(args)).rejects.toThrow('not authorized')

    const requests = metrics()
    const stop = new AbortController()
    setRunnerInferenceDriver(async (_manifest, scope, authority) => {
        const { callId } = await authority.apply({
            operation: 'inference-begin',
            callId: 'a'.repeat(48),
            estimatedUnits: 100,
        }) as { callId: string }
        stop.abort(new Error('Cancelled'))
        await authority.apply({
            operation: 'inference-settle',
            callId,
            outcome: 'failed',
            status: 429,
            providerRequestId: 'measured',
            usage: { promptTokens: 17 },
        })
        await expect(authority.apply({
            operation: 'inference-begin',
            callId: 'b'.repeat(48),
            estimatedUnits: 100,
        })).rejects.toThrow('Cancelled')
        scope.signal.throwIfAborted()

        return result
    })

    await expect(callStructuredVlm({
        ...args,
        abortSignal: stop.signal,
    })).rejects.toThrow('Cancelled')
    expect(requests.mock.calls.map(([subject]) => subject.split('.').at(-1))).toEqual(['authorize', 'record'])
    expect(requests.mock.calls[1]?.[1]).toMatchObject({
        providerRequestId: 'measured',
        usage: { promptTokens: 17 },
    })
})

it('withdraws an unacknowledged begin after its authorization finishes', async () => {
    const requests = metrics()
    const spawned = Promise.withResolvers<void>()
    const authorization = Promise.withResolvers<{
        authorized: boolean
        authorizationId: string
    }>()
    requests.mockImplementationOnce(async () => {
        spawned.resolve()

        return await authorization.promise
    })

    setRunnerInferenceDriver(async (_manifest, _scope, authority) => {
        const callId = 'a'.repeat(48)
        const opening = authority.apply({
            operation: 'inference-begin',
            callId,
            estimatedUnits: 100,
        })
        await spawned.promise
        const settling = authority.apply({
            operation: 'inference-settle',
            callId,
            outcome: 'not-submitted',
        })
        expect(requests).toHaveBeenCalledTimes(1)
        authorization.resolve({
            authorized: true,
            authorizationId: 'booked',
        })
        await expect(opening).resolves.toEqual({ callId })
        await settling
        await authority.apply({
            operation: 'inference-result',
            result,
        })

        return result
    })

    await expect(callStructuredVlm(args)).resolves.toEqual(result.value)
    expect(requests.mock.calls.map(([subject]) => subject.split('.').at(-1))).toEqual(['authorize', 'record', 'complete'])
    expect(requests.mock.calls[1]?.[1]).toMatchObject({
        authorizationId: 'booked',
        usage: {
            promptTokens: 0,
            completionTokens: 0,
        },
    })
})
