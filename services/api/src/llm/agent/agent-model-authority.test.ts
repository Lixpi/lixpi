import { expect, it, vi } from 'vitest'
import { type ProviderUsageClient } from '@lixpi/usage-reporter'
import { AgentModelRun, type AgentModelAuthority } from './agent-model-authority.ts'
import { AgentModelCalls } from './agent-model-calls.ts'
import { createConversationExecutionFixture } from './conversation-test-support.ts'

vi.mock('../../services/account-request-context.ts', () => ({
    AccountRequestContext: {
        assertActive: () => {},
        prepareCleanup: (operation: () => Promise<void>) => operation,
    },
}))

const fixture = async () => {
    const execution = await createConversationExecutionFixture()
    const metrics = {
        enabled: true,
        authorizeRequest: vi.fn(async () => ({
            authorized: true,
            authorizationId: 'authorization',
        })),
        recordUsage: vi.fn(async () => {}),
        completeRequest: vi.fn(async () => {}),
    }
    const calls = new AgentModelCalls(execution.owner, execution.repository, execution.payloads, metrics as unknown as ProviderUsageClient, 0)
    const authority: AgentModelAuthority = {
        spec: {
            route: 'bedrock',
            maxTokens: 32,
            profile: {
                model: 'approved-model',
                modelVersion: 'approved-model',
                contextWindow: 4096,
                maxCompletionSize: 32,
                inferenceProviderCalledByThePlatform: 'aws-bedrock',
                inferenceCapabilities: {
                    thinkingMode: 'none',
                    supportsTemperature: true,
                    supportsSystemPrompt: true,
                    requiresClosedJsonSchema: false,
                    requiresAutoToolChoiceWithThinking: false,
                    supportedInputKinds: [],
                },
            },
        },
        route: {
            read: async () => undefined,
            pin: async value => value,
        },
        calls,
    }
    const run = new AgentModelRun(authority)
    const started = await run.apply({
        operation: 'model-begin',
        requestKey: 'a'.repeat(64),
        estimatedUnits: 64,
    }) as { callId: string }

    return {
        run,
        authority,
        calls,
        metrics,
        callId: started.callId,
    }
}

it('acknowledges measured failure without turning observed usage into a zero-cost rejection', async () => {
    const {
        run,
        metrics,
        callId,
    } = await fixture()
    expect(await run.apply({
        operation: 'model-fail',
        callId,
        status: 429,
        usage: {
            promptTokens: 12,
            completionTokens: 4,
        },
        providerRequestId: 'measured-request',
    })).toEqual({ code: 'AGENT_MODEL_CALL_OUTCOME_UNKNOWN' })
    expect(metrics.recordUsage).toHaveBeenCalledWith(expect.objectContaining({
        providerRequestId: 'measured-request',
        usage: {
            promptTokens: 12,
            completionTokens: 4,
        },
    }))
    await expect(run.apply({
        operation: 'model-fail',
        callId,
    })).rejects.toThrow('AGENT_MODEL_CALL_SCOPE_DENIED')
})

it('does not race an in-flight completion with abandonment or another terminal callback', async () => {
    const {
        run,
        calls,
        callId,
    } = await fixture()
    const blocked = Promise.withResolvers<void>()
    const entered = Promise.withResolvers<void>()
    vi.spyOn(calls, 'complete').mockImplementation(async () => {
        entered.resolve()
        await blocked.promise
    })
    const fail = vi.spyOn(calls, 'fail')
    const completion = run.apply({
        operation: 'model-complete',
        callId,
        response: { answer: 'done' },
        usage: {
            promptTokens: 12,
            completionTokens: 4,
        },
        providerRequestId: 'finished-request',
    })
    await entered.promise
    await run.abandon()
    expect(fail).not.toHaveBeenCalled()
    await expect(run.apply({
        operation: 'model-fail',
        callId,
    })).rejects.toThrow('AGENT_MODEL_SETTLEMENT_IN_PROGRESS')
    blocked.resolve()
    await completion
})

it('rejects terminal reports for calls admitted to another run', async () => {
    const {
        authority,
        callId,
    } = await fixture()
    const foreign = new AgentModelRun(authority)
    await expect(foreign.apply({
        operation: 'model-fail',
        callId,
    })).rejects.toThrow('AGENT_MODEL_CALL_SCOPE_DENIED')
})
