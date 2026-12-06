import {
    createHash,
    randomBytes,
} from 'node:crypto'
import {
    DEFAULT_AGENT_ATTEMPT_HEARTBEAT,
    type AgentAttemptHeartbeat,
    type AiModel,
} from '@lixpi/constants'
import {
    headers,
    type Msg,
    type NatsConnection,
} from '@nats-io/transport-node'
import {
    type BaseMessage,
} from '@langchain/core/messages'
import {
    type RunnableConfig,
} from '@langchain/core/runnables'
import {
    type convertToOpenAITool,
} from '@langchain/core/utils/function_calling'
import {
    MemorySaver,
    type ChannelVersions,
    type Checkpoint,
    type CheckpointListOptions,
    type CheckpointMetadata,
    type PendingWrite,
} from '@langchain/langgraph-checkpoint'
import {
    type PreparedStructuredVlmRequest,
    type VlmCallResult,
} from './structured-vlm/contract.ts'
import {
    type MediaWorkflowCallback,
    type MediaWorkflowInput,
    type MediaWorkflowOutcome,
} from './media/contract.ts'

// The contract between the application authority and the runner that executes
// the built-in agent. The runner owns execution and provider calls. Every
// application effect is a callback the authority checks against its own state.

export type AgentGraphToolSpec = {
    name: string
    description: string
    schema: Record<string, unknown>
}

export type AgentModelProfile = Pick<AiModel, 'model' | 'modelVersion' | 'contextWindow' | 'maxCompletionSize' | 'inferenceCapabilities' | 'reasoningGenerationControls'> & {
    inferenceProviderCalledByThePlatform: string
}

export type AgentScratchFile = {
    path: string
    content: string
    revision: number
    updatedAt: string
}

export type AgentScopedBackendPorts = {
    list: () => Promise<Array<Omit<AgentScratchFile, 'content'> & { size: number }>>
    read: (path: string) => Promise<AgentScratchFile | undefined>
    write: (
        path: string,
        content: string,
        expectedRevision: number,
    ) => Promise<void>
    assertCurrent: () => Promise<void>
}

// `route` names the inference endpoint a runner must serve to accept the run.
// Each reasoning field is a selection from the profile's controls. A route that
// cannot send a field rejects the run instead of dropping it.
export type AgentGraphModelSpec = {
    route: string
    profile: AgentModelProfile
    maxTokens: number
    reasoningEffort?: string
    reasoningMode?: string
    reasoningVerbosity?: string
}

export type AgentGraphSpec = {
    checkpointThreadId: string
    heartbeat?: AgentAttemptHeartbeat
    skillSources?: readonly string[]
    systemPrompt: string
    pinnedContext: string
    multiStep: boolean
    maxGraphSteps: number
}

export type AgentEnvironment = {
    participantKey: string
    isolation: 'shared' | 'dedicated'
}

export type AgentEnvironmentControl = {
    kind: 'agent-environment-prepare' | 'agent-environment-confirm' | 'agent-environment-release'
    environment: AgentEnvironment
}

export const isAgentEnvironment = (value: unknown): value is AgentEnvironment => {
    const target = value as Partial<AgentEnvironment> | undefined

    return typeof target?.participantKey === 'string'
        && /^[a-f0-9]{64}$/u.test(target.participantKey)
        && (target.isolation === 'shared' || target.isolation === 'dedicated')
}

export type AgentGraphManifest = AgentGraphSpec & {
    kind: 'agent'
    environment: AgentEnvironment
    model: AgentGraphModelSpec
    tools: AgentGraphToolSpec[]
    toolListAuthorization?: true
    privateSandboxLaunchRequestId?: string
}

export type AgentInputSpec = {
    checkpointThreadId: string
    heartbeat?: AgentAttemptHeartbeat
    question: string
    answer?: {
        interruptId: string
        text: string
    }
}

export type AgentInputManifest = AgentInputSpec & {
    kind: 'input'
    environment: AgentEnvironment
}

export type RunnerInferenceRequest =
    | {
        operation: 'media-workflow'
        input: MediaWorkflowInput
    }
    | {
        operation: 'structured-vlm'
        input: PreparedStructuredVlmRequest
    }
    | {
        operation: 'provider-verification-start'
        input: { callbackUrl: string }
    }
    | {
        operation: 'provider-verification-exchange'
        input: { resultToken: string }
    }
    | {
        operation: 'stability-image'
        input: {
            modelVersion: string
            prompt: string
            imageSize: string
            seed: number
        }
    }
    | {
        operation: 'bedrock-model-route'
        input: {
            provider: 'anthropic' | 'stability'
            modelVersion: string
        }
    }
    | {
        operation: 'pipeline-prompt'
        input: {
            model: AgentGraphModelSpec
            resolvedModelId: string
            messages: BaseMessage[]
        }
    }

export type AgentInferenceManifest = {
    kind: 'inference'
    route: string
    request: RunnerInferenceRequest
    heartbeat?: AgentAttemptHeartbeat
}

export type AgentManifest = AgentGraphManifest | AgentInputManifest | AgentInferenceManifest

export type AgentInputOutcome = {
    interruptId?: string
    answer?: string
}

export type AgentRunResult =
    | { messages: BaseMessage[] }
    | { input: AgentInputOutcome }
    | { inference: RunnerInferenceResult }

export type RunnerInferenceResult =
    | {
        operation: 'media-workflow'
        value: MediaWorkflowOutcome
    }
    | {
        operation: 'structured-vlm'
        value: VlmCallResult
    }
    | {
        operation: 'provider-verification-start'
        value: ProviderVerificationFailure | {
            status: 'completed'
            verificationUrl: string
            providerSessionToken: string
            expiresAt?: number
        }
    }
    | {
        operation: 'provider-verification-exchange'
        value: ProviderVerificationFailure | {
            status: 'completed'
            subjectHandle: string
            expiresAt?: number
        }
    }
    | {
        operation: 'stability-image'
        value: StabilityInferenceResult
    }
    | {
        operation: 'bedrock-model-route'
        value: { resolvedModelId: string }
    }
    | {
        operation: 'pipeline-prompt'
        value: {
            status: 'completed'
            prompt: string
        } | { status: 'invalid-output' }
    }

export type ProviderVerificationFailure =
    | { status: 'not-configured' }
    | { status: 'invalid-input' }
    | { status: 'unavailable' }
    | {
        status: 'failed'
        detail: string
    }

export type StabilityInferenceResult =
    | {
        status: 'completed'
        output: {
            imageBase64: string
            seed: number
            providerRequestId: string
            filtered: boolean
        }
    }
    | {
        status: 'rejected'
        httpStatusCode: number
    }
    | { status: 'unknown' }
    | { status: 'not-submitted' }

export type RunnerInferenceRoute = (
    request: RunnerInferenceRequest,
    call: AgentGraphCall,
    signal: AbortSignal,
) => Promise<RunnerInferenceResult>

export type AgentModelUsage = {
    promptTokens?: number
    completionTokens?: number
    cachedTokens?: number
}

export type RunnerInferenceUsage = AgentModelUsage & { reasoningTokens?: number }

export type RunnerInferenceCallback =
    | MediaWorkflowCallback
    | {
        operation: 'inference-model-receipt'
        callback: AgentModelReceiptCallback
    }
    | {
        operation: 'inference-begin'
        callId: string
        estimatedUnits: number
    }
    | {
        operation: 'inference-text'
        text: string
    }
    | {
        operation: 'inference-result'
        result: RunnerInferenceResult
    }
    | {
        operation: 'inference-settle'
        callId: string
        outcome: 'succeeded' | 'failed' | 'not-submitted'
        status?: number
        usage?: RunnerInferenceUsage
        providerRequestId?: string
    }

export type AgentModelBegin =
    | {
        status: 'submitted'
        callId: string
    }
    | {
        status: 'completed'
        response: unknown
    }

export type AgentModelReceiptCallback =
    | {
        operation: 'model-begin'
        requestKey: string
        estimatedUnits: number
    }
    | {
        operation: 'model-observe'
        callId: string
        usage: AgentModelUsage
        providerRequestId: string
    }
    | {
        operation: 'model-complete'
        callId: string
        response: unknown
        usage: AgentModelUsage
        providerRequestId: string
    }
    | {
        operation: 'model-fail'
        callId: string
        status?: number
        usage?: AgentModelUsage
        providerRequestId?: string
    }

export type AgentGraphCallback =
    | { operation: 'admit-run' | 'assert-current' | 'seed' | 'before-tool' | 'scratch-list' }
    | {
        operation: 'consume-tool-budget'
        name: string
        callId: string
    }
    | {
        operation: 'before-model'
        messages: BaseMessage[]
    }
    | {
        operation: 'invoke-model'
        messages: BaseMessage[]
        tools: ReturnType<typeof convertToOpenAITool>[]
        toolChoice?: string
        emitText?: boolean
    }
    | { operation: 'model-route' }
    | {
        operation: 'model-route-resolved'
        resolvedModelId: string
    }
    | AgentModelReceiptCallback
    | {
        operation: 'model-text'
        callId: string
        text: string
    }
    | {
        operation: 'authorize-tool'
        name: string
        input: Record<string, unknown>
    }
    | {
        operation: 'authorize-tool-list'
        names: string[]
    }
    | {
        operation: 'invoke-tool'
        name: string
        input: Record<string, unknown>
        callId: string
    }
    | {
        operation: 'scratch-read'
        path: string
    }
    | {
        operation: 'scratch-write'
        path: string
        content: string
        revision: number
    }
    | {
        operation: 'checkpoint-read'
        config: RunnableConfig
    }
    | {
        operation: 'checkpoint-list'
        config: RunnableConfig
        options?: CheckpointListOptions
    }
    | {
        operation: 'checkpoint-put'
        config: RunnableConfig
        checkpoint: Checkpoint
        metadata: CheckpointMetadata
        versions: ChannelVersions
    }
    | {
        operation: 'checkpoint-writes'
        config: RunnableConfig
        writes: PendingWrite[]
        taskId: string
    }
    | RunnerInferenceCallback

export type AgentGraphCall = <T>(callback: AgentGraphCallback) => Promise<T>

export type AgentModelInvocation = Extract<AgentGraphCallback, { operation: 'invoke-model' }>

export const isAnthropicBedrockModelId = (value: unknown): value is string =>
    typeof value === 'string' && /^(?:[a-z]{2,8}\.)?anthropic\.claude[-a-z0-9.:]{1,160}$/iu.test(value)

// The hosted routes a runner can serve for the built-in agent. Each route
// names one endpoint, so usage is priced at the rate of the endpoint called.
export const AGENT_HOSTED_MODEL_ROUTES = {
    anthropicBedrock: 'bedrock',
    openai: 'openai',
    openaiBedrock: 'openai-bedrock',
} as const

export type AgentHostedModelRoute = typeof AGENT_HOSTED_MODEL_ROUTES[keyof typeof AGENT_HOSTED_MODEL_ROUTES]

// The inference provider a model profile must name for each hosted route.
export const AGENT_HOSTED_ROUTE_ENDPOINTS: Readonly<Record<AgentHostedModelRoute, string>> = {
    bedrock: 'aws-bedrock',
    openai: 'openai',
    'openai-bedrock': 'aws-bedrock',
}

const openAIModelVersionPattern = /^[a-z0-9][a-z0-9._-]{0,127}$/u

// An OpenAI model id names the model itself. On Bedrock Runtime the agent calls
// an inference profile, which prefixes it with a scope such as `us.` or `global.`.
export const isOpenAIModelVersion = (value: unknown): value is string =>
    typeof value === 'string' && openAIModelVersionPattern.test(value) && !value.includes('..')

// The endpoint id a route may pin for a model. A route never accepts an id
// that names another vendor, a different model than the profile selected or,
// on Bedrock, a bare foundation model instead of an inference profile.
export const isAgentRouteModelId = (
    route: AgentHostedModelRoute,
    modelVersion: string,
    value: unknown,
): value is string => {
    if (typeof value !== 'string')
        return false

    switch (route) {
        case 'bedrock':
            return isAnthropicBedrockModelId(value)
        case 'openai':
            return isOpenAIModelVersion(modelVersion) && value === modelVersion
        case 'openai-bedrock':
            return isOpenAIModelVersion(modelVersion) && /^[a-z][a-z0-9-]{0,15}\.openai\.(.+)$/u.exec(value)?.[1] === modelVersion
    }
}

export const isTerminalRunnerCallback = (callback: AgentGraphCallback): boolean =>
    callback.operation === 'model-complete'
        || callback.operation === 'model-fail'
        || callback.operation === 'inference-settle'
        || callback.operation === 'inference-result'
        || callback.operation === 'media-record-usage'
        || callback.operation === 'media-complete-usage'
        || callback.operation === 'media-image-cleanup'
        || callback.operation === 'media-fail-requests'
        || (callback.operation === 'inference-model-receipt'
        && (callback.callback?.operation === 'model-complete' || callback.callback?.operation === 'model-fail'))

export const requiresRunnerSettlementAcknowledgement = (callback: AgentGraphCallback): boolean => {
    if (callback.operation !== 'inference-result')
        return isTerminalRunnerCallback(callback)

    const operation = callback.result.operation

    return operation !== 'structured-vlm'
        && operation !== 'provider-verification-start'
        && operation !== 'provider-verification-exchange'
        && operation !== 'bedrock-model-route'
        && operation !== 'pipeline-prompt'
}

export const scopedCheckpointConfig = (
    threadId: string,
    input: RunnableConfig,
): RunnableConfig => {
    const config = input?.configurable ?? {}

    if (
        config.thread_id !== threadId
        || (config.checkpoint_ns !== undefined && (typeof config.checkpoint_ns !== 'string' || config.checkpoint_ns.length > 1024))
        || (config.checkpoint_id !== undefined && (typeof config.checkpoint_id !== 'string' || config.checkpoint_id.length > 1024))
    )
        throw new Error('AGENT_CHECKPOINT_THREAD_ACCESS_DENIED')

    return {
        configurable: {
            thread_id: threadId,
            ...(config.checkpoint_ns !== undefined && { checkpoint_ns: config.checkpoint_ns }),
            ...(config.checkpoint_id !== undefined && { checkpoint_id: config.checkpoint_id }),
        },
    }
}

const serializer = new MemorySaver().serde
const messageConstructors = new Set([
    'AIMessage',
    'AIMessageChunk',
    'ChatMessage',
    'ChatMessageChunk',
    'FunctionMessage',
    'FunctionMessageChunk',
    'HumanMessage',
    'HumanMessageChunk',
    'RemoveMessage',
    'SystemMessage',
    'SystemMessageChunk',
    'ToolMessage',
    'ToolMessageChunk',
])

const graphDataNeedsRevival = (root: unknown): boolean => {
    const pending: Array<{
        value: unknown
        depth: number
    }> = [{
        value: root,
        depth: 0,
    }]
    let needsRevival = false

    while (pending.length) {
        const {
            value,
            depth,
        } = pending.pop()!

        if (depth > 96)
            throw new Error('CONVERSATION_GRAPH_PAYLOAD_DEPTH')

        if (
            !value
            || typeof value !== 'object'
        )
            continue

        if (Array.isArray(value)) {
            for (const item of value)
                pending.push({
                    value: item,
                    depth: depth + 1,
                })

            continue
        }

        const object = value as Record<string, unknown>

        if (Object.hasOwn(object, '__proto__'))
            throw new Error('CONVERSATION_GRAPH_PAYLOAD_INVALID')

        if (
            object.lc === 1
            && (object.type !== 'constructor' || !Array.isArray(object.id) || object.id.length !== 3 || object.id[0] !== 'langchain_core' || object.id[1] !== 'messages' || !messageConstructors.has(object.id[2]))
        )
            throw new Error('CONVERSATION_GRAPH_CONSTRUCTOR_UNSUPPORTED')

        needsRevival ||= object.lc === 1 || object.lc === 2

        for (const property of Object.values(object))
            pending.push({
                value: property,
                depth: depth + 1,
            })
    }

    return needsRevival
}

export const encodeAgentGraphFrame = async (
    value: object,
    limit: number,
): Promise<Uint8Array> => {
    const [type, bytes] = await serializer.dumpsTyped(value)

    if (
        type !== 'json'
        || !bytes.length
        || bytes.length > limit
    )
        throw new Error('CONVERSATION_GRAPH_PAYLOAD_LIMIT')

    return bytes
}

export const decodeAgentGraphFrame = async (
    bytes: Uint8Array,
    limit: number,
): Promise<Record<string, unknown>> => {
    if (
        !bytes.length
        || bytes.length > limit
    )
        throw new Error('CONVERSATION_GRAPH_PAYLOAD_LIMIT')

    const json = Buffer.from(
        bytes.buffer,
        bytes.byteOffset,
        bytes.byteLength,
    ).toString('utf8')
    const parsed: unknown = JSON.parse(json)
    // The checkpoint codec only revives lc:1 and lc:2 objects. Plain JSON
    // already has the same representation after the full structural check.
    const value = graphDataNeedsRevival(parsed) ? await serializer.loadsTyped('json', json) : parsed

    if (
        !value
        || typeof value !== 'object'
        || Array.isArray(value)
    )
        throw new Error('CONVERSATION_GRAPH_PAYLOAD_INVALID')

    return value as Record<string, unknown>
}

export const createAgentGraphNonce = (): string => randomBytes(24).toString('hex')

export const validAgentGraphNonce = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9]{48}$/u.test(value)

export const graphDeadlineMs = 20 * 60 * 1000
export const graphDispatchLifetimeMs = 30_000
export const maxCallbacks = 65_536
export const maxToolAuthorizationNames = 512
// The application accepts up to 16 normalized images of 3.75 MB each. Their
// base64 can fill 80 MB before the surrounding messages and checkpoint data.
export const maxGraphFrameBytes = 96 * 1024 * 1024
export const graphSettlementTimeoutMs = 12_000

export type GraphOutcome<T> = {
    ok: true
    value: T
} | {
    ok: false
    error: unknown
}

export type AgentGraphExit = {
    nonce: string
    executionNonce?: string
    exitedAt: number
}

// A runtime failure that no application callback caused. The code is bounded
// so a runner can only select an error, never author one.
export const agentGraphFailureCode = (error: unknown): string | undefined => {
    for (
        let depth = 0;
        depth < 12
        && error instanceof Error;
        depth++
    ) {
        const code = error.message.split(':')[0]!

        if (validAgentGraphFailureCode(code))
            return code

        error = error.cause
    }

    return undefined
}

export const validAgentGraphFailureCode = (value: unknown): value is string => typeof value === 'string'
    && /^(?:AGENT|MODEL)_[A-Z_]{1,80}$/u.test(value)
    && !value.startsWith('AGENT_BUDGET')

export const graphHeartbeat = (settings: AgentAttemptHeartbeat | undefined): AgentAttemptHeartbeat => {
    if (
        !settings
        || !Number.isSafeInteger(settings.intervalMs)
        || settings.intervalMs < 1
        || !Number.isSafeInteger(settings.missedThreshold)
        || settings.missedThreshold < 1
        || settings.intervalMs * settings.missedThreshold > 2_147_483_647
    )
        return DEFAULT_AGENT_ATTEMPT_HEARTBEAT

    return settings
}

export const sendInterval = (heartbeat: AgentAttemptHeartbeat): number => heartbeat.missedThreshold === 1
    ? Math.max(
        1,
        Math.floor(heartbeat.intervalMs / 2),
    )
    : heartbeat.intervalMs

export const sequence = (value: unknown): value is number => typeof value === 'number'
    && Number.isSafeInteger(value)
    && value >= 1
    && value <= maxCallbacks

const protocolVersion = 3
const partHeader = 'Lixpi-Graph-Part'
const partLifetimeMs = 30_000
const maxAssemblies = 64
const maxBufferedBytes = 2 * maxGraphFrameBytes
let bufferedBytes = 0

// Reserve room for the part header inside the broker's message limit.
const partBytes = (connection: NatsConnection): number => Math.min(connection.info?.max_payload ?? 1024 * 1024, 1024 * 1024) - 1024

// A frame larger than one broker message travels as ordered, hashed parts on
// the same scoped subject. Receivers rebuild it before decoding anything.
export const publishGraphFrame = async (
    connection: NatsConnection,
    subject: string,
    frame: object,
): Promise<void> => {
    const bytes = await encodeAgentGraphFrame(
        {
            protocolVersion,
            ...frame,
        },
        maxGraphFrameBytes,
    )
    const size = partBytes(connection)

    if (size <= 0)
        throw new Error('CONVERSATION_GRAPH_BROKER_PAYLOAD_LIMIT')

    if (bytes.length <= size) {
        connection.publish(subject, bytes)

        return
    }

    const id = randomBytes(16).toString('hex')
    const hash = createHash('sha256').update(bytes).digest('hex')
    const count = Math.ceil(bytes.length / size)

    for (let index = 0; index < count; index++) {
        const part = headers()
        part.set(
            partHeader,
            [id, index, count, bytes.length, hash].join('.'),
        )
        connection.publish(
            subject,
            bytes.subarray(index * size, (index + 1) * size),
            { headers: part },
        )
    }
}

type Assembly = {
    parts: Uint8Array[]
    received: number
    count: number
    total: number
    hash: string
    expiry: ReturnType<typeof setTimeout>
}

type FrameData = {
    bytes: Uint8Array
    release?: () => void
}

// Owns the partial frames of one subscription. Parts of one frame arrive in
// order from one publisher, so a gap discards the frame.
export class GraphFrameReader {
    private readonly assemblies = new Map<string, Assembly>()
    private buffered = 0
    private closed = false

    constructor(private readonly nonce?: string) {}

    async read(message: Pick<Msg, 'data' | 'headers'>): Promise<Record<string, unknown> | undefined> {
        if (this.closed)
            return undefined

        // Collection is synchronous so concurrent deliveries keep their order.
        const data = this.collect(message)

        if (!data)
            return undefined

        try {
            const frame = await decodeAgentGraphFrame(data.bytes, maxGraphFrameBytes)

            return !this.closed
                && frame.protocolVersion === protocolVersion
                && validAgentGraphNonce(frame.nonce)
                && (this.nonce === undefined || this.nonce === frame.nonce)
                ? frame
                : undefined
        } catch {
            return undefined
        } finally {
            data.release?.()
        }
    }

    close(): void {
        this.closed = true

        for (const [id, assembly] of this.assemblies)
            this.discard(id, assembly)
    }

    private collect(message: Pick<Msg, 'data' | 'headers'>): FrameData | undefined {
        const header = message.headers?.get(partHeader)

        if (!header)
            return { bytes: message.data }

        const match = /^([a-f0-9]{32})\.(\d{1,6})\.(\d{1,6})\.(\d{1,9})\.([a-f0-9]{64})$/u.exec(header)

        if (!match)
            return undefined

        const id = match[1]!
        const index = Number(match[2])
        const count = Number(match[3])
        const total = Number(match[4])
        const hash = match[5]!
        let assembly = this.assemblies.get(id)

        if (!assembly) {
            if (
                index !== 0
                || count < 2
                || !message.data.length
                || total > maxGraphFrameBytes
                || count > total
                || this.assemblies.size >= maxAssemblies
            )
                return undefined

            const expiry = setTimeout(() => {
                const pending = this.assemblies.get(id)

                if (pending)
                    this.discard(id, pending)
            }, partLifetimeMs)
            expiry.unref()
            assembly = {
                parts: [],
                received: 0,
                count,
                total,
                hash,
                expiry,
            }
            this.assemblies.set(id, assembly)
        }

        if (
            index !== assembly.parts.length
            || count !== assembly.count
            || total !== assembly.total
            || hash !== assembly.hash
            || !message.data.length
            || assembly.received + message.data.length > assembly.total
            || this.buffered + message.data.length > maxGraphFrameBytes
            || bufferedBytes + message.data.length > maxBufferedBytes
        ) {
            this.discard(id, assembly)

            return undefined
        }

        assembly.parts.push(message.data)
        assembly.received += message.data.length
        this.buffered += message.data.length
        bufferedBytes += message.data.length

        if (assembly.parts.length < assembly.count)
            return undefined

        this.remove(id, assembly)
        const bytes = Buffer.concat(assembly.parts, assembly.received)
        assembly.parts.length = 0

        if (
            bytes.length !== assembly.total
            || createHash('sha256').update(bytes).digest('hex') !== assembly.hash
        ) {
            this.release(assembly.received)

            return undefined
        }

        return {
            bytes,
            release: () => this.release(assembly.received),
        }
    }

    private discard(
        id: string,
        assembly: Assembly,
    ): void {
        this.remove(id, assembly)
        this.release(assembly.received)
    }

    private remove(
        id: string,
        assembly: Assembly,
    ): void {
        this.assemblies.delete(id)
        clearTimeout(assembly.expiry)
    }

    private release(bytes: number): void {
        this.buffered -= bytes
        bufferedBytes -= bytes
    }
}
