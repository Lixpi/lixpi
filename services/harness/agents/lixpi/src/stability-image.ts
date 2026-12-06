import {
    BedrockRuntimeClient,
    InvokeModelCommand,
} from '@aws-sdk/client-bedrock-runtime'
import { bedrockInference } from './bedrock-inference.ts'
import {
    createAgentGraphNonce,
    type RunnerInferenceRoute,
} from './wire.ts'

export type StabilityBedrockInput = {
    modelVersion: string
    prompt: string
    imageSize: string
    seed: number
}
export type StabilityBedrockOutput = {
    imageBase64: string
    seed: number
    providerRequestId: string
    filtered: boolean
}

// Exactly one paid request. The caller owns authorization, retries, durability
// and usage settlement. Unsupported reference controls never enter this path.
export class StabilityBedrockCall {
    private readonly client: BedrockRuntimeClient

    constructor(client?: BedrockRuntimeClient) {
        this.client = client ?? new BedrockRuntimeClient({
            region: bedrockInference.region,
            ...bedrockInference.credentials(),
            maxAttempts: 1,
        })
    }

    async invoke(
        input: StabilityBedrockInput,
        signal?: AbortSignal,
        beforeSubmit?: () => Promise<void>,
    ): Promise<StabilityBedrockOutput> {
        const modelId = await bedrockInference.resolveModelId(
            'stability',
            input.modelVersion,
            signal,
        )
        signal?.throwIfAborted()
        await beforeSubmit?.()
        signal?.throwIfAborted()
        const response = await this.client.send(
            new InvokeModelCommand({
                modelId,
                contentType: 'application/json',
                accept: 'application/json',
                body: JSON.stringify({
                    prompt: input.prompt,
                    mode: 'text-to-image',
                    aspect_ratio: input.imageSize,
                    output_format: 'png',
                    seed: input.seed,
                }),
            }),
            { abortSignal: signal },
        )
        const value = JSON.parse(
            new TextDecoder().decode(response.body),
        ) as {
            images?: unknown[]
            seeds?: unknown[]
            finish_reasons?: unknown[]
        }
        const filtered = Boolean(value.finish_reasons?.[0])
        const imageBase64 = value.images?.[0]
        const seed = value.seeds?.[0]

        if (
            (!filtered && (typeof imageBase64 !== 'string' || !imageBase64))
            || !Number.isSafeInteger(
                Number(seed),
            )
        )
            throw new Error('STABILITY_BEDROCK_INVALID_RESPONSE')

        return {
            imageBase64: typeof imageBase64 === 'string' ? imageBase64 : '',
            seed: Number(seed),
            filtered,
            providerRequestId: response.$metadata.requestId ?? '',
        }
    }
}

export const createStabilityInferenceRoutes = (): Map<string, RunnerInferenceRoute> => {
    const routes = new Map<string, RunnerInferenceRoute>()

    if (bedrockInference.isEnabledFor('stability'))
        routes.set('stability-bedrock', async (
            request,
            call,
            signal,
        ) => {
            if (request.operation !== 'stability-image')
                throw new Error('INFERENCE_OPERATION_SCOPE_DENIED')

            const input = request.input

            if (
                typeof input.modelVersion !== 'string'
                || !input.modelVersion
                || input.modelVersion.length > 256
                || typeof input.prompt !== 'string'
                || !input.prompt.trim()
                || input.prompt.length > 100_000
                || typeof input.imageSize !== 'string'
                || !input.imageSize
                || input.imageSize.length > 64
                || !Number.isSafeInteger(input.seed)
                || input.seed < 0
                || input.seed > 4_294_967_294
            )
                throw new Error('STABILITY_INFERENCE_INPUT_INVALID')

            let submitted = false

            try {
                signal.throwIfAborted()
                const output = await new StabilityBedrockCall().invoke(
                    input,
                    signal,
                    async () => {
                        await call({
                            operation: 'inference-begin',
                            callId: createAgentGraphNonce(),
                            estimatedUnits: 1,
                        })
                        signal.throwIfAborted()
                        submitted = true
                    },
                )

                return {
                    operation: 'stability-image',
                    value: {
                        status: 'completed',
                        output,
                    },
                }
            } catch (error) {
                if (!submitted)
                    return {
                        operation: 'stability-image',
                        value: { status: 'not-submitted' },
                    }

                const status = (error as { $metadata?: { httpStatusCode?: number } })?.$metadata?.httpStatusCode

                return {
                    operation: 'stability-image',
                    value: status
                        && [400, 401, 403, 404, 413, 422, 429].includes(status)
                        ? {
                            status: 'rejected',
                            httpStatusCode: status,
                        }
                        : { status: 'unknown' },
                }
            }
        })

    if (
        bedrockInference.isEnabledFor('stability')
        || bedrockInference.isEnabledFor('anthropic')
    )
        routes.set('bedrock-discovery', async (
            request,
            _call,
            signal,
        ) => {
            if (request.operation !== 'bedrock-model-route')
                throw new Error('INFERENCE_OPERATION_SCOPE_DENIED')

            const {
                provider,
                modelVersion,
            } = request.input

            if (
                !['anthropic', 'stability'].includes(provider)
                || !bedrockInference.isEnabledFor(provider)
                || typeof modelVersion !== 'string'
                || !modelVersion
                || modelVersion.length > 256
            )
                throw new Error('BEDROCK_MODEL_ROUTE_UNAVAILABLE')

            signal.throwIfAborted()
            const resolvedModelId = await bedrockInference.resolveModelId(
                provider,
                modelVersion,
                signal,
            )
            signal.throwIfAborted()

            return {
                operation: 'bedrock-model-route',
                value: { resolvedModelId },
            }
        })

    return routes
}
