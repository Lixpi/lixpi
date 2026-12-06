import {
    createHash,
    randomBytes,
} from 'node:crypto'
import {
    expect,
    vi,
} from 'vitest'
import {
    AIMessage,
    HumanMessage,
    type BaseMessage,
} from '@langchain/core/messages'
import { DynamicStructuredTool } from '@langchain/core/tools'
import {
    type NatsConnection,
} from '@nats-io/transport-node'
import { AgentRuntimeHost } from '@lixpi/agent-runtime/host'
import {
    AuthorizedModelCall,
    type AgentModelRoute,
} from '@lixpi/agent-runtime/model-invoker'
import {
    type AgentGraphModelSpec,
} from '@lixpi/agent-runtime/wire'
import {
    CONVERSATION_GRAPH_EXIT_STREAM,
    CONVERSATION_GRAPH_EXIT_SUBJECT,
    conversationGraphScope,
} from '@lixpi/constants'
import {
    type ProviderRequestAuthorizationResult,
    type ProviderUsageClient,
} from '@lixpi/usage-reporter'
import { AgentInputPending } from '../llm/agent/agent-input.ts'
import { AgentModelCalls } from '../llm/agent/agent-model-calls.ts'
import { AgentToolInvocation } from '../llm/agent/agent-tool-invocation.ts'
import { ConversationCheckpointSaver } from '../llm/agent/conversation-checkpoint-saver.ts'
import {
    type ConversationGraphOwnerPorts,
} from '../llm/agent/conversation-graph-driver.ts'
import { createConversationAgentDriver } from '../llm/agent/conversation-graph-worker.ts'
import { ConversationOwner } from '../llm/agent/conversation-owner.ts'
import { createConversationExecutionFixture } from '../llm/agent/conversation-test-support.ts'

const model: AgentGraphModelSpec = {
    route: 'proof-model',
    profile: {
        model: 'proof-model',
        modelVersion: 'proof-model',
        contextWindow: 40_000,
        maxCompletionSize: 1024,
        inferenceProviderCalledByThePlatform: 'proof-model',
        inferenceCapabilities: {
            thinkingMode: 'none',
            requiresAutoToolChoiceWithThinking: false,
            supportsTemperature: false,
            supportsSystemPrompt: true,
            requiresClosedJsonSchema: false,
            supportedInputKinds: [],
        },
    },
    maxTokens: 1024,
}

type Runner = {
    runnerId: string
    connection: NatsConnection
}

const permissionErrors = (connection: NatsConnection): string[] => {
    const errors: string[] = []
    void (async () => {
        for await (const status of connection.status())
            if (status.type === 'error')
                errors.push(
                    String(status.error),
                )
    })()

    return errors
}

const startRunner = async (
    runner: Runner,
    answer: (messages: BaseMessage[]) => AIMessage,
): Promise<() => Promise<void>> => {
    const stop = new AbortController()
    const route: AgentModelRoute = {
        open: ({ call }) => async ({ messages }) => {
            const authorized = new AuthorizedModelCall(call)
            const requestKey = createHash('sha256').update(
                JSON.stringify(messages),
            ).digest('hex')

            return await authorized.execute({
                requestKey,
                estimatedUnits: 2048,
                invoke: async observe => {
                    const response = answer(messages)
                    observe(
                        {
                            promptTokens: 20,
                            completionTokens: 5,
                        },
                        `proof-${requestKey}`,
                    )

                    return response
                },
            })
        },
    }
    const host = await AgentRuntimeHost.open({
        ...runner,
        capacity: 1,
        routes: new Map([[model.route, route]]),
        stop: stop.signal,
    })

    return async () => {
        stop.abort()
        await host.closed
    }
}

export const runAgentRunnerGraphProof = async (
    api: NatsConnection,
    first: Runner,
    replacementRunner: Runner,
    nativeOnly: NatsConnection,
): Promise<void> => {
    const fixture = await createConversationExecutionFixture()
    let selected = first.runnerId
    const driver = createConversationAgentDriver(api, async (_customerId, route) => (route === model.route ? [selected] : []))
    const continuation = (await fixture.owner.read()).run!.continuationEpoch
    const thread = 'conversation:runner-graph-proof'
    const scope = conversationGraphScope(first.runnerId)
    const dispatch = `${scope}.dispatch`
    const forbiddenCallback = `${scope}.${randomBytes(24).toString('hex')}.callback`
    const forbiddenExit = `${scope}.${randomBytes(24).toString('hex')}.exit`
    let latestNonce: string | undefined
    let latestExecution: string | undefined
    const streamReply = await api.request(
        `$JS.API.STREAM.CREATE.${CONVERSATION_GRAPH_EXIT_STREAM}`,
        JSON.stringify({
            name: CONVERSATION_GRAPH_EXIT_STREAM,
            subjects: [CONVERSATION_GRAPH_EXIT_SUBJECT],
            storage: 'file',
            max_msgs_per_subject: 1,
            num_replicas: 3,
        }),
    )
    expect(
        JSON.parse(
            streamReply.string(),
        ),
    ).toMatchObject({ config: { name: CONVERSATION_GRAPH_EXIT_STREAM } })

    const denied = permissionErrors(replacementRunner.connection)
    const nativeDenied = permissionErrors(nativeOnly)
    const foreign = replacementRunner.connection.subscribe(dispatch, { callback: vi.fn() })
    const budget = vi.fn()
    const seed = vi.fn(async () => [new HumanMessage('synthetic user request')])
    const proofTool = vi.fn(async () => {
        expect(
            AgentToolInvocation.current(),
        ).toBe('proof-tool-id')

        return 'tool completed'
    })
    const tools = [new DynamicStructuredTool({
        name: 'proof_tool',
        description: 'Return a synthetic result',
        schema: {
            type: 'object',
            properties: {},
            additionalProperties: false,
        },
        func: proofTool,
    })]
    const firstModel = vi.fn(
        () => new AIMessage({
            content: '',
            tool_calls: [{
                id: 'proof-tool-id',
                name: 'proof_tool',
                args: {},
            }],
        }),
    )
    const continuedModel = vi.fn((messages: BaseMessage[]) => {
        expect(
            messages.some(message => message.getType() === 'tool' && message.text.includes('tool completed')),
        ).toBe(true)

        return new AIMessage('continued graph result')
    })
    const metrics = {
        enabled: true,
        authorizeRequest: vi.fn(
            async (): Promise<ProviderRequestAuthorizationResult> => ({
                authorized: true,
                authorizationId: 'proof-authorization',
            }),
        ),
        recordUsage: vi.fn(async () => {}),
        completeRequest: vi.fn(async () => {}),
    }
    const interruption = new AgentInputPending('synthetic-input-await')
    const portsFor = (
        owner: ConversationOwner,
        beforeModel?: ConversationGraphOwnerPorts['beforeModel'],
    ): ConversationGraphOwnerPorts => {
        const assertCurrent = async () => void (await owner.fences(continuation))

        return {
            model: {
                spec: model,
                route: {
                    read: async () => undefined,
                    pin: async modelId => modelId,
                },
                calls: new AgentModelCalls(
                    owner,
                    fixture.repository,
                    fixture.payloads,
                    metrics as unknown as ProviderUsageClient,
                    continuation,
                ),
            },
            tools,
            assertCurrent,
            authorizeTool: async name => name === 'proof_tool',
            beforeModel,
            consumeToolBudget: async () => void budget(),
            seed,
            checkpointer: new ConversationCheckpointSaver(
                fixture.repository,
                fixture.payloads,
                {
                    partition: fixture.partition,
                    threadId: thread,
                    assertRead: assertCurrent,
                    writeFences: () => owner.fences(continuation),
                },
            ),
            scratch: {
                assertCurrent,
                list: async () => [],
                read: async () => undefined,
                write: async () => {},
            },
        }
    }
    const invoke = async (
        owner: ConversationOwner,
        ports: ConversationGraphOwnerPorts,
        signal = owner.abort.signal,
    ) =>
        await driver.graph(
            {
                authority: {
                    key: `${owner.partition}:${owner.epoch}`,
                    customerId: 'proof-tenant-1',
                },
                environment: {
                    participantKey: 'a'.repeat(64),
                    isolation: 'shared',
                },
                checkpointThreadId: thread,
                signal,
                skillSources: [],
                systemPrompt: 'Respond to the synthetic proof.',
                pinnedContext: '',
                multiStep: false,
                maxGraphSteps: 24,
                host: {
                    assigned: async nonce => void (latestNonce = nonce),
                    admit: async (_nonce, executionNonce) => void (latestExecution = executionNonce),
                    exited: async () => {},
                },
            },
            ports,
        )
    const stopFirst = await startRunner(first, firstModel)

    try {
        replacementRunner.connection.publish(forbiddenCallback, '{}')
        replacementRunner.connection.publish(forbiddenExit, '{}')
        nativeOnly.publish(forbiddenCallback, '{}')
        await vi.waitFor(() => {
            expect(
                denied.some(error => error.includes(dispatch)),
            ).toBe(true)
            expect(
                denied.some(error => error.includes(forbiddenCallback)),
            ).toBe(true)
            expect(
                denied.some(error => error.includes(forbiddenExit)),
            ).toBe(true)
            expect(
                nativeDenied.some(error => error.includes(forbiddenCallback)),
            ).toBe(true)
        })

        const ports = portsFor(fixture.owner, async messages => {
            if (messages.some(message => message.getType() === 'tool'))
                throw interruption

            return messages
        })
        await expect(
            invoke(fixture.owner, ports),
        ).rejects.toBe(interruption)
        expect(proofTool).toHaveBeenCalledTimes(1)
        expect(firstModel).toHaveBeenCalledTimes(1)
        expect(budget).toHaveBeenCalledTimes(1)
        expect((await ports.checkpointer.getTuple({ configurable: { thread_id: thread } }))?.checkpoint).toBeDefined()
        expect(latestExecution).toMatch(/^[a-f0-9]{48}$/u)
        await vi.waitFor(async () => {
            const reply = await api.request(
                `$JS.API.STREAM.MSG.GET.${CONVERSATION_GRAPH_EXIT_STREAM}`,
                JSON.stringify({ last_by_subj: `${scope}.${latestNonce}.exit` }),
            )
            const receipt = JSON.parse(
                reply.string(),
            ) as { message?: { data: string } }
            expect(receipt.message && JSON.parse(
                Buffer.from(receipt.message.data, 'base64').toString('utf8'),
            )).toMatchObject({
                nonce: latestNonce,
                executionNonce: latestExecution,
                exitedAt: expect.any(Number),
            })
        })
    } finally {
        foreign.unsubscribe()
        await stopFirst()
        await first.connection.close()
    }

    await expect(
        invoke(
            fixture.owner,
            portsFor(fixture.owner),
        ),
    ).rejects.toThrow('CONVERSATION_GRAPH_WORKER_UNAVAILABLE')
    expect(firstModel).toHaveBeenCalledTimes(1)
    await fixture.owner.release()
    const replacement = await ConversationOwner.acquire(
        fixture.job,
        fixture.repository,
        fixture.ports,
    )
    expect(replacement?.epoch).toBeGreaterThan(fixture.owner.epoch)
    selected = replacementRunner.runnerId
    const stopReplacement = await startRunner(replacementRunner, continuedModel)

    try {
        const stale = portsFor(fixture.owner)
        const staleFence = vi.fn(stale.assertCurrent)
        await expect(
            invoke(
                fixture.owner,
                {
                    ...stale,
                    assertCurrent: staleFence,
                },
                new AbortController().signal,
            ),
        ).rejects.toThrow('CONVERSATION_GRAPH_WORKER_UNAVAILABLE')
        expect(staleFence).toHaveBeenCalled()
        await expect(staleFence.mock.results[0].value).rejects.toThrow('CONVERSATION_OWNER_LOST')
        expect(continuedModel).not.toHaveBeenCalled()
        const completed = await invoke(
            replacement!,
            portsFor(replacement!),
        )
        expect(completed.at(-1)?.text).toBe('continued graph result')
        expect(seed).toHaveBeenCalledTimes(1)
        expect(proofTool).toHaveBeenCalledTimes(1)
        expect(continuedModel).toHaveBeenCalledTimes(1)
        expect(metrics.authorizeRequest).toHaveBeenCalledTimes(2)
        expect(metrics.completeRequest).toHaveBeenCalledTimes(2)
        expect((await replacement!.read()).run?.budget.modelCalls).toBe(2)
    } finally {
        await stopReplacement()
        await replacement?.release()
    }
}
