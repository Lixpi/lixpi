import { AsyncLocalStorage } from 'node:async_hooks'
import { randomUUID } from 'node:crypto'
import {
    type AgentInferenceManifest,
    type RunnerInferenceCallback,
    type RunnerInferenceResult,
} from '@lixpi/agent-runtime/wire'
import {
    type ConversationRunScope,
} from './conversation-graph-driver.ts'

export type RunnerInferenceAuthority = {
    assertCurrent: () => Promise<void>
    apply: (callback: RunnerInferenceCallback) => Promise<unknown>
    abandon?: () => Promise<void>
}

export type RunnerInferenceDispatcher = (
    manifest: AgentInferenceManifest,
    scope: ConversationRunScope,
    authority: RunnerInferenceAuthority,
) => Promise<RunnerInferenceResult>

let dispatch: RunnerInferenceDispatcher | undefined

const parentAuthority = new AsyncLocalStorage<ConversationRunScope['authority']>()

export class RunnerInferenceSettlementRetry extends Error {
    constructor(cause: unknown) {
        super('MODEL_INFERENCE_SETTLEMENT_RETRY', { cause })
    }
}

export const runWithRunnerInferenceAuthority = <T>(
    authority: ConversationRunScope['authority'],
    operation: () => T,
): T => parentAuthority.run(authority, operation)

export const createRunnerInferenceScope = (
    signal: AbortSignal,
    customerId: string,
): ConversationRunScope => {
    const parent = parentAuthority.getStore()

    return {
        authority: parent?.customerId === customerId
            ? parent
            : {
                key: randomUUID(),
                customerId,
            },
        signal,
    }
}

export const setRunnerInferenceDriver = (driver: RunnerInferenceDispatcher): void => void (dispatch = driver)

export const dispatchRunnerInference: RunnerInferenceDispatcher = async (
    manifest,
    scope,
    authority,
) => {
    if (!dispatch)
        throw new Error('MODEL_INFERENCE_RUNNER_UNAVAILABLE')

    return await dispatch(
        manifest,
        scope,
        authority,
    )
}
