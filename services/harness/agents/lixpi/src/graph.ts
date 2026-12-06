import {
    type BaseMessage,
} from '@langchain/core/messages'
import {
    createAgentHarness,
    type AgentHarnessOptions,
} from './harness.ts'
import { AgentScopedBackend } from './scoped-backend.ts'
import {
    type AgentGraphSpec,
    type AgentScopedBackendPorts,
} from './wire.ts'

export type AgentGraphPorts = Pick<
    AgentHarnessOptions,
    'assertCurrent' | 'authorizeTool' | 'authorizeTools' | 'beforeModel' | 'beforeTool' | 'checkpointer' | 'consumeToolBudget' | 'model' | 'tools'
> & {
    scratch: AgentScopedBackendPorts
    seed: () => Promise<BaseMessage[]>
}

export const prepareAgentGraph = async (
    spec: AgentGraphSpec & { signal: AbortSignal },
    ports: AgentGraphPorts,
): Promise<() => Promise<BaseMessage[]>> => {
    const {
        scratch,
        seed,
        ...owner
    } = ports
    const harness = createAgentHarness({
        ...owner,
        skillSources: spec.skillSources,
        systemPrompt: spec.systemPrompt,
        pinnedContext: spec.pinnedContext,
        multiStep: spec.multiStep,
        maxGraphSteps: spec.maxGraphSteps,
        backend: new AgentScopedBackend(scratch),
    })
    const config = {
        configurable: {
            thread_id: spec.checkpointThreadId,
            checkpoint_ns: '',
        },
        signal: spec.signal,
    }
    const checkpoint = await owner.checkpointer.getTuple(config)

    return async () => {
        const result = await harness.invoke(checkpoint ? null : { messages: await seed() }, config)

        return result.messages as BaseMessage[]
    }
}
