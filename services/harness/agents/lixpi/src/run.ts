import {
    type BaseMessage,
} from '@langchain/core/messages'
import { CallbackCheckpointer } from './callback-checkpointer.ts'
import { runAgentGraphIsolate } from './graph-isolate.ts'
import { runAgentInput } from './input-graph.ts'
import {
    type AgentModelRoute,
} from './model-invoker.ts'
import {
    type AgentGraphCall,
    type AgentGraphCallback,
    type AgentGraphManifest,
    type AgentInputManifest,
    type AgentInputOutcome,
    type AgentManifest,
    type AgentRunResult,
    type RunnerInferenceRoute,
} from './wire.ts'

export type AgentGraphExecutor = (
    manifest: AgentGraphManifest,
    call: AgentGraphCall,
    signal: AbortSignal,
) => Promise<BaseMessage[]>

export type AgentInputExecutor = (
    manifest: AgentInputManifest,
    call: AgentGraphCall,
    signal: AbortSignal,
) => Promise<AgentInputOutcome>

// The runner answers model requests itself. Every other callback, including
// each step of a model receipt, goes to the application authority.
export const runAgentManifest = async (options: {
    manifest: AgentManifest
    call: AgentGraphCall
    signal: AbortSignal
    routes: ReadonlyMap<string, AgentModelRoute>
    inferenceRoutes?: ReadonlyMap<string, RunnerInferenceRoute>
    executeGraph?: AgentGraphExecutor
    executeInput?: AgentInputExecutor
}): Promise<AgentRunResult> => {
    const {
        manifest,
        call,
        signal,
    } = options

    if (manifest.kind === 'inference') {
        const execute = options.inferenceRoutes?.get(manifest.route)

        if (!execute)
            throw new Error('MODEL_INFERENCE_ROUTE_UNAVAILABLE')

        const result = await execute(
            manifest.request,
            call,
            signal,
        )

        if (result.operation !== manifest.request.operation)
            throw new Error('MODEL_INFERENCE_RESULT_INVALID')

        await call({
            operation: 'inference-result',
            result,
        })

        return { inference: result }
    }

    if (manifest.kind === 'input') {
        await call({ operation: 'assert-current' })

        if (options.executeInput)
            return { input: await options.executeInput(
                manifest,
                call,
                signal,
            ) }

        return { input: await runAgentInput(
            manifest,
            new CallbackCheckpointer(manifest.checkpointThreadId, call),
            signal,
        ) }
    }

    const route = options.routes.get(manifest.model.route)

    if (!route)
        throw new Error('AGENT_MODEL_ROUTE_UNAVAILABLE')

    const execution = new AbortController()
    const executionSignal = AbortSignal.any([signal, execution.signal])
    const active = new Set<Promise<unknown>>()
    const invokeModel = route.open({
        model: manifest.model,
        call,
        signal: executionSignal,
    })
    const apply: AgentGraphCall = async <T>(callback: AgentGraphCallback): Promise<T> => {
        if (callback.operation === 'invoke-model')
            return (await invokeModel(callback)) as T

        // Receipt steps belong to the process that sends the request.
        if (
            callback.operation === 'admit-run'
            || callback.operation.startsWith('model-')
            || callback.operation.startsWith('inference-')
        )
            throw new Error('AGENT_MODEL_CALL_SCOPE_DENIED')

        return await call<T>(callback)
    }
    const graphCall: AgentGraphCall = async <T>(callback: AgentGraphCallback): Promise<T> => {
        executionSignal.throwIfAborted()
        const pending = apply<T>(callback)
        active.add(pending)

        try {
            return await pending
        } finally {
            active.delete(pending)
        }
    }

    try {
        return { messages: await (options.executeGraph ?? runAgentGraphIsolate)(
            manifest,
            graphCall,
            executionSignal,
        ) }
    } finally {
        // Graph termination does not join provider requests executing in this
        // process. Cancel them and wait for their terminal model callbacks.
        execution.abort()
        await Promise.allSettled(active)
    }
}
