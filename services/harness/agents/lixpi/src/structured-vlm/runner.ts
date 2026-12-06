import * as process from 'node:process'
import { bedrockInference } from '../bedrock-inference.ts'
import {
    createAgentGraphNonce,
    type AgentGraphCall,
    type RunnerInferenceRoute,
    type RunnerInferenceUsage,
} from '../wire.ts'
import {
    callStructuredVlm,
    type VlmUsageObserver,
} from './client.ts'
import {
    structuredVlmRoute,
    type PreparedStructuredVlmRequest,
    type StructuredVlmProvider,
    type VlmCallResult,
} from './contract.ts'

export const configuredStructuredVlmProviders = (): StructuredVlmProvider[] => [
    ...(bedrockInference.isEnabledFor('anthropic')
        || process.env.ANTHROPIC_API_KEY
        ? ['Anthropic' as const]
        : []),
    ...(process.env.OPENAI_API_KEY ? ['OpenAI' as const] : []),
    ...(process.env.GOOGLE_API_KEY ? ['Google' as const] : []),
]

class StructuredVlmText {
    private buffered = ''
    private timer?: ReturnType<typeof setTimeout>
    private delivery: Promise<void> = Promise.resolve()
    private failure?: { error: unknown }

    constructor(private readonly call: AgentGraphCall) {}

    readonly push = (text: string): void => {
        if (this.failure)
            return

        this.buffered += text
        this.timer ??= setTimeout(this.deliver, 40)
    }

    async finish(discard: boolean): Promise<void> {
        if (discard)
            this.buffered = ''

        this.deliver()
        await this.delivery

        if (
            !discard
            && this.failure
        )
            throw this.failure.error
    }

    private readonly deliver = (): void => {
        clearTimeout(this.timer)
        this.timer = undefined
        this.delivery = this.deliverAfter(this.delivery)
    }

    private async deliverAfter(previous: Promise<void>): Promise<void> {
        await previous
        const text = this.buffered
        this.buffered = ''

        if (
            !text
            || this.failure
        )
            return

        try {
            await this.call({
                operation: 'inference-text',
                text,
            })
        } catch (error) {
            this.failure = { error }
        }
    }
}

const accountForAttempt = async <T>(
    call: AgentGraphCall,
    signal: AbortSignal,
    estimatedUnits: number,
    invoke: (observer: VlmUsageObserver) => Promise<T>,
): Promise<T> => {
    const callId = createAgentGraphNonce()
    let usage: RunnerInferenceUsage | undefined
    let providerRequestId: string | undefined
    let outcome: 'succeeded' | 'failed' | 'not-submitted' = 'not-submitted'
    let status: number | undefined

    try {
        const receipt = await call<{ callId: string }>({
            operation: 'inference-begin',
            callId,
            estimatedUnits,
        })

        if (receipt?.callId !== callId)
            throw new Error('MODEL_INFERENCE_ADMISSION_DENIED')

        signal.throwIfAborted()
        outcome = 'failed'
        const result = await invoke({
            observe: (measurement, requestId) => {
                usage = {
                    ...usage,
                    ...measurement,
                }
                providerRequestId = requestId ?? providerRequestId
            },
        })
        outcome = 'succeeded'

        return result
    } catch (error) {
        const providerStatus = (error as { status?: number })?.status

        if (Number.isSafeInteger(providerStatus))
            status = providerStatus

        throw error
    } finally {
        await call({
            operation: 'inference-settle',
            callId,
            outcome,
            ...(status !== undefined && { status }),
            ...(usage && { usage }),
            ...(providerRequestId && { providerRequestId }),
        })
    }
}

export const runStructuredVlm = async (
    request: PreparedStructuredVlmRequest,
    call: AgentGraphCall,
    signal: AbortSignal,
): Promise<VlmCallResult> => {
    const text = request.streamText ? new StructuredVlmText(call) : undefined
    let result: VlmCallResult

    try {
        result = await callStructuredVlm({
            ...request,
            abortSignal: signal,
            onTextChunk: text?.push,
            account: async (estimatedUnits, invoke) => await accountForAttempt(
                call,
                signal,
                estimatedUnits,
                invoke,
            ),
        })
    } catch (error) {
        await text?.finish(true)

        throw new Error('MODEL_STRUCTURED_VLM_FAILED', { cause: error })
    }

    await text?.finish(false)

    return result
}

export const createStructuredVlmRoutes = (): Map<string, RunnerInferenceRoute> =>
    new Map(
        configuredStructuredVlmProviders().map(
            provider => [structuredVlmRoute(provider), async (
                request,
                call,
                signal,
            ) => {
                if (
                    request.operation !== 'structured-vlm'
                    || request.input.provider !== provider
                )
                    throw new Error('MODEL_INFERENCE_ROUTE_INVALID')

                return {
                    operation: request.operation,
                    value: await runStructuredVlm(
                        request.input,
                        call,
                        signal,
                    ),
                }
            }],
        ),
    )
