import { safePath as isAgentGraphPath } from '@lixpi/agent-runtime/scoped-path'
import {
    maxToolAuthorizationNames,
    scopedCheckpointConfig,
    type AgentGraphCallback,
    type AgentGraphManifest,
    type AgentGraphToolSpec,
    type AgentInputManifest,
} from '@lixpi/agent-runtime/wire'
import {
    type RunnableConfig,
} from '@langchain/core/runnables'
import { convertToOpenAITool } from '@langchain/core/utils/function_calling'
import {
    type CheckpointListOptions,
    type CheckpointTuple,
} from '@langchain/langgraph-checkpoint'
import {
    AgentModelRun,
    type AgentModelCallback,
} from './agent-model-authority.ts'
import { AgentToolInvocation } from './agent-tool-invocation.ts'
import {
    type ConversationGraphInvocation,
    type ConversationGraphOwnerPorts,
    type ConversationInputInvocation,
    type ConversationInputOwnerPorts,
} from './conversation-graph-driver.ts'

const describeTool = (tool: ConversationGraphOwnerPorts['tools'][number]): AgentGraphToolSpec => {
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
}

export const describeConversationGraph = (
    invocation: ConversationGraphInvocation,
    owner: ConversationGraphOwnerPorts,
): AgentGraphManifest => ({
    kind: 'agent',
    environment: invocation.environment,
    checkpointThreadId: invocation.checkpointThreadId,
    heartbeat: invocation.heartbeat,
    skillSources: invocation.skillSources,
    systemPrompt: invocation.systemPrompt,
    pinnedContext: invocation.pinnedContext,
    multiStep: invocation.multiStep,
    maxGraphSteps: invocation.maxGraphSteps,
    ...(invocation.privateSandboxLaunchRequestId && { privateSandboxLaunchRequestId: invocation.privateSandboxLaunchRequestId }),
    model: owner.model.spec,
    tools: owner.tools.map(describeTool),
    ...(owner.authorizeTools && { toolListAuthorization: true }),
})

export const describeConversationInput = (invocation: ConversationInputInvocation): AgentInputManifest => ({
    kind: 'input',
    environment: invocation.environment,
    checkpointThreadId: invocation.checkpointThreadId,
    heartbeat: invocation.heartbeat,
    question: invocation.question,
    ...(invocation.answer && { answer: invocation.answer }),
})

// A question has no model, tools, or files.
const inputOperations = new Set<AgentGraphCallback['operation']>([
    'assert-current',
    'checkpoint-read',
    'checkpoint-list',
    'checkpoint-put',
    'checkpoint-writes',
])

// These report on a request already admitted for this run. Their writes carry
// the owner's fences, so they skip the extra ownership read.
const reportOperations = new Set<AgentGraphCallback['operation']>([
    'model-text',
    'model-observe',
    'model-complete',
    'model-fail',
])

const isModelCallback = (callback: AgentGraphCallback): callback is AgentModelCallback => callback.operation.startsWith('model-')

// Answers the callbacks of one dispatched run against the application's state.
export class ConversationRunAuthority {
    private readonly toolPermits = new Map<string, string>()
    private readonly modelRun?: AgentModelRun

    constructor(
        private readonly owner: ConversationGraphOwnerPorts | ConversationInputOwnerPorts,
        private readonly checkpointThreadId: string,
        private readonly signal: AbortSignal,
    ) {
        if ('model' in owner)
            this.modelRun = new AgentModelRun(owner.model)
    }

    async apply(callback: AgentGraphCallback): Promise<unknown> {
        // Settlement only reports a call admitted by this exact run. It grants
        // no new execution authority and must survive cancellation.
        if (
            callback.operation === 'model-complete'
            || callback.operation === 'model-fail'
        ) {
            if (!this.modelRun)
                throw new Error('CONVERSATION_GRAPH_CALLBACK_UNSUPPORTED')

            return await this.modelRun.apply(callback)
        }

        this.signal.throwIfAborted()

        if (typeof callback.operation !== 'string')
            throw new Error('CONVERSATION_GRAPH_CALLBACK_UNSUPPORTED')

        if (!reportOperations.has(callback.operation)) {
            await this.owner.assertCurrent()
            this.signal.throwIfAborted()
        }

        if (!('model' in this.owner)) {
            if (!inputOperations.has(callback.operation))
                throw new Error('CONVERSATION_GRAPH_CALLBACK_UNSUPPORTED')

            return await this.applyCheckpoint(callback)
        }

        if (isModelCallback(callback))
            return await this.modelRun!.apply(callback)

        return await this.applyGraph(this.owner, callback)
    }

    async abandon(): Promise<void> {
        await this.modelRun?.abandon()
    }

    private async applyGraph(
        owner: ConversationGraphOwnerPorts,
        callback: AgentGraphCallback,
    ): Promise<unknown> {
        switch (callback.operation) {
            case 'seed':
                return await owner.seed()
            case 'before-model':
                return (await owner.beforeModel?.(callback.messages)) ?? callback.messages
            case 'authorize-tool':
                return await owner.authorizeTool(callback.name, callback.input)
            case 'authorize-tool-list':
                if (
                    !owner.authorizeTools
                    || !Array.isArray(callback.names)
                    || callback.names.length > maxToolAuthorizationNames
                    || callback.names.some(name => typeof name !== 'string' || !name.length || name.length > 128)
                )
                    throw new Error('AGENT_TOOL_SCOPE_DENIED')

                return await owner.authorizeTools([...new Set(callback.names)])
            case 'invoke-tool':
                return await this.invokeTool(
                    owner,
                    callback.name,
                    callback.input,
                    callback.callId,
                )
            case 'before-tool':
                return await owner.beforeTool?.()
            case 'consume-tool-budget':
                return await this.permitTool(
                    owner,
                    callback.name,
                    callback.callId,
                )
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
            default:
                return await this.applyCheckpoint(callback)
        }
    }

    private async applyCheckpoint(callback: AgentGraphCallback): Promise<unknown> {
        const { checkpointer } = this.owner
        const scoped = (input: RunnableConfig) => scopedCheckpointConfig(this.checkpointThreadId, input)

        switch (callback.operation) {
            case 'assert-current':
                return undefined
            case 'checkpoint-read':
                return await checkpointer.getTuple(
                    scoped(callback.config),
                )
            case 'checkpoint-list': {
                const items: CheckpointTuple[] = []
                const options: CheckpointListOptions = {
                    limit: Math.min(callback.options?.limit ?? 32, 32),
                    ...(callback.options?.before && { before: scoped(callback.options.before) }),
                    ...(callback.options?.filter && { filter: callback.options.filter }),
                }

                for await (const tuple of checkpointer.list(
                    scoped(callback.config),
                    options,
                ))
                    items.push(tuple)

                return items
            }
            case 'checkpoint-put':
                return await checkpointer.put(
                    scoped(callback.config),
                    callback.checkpoint,
                    callback.metadata,
                    callback.versions,
                )
            case 'checkpoint-writes':
                return await checkpointer.putWrites(
                    scoped(callback.config),
                    callback.writes,
                    callback.taskId,
                )
            default:
                throw new Error('CONVERSATION_GRAPH_CALLBACK_UNSUPPORTED')
        }
    }

    private async invokeTool(
        owner: ConversationGraphOwnerPorts,
        name: string,
        input: Record<string, unknown>,
        callId: string,
    ): Promise<unknown> {
        const tool = owner.tools.find(candidate => 'name' in candidate && candidate.name === name)

        if (
            !tool
            || !('invoke' in tool)
            || typeof tool.invoke !== 'function'
            || typeof callId !== 'string'
            || !callId.length
            || callId.length > 256
            || this.toolPermits.get(callId) !== name
        )
            throw new Error('AGENT_TOOL_SCOPE_DENIED')

        this.toolPermits.set(callId, '')

        if (!(await owner.authorizeTool(name, input)))
            throw new Error('AGENT_TOOL_SCOPE_DENIED')

        return await AgentToolInvocation.run(callId, async () => await tool.invoke(input))
    }

    private async permitTool(
        owner: ConversationGraphOwnerPorts,
        name: string,
        callId: string,
    ): Promise<void> {
        if (
            typeof name !== 'string'
            || name.length > 128
            || typeof callId !== 'string'
            || !callId.length
            || callId.length > 256
            || this.toolPermits.has(callId)
        )
            throw new Error('AGENT_TOOL_SCOPE_DENIED')

        const externalTool = owner.tools.some(tool => 'name' in tool && tool.name === name)

        if (externalTool)
            this.toolPermits.set(callId, '')

        try {
            await owner.consumeToolBudget(name, callId)
        } catch (error) {
            this.toolPermits.delete(callId)

            throw error
        }

        if (externalTool)
            this.toolPermits.set(callId, name)
    }
}
