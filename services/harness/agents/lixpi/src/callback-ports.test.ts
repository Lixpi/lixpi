import {
    AIMessage,
    HumanMessage,
    type BaseMessage,
    type ToolMessage,
} from '@langchain/core/messages'
import { MemorySaver } from '@langchain/langgraph-checkpoint'
import { createWorkspaceCanvasModule } from '@lixpi/capability-system/backend'
import {
    describe,
    expect,
    it,
    vi,
} from 'vitest'
import { connectCallbackPorts } from './callback-ports.ts'
import { prepareAgentGraph } from './graph.ts'
import {
    type AgentGraphCall,
    type AgentGraphCallback,
    type AgentGraphManifest,
} from './wire.ts'

vi.setConfig({ testTimeout: 30_000 })

// =============================================================================
// FIXTURES
// =============================================================================

type ToolArguments = Record<string, unknown>

type InputRejection = {
    status: string
    error: {
        code: string
        issues: string[]
    }
}

const shape: ToolArguments = {
    kind: 'shape',
    shape: 'rectangle',
    position: {
        x: 50,
        y: 180,
    },
    dimensions: {
        width: 250,
        height: 100,
    },
    text: 'Input: Complex Problem\nAnalyze dependencies and\nidentify subtasks',
    textColor: '#FFFFFF',
}

// A model sent these arguments: a title on a shape, and a style serialized as
// malformed JSON text.
const titledShape: ToolArguments = {
    ...shape,
    title: 'Step 1: Initial Task',
    style: { fill: '#4A90E2' },
}
const titledShapeWithTextStyle: ToolArguments = {
    ...titledShape,
    style: '{"fill": "#4A90E2"}}',
}

const canvasSession = () => {
    const snapshot = {
        workspaceId: 'workspace',
        actorId: 'agent',
        canvasRevision: 1,
        revision: 1,
        canvasState: {
            viewport: {
                x: 0,
                y: 0,
                zoom: 1,
            },
            nodes: [],
            edges: [],
        },
        actors: [],
        ownership: [],
        queue: [],
    }

    return {
        requestId: 'tool-call',
        signal: new AbortController().signal,
        inspect: vi.fn(async () => snapshot),
        updatePresence: vi.fn(async () => snapshot),
        acquire: vi.fn(async (target: string) => ({
            target,
            actorId: 'agent',
            leaseId: `lease-${target}`,
        })),
        release: vi.fn(async () => {}),
        commit: vi.fn(async () => ({
            ...snapshot,
            canvasRevision: 2,
        })),
        resolvePlacement: vi.fn((_changes: unknown, node: { position: object }) => node.position),
    }
}

// The application side of one graph. It serves the real canvas tools and lets
// each test script the model.
class CanvasGraph {
    readonly invoked: ToolArguments[] = []
    readonly budget: string[] = []
    readonly session = canvasSession()
    private readonly saver = new MemorySaver()
    private readonly tools = createWorkspaceCanvasModule(
        async () => this.session as never,
        {} as never,
    ).agentEntries!.filter(entry => 'execute' in entry)

    constructor(
        private readonly reply: (messages: BaseMessage[]) => AIMessage,
        private readonly authorized = true,
    ) {}

    private readonly call: AgentGraphCall = async <T>(callback: AgentGraphCallback): Promise<T> => await this.answer(callback) as T

    private async answer(callback: AgentGraphCallback): Promise<unknown> {
        switch (callback.operation) {
            case 'seed':
                return [new HumanMessage('Draw a diagram.')]
            case 'invoke-model':
                return this.reply(callback.messages)
            case 'before-model':
                return callback.messages
            case 'authorize-tool':
                return this.authorized
            case 'consume-tool-budget':
                this.budget.push(callback.callId)

                return undefined
            case 'invoke-tool': {
                this.invoked.push(callback.input)
                const tool = this.tools.find(entry => entry.name === callback.name)!

                return JSON.stringify(await tool.execute(callback.input, {} as never))
            }
            case 'scratch-list':
                return []
            case 'checkpoint-read':
                return await this.saver.getTuple(callback.config)
            case 'checkpoint-put':
                return await this.saver.put(
                    callback.config,
                    callback.checkpoint,
                    callback.metadata,
                    callback.versions,
                )
            case 'checkpoint-writes':
                return await this.saver.putWrites(
                    callback.config,
                    callback.writes,
                    callback.taskId,
                )
            default:
                return undefined
        }
    }

    async run(): Promise<ToolMessage[]> {
        const manifest: AgentGraphManifest = {
            kind: 'agent',
            environment: {
                participantKey: 'a'.repeat(64),
                isolation: 'shared',
            },
            checkpointThreadId: 'thread',
            systemPrompt: '',
            pinnedContext: '',
            multiStep: false,
            maxGraphSteps: 40,
            tools: this.tools.map(tool => ({
                name: tool.name,
                description: tool.description,
                schema: structuredClone(tool.schema),
            })),
            model: {
                route: 'test-route',
                maxTokens: 1024,
                profile: {
                    model: 'test-model',
                    modelVersion: 'test-model',
                    contextWindow: 200_000,
                    maxCompletionSize: 1024,
                    inferenceProviderCalledByThePlatform: 'local',
                    inferenceCapabilities: {
                        thinkingMode: 'none',
                        requiresAutoToolChoiceWithThinking: false,
                        supportsTemperature: true,
                        supportsSystemPrompt: true,
                        requiresClosedJsonSchema: false,
                        supportedInputKinds: [],
                    },
                },
            },
        }
        const invoke = await prepareAgentGraph(
            {
                ...manifest,
                signal: new AbortController().signal,
            },
            connectCallbackPorts(manifest, this.call),
        )

        return (await invoke()).filter((message): message is ToolMessage => message.getType() === 'tool')
    }
}

const createNode = (id: string, args: ToolArguments): AIMessage => new AIMessage({
    content: '',
    tool_calls: [{
        id,
        name: 'create_canvas_node',
        args,
        type: 'tool_call',
    }],
})

const sendOnce = (args: ToolArguments) => (messages: BaseMessage[]): AIMessage =>
    messages.some(message => message.getType() === 'tool') ? new AIMessage('Done.') : createNode('call-1', args)

const readRejection = (message: BaseMessage): InputRejection => JSON.parse(message.text) as InputRejection

// =============================================================================
// REJECTED TOOL INPUT
// =============================================================================

describe('graph tool input validation', () => {
    it.each([
        {
            name: 'a title on a shape',
            args: titledShape,
            issues: [expect.stringMatching(/^\$\.title: additional property is not allowed .*\btext\b/)],
        },
        {
            name: 'a title and a style sent as text',
            args: titledShapeWithTextStyle,
            issues: [
                expect.stringMatching(/^\$\.title: additional property is not allowed/),
                '$.style: expected object, received string',
            ],
        },
    ])('names each rejected field for $name without running the tool', async ({
        args,
        issues,
    }) => {
        const graph = new CanvasGraph(sendOnce(args))

        const [result] = await graph.run()

        expect(result).toMatchObject({
            name: 'create_canvas_node',
            tool_call_id: 'call-1',
            status: 'error',
        })
        expect(readRejection(result!)).toEqual({
            status: 'error',
            error: {
                code: 'AGENT_TOOL_INPUT_INVALID',
                message: expect.any(String),
                recoverable: true,
                issues,
            },
        })
        expect(result!.text).not.toContain('node_modules')
        expect(graph.budget).toEqual(['call-1'])
        expect(graph.invoked).toEqual([])
        expect(graph.session.commit).not.toHaveBeenCalled()
    })

    it('lets the model correct a rejected shape from the reported issues and commit it', async () => {
        let attempt = titledShapeWithTextStyle
        const graph = new CanvasGraph(messages => {
            const last = messages.at(-1)!

            if (last.getType() !== 'tool')
                return createNode('call-1', attempt)

            const result = readRejection(last)

            if (result.status === 'completed')
                return new AIMessage('Done.')

            // Only the reported issues decide what changes.
            const rejected = new Map(
                result.error.issues.map(issue => [issue.slice(2, issue.indexOf(':')), issue]),
            )
            attempt = Object.fromEntries(
                Object.entries(attempt).flatMap(([field, value]) => {
                    const issue = rejected.get(field)

                    if (issue?.includes('additional property'))
                        return []

                    return [[field, issue?.includes('expected object') ? { fill: '#4A90E2' } : value]]
                }),
            )

            return createNode('call-2', attempt)
        })

        const results = await graph.run()

        expect(results.map(result => result.status)).toEqual(['error', 'success'])
        expect(graph.invoked).toEqual([{
            ...shape,
            style: { fill: '#4A90E2' },
        }])
        expect(graph.session.commit).toHaveBeenCalledExactlyOnceWith(
            1,
            { nodes: [expect.objectContaining({
                type: 'shape',
                shape: 'rectangle',
                text: shape.text,
                textColor: '#FFFFFF',
                style: { fill: '#4A90E2' },
            })] },
            expect.any(Array),
        )
    })

    it('denies an unauthorized call before it validates the arguments', async () => {
        const graph = new CanvasGraph(sendOnce(titledShape), false)

        const [result] = await graph.run()

        expect(readRejection(result!).error.code).toBe('AGENT_TOOL_SCOPE_DENIED')
        expect(graph.budget).toEqual([])
        expect(graph.invoked).toEqual([])
    })
})
