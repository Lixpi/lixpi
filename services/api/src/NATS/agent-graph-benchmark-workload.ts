import {
    BaseChatModel,
    type BindToolsInput,
} from '@langchain/core/language_models/chat_models'
import {
    AIMessage,
    HumanMessage,
    type BaseMessage,
} from '@langchain/core/messages'
import { DynamicStructuredTool } from '@langchain/core/tools'
import {
    type AgentBedrockCallOptions,
} from '../llm/agent/agent-bedrock-model.ts'
import { AgentToolInvocation } from '../llm/agent/agent-tool-invocation.ts'
import { ConversationCheckpointSaver } from '../llm/agent/conversation-checkpoint-saver.ts'
import {
    prepareConversationGraph,
    type ConversationGraphDriver,
} from '../llm/agent/conversation-graph-driver.ts'
import { createConversationExecutionFixture } from '../llm/agent/conversation-test-support.ts'

const toolName = 'replay_lookup'
const toolCallId = 'replay-tool-call'
const toolResult = 'synthetic lookup result'
const answer = 'The synthetic lookup completed.'

export type GraphReplayTiming = {
    firstTextMs: number
    toolPathMs: number
    turnMs: number
    modelCalls: number
    toolCalls: number
    budgetClaims: number
    checkpoints: number
}

export const graphReplayClock = (): number => performance.timeOrigin + performance.now()

class ReplayModel extends BaseChatModel<AgentBedrockCallOptions> {
    readonly profile = { contextWindow: 40_000 }
    readonly maxTokens = 1024
    calls = 0

    constructor(private readonly firstText: () => void) {
        super({
            maxRetries: 0,
            cache: false,
        })
    }

    _llmType(): string {
        return 'synthetic-graph-replay'
    }

    override get callKeys(): string[] {
        return [...super.callKeys, 'emitText']
    }

    override bindTools(_tools: BindToolsInput[]) {
        return this
    }

    async _generate(
        messages: BaseMessage[],
        options: this['ParsedCallOptions'],
    ) {
        this.calls++
        const usedTool = messages.some(message => message.getType() === 'tool' && message.text === toolResult)
        const message = usedTool
            ? new AIMessage(answer)
            : new AIMessage({
                content: '',
                tool_calls: [{
                    name: toolName,
                    id: toolCallId,
                    args: {},
                }],
            })

        if (
            usedTool
            && options.emitText !== false
        )
            this.firstText()

        return { generations: [{
            text: message.text,
            message,
        }] }
    }
}

export const measureGraphReplay = async (driver: ConversationGraphDriver): Promise<GraphReplayTiming> => {
    const fixture = await createConversationExecutionFixture()
    const {
        owner,
        repository,
        payloads,
        partition,
        database,
    } = fixture
    const continuationEpoch = (await owner.read()).run!.continuationEpoch
    const thread = 'conversation:graph-latency-replay'
    let firstTextAt: number | undefined
    let toolStartedAt: number | undefined
    let toolReturnedAt: number | undefined
    let toolCalls = 0
    let budgetClaims = 0
    const assertCurrent = async () => void (await owner.fences(continuationEpoch))
    const model = new ReplayModel(() => void (firstTextAt ??= graphReplayClock()))
    const tool = new DynamicStructuredTool({
        name: toolName,
        description: 'Read a deterministic synthetic datum.',
        schema: {
            type: 'object',
            properties: {},
            additionalProperties: false,
        },
        func: async () => {
            if (AgentToolInvocation.current() !== toolCallId)
                throw new Error('The graph replay changed the tool call ID')

            toolCalls++

            return toolResult
        },
    })
    const startedAt = graphReplayClock()

    try {
        const run = await driver(
            {
                checkpointThreadId: thread,
                signal: owner.abort.signal,
                skillSources: [],
                systemPrompt: 'Use the replay lookup tool once and report the result.',
                pinnedContext: '',
                multiStep: false,
                maxGraphSteps: 24,
            },
            {
                model,
                tools: [tool],
                assertCurrent,
                authorizeTool: async name => name === toolName,
                beforeTool: async () => void (toolStartedAt = graphReplayClock()),
                beforeModel: async messages => {
                    if (messages.some(message => message.getType() === 'tool' && message.text === toolResult))
                        toolReturnedAt = graphReplayClock()

                    return messages
                },
                consumeToolBudget: async () => void (budgetClaims++),
                seed: async () => [new HumanMessage('Read a synthetic datum and summarize the result.')],
                checkpointer: new ConversationCheckpointSaver(
                    repository,
                    payloads,
                    {
                        partition,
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
            },
        )
        const messages = await run()
        const turnMs = graphReplayClock() - startedAt
        const checkpoints = [...database.rows.values()].filter(row => String(row.sk).startsWith('CHECKPOINT#')).length

        if (
            messages.at(-1)?.text !== answer
            || firstTextAt === undefined
            || toolStartedAt === undefined
            || toolReturnedAt === undefined
            || model.calls !== 2
            || toolCalls !== 1
            || budgetClaims !== 1
            || checkpoints === 0
        )
            throw new Error('The graph replay did not complete the expected model, tool and checkpoint sequence')

        return {
            firstTextMs: firstTextAt - startedAt,
            toolPathMs: toolReturnedAt - toolStartedAt,
            turnMs,
            modelCalls: model.calls,
            toolCalls,
            budgetClaims,
            checkpoints,
        }
    } finally {
        await owner.release()
    }
}

if (
    process.env.LIXPI_GRAPH_BENCHMARK_IN_PROCESS_CHILD === 'true'
    && process.send
) {
    const readyAt = graphReplayClock()
    const timing = await measureGraphReplay(prepareConversationGraph)
    process.send({
        readyAt,
        timing,
    })
}
