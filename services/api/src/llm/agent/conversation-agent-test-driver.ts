import { AsyncLocalStorage } from 'node:async_hooks'
import {
    type AgentBedrockTransport,
} from '@lixpi/agent-runtime/bedrock-transport'
import { connectCallbackPorts } from '@lixpi/agent-runtime/callback-ports'
import { prepareAgentGraph } from '@lixpi/agent-runtime/graph'
import { createBedrockModelRoute } from '@lixpi/agent-runtime/model-invoker'
import { runAgentManifest } from '@lixpi/agent-runtime/run'
import {
    createAgentGraphNonce,
    decodeAgentGraphFrame,
    encodeAgentGraphFrame,
    maxGraphFrameBytes,
    type AgentGraphCall,
    type AgentGraphCallback,
    type AgentManifest,
    type AgentRunResult,
} from '@lixpi/agent-runtime/wire'
import { AsyncLocalStorageProviderSingleton } from '@langchain/core/singletons'
import {
    type ConversationAgentDriver,
    type ConversationGraphInvocation,
    type ConversationGraphOwnerPorts,
    type ConversationInputInvocation,
    type ConversationInputOwnerPorts,
} from './conversation-graph-driver.ts'
import {
    ConversationRunAuthority,
    describeConversationGraph,
    describeConversationInput,
} from './conversation-graph-worker-ports.ts'

const unusedTransport: AgentBedrockTransport = {
    create: async () => {
        throw new Error('TEST_MODEL_TRANSPORT_UNUSED')
    },
    stream: () => {
        throw new Error('TEST_MODEL_TRANSPORT_UNUSED')
    },
}

// Set while a callback is answered. A run started there is a child and records
// no attempt of its own, as on a runner.
const answering = new AsyncLocalStorage<true>()

// On a runner neither a run nor a callback inherits another graph's context.
const withoutGraphContext = async <T>(operation: () => Promise<T>): Promise<T> => await AsyncLocalStorageProviderSingleton.runWithConfig(
    {},
    operation,
    true,
)

// Runs the runner's own code in this process and sends every callback through
// the wire encoding, so a test covers the contract without a broker.
export const createInProcessAgentDriver = (transport: AgentBedrockTransport = unusedTransport): ConversationAgentDriver => {
    const routes = new Map([[
        'bedrock',
        createBedrockModelRoute({
            transport,
            resolveModelId: async () => 'anthropic.claude-test',
        }),
    ]])
    const carry = async (value: object): Promise<Record<string, unknown>> => await decodeAgentGraphFrame(
        await encodeAgentGraphFrame(value, maxGraphFrameBytes),
        maxGraphFrameBytes,
    )
    const run = async (
        incoming: AgentManifest,
        invocation: ConversationGraphInvocation | ConversationInputInvocation,
        owner: ConversationGraphOwnerPorts | ConversationInputOwnerPorts,
    ): Promise<AgentRunResult> => {
        const nonce = createAgentGraphNonce()
        const host = answering.getStore() ? undefined : invocation.host
        const authority = new ConversationRunAuthority(
            owner,
            invocation.checkpointThreadId,
            invocation.signal,
        )
        const call: AgentGraphCall = async <T>(callback: AgentGraphCallback): Promise<T> => {
            const received = await carry({ callback })
            const value = await answering.run(true, async () => await authority.apply(received.callback as AgentGraphCallback))

            return (await carry({ value })).value as T
        }
        const manifest = (await carry({ manifest: incoming })).manifest as AgentManifest
        await host?.assigned(nonce, 'conversation.internal.graph.test')
        await host?.admit(nonce, createAgentGraphNonce())

        try {
            return await withoutGraphContext(
                async () => await runAgentManifest({
                    manifest,
                    call,
                    signal: invocation.signal,
                    routes,
                    executeGraph: async (
                        graph,
                        graphCall,
                        signal,
                    ) => {
                        const invoke = await prepareAgentGraph(
                            {
                                ...graph,
                                signal,
                            },
                            connectCallbackPorts(
                                graph,
                                async callback => await withoutGraphContext(async () => await graphCall(callback)),
                            ),
                        )

                        return await invoke()
                    },
                }),
            )
        } finally {
            await authority.abandon()
            await host?.exited(nonce)
        }
    }

    return {
        graph: async (invocation, owner) => {
            const result = await run(
                describeConversationGraph(invocation, owner),
                invocation,
                owner,
            )

            return 'messages' in result ? result.messages : []
        },
        input: async (invocation, owner) => {
            const result = await run(
                describeConversationInput(invocation),
                invocation,
                owner,
            )

            return 'input' in result ? result.input : {}
        },
    }
}
