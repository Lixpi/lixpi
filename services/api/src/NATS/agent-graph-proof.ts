import { fork } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import {
    mkdtemp,
    rm,
    writeFile,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
    expect,
    vi,
} from 'vitest'
import {
    BaseChatModel,
    type BindToolsInput,
} from '@langchain/core/language_models/chat_models'
import {
    AIMessage,
    HumanMessage,
    type BaseMessage,
} from '@langchain/core/messages'
import {
    type ChatResult,
} from '@langchain/core/outputs'
import { DynamicStructuredTool } from '@langchain/core/tools'
import {
    type NatsConnection,
} from '@nats-io/transport-node'
import {
    type AgentBedrockCallOptions,
} from '../llm/agent/agent-bedrock-model.ts'
import { AgentInputPending } from '../llm/agent/agent-input.ts'
import { AgentToolInvocation } from '../llm/agent/agent-tool-invocation.ts'
import { ConversationCheckpointSaver } from '../llm/agent/conversation-checkpoint-saver.ts'
import {
    type ConversationGraphOwnerPorts,
} from '../llm/agent/conversation-graph-driver.ts'
import {
    CONVERSATION_GRAPH_EXIT_STREAM,
    CONVERSATION_GRAPH_EXIT_SUBJECT,
    conversationGraphScope,
} from '@lixpi/constants'
import { createEnrolledConversationGraphDriver } from '../llm/agent/conversation-graph-worker.ts'
import { ConversationOwner } from '../llm/agent/conversation-owner.ts'
import { createConversationExecutionFixture } from '../llm/agent/conversation-test-support.ts'

export const graphProofWorker = 'isolated-graph-worker'
export const graphProofForeignWorker = 'isolated-graph-foreign-worker'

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

export const startGraphProofWorker = async (
    servers: string[],
    publicKey: string,
    credential: { NATS_GRAPH_WORKER_NKEY_SEED: string } | { NATS_GRAPH_WORKER_NKEY_SEED_FILE: string },
    instanceId = graphProofWorker,
) => {
    const process = fork(
        new URL('../native-graph-worker.ts', import.meta.url),
        [],
        {
            execArgv: ['--experimental-transform-types'],
            env: {
                NATS_SERVERS: servers.join(','),
                NATS_GRAPH_WORKER_INSTANCE_ID: instanceId,
                NATS_GRAPH_WORKER_PUBLIC_KEY: publicKey,
                ...credential,
            },
            stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
        },
    )
    let diagnostic = ''
    process.stderr?.on('data', chunk => void (diagnostic = (diagnostic + String(chunk)).slice(-2000)))
    const exit = once(process, 'exit')

    try {
        await Promise.race([
            once(
                process,
                'message',
                { signal: AbortSignal.timeout(6000) },
            ).then(([message]) => void expect(message).toEqual({ ready: true })),
            exit.then(() => { throw new Error(`Graph process closed before subscribing: ${diagnostic}`) }),
        ])
    } catch (error) {
        process.kill()
        await exit

        throw error
    }

    return async () => {
        process.kill()
        await exit
    }
}

class GraphProofModel extends BaseChatModel<AgentBedrockCallOptions> {
    readonly profile = { contextWindow: 40_000 }
    readonly maxTokens = 1024

    constructor(private readonly answer: (messages: BaseMessage[]) => AIMessage) {
        super({ maxRetries: 0 })
    }

    _llmType(): string {
        return 'synthetic-graph-proof'
    }

    override bindTools(_tools: BindToolsInput[]) {
        return this
    }

    async _generate(messages: BaseMessage[]): Promise<ChatResult> {
        const message = this.answer(messages)

        return { generations: [{
            text: message.text,
            message,
        }] }
    }
}

export const runGraphOwnerProof = async (
    api: NatsConnection,
    otherWorker: NatsConnection,
    sharedModelWorker: NatsConnection,
    servers: string[],
    workerSeed: string,
    workerPublicKey: string,
    selectedWorkers: string[],
): Promise<void> => {
    const fixture = await createConversationExecutionFixture()
    const driver = createEnrolledConversationGraphDriver(api, selectedWorkers)
    const continuationEpoch = (await fixture.owner.read()).run!.continuationEpoch
    const thread = 'conversation:graph-proof'
    const scope = conversationGraphScope(graphProofWorker)
    const dispatchSubject = `${scope}.dispatch`
    const forbiddenCallback = `${scope}.${randomBytes(24).toString('hex')}.callback`
    const forbiddenExit = `${scope}.${randomBytes(24).toString('hex')}.exit`
    let latestNonce: string | undefined
    const codec = new TextDecoder()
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
            codec.decode(streamReply.data),
        ),
    ).toMatchObject({ config: { name: CONVERSATION_GRAPH_EXIT_STREAM } })
    const denied = permissionErrors(otherWorker)
    const sharedDenied = permissionErrors(sharedModelWorker)
    const foreign = otherWorker.subscribe(dispatchSubject, { callback: vi.fn() })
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
    const interruption = new AgentInputPending('synthetic-input-await')
    const portsFor = (
        owner: ConversationOwner,
        model: GraphProofModel,
        beforeModel?: ConversationGraphOwnerPorts['beforeModel'],
    ): ConversationGraphOwnerPorts => {
        const assertCurrent = async () => void (await owner.fences(continuationEpoch))

        return {
            model,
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
                    writeFences: () => owner.fences(continuationEpoch),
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
    ) => {
        const run = await driver(
            {
                checkpointThreadId: thread,
                signal,
                skillSources: [],
                systemPrompt: 'Respond to the synthetic proof.',
                pinnedContext: '',
                multiStep: false,
                maxGraphSteps: 24,
                host: {
                    assigned: async nonce => void (latestNonce = nonce),
                    exited: async () => {},
                },
            },
            ports,
        )

        return await run()
    }
    const secretDir = await mkdtemp(
        join(
            tmpdir(),
            'graph-worker-seed-',
        ),
    )
    const seedFile = join(secretDir, 'synthetic-seed')
    const stopFirst = await (async () => {
        try {
            await writeFile(
                seedFile,
                workerSeed,
                {
                    mode: 0o400,
                    flag: 'wx',
                },
            )

            return await startGraphProofWorker(
                servers,
                workerPublicKey,
                { NATS_GRAPH_WORKER_NKEY_SEED_FILE: seedFile },
            )
        } finally {
            await rm(
                secretDir,
                {
                    recursive: true,
                    force: true,
                },
            )
        }
    })()

    try {
        otherWorker.publish(forbiddenCallback, '{}')
        otherWorker.publish(forbiddenExit, '{}')
        sharedModelWorker.publish(forbiddenCallback, '{}')
        await vi.waitFor(() => {
            expect(
                denied.some(error => error.includes(dispatchSubject)),
            ).toBe(true)
            expect(
                denied.some(error => error.includes(forbiddenCallback)),
            ).toBe(true)
            expect(
                sharedDenied.some(error => error.includes(forbiddenCallback)),
            ).toBe(true)
            expect(
                denied.some(error => error.includes(forbiddenExit)),
            ).toBe(true)
        })

        const ports = portsFor(
            fixture.owner,
            new GraphProofModel(firstModel),
            async messages => {
                if (messages.some(message => message.getType() === 'tool'))
                    throw interruption

                return messages
            },
        )
        await expect(
            invoke(fixture.owner, ports),
        ).rejects.toBe(interruption)
        expect(proofTool).toHaveBeenCalledTimes(1)
        expect(firstModel).toHaveBeenCalledTimes(1)
        expect(budget).toHaveBeenCalledTimes(1)
        expect((await ports.checkpointer.getTuple({ configurable: { thread_id: thread } }))?.checkpoint).toBeDefined()
        await vi.waitFor(async () => {
            const reply = await api.request(
                `$JS.API.STREAM.MSG.GET.${CONVERSATION_GRAPH_EXIT_STREAM}`,
                JSON.stringify({ last_by_subj: `${scope}.${latestNonce}.exit` }),
            )
            const receipt = JSON.parse(
                codec.decode(reply.data),
            ) as { message?: { data: string } }
            expect(receipt.message && JSON.parse(
                Buffer.from(receipt.message.data, 'base64').toString('utf8'),
            )).toMatchObject({
                nonce: latestNonce,
                exitedAt: expect.any(Number),
            })
        })
    } finally {
        foreign.unsubscribe()
        await stopFirst()
    }

    const disconnectedPorts = portsFor(
        fixture.owner,
        new GraphProofModel(firstModel),
    )
    await expect(
        invoke(fixture.owner, disconnectedPorts),
    ).rejects.toThrow('CONVERSATION_GRAPH_WORKER_UNAVAILABLE')
    expect(firstModel).toHaveBeenCalledTimes(1)
    await fixture.owner.release()
    const replacement = await ConversationOwner.acquire(
        fixture.job,
        fixture.repository,
        fixture.ports,
    )
    expect(replacement?.epoch).toBeGreaterThan(fixture.owner.epoch)
    const stopReplacement = await startGraphProofWorker(
        servers,
        workerPublicKey,
        { NATS_GRAPH_WORKER_NKEY_SEED: workerSeed },
    )

    try {
        const oldPorts = portsFor(
            fixture.owner,
            new GraphProofModel(firstModel),
        )
        await expect(
            invoke(
                fixture.owner,
                oldPorts,
                new AbortController().signal,
            ),
        ).rejects.toThrow('CONVERSATION_OWNER_LOST')
        const completed = await invoke(
            replacement!,
            portsFor(
                replacement!,
                new GraphProofModel(continuedModel),
            ),
        )
        expect(completed.at(-1)?.text).toBe('continued graph result')
        expect(seed).toHaveBeenCalledTimes(1)
        expect(proofTool).toHaveBeenCalledTimes(1)
        expect(continuedModel).toHaveBeenCalledTimes(1)
    } finally {
        await stopReplacement()
    }
}
