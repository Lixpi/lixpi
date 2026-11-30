import {
    BaseChatModel,
    type BindToolsInput,
} from '@langchain/core/language_models/chat_models'
import {
    type BaseMessage,
} from '@langchain/core/messages'
import {
    type ChatResult,
} from '@langchain/core/outputs'
import {
    type RunnableConfig,
} from '@langchain/core/runnables'
import { DynamicStructuredTool } from '@langchain/core/tools'
import { convertToOpenAITool } from '@langchain/core/utils/function_calling'
import {
    BaseCheckpointSaver,
    type ChannelVersions,
    type Checkpoint,
    type CheckpointListOptions,
    type CheckpointMetadata,
    type CheckpointTuple,
    type PendingWrite,
} from '@langchain/langgraph-checkpoint'
import {
    type AgentBedrockCallOptions,
} from './agent-bedrock-model.ts'
import { AgentToolInvocation } from './agent-tool-invocation.ts'
import { safePath as isAgentGraphPath } from './agent-harness.ts'
import {
    type ConversationGraphInvocation,
    type ConversationGraphOwnerPorts,
} from './conversation-graph-driver.ts'

type ToolSpec = {
    name: string
    description: string
    schema: Record<string, unknown>
}

export type ConversationGraphManifest = Omit<ConversationGraphInvocation, 'signal' | 'pinnedContext' | 'host'> & {
    pinnedContext: string
    contextWindow: number
    maxTokens: number
    tools: ToolSpec[]
}

type GraphModelOptions = AgentBedrockCallOptions & {
    graphTools?: ReturnType<typeof convertToOpenAITool>[]
    graphToolChoice?: string
}

export type ConversationGraphCallback =
    | { operation: 'assert-current' | 'seed' | 'before-tool' | 'scratch-list' }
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
        tools: NonNullable<GraphModelOptions['graphTools']>
        toolChoice?: string
        emitText?: boolean
    }
    | {
        operation: 'authorize-tool'
        name: string
        input: Record<string, unknown>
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

export type ConversationGraphCall = <T>(callback: ConversationGraphCallback) => Promise<T>

export const describeConversationGraph = (
    invocation: ConversationGraphInvocation,
    owner: ConversationGraphOwnerPorts,
): ConversationGraphManifest => {
    const {
        signal: _signal,
        host: _host,
        pinnedContext,
        ...manifest
    } = invocation

    return {
        ...manifest,
        pinnedContext: typeof pinnedContext === 'string' ? pinnedContext : pinnedContext(),
        contextWindow: owner.model.profile.contextWindow,
        maxTokens: owner.model.maxTokens,
        tools: owner.tools.map(tool => {
            if (
                !('name' in tool)
                || !('schema' in tool)
            )
                throw new Error('CONVERSATION_GRAPH_TOOL_UNSUPPORTED')

            const { function: descriptor } = convertToOpenAITool(tool)

            return {
                name: tool.name,
                description: descriptor.description ?? '',
                schema: descriptor.parameters as Record<string, unknown>,
            }
        }),
    }
}

const scopedCheckpointConfig = (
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

export const applyConversationGraphCallback = async (
    owner: ConversationGraphOwnerPorts,
    invocation: ConversationGraphInvocation,
    callback: ConversationGraphCallback,
    toolPermits: Map<string, string>,
): Promise<unknown> => {
    invocation.signal.throwIfAborted()
    await owner.assertCurrent()
    invocation.signal.throwIfAborted()
    const scoped = (input: RunnableConfig) => scopedCheckpointConfig(invocation.checkpointThreadId, input)

    switch (callback.operation) {
        case 'assert-current':
            return undefined
        case 'seed':
            return await owner.seed()
        case 'before-model':
            return (await owner.beforeModel?.(callback.messages)) ?? callback.messages
        case 'invoke-model':
            return await owner.model.bindTools(
                callback.tools,
                {
                    ...(callback.toolChoice === 'none' && { tool_choice: 'none' }),
                },
            ).invoke(
                callback.messages,
                {
                    signal: invocation.signal,
                    emitText: callback.emitText,
                },
            )
        case 'authorize-tool':
            return await owner.authorizeTool(callback.name, callback.input)
        case 'invoke-tool': {
            const tool = owner.tools.find(candidate => 'name' in candidate && candidate.name === callback.name)

            if (
                !tool
                || !('invoke' in tool)
                || typeof tool.invoke !== 'function'
                || typeof callback.callId !== 'string'
                || !callback.callId.length
                || callback.callId.length > 256
                || toolPermits.get(callback.callId) !== callback.name
            )
                throw new Error('AGENT_TOOL_SCOPE_DENIED')

            toolPermits.set(callback.callId, '')

            if (!(await owner.authorizeTool(callback.name, callback.input)))
                throw new Error('AGENT_TOOL_SCOPE_DENIED')

            return await AgentToolInvocation.run(callback.callId, async () => await tool.invoke(callback.input))
        }
        case 'before-tool':
            return await owner.beforeTool?.()
        case 'consume-tool-budget': {
            if (
                typeof callback.name !== 'string'
                || callback.name.length > 128
                || typeof callback.callId !== 'string'
                || !callback.callId.length
                || callback.callId.length > 256
                || toolPermits.has(callback.callId)
            )
                throw new Error('AGENT_TOOL_SCOPE_DENIED')

            const externalTool = owner.tools.some(tool => 'name' in tool && tool.name === callback.name)

            if (externalTool)
                toolPermits.set(callback.callId, '')

            try {
                await owner.consumeToolBudget(callback.name, callback.callId)
            } catch (error) {
                toolPermits.delete(callback.callId)

                throw error
            }

            if (externalTool)
                toolPermits.set(callback.callId, callback.name)

            return undefined
        }
        case 'scratch-list':
            await owner.scratch.assertCurrent()

            return await owner.scratch.list()
        case 'scratch-read':
            if (!isAgentGraphPath(callback.path))
                throw new Error('CONVERSATION_GRAPH_SCRATCH_SCOPE_DENIED')

            await owner.scratch.assertCurrent()

            return await owner.scratch.read(callback.path)
        case 'scratch-write':
            if (
                !isAgentGraphPath(callback.path)
                || !callback.path.startsWith('/scratch/')
                || typeof callback.content !== 'string'
                || callback.content.length > 256_000
                || !Number.isSafeInteger(callback.revision)
                || callback.revision < 0
            )
                throw new Error('CONVERSATION_GRAPH_SCRATCH_SCOPE_DENIED')

            await owner.scratch.assertCurrent()

            return await owner.scratch.write(
                callback.path,
                callback.content,
                callback.revision,
            )
        case 'checkpoint-read':
            return await owner.checkpointer.getTuple(
                scoped(callback.config),
            )
        case 'checkpoint-list': {
            const items: CheckpointTuple[] = []
            const options: CheckpointListOptions = {
                limit: Math.min(callback.options?.limit ?? 32, 32),
                ...(callback.options?.before && { before: scoped(callback.options.before) }),
                ...(callback.options?.filter && { filter: callback.options.filter }),
            }

            for await (const tuple of owner.checkpointer.list(
                scoped(callback.config),
                options,
            ))
                items.push(tuple)

            return items
        }
        case 'checkpoint-put':
            return await owner.checkpointer.put(
                scoped(callback.config),
                callback.checkpoint,
                callback.metadata,
                callback.versions,
            )
        case 'checkpoint-writes':
            return await owner.checkpointer.putWrites(
                scoped(callback.config),
                callback.writes,
                callback.taskId,
            )
        default:
            throw new Error('CONVERSATION_GRAPH_CALLBACK_UNSUPPORTED')
    }
}

class ConversationGraphModel extends BaseChatModel<GraphModelOptions> {
    readonly profile: { contextWindow: number }
    readonly maxTokens: number

    constructor(
        manifest: ConversationGraphManifest,
        private readonly call: ConversationGraphCall,
    ) {
        super({
            maxRetries: 0,
            cache: false,
        })
        this.profile = { contextWindow: manifest.contextWindow }
        this.maxTokens = manifest.maxTokens
    }

    _llmType(): string {
        return 'lixpi-scoped-graph-model'
    }

    override get callKeys(): string[] {
        return [...super.callKeys, 'graphTools', 'graphToolChoice', 'emitText']
    }

    override bindTools(
        tools: BindToolsInput[],
        options: Partial<GraphModelOptions> = {},
    ) {
        return this.withConfig({
            graphTools: tools.map(tool => convertToOpenAITool(tool)),
            graphToolChoice: options.tool_choice,
        })
    }

    async _generate(
        messages: BaseMessage[],
        options: this['ParsedCallOptions'],
    ): Promise<ChatResult> {
        const message = await this.call<BaseMessage>({
            operation: 'invoke-model',
            messages,
            tools: options.graphTools ?? [],
            toolChoice: options.graphToolChoice,
            emitText: options.emitText,
        })

        return { generations: [{
            text: message.text,
            message,
        }] }
    }
}

class ConversationGraphCheckpoint extends BaseCheckpointSaver {
    constructor(
        private readonly threadId: string,
        private readonly call: ConversationGraphCall,
    ) {
        super()
    }

    override async getTuple(config: RunnableConfig): Promise<CheckpointTuple | undefined> {
        return await this.call({
            operation: 'checkpoint-read',
            config: scopedCheckpointConfig(this.threadId, config),
        })
    }

    override async *list(
        config: RunnableConfig,
        options?: CheckpointListOptions,
    ): AsyncGenerator<CheckpointTuple> {
        yield* await this.call<CheckpointTuple[]>({
            operation: 'checkpoint-list',
            config: scopedCheckpointConfig(this.threadId, config),
            ...(options && { options: {
                ...options,
                ...(options.before && { before: scopedCheckpointConfig(this.threadId, options.before) }),
            } }),
        })
    }

    override async put(
        config: RunnableConfig,
        checkpoint: Checkpoint,
        metadata: CheckpointMetadata,
        versions: ChannelVersions,
    ): Promise<RunnableConfig> {
        return await this.call({
            operation: 'checkpoint-put',
            config: scopedCheckpointConfig(this.threadId, config),
            checkpoint,
            metadata,
            versions,
        })
    }

    override async putWrites(
        config: RunnableConfig,
        writes: PendingWrite[],
        taskId: string,
    ): Promise<void> {
        await this.call({
            operation: 'checkpoint-writes',
            config: scopedCheckpointConfig(this.threadId, config),
            writes,
            taskId,
        })
    }

    override async deleteThread(): Promise<void> {
        throw new Error('AGENT_CHECKPOINT_THREAD_ACCESS_DENIED')
    }
}

export const connectConversationGraphPorts = (
    manifest: ConversationGraphManifest,
    call: ConversationGraphCall,
): ConversationGraphOwnerPorts => {
    const assertCurrent = async () => await call<void>({ operation: 'assert-current' })

    return {
        model: new ConversationGraphModel(manifest, call),
        tools: manifest.tools.map(
            tool => new DynamicStructuredTool({
                name: tool.name,
                description: tool.description,
                schema: tool.schema as ConstructorParameters<typeof DynamicStructuredTool>[0]['schema'],
                func: async input => await call<string>({
                    operation: 'invoke-tool',
                    name: tool.name,
                    input,
                    callId: AgentToolInvocation.current(),
                }),
            }),
        ),
        assertCurrent,
        beforeModel: async messages => await call({
            operation: 'before-model',
            messages,
        }),
        beforeTool: async () => await call({ operation: 'before-tool' }),
        consumeToolBudget: async (name, callId) => await call({
            operation: 'consume-tool-budget',
            name,
            callId,
        }),
        authorizeTool: async (name, input) => await call({
            operation: 'authorize-tool',
            name,
            input,
        }),
        checkpointer: new ConversationGraphCheckpoint(manifest.checkpointThreadId, call),
        scratch: {
            assertCurrent,
            list: async () => await call({ operation: 'scratch-list' }),
            read: async path => await call({
                operation: 'scratch-read',
                path,
            }),
            write: async (
                path,
                content,
                revision,
            ) => await call({
                operation: 'scratch-write',
                path,
                content,
                revision,
            }),
        },
        seed: async () => await call({ operation: 'seed' }),
    }
}
