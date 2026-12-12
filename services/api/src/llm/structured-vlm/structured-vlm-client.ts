import {
    type RunnerInferenceCallback,
    type RunnerInferenceUsage,
} from '@lixpi/agent-runtime/wire'
import {
    isStructuredVlmProvider,
    structuredVlmRoute,
    type PreparedStructuredVlmRequest,
    type VlmCallResult,
} from '@lixpi/agent-runtime/structured-vlm/contract'
import {
    type ProviderName,
} from '@lixpi/constants'
import {
    type default as NatsService,
} from '@lixpi/nats-service'
import { getAgentRunnerCustomerId } from '../../services/account-orchestration-options.ts'
import { RunnerAccountIdentity } from '../../services/runner-account-identity.ts'
import AiModel from '../../models/ai-model.ts'
import { AccountRequestContext } from '../../services/account-request-context.ts'
import {
    ProviderCallAccounting,
    type ProviderUsageIdentity,
    type ScopedProviderCall,
} from '../../services/provider-call-accounting.ts'
import {
    createRunnerInferenceScope,
    dispatchRunnerInference,
    RunnerInferenceSettlementRetry,
} from '../agent/runner-inference-dispatch.ts'
import { resolveImageUrls } from '../utils/attachments.ts'

export { reservedCompletionTokensForStructuredCall } from '@lixpi/agent-runtime/structured-vlm/budget'
export type {
    VlmCallResult,
    VlmJsonSchema,
} from '@lixpi/agent-runtime/structured-vlm/contract'

export type VlmCallArgs = Omit<PreparedStructuredVlmRequest, 'provider' | 'streamText'> & {
    provider: ProviderName
    usageIdentity?: ProviderUsageIdentity
    natsService: NatsService
    abortSignal?: AbortSignal
    onTextChunk?: (text: string) => void
}

const maxAttempts = 64
const maxUsageTokens = 1_000_000_000
const maxTextChunkLength = 1024 * 1024

const measuredUsage = (usage?: RunnerInferenceUsage): RunnerInferenceUsage | undefined => {
    if (usage === undefined)
        return undefined

    const fields = {
        promptTokens: usage.promptTokens,
        completionTokens: usage.completionTokens,
        cachedTokens: usage.cachedTokens,
        reasoningTokens: usage.reasoningTokens,
    }

    for (const value of Object.values(fields))
        if (
            value !== undefined
            && (!Number.isSafeInteger(value) || value < 0 || value > maxUsageTokens)
        )
            throw new Error('MODEL_INFERENCE_USAGE_INVALID')

    return fields
}

// One accepted API request may give rise to several independently metered
// provider attempts. Only a receipt created here can settle one of them.
class StructuredVlmAuthority {
    private readonly usedIds = new Set<string>()
    private active?: {
        callId: string
        accounting: ScopedProviderCall
        settlement?: string
        settling?: boolean
    }
    private attempts = 0
    private opening?: {
        callId: string
        pending: Promise<ScopedProviderCall>
    }

    constructor(
        private readonly model: string,
        private readonly identity: ProviderUsageIdentity | undefined,
        private readonly signal: AbortSignal,
        private readonly onTextChunk?: (text: string) => void,
    ) {}

    readonly assertCurrent = async (): Promise<void> => {
        AccountRequestContext.assertActive()
        this.signal.throwIfAborted()
    }

    readonly apply = async (callback: RunnerInferenceCallback): Promise<unknown> => {
        switch (callback.operation) {
            case 'inference-begin':
                if (
                    this.active
                    || this.opening
                    || this.attempts >= maxAttempts
                    || typeof callback.callId !== 'string'
                    || !/^[a-f0-9]{48}$/u.test(callback.callId)
                    || this.usedIds.has(callback.callId)
                    || !Number.isSafeInteger(callback.estimatedUnits)
                    || callback.estimatedUnits < 1
                    || callback.estimatedUnits > maxUsageTokens
                )
                    throw new Error('MODEL_INFERENCE_ADMISSION_DENIED')

                return await this.begin(callback.callId, callback.estimatedUnits)
            case 'inference-text':
                if (
                    !this.onTextChunk
                    || typeof callback.text !== 'string'
                    || callback.text.length > maxTextChunkLength
                )
                    throw new Error('MODEL_INFERENCE_TEXT_INVALID')

                this.onTextChunk(callback.text)

                return undefined
            case 'inference-settle':
                return await this.finish(callback)
            case 'inference-result':
                if (
                    callback.result.operation !== 'structured-vlm'
                    || this.active
                    || this.opening
                )
                    throw new Error('MODEL_INFERENCE_RESULT_INVALID')

                return undefined
            default:
                throw new Error('MODEL_INFERENCE_CALLBACK_DENIED')
        }
    }

    private async begin(
        callId: string,
        estimatedUnits: number,
    ): Promise<{ callId: string }> {
        this.attempts++
        this.usedIds.add(callId)
        const pending = this.authorize(callId, estimatedUnits)
        this.opening = {
            callId,
            pending,
        }

        try {
            await pending
            await this.assertCurrent()

            return { callId }
        } finally {
            this.opening = undefined
        }
    }

    private async authorize(
        callId: string,
        estimatedUnits: number,
    ): Promise<ScopedProviderCall> {
        await this.assertCurrent()
        const accounting = await ProviderCallAccounting.begin(
            this.model,
            estimatedUnits,
            this.identity,
        )
        this.active = {
            callId,
            accounting,
        }

        return accounting
    }

    private async finish(callback: Extract<RunnerInferenceCallback, { operation: 'inference-settle' }>): Promise<void> {
        if (
            typeof callback.callId !== 'string'
            || !/^[a-f0-9]{48}$/u.test(callback.callId)
            || !['succeeded', 'failed', 'not-submitted'].includes(callback.outcome)
            || (callback.outcome === 'not-submitted' && (callback.usage !== undefined || callback.providerRequestId !== undefined))
            || (callback.providerRequestId !== undefined && (typeof callback.providerRequestId !== 'string' || !callback.providerRequestId || callback.providerRequestId.length > 256))
            || (callback.status !== undefined && !Number.isSafeInteger(callback.status))
        )
            throw new Error('MODEL_INFERENCE_SETTLEMENT_DENIED')

        // A terminal response can arrive while the lost begin reply is still
        // being applied. Join that authorization before withdrawing it.
        if (this.opening?.callId === callback.callId)
            await this.opening.pending.catch(() => undefined)

        const active = this.active

        if (active?.callId !== callback.callId) {
            if (
                callback.outcome === 'not-submitted'
                && this.usedIds.size < maxAttempts * 2
            ) {
                this.usedIds.add(callback.callId)

                return
            }

            throw new Error('MODEL_INFERENCE_SETTLEMENT_DENIED')
        }

        const usage = measuredUsage(callback.usage)
        const settlement = JSON.stringify([callback.outcome, callback.status, callback.providerRequestId, usage])

        if (
            active.settling
            || (active.settlement !== undefined && active.settlement !== settlement)
        )
            throw new Error('MODEL_INFERENCE_SETTLEMENT_DENIED')

        active.settlement = settlement
        active.settling = true

        if (usage)
            active.accounting.observe(usage, callback.providerRequestId)

        try {
            await active.accounting.finish(callback.outcome, callback.status)
        } catch (error) {
            throw new RunnerInferenceSettlementRetry(error)
        } finally {
            active.settling = false
        }

        this.active = undefined
    }
}

export const callStructuredVlm = async <T>(args: VlmCallArgs): Promise<VlmCallResult<T>> => {
    const {
        provider,
        natsService,
        usageIdentity,
        abortSignal,
        onTextChunk,
        userMessages,
        ...request
    } = args

    if (!isStructuredVlmProvider(provider))
        throw new Error(`Unsupported analysis provider for structured VLM call: ${provider}`)

    const account = AccountRequestContext.current()
    const identity = usageIdentity ?? ProviderCallAccounting.currentIdentity()
    const signals = [abortSignal, account?.signal].filter((signal): signal is AbortSignal => Boolean(signal))
    const signal = AbortSignal.any(signals)

    if (provider === 'OpenAI') {
        signal.throwIfAborted()
        const model = await AiModel.getAiModelByVersion({
            provider,
            modelVersion: request.modelVersion,
        })

        if (!model)
            throw new Error(`MODEL_STRUCTURED_VLM_CATALOG_MODEL_UNAVAILABLE:${provider}:${request.modelVersion}`)

        if (model.inferenceProviderCalledByThePlatform !== 'openai')
            throw new Error(`MODEL_STRUCTURED_VLM_ENDPOINT_UNSUPPORTED:${provider}:${model.inferenceProviderCalledByThePlatform ?? 'unconfigured'}`)
    }

    const authority = new StructuredVlmAuthority(
        args.modelVersion,
        identity,
        signal,
        onTextChunk,
    )
    await authority.assertCurrent()
    const prepared = await Promise.all(
        userMessages.map(
            async message => ({
                role: message.role,
                content: await resolveImageUrls(message.content ?? '', natsService),
            }),
        ),
    )
    const runnerIdentity = RunnerAccountIdentity.current(identity?.userId) ?? account?.account
    const customerId = runnerIdentity
        && (!identity || runnerIdentity.subject === identity.userId)
        ? getAgentRunnerCustomerId(runnerIdentity.identityKey)
        : ''
    const result = await dispatchRunnerInference(
        {
            kind: 'inference',
            route: structuredVlmRoute(provider),
            request: {
                operation: 'structured-vlm',
                input: {
                    ...request,
                    provider,
                    userMessages: prepared,
                    ...(onTextChunk && { streamText: true }),
                },
            },
        },
        createRunnerInferenceScope(signal, customerId),
        authority,
    )

    if (result.operation !== 'structured-vlm')
        throw new Error('MODEL_INFERENCE_RESULT_INVALID')

    return result.value as VlmCallResult<T>
}
