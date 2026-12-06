import { describe, expect, it, vi } from 'vitest'
import { type BedrockRuntimeClient } from '@aws-sdk/client-bedrock-runtime'
import { createStabilityInferenceRoutes, StabilityBedrockCall } from '@lixpi/agent-runtime/stability-image'
import { type AgentGraphCall } from '@lixpi/agent-runtime/wire'
import { bedrockInference } from '@lixpi/agent-runtime/bedrock-inference'

vi.mock('@lixpi/agent-runtime/bedrock-inference', () => ({ bedrockInference: {
    resolveModelId: async () => 'stability-model',
    isEnabledFor: () => true,
    credentials: () => ({}),
    region: 'us-east-1',
} }))

describe('single Stability Bedrock invocation', () => {
    it('dispatches one typed image operation and preserves uncertain failures without retry', async () => {
        const invoke = vi.spyOn(StabilityBedrockCall.prototype, 'invoke').mockImplementationOnce(async (_input, _signal, beforeSubmit) => {
            await beforeSubmit?.()

            throw new Error('connection lost')
        })
        const route = createStabilityInferenceRoutes().get('stability-bedrock')!
        const call: AgentGraphCall = async () => undefined as never

        try {
            expect(await route({
                operation: 'stability-image',
                input: {
                    modelVersion: 'ultra',
                    prompt: 'A sphere.',
                    imageSize: '1:1',
                    seed: 13,
                },
            }, call, new AbortController().signal)).toEqual({
                operation: 'stability-image',
                value: { status: 'unknown' },
            })
            expect(invoke).toHaveBeenCalledTimes(1)
            await expect(route({
                operation: 'provider-verification-start',
                input: { callbackUrl: 'https://example.invalid' },
            }, call, new AbortController().signal))
                .rejects.toThrow('INFERENCE_OPERATION_SCOPE_DENIED')
            expect(invoke).toHaveBeenCalledTimes(1)
        } finally {
            invoke.mockRestore()
        }
    })

    it('does not admit paid submission when model discovery fails', async () => {
        const discovery = vi.spyOn(bedrockInference, 'resolveModelId').mockRejectedValueOnce(new Error('discovery unavailable'))
        const admit = vi.fn(async () => undefined as never)

        try {
            const route = createStabilityInferenceRoutes().get('stability-bedrock')!
            expect(await route({
                operation: 'stability-image',
                input: {
                    modelVersion: 'ultra',
                    prompt: 'A sphere.',
                    imageSize: '1:1',
                    seed: 13,
                },
            }, admit, new AbortController().signal)).toEqual({
                operation: 'stability-image',
                value: { status: 'not-submitted' },
            })
            expect(admit).not.toHaveBeenCalled()
        } finally {
            discovery.mockRestore()
        }
    })

    it('sends only supported text-to-image fields and keeps the native request identity', async () => {
        const send = vi.fn(async () => ({
            body: Buffer.from(JSON.stringify({
                images: ['base64-image'],
                seeds: [13],
                finish_reasons: [null],
            })),
            $metadata: { requestId: 'native-request' },
        }))
        const call = new StabilityBedrockCall({ send } as unknown as BedrockRuntimeClient)
        const result = await call.invoke({
            modelVersion: 'ultra',
            prompt: 'A sphere.',
            imageSize: '1:1',
            seed: 13,
        })
        expect(JSON.parse(send.mock.calls[0][0].input.body)).toEqual({
            prompt: 'A sphere.',
            mode: 'text-to-image',
            aspect_ratio: '1:1',
            output_format: 'png',
            seed: 13,
        })
        expect(result).toEqual({
            imageBase64: 'base64-image',
            seed: 13,
            filtered: false,
            providerRequestId: 'native-request',
        })
    })

    it('does not repeat a transport error', async () => {
        const send = vi.fn(async () => { throw new Error('Connection interrupted') })
        const call = new StabilityBedrockCall({ send } as unknown as BedrockRuntimeClient)
        await expect(call.invoke({
            modelVersion: 'ultra',
            prompt: 'A sphere.',
            imageSize: '1:1',
            seed: 13,
        })).rejects.toThrow('Connection interrupted')
        expect(send).toHaveBeenCalledTimes(1)
    })
})
