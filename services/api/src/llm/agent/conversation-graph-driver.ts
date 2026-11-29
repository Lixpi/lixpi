import {
    type BaseMessage,
} from '@langchain/core/messages'
import {
    type AgentAttemptHeartbeat,
} from '@lixpi/constants'
import {
    AgentScopedBackend,
    createAgentHarness,
    type AgentHarnessOptions,
    type AgentScopedBackendPorts,
} from './agent-harness.ts'

export type ConversationGraphOwnerPorts = Pick<
    AgentHarnessOptions,
    'assertCurrent' | 'authorizeTool' | 'beforeModel' | 'beforeTool' | 'checkpointer' | 'consumeToolBudget' | 'model' | 'tools'
> & {
    scratch: AgentScopedBackendPorts
    seed: () => Promise<BaseMessage[]>
}

export type ConversationGraphInvocation = Omit<AgentHarnessOptions, keyof ConversationGraphOwnerPorts | 'backend'> & {
    checkpointThreadId: string
    signal: AbortSignal
    heartbeat?: AgentAttemptHeartbeat
    host?: {
        assigned: (
            nonce: string,
            scope?: string,
        ) => Promise<void>
        exited: (nonce: string) => Promise<void>
    }
}

export class ConversationGraphWorkerUnavailable extends Error {
    constructor() {
        super('CONVERSATION_GRAPH_WORKER_UNAVAILABLE')
    }
}

export type ConversationGraphDriver = (
    invocation: ConversationGraphInvocation,
    owner: ConversationGraphOwnerPorts,
) => Promise<() => Promise<BaseMessage[]>>

export const prepareConversationGraph: ConversationGraphDriver = async (
    {
        checkpointThreadId,
        signal,
        heartbeat: _heartbeat,
        host: _host,
        ...invocation
    },
    {
        scratch,
        seed,
        ...owner
    },
) => {
    const harness = createAgentHarness({
        ...invocation,
        ...owner,
        backend: new AgentScopedBackend(scratch),
    })
    const config = {
        configurable: { thread_id: checkpointThreadId },
        signal,
    }
    const checkpoint = await owner.checkpointer.getTuple(config)

    return async () => {
        const result = await harness.invoke(checkpoint ? null : { messages: await seed() }, config)

        return result.messages as BaseMessage[]
    }
}
