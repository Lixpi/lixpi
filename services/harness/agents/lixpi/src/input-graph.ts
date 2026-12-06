import {
    Annotation,
    Command,
    END,
    START,
    StateGraph,
    interrupt,
} from '@langchain/langgraph'
import {
    type BaseCheckpointSaver,
} from '@langchain/langgraph-checkpoint'
import {
    type AgentInputOutcome,
    type AgentInputSpec,
} from './wire.ts'

const inputState = Annotation.Root({
    question: Annotation<string>,
    answer: Annotation<string>,
})

// This graph persists the input boundary independently of model inference.
// Resuming it never replays a provider request or a workspace mutation.
export const runAgentInput = async (
    spec: AgentInputSpec,
    checkpointer: BaseCheckpointSaver,
    signal: AbortSignal,
): Promise<AgentInputOutcome> => {
    const graph = new StateGraph(inputState)
        .addNode('await_input', state => ({ answer: interrupt({ question: state.question }) as string }))
        .addEdge(START, 'await_input')
        .addEdge('await_input', END)
        .compile({ checkpointer })
    const config = {
        configurable: { thread_id: spec.checkpointThreadId },
        signal,
    }
    const checkpoint = await checkpointer.getTuple(config)

    if (checkpoint) {
        const saved = await graph.getState(config)

        if (
            !saved.next.length
            && typeof saved.values.answer === 'string'
        )
            return { answer: saved.values.answer }
    }

    const state = await graph.invoke(
        spec.answer
            ? new Command({ resume: { [spec.answer.interruptId]: spec.answer.text } })
            : checkpoint
                ? null
                : { question: spec.question },
        config,
    )
    const pending = (state as typeof state & { __interrupt__?: Array<{ id?: string }> }).__interrupt__?.[0]

    return pending ? { interruptId: pending.id } : { answer: state.answer }
}
