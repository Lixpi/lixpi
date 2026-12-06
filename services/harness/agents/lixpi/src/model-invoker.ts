import { warn } from '@lixpi/debug-tools'
import {
    type BaseMessage,
} from '@langchain/core/messages'
import { bedrockInference } from './bedrock-inference.ts'
import {
    AgentBedrockModel,
    type AgentModelCall,
} from './bedrock-model.ts'
import {
    createAgentBedrockTransport,
    type AgentBedrockTransport,
} from './bedrock-transport.ts'
import {
    AgentOpenAIModel,
    type AgentOpenAIEndpoint,
} from './openai-model.ts'
import {
    createOpenAIBedrockTransport,
    createOpenAITransport,
    type AgentOpenAITransport,
} from './openai-transport.ts'
import { logAgentTurnTiming } from './turn-timing.ts'
import {
    AGENT_HOSTED_MODEL_ROUTES,
    AGENT_HOSTED_ROUTE_ENDPOINTS,
    isAgentRouteModelId,
    type AgentGraphCall,
    type AgentGraphModelSpec,
    type AgentHostedModelRoute,
    type AgentModelBegin,
    type AgentModelInvocation,
    type AgentModelUsage,
} from './wire.ts'

export type AgentModelInvoker = (invocation: AgentModelInvocation) => Promise<BaseMessage>

// One inference endpoint a runner serves. A run names the route it needs and
// cannot supply an address or a credential.
export type AgentModelRoute = {
    open: (input: {
        model: AgentGraphModelSpec
        call: AgentGraphCall
        signal: AbortSignal
    }) => AgentModelInvoker
}

const textFlushMs = 40
const diagnosticProviderErrors = new Set([
    'MODEL_PROVIDER_RESPONSE_FAILED',
    'MODEL_PROVIDER_RESPONSE_INCOMPLETE',
    'context_length_exceeded',
    'internal_error',
    'invalid_function_parameters',
    'invalid_json_schema',
    'invalid_parameter',
    'invalid_request_error',
    'invalid_tool',
    'invalid_tool_schema',
    'invalid_type',
    'invalid_value',
    'model_not_found',
    'rate_limit_exceeded',
    'server_error',
    'unsupported_parameter',
    'unsupported_value',
])

const providerFailureDiagnostic = (error: unknown): Record<string, string> => {
    if (
        process.env.AGENT_TURN_TIMING_DEBUG !== 'true'
        || !(error instanceof Error)
    )
        return {}

    const details = error as Error & {
        code?: unknown
        type?: unknown
        param?: unknown
    }
    const cause = details.cause as { code?: unknown } | undefined
    const code = [details.code, cause?.code, details.message].find(value => typeof value === 'string' && diagnosticProviderErrors.has(value))
    const type = typeof details.type === 'string'
        && diagnosticProviderErrors.has(details.type)
        ? details.type
        : undefined
    const parameter = typeof details.param === 'string' ? /^(?:tools(?:\[\d{1,3}\])?(?:\.(?:parameters|name|type|strict))?|input|instructions|model|reasoning|text|service_tier|max_output_tokens|include|store|stream)/u.exec(details.param)?.[0] : undefined

    return {
        errorClass: details.constructor.name,
        ...(typeof code === 'string' && { code }),
        ...(type && { type }),
        ...(parameter && { parameter }),
    }
}

type Observation = {
    usage: AgentModelUsage
    providerRequestId: string
}

// The application authority prepares the receipt and authorizes spend before
// the request leaves this process, then records what happened to it.
export class AuthorizedModelCall {
    private callId?: string
    private buffered = ''
    private hasText = false
    private requestStartedAt?: number
    private timer?: ReturnType<typeof setTimeout>
    private delivery: Promise<void> = Promise.resolve()
    private textFailure?: { error: unknown }

    constructor(private readonly call: AgentGraphCall) {}

    async execute<T>(input: AgentModelCall<T>): Promise<T> {
        const begin = await this.call<AgentModelBegin>({
            operation: 'model-begin',
            requestKey: input.requestKey,
            estimatedUnits: input.estimatedUnits,
        })

        if (begin.status === 'completed')
            return begin.response as T

        const callId = begin.callId
        this.callId = callId
        let observation: Observation | undefined
        let observed: Promise<void> | undefined
        let result: T

        try {
            this.requestStartedAt = performance.now()
            result = await input.invoke((usage, providerRequestId) => {
                observation = {
                    usage,
                    providerRequestId,
                }
                observed ??= this.observe(callId, observation)
            })
        } catch (error) {
            clearTimeout(this.timer)
            this.timer = undefined
            this.buffered = ''
            await this.delivery
            await observed
            const code = await this.recordFailure(
                callId,
                error,
                observation,
            )

            throw new Error(code, { cause: error })
        }

        // Text belongs to the open call, so finish delivery before closing
        // the receipt. A failed projection cannot turn a result into a failed
        // provider request.
        this.deliver()
        await this.delivery
        await observed
        await this.call({
            operation: 'model-complete',
            callId,
            response: result,
            usage: observation?.usage ?? {},
            providerRequestId: observation?.providerRequestId ?? '',
        })

        if (this.textFailure)
            throw this.textFailure.error

        return result
    }

    async text(delta: string): Promise<void> {
        if (
            this.textFailure
            || !delta
        )
            return

        const first = !this.hasText
        this.hasText = true
        this.buffered += delta
        this.timer ??= setTimeout(() => this.deliver(), first ? 0 : textFlushMs)

        if (
            first
            && this.callId
            && this.requestStartedAt !== undefined
        )
            logAgentTurnTiming(
                'provider-first-text',
                { callId: this.callId },
                performance.now() - this.requestStartedAt,
            )
    }

    // Deliveries stay ordered and at most one is in flight, so a slow authority
    // makes the pieces larger instead of queueing more of them.
    private deliver(): void {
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
            || !this.callId
            || this.textFailure
        )
            return

        try {
            await this.call({
                operation: 'model-text',
                callId: this.callId,
                text,
            })
        } catch (error) {
            this.textFailure = { error }
        }
    }

    private async observe(
        callId: string,
        observation: Observation,
    ): Promise<void> {
        try {
            await this.call({
                operation: 'model-observe',
                callId,
                ...observation,
            })
        } catch {
            // Both terminal callbacks carry the latest measurement.
        }
    }

    private async recordFailure(
        callId: string,
        error: unknown,
        observation?: Observation,
    ): Promise<string> {
        const status = (error as { status?: number })?.status
        warn(
            '[AgentRuntime] Model request failed',
            {
                name: error instanceof Error ? error.name : 'Error',
                ...(status ? { status } : {}),
                ...providerFailureDiagnostic(error),
            },
        )

        const settled = await this.call<{ code: string }>({
            operation: 'model-fail',
            callId,
            ...(Number.isSafeInteger(status) ? { status } : {}),
            ...observation,
        })

        return settled.code
    }
}

type RouteDiscovery = (
    modelVersion: string,
    signal: AbortSignal,
) => Promise<string>

type PreparedRoute = {
    resolvedModelId: string
    needsPin: boolean
} | { error: unknown }

// The endpoint id one run sends its requests to. The read and any required
// discovery start while the admitted graph opens its checkpoint and prepares
// its input. The first request still commits the id and authorizes spend, and
// every id is checked against the route that serves it. A route without
// discovery serves only the id the application pinned before dispatch.
class PinnedModelRoute {
    private pinned?: string
    private readonly prepared: Promise<PreparedRoute>

    constructor(
        private readonly route: AgentHostedModelRoute,
        private readonly model: AgentGraphModelSpec,
        private readonly call: AgentGraphCall,
        discover: RouteDiscovery | undefined,
        signal: AbortSignal,
    ) {
        this.prepared = this.prepare(discover, signal)
    }

    readonly resolve = async (): Promise<string> => {
        if (this.pinned)
            return this.pinned

        const prepared = await this.prepared

        if ('error' in prepared)
            throw prepared.error

        let resolvedModelId = this.accept(prepared.resolvedModelId)

        if (prepared.needsPin) {
            const committed = await this.call<{ resolvedModelId: string }>({
                operation: 'model-route-resolved',
                resolvedModelId,
            })
            resolvedModelId = this.accept(committed.resolvedModelId)
        }

        this.pinned = resolvedModelId

        return resolvedModelId
    }

    private async prepare(
        discover: RouteDiscovery | undefined,
        signal: AbortSignal,
    ): Promise<PreparedRoute> {
        try {
            signal.throwIfAborted()
            const saved = await this.call<{ resolvedModelId?: string }>({ operation: 'model-route' })

            if (saved.resolvedModelId)
                return {
                    resolvedModelId: saved.resolvedModelId,
                    needsPin: false,
                }

            if (!discover)
                throw new Error('AGENT_MODEL_ROUTE_UNPINNED')

            try {
                return {
                    resolvedModelId: await discover(this.model.profile.modelVersion, signal),
                    needsPin: true,
                }
            } catch (error) {
                throw new Error('AGENT_MODEL_ROUTE_UNAVAILABLE', { cause: error })
            }
        } catch (error) {
            return { error }
        }
    }

    private accept(value: unknown): string {
        if (!isAgentRouteModelId(
            this.route,
            this.model.profile.modelVersion,
            value,
        ))
            throw new Error('AGENT_MODEL_ROUTE_INVALID')

        return value
    }
}

type ModelRouteOptions<Transport> = {
    transport?: Transport
    resolveModelId?: (modelVersion: string) => Promise<string>
}

// A supplied resolver replaces the route's own discovery.
const discovery = (
    options: ModelRouteOptions<unknown>,
    discover: RouteDiscovery,
): RouteDiscovery => {
    const resolve = options.resolveModelId

    return resolve ? async modelVersion => await resolve(modelVersion) : discover
}

// The run's profile must name the endpoint this route calls, so usage is
// priced at that endpoint's rate.
const assertRouteEndpoint = (
    route: AgentHostedModelRoute,
    model: AgentGraphModelSpec,
): void => {
    if (model.profile.inferenceProviderCalledByThePlatform !== AGENT_HOSTED_ROUTE_ENDPOINTS[route])
        throw new Error('AGENT_MODEL_ROUTE_ENDPOINT_MISMATCH')
}

// The Anthropic route sends reasoning effort only. Any other selection reaching
// it would otherwise be dropped without the user knowing.
const assertEffortOnly = (model: AgentGraphModelSpec): void => {
    if (
        model.reasoningMode !== undefined
        || model.reasoningVerbosity !== undefined
    )
        throw new Error('AGENT_MODEL_REASONING_CONTROL_UNSUPPORTED')
}

// Anthropic models through AWS Bedrock.
export const createBedrockModelRoute = (options: ModelRouteOptions<AgentBedrockTransport> = {}): AgentModelRoute => {
    const transport = options.transport ?? createAgentBedrockTransport()
    const discover = discovery(
        options,
        async (modelVersion, signal) => await bedrockInference.resolveModelId(
            'anthropic',
            modelVersion,
            signal,
        ),
    )

    return {
        open: ({
            model,
            call,
            signal,
        }) => {
            assertEffortOnly(model)
            const route = new PinnedModelRoute(
                AGENT_HOSTED_MODEL_ROUTES.anthropicBedrock,
                model,
                call,
                discover,
                signal,
            )

            return async invocation => {
                const authorized = new AuthorizedModelCall(call)
                const native = new AgentBedrockModel({
                    profile: model.profile,
                    maxTokens: model.maxTokens,
                    reasoningEffort: model.reasoningEffort,
                    transport,
                    resolveModelId: route.resolve,
                    calls: { execute: async input => await authorized.execute(input) },
                    onTextDelta: async text => await authorized.text(text),
                })

                return await native.bindTools(
                    invocation.tools,
                    {
                        ...(invocation.toolChoice === 'none' && { tool_choice: 'none' }),
                    },
                ).invoke(
                    invocation.messages,
                    {
                        signal,
                        emitText: invocation.emitText,
                    },
                )
            }
        },
    }
}

// The application pins the exact id of each OpenAI run before dispatch: the
// model version on the native route and the catalog's priced inference profile
// on Bedrock. These routes never look for another id.
const createOpenAIResponsesRoute = (
    route: Exclude<AgentHostedModelRoute, 'bedrock'>,
    transport: AgentOpenAITransport,
): AgentModelRoute => ({
    open: ({
        model,
        call,
        signal,
    }) => {
        assertRouteEndpoint(route, model)
        const pinned = new PinnedModelRoute(
            route,
            model,
            call,
            undefined,
            signal,
        )

        return async invocation => {
            const authorized = new AuthorizedModelCall(call)
            const native = new AgentOpenAIModel({
                endpoint: AGENT_HOSTED_ROUTE_ENDPOINTS[route] as AgentOpenAIEndpoint,
                profile: model.profile,
                maxTokens: model.maxTokens,
                reasoningEffort: model.reasoningEffort,
                reasoningMode: model.reasoningMode,
                reasoningVerbosity: model.reasoningVerbosity,
                transport,
                resolveModelId: pinned.resolve,
                calls: { execute: async input => await authorized.execute(input) },
                onTextDelta: async text => await authorized.text(text),
            })

            return await native.bindTools(
                invocation.tools,
                {
                    ...(invocation.toolChoice !== undefined && { tool_choice: invocation.toolChoice }),
                },
            ).invoke(
                invocation.messages,
                {
                    signal,
                    emitText: invocation.emitText,
                },
            )
        }
    },
})

type OpenAIRouteOptions = { transport?: AgentOpenAITransport }

// OpenAI models through OpenAI's own Responses API.
export const createOpenAIModelRoute = (options: OpenAIRouteOptions = {}): AgentModelRoute => createOpenAIResponsesRoute(
    AGENT_HOSTED_MODEL_ROUTES.openai,
    options.transport ?? createOpenAITransport(),
)

// OpenAI models through the Responses API that AWS Bedrock Runtime serves.
export const createOpenAIBedrockModelRoute = (options: OpenAIRouteOptions = {}): AgentModelRoute => createOpenAIResponsesRoute(
    AGENT_HOSTED_MODEL_ROUTES.openaiBedrock,
    options.transport ?? createOpenAIBedrockTransport(),
)
