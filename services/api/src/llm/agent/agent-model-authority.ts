import {
    type AgentGraphCallback,
    type AgentGraphModelSpec,
    type AgentModelBegin,
    type AgentModelUsage,
} from '@lixpi/agent-runtime/wire'
import {
    type AgentModelCalls,
    type AgentSubmittedModelCall,
} from './agent-model-calls.ts'

// Everything the application decides about one agent's model: which model and
// limits apply, which endpoint id was pinned, and whether each request may run.
export type AgentModelAuthority = {
    spec: AgentGraphModelSpec
    route: {
        read: () => Promise<string | undefined>
        pin: (resolvedModelId: string) => Promise<string>
    }
    calls: Pick<AgentModelCalls, 'begin' | 'observe' | 'complete' | 'fail' | 'withdraw'>
    invocationId?: string
    onText?: (text: string) => Promise<void> | void
}

export type AgentModelCallback = Extract<AgentGraphCallback, { operation: `model-${string}` }>

const requestKeyPattern = /^[a-f0-9]{64}$/u
const modelIdPattern = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,255}$/u
const maxUsageUnits = 1_000_000_000

const measured = (usage: AgentModelUsage | undefined): AgentModelUsage => {
    const values = {
        promptTokens: usage?.promptTokens,
        completionTokens: usage?.completionTokens,
        cachedTokens: usage?.cachedTokens,
    }

    for (const value of Object.values(values))
        if (
            value !== undefined
            && (!Number.isSafeInteger(value) || value < 0 || value > maxUsageUnits)
        )
            throw new Error('AGENT_MODEL_USAGE_INVALID')

    return {
        promptTokens: values.promptTokens,
        completionTokens: values.completionTokens,
        ...(values.cachedTokens ? { cachedTokens: values.cachedTokens } : {}),
    }
}

const requestId = (value: unknown): string => {
    if (
        typeof value !== 'string'
        || !value
        || value.length > 256
    )
        throw new Error('AGENT_MODEL_REQUEST_ID_INVALID')

    return value
}

// Owns the open requests of one dispatched run. A run can report only on a
// request it began itself.
export class AgentModelRun {
    private readonly open = new Map<string, AgentSubmittedModelCall>()
    private readonly settling = new Set<string>()
    private abandoned = false

    constructor(private readonly authority: AgentModelAuthority) {}

    async apply(callback: AgentModelCallback): Promise<unknown> {
        if (
            callback.operation !== 'model-complete'
            && callback.operation !== 'model-fail'
        )
            return await this.applyCallback(callback)

        this.call(callback.callId)

        if (this.settling.has(callback.callId))
            throw new Error('AGENT_MODEL_SETTLEMENT_IN_PROGRESS')

        this.settling.add(callback.callId)

        try {
            return await this.applyCallback(callback)
        } finally {
            this.settling.delete(callback.callId)
        }
    }

    private async applyCallback(callback: AgentModelCallback): Promise<unknown> {
        switch (callback.operation) {
            case 'model-route':
                return { resolvedModelId: await this.authority.route.read() }
            case 'model-route-resolved':
                if (
                    typeof callback.resolvedModelId !== 'string'
                    || !modelIdPattern.test(callback.resolvedModelId)
                )
                    throw new Error('AGENT_MODEL_ROUTE_INVALID')

                return { resolvedModelId: await this.authority.route.pin(callback.resolvedModelId) }
            case 'model-begin':
                return await this.begin(callback.requestKey, callback.estimatedUnits)
            case 'model-text':
                this.call(callback.callId)

                if (typeof callback.text !== 'string')
                    throw new Error('AGENT_MODEL_TEXT_INVALID')

                await this.authority.onText?.(callback.text)

                return undefined
            case 'model-observe':
                this.authority.calls.observe(
                    this.call(callback.callId),
                    measured(callback.usage),
                    requestId(callback.providerRequestId),
                )

                return undefined
            case 'model-complete': {
                const call = this.call(callback.callId)
                this.authority.calls.observe(
                    call,
                    measured(callback.usage),
                    requestId(callback.providerRequestId),
                )
                await this.authority.calls.complete(call, callback.response)
                this.open.delete(callback.callId)

                return undefined
            }
            case 'model-fail': {
                const call = this.call(callback.callId)

                if (
                    callback.usage
                    || callback.providerRequestId
                )
                    this.authority.calls.observe(
                        call,
                        measured(callback.usage),
                        requestId(callback.providerRequestId),
                    )

                const code = await this.authority.calls.fail(call, Number.isSafeInteger(callback.status) ? callback.status : undefined)
                this.open.delete(callback.callId)

                return { code }
            }
            default:
                throw new Error('CONVERSATION_GRAPH_CALLBACK_UNSUPPORTED')
        }
    }

    // The runner stopped reporting. Its submitted requests have no known result.
    async abandon(): Promise<void> {
        this.abandoned = true
        const abandoned = [...this.open.values()].filter(call => !this.settling.has(call.callId))

        for (const call of abandoned)
            this.open.delete(call.callId)

        await Promise.allSettled(
            abandoned.map(call => this.authority.calls.fail(call)),
        )
    }

    private async begin(
        requestKey: string,
        estimatedUnits: number,
    ): Promise<AgentModelBegin> {
        const {
            spec,
            invocationId,
        } = this.authority

        if (
            typeof requestKey !== 'string'
            || !requestKeyPattern.test(requestKey)
            || !Number.isSafeInteger(estimatedUnits)
            || estimatedUnits < spec.maxTokens
            || estimatedUnits > spec.profile.contextWindow
        )
            throw new Error('AGENT_MODEL_REQUEST_INVALID')

        const begun = await this.authority.calls.begin({
            requestKey: invocationId ? `${invocationId}:${requestKey}` : requestKey,
            modelId: spec.profile.modelVersion,
            estimatedUnits,
            ...(invocationId ? { invocationId } : {}),
        })

        if (begun.status === 'completed')
            return begun

        // The run ended while the request was being admitted, so no runner was
        // told to send it.
        if (this.abandoned) {
            await this.authority.calls.withdraw(begun.call)

            throw new Error('AGENT_MODEL_CALL_NOT_SUBMITTED')
        }

        this.open.set(begun.call.callId, begun.call)

        return {
            status: 'submitted',
            callId: begun.call.callId,
        }
    }

    private call(callId: string): AgentSubmittedModelCall {
        const call = this.open.get(callId)

        if (!call)
            throw new Error('AGENT_MODEL_CALL_SCOPE_DENIED')

        return call
    }
}
