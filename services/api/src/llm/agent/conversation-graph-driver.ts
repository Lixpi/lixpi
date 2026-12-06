import {
    type AgentEnvironment,
    type AgentGraphSpec,
    type AgentInputOutcome,
    type AgentInputSpec,
    type AgentScopedBackendPorts,
} from '@lixpi/agent-runtime/wire'
import {
    type AgentAttemptHeartbeat,
} from '@lixpi/constants'
import {
    type BaseMessage,
} from '@langchain/core/messages'
import {
    type ClientTool,
} from '@langchain/core/tools'
import {
    type BaseCheckpointSaver,
} from '@langchain/langgraph-checkpoint'
import {
    type AgentModelAuthority,
} from './agent-model-authority.ts'

// What the application answers while a runner executes the agent.
export type ConversationGraphOwnerPorts = {
    model: AgentModelAuthority
    tools: ClientTool[]
    checkpointer: BaseCheckpointSaver
    scratch: AgentScopedBackendPorts
    seed: () => Promise<BaseMessage[]>
    assertCurrent: () => Promise<void>
    beforeModel?: (messages: BaseMessage[]) => Promise<BaseMessage[]>
    beforeTool?: () => Promise<void>
    authorizeTools?: (names: string[]) => Promise<string[]>
    authorizeTool: (
        name: string,
        args: Record<string, unknown>,
    ) => Promise<boolean>
    consumeToolBudget: (
        name: string,
        callId: string,
    ) => Promise<void>
}

export type ConversationInputOwnerPorts = Pick<ConversationGraphOwnerPorts, 'assertCurrent' | 'checkpointer'>

// `key` names one ownership epoch of one conversation. A run started while
// another run of the same key is being served becomes its child.
export type ConversationRunScope = {
    authority: {
        key: string
        customerId: string
    }
    heartbeat?: AgentAttemptHeartbeat
    environmentRunnerId?: string
    signal: AbortSignal
    host?: {
        admit: (
            nonce: string,
            executionNonce: string,
        ) => Promise<void>
        assigned: (
            nonce: string,
            scope: string,
        ) => Promise<void>
        exited: (nonce: string) => Promise<void>
    }
}

export type ConversationAgentRunScope = ConversationRunScope & {
    environment: AgentEnvironment
}

export type ConversationGraphInvocation = AgentGraphSpec & ConversationAgentRunScope & {
    privateSandboxLaunchRequestId?: string
}

export type ConversationInputInvocation = AgentInputSpec & ConversationAgentRunScope

export type ConversationAgentDriver = {
    graph: (
        invocation: ConversationGraphInvocation,
        owner: ConversationGraphOwnerPorts,
    ) => Promise<BaseMessage[]>
    input: (
        invocation: ConversationInputInvocation,
        owner: ConversationInputOwnerPorts,
    ) => Promise<AgentInputOutcome>
}

export class ConversationGraphWorkerUnavailable extends Error {
    constructor() {
        super('CONVERSATION_GRAPH_WORKER_UNAVAILABLE')
    }
}
