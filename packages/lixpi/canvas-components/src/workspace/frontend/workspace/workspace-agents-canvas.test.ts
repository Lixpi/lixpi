// @vitest-environment happy-dom
import {
    describe,
    expect,
    it,
    vi,
} from 'vitest'
import {
    createConversationSettings,
    type ConversationEvent,
    type ConversationEventPayloads,
    type ConversationParticipant,
    type ConversationRun,
    type ConversationSessionStatus,
} from '@lixpi/constants'
import {
    type CanvasOptions,
    type ComponentContext,
} from '@lixpi/canvas-engine/frontend/runtime'
import { type SceneSnapshot } from '@lixpi/canvas-engine/shared'
import { WorkspaceAgentsCanvas } from './workspace-agents-canvas.ts'
import { projectWorkspaceAgentsGraph } from './workspace-agents-graph.ts'
import { visibleWorkspaceAgentsGraph } from './workspace-agents-graph-view.ts'
import {
    type WorkspaceAgentMonitorSession,
    type WorkspaceAgentMonitorState,
} from './workspace-agent-monitor.ts'

const workspaceId = 'workspace'
const conversationAssetId = 'parent'

const participant = (participantId: string, name: string): ConversationParticipant => ({
    participantId,
    displayName: name,
    harness: participantId === 'lixpi' ? 'lixpi' : 'codex',
    state: 'available',
    sessionGeneration: 1,
    createdAt: 1,
    updatedAt: 2,
})

const event = <Kind extends keyof ConversationEventPayloads>(
    type: Kind,
    payload: ConversationEventPayloads[Kind],
    eventSeq: number,
    runId: string | null = null,
): ConversationEvent => ({
    protocolVersion: 1,
    workspaceId,
    conversationAssetId,
    type,
    payload,
    turnId: null,
    runId,
    epoch: 0,
    eventSeq,
    createdAt: eventSeq,
} as ConversationEvent)

const status = (): ConversationSessionStatus => ({
    lifecycle: 'active',
    sessionGeneration: 1,
    leadParticipantId: 'lixpi',
    leadRevision: 1,
    outstandingTasks: [],
    hasMoreTasks: false,
})

const session = (): WorkspaceAgentMonitorSession => ({
    conversation: {
        protocolVersion: 1,
        workspaceId,
        conversationAssetId,
        title: 'Parent conversation',
        settings: createConversationSettings(),
        settingsRevision: 1,
        queueRevision: 1,
        queuePaused: false,
        queuedTurns: [],
        messages: [],
        documentRevision: 1,
        eventSeq: 10,
        createdAt: 1,
        updatedAt: 10,
    },
    status: status(),
    participants: [
        participant('lixpi', 'Lixpi'),
        {
            ...participant('helper', 'Review agent'),
            spawnedBy: {
                participantId: 'lixpi',
                commandId: 'spawn',
                taskId: 'task',
            },
        },
    ],
    commands: [],
    events: [],
    reports: [],
    historyComplete: true,
})

const monitorState = (...sessions: WorkspaceAgentMonitorSession[]): WorkspaceAgentMonitorState => ({
    sessions,
    profiles: [],
    enrolledProfiles: [],
    profilesUnavailable: false,
    harnesses: [],
    inventoryUnavailable: false,
    loading: false,
})

const run = (state: ConversationRun['state'], id = 'run'): ConversationRun => ({
    runId: id,
    turnId: `${id}-turn`,
    state,
    epoch: 1,
    instructionRevision: 1,
    continuationEpoch: 1,
    budget: {
        modelCalls: 0,
        toolCalls: 0,
        specialistCalls: 0,
        delegationCalls: 0,
        maxModelCalls: 1,
        maxToolCalls: 1,
        maxSpecialistCalls: 1,
        maxDelegationCalls: 1,
    },
    operationIds: [],
    updatedAt: 12,
})

const defaultGraph = (source: WorkspaceAgentMonitorState) =>
    visibleWorkspaceAgentsGraph(projectWorkspaceAgentsGraph(source), new Set(), new Set())

describe(projectWorkspaceAgentsGraph, () => {
    it('projects streaming text and a committed Asset output without requiring a completed transcript', () => {
        const source = session()
        source.events = [
            {
                ...event('message.delta', {
                    messageId: 'reply',
                    offset: 6,
                    text: 'answer',
                }, 3),
                turnId: 'writer',
            },
            {
                ...event('message.delta', {
                    messageId: 'reply',
                    offset: 0,
                    text: 'Draft ',
                }, 2),
                turnId: 'writer',
            },
            event('output.committed', {
                operationId: 'render',
                outputSlot: 'image',
                assetId: 'generated-image',
            }, 4),
        ]
        const graph = projectWorkspaceAgentsGraph(monitorState(source))
        const preview = graph.nodes.find(node => node.label === 'Agent response')
        const image = graph.nodes.find(node => node.outputAssetId === 'generated-image')
        expect(preview).toMatchObject({
            state: 'streaming',
            detail: 'Draft answer',
        })
        expect(image).toMatchObject({
            kind: 'output',
            state: 'committed',
        })
        expect(graph.edges).toEqual(expect.arrayContaining([
            expect.objectContaining({
                to: preview!.id,
                label: 'Produced output',
            }),
            expect.objectContaining({
                to: image!.id,
                label: 'Produced output',
            }),
        ]))
    })

    it('links a spawned helper to its task attempts, recorded tool and delivered report', () => {
        const source = session()
        source.events = [
            event('session.attempt.changed', {
                taskId: 'task',
                attemptId: 'first',
                participantId: 'helper',
                state: 'running',
            }, 2),
            event('session.attempt.changed', {
                taskId: 'task',
                attemptId: 'first',
                participantId: 'helper',
                state: 'outcome-unknown',
            }, 3),
            event('session.attempt.changed', {
                taskId: 'task',
                attemptId: 'second',
                participantId: 'helper',
                state: 'running',
                predecessorAttemptId: 'first',
                turnId: 'review-turn',
            }, 4),
            event('session.report.delivered', {
                reportSeq: 1,
                taskId: 'task',
                attemptId: 'second',
                reporterParticipantId: 'helper',
                delegatorParticipantId: 'lixpi',
                wakeIntentSeq: 7,
            }, 9),
        ]
        source.reports = [{
            reportSeq: 1,
            taskId: 'task',
            attemptId: 'second',
            reporterParticipantId: 'helper',
            delegatorParticipantId: 'lixpi',
            commandId: 'complete',
            summary: 'Checked the output.',
            createdAt: 8,
        }]
        source.status!.effects = [{
            participantId: 'helper',
            taskId: 'task',
            attemptId: 'second',
            toolName: 'inspect_canvas',
            state: 'applied',
            resources: ['canvas'],
            updatedAt: 6,
        }]
        const {
            nodes,
            edges,
        } = projectWorkspaceAgentsGraph(monitorState(source))
        const helper = nodes.find(node => node.label === 'Review agent')!
        const lead = nodes.find(node => node.kind === 'agent' && node.label === 'Lixpi')!
        const first = nodes.find(node => node.kind === 'attempt' && node.state === 'outcome-unknown')!
        const second = nodes.find(node => node.kind === 'attempt' && node.state === 'running')!
        const tool = nodes.find(node => node.label === 'inspect_canvas')!
        const report = nodes.find(node => node.kind === 'report')!

        expect(first.history).toEqual(['Running'])
        expect(report).toMatchObject({
            state: 'delivered',
            detail: 'Checked the output.',
        })
        expect(edges).toEqual(expect.arrayContaining([
            expect.objectContaining({
                from: lead.id,
                to: helper.id,
                label: 'Spawned helper',
                lineage: true,
            }),
            expect.objectContaining({
                from: first.id,
                to: second.id,
                label: 'Previous attempt',
            }),
            expect.objectContaining({
                from: second.id,
                to: report.id,
                label: 'Produced report',
            }),
            expect.objectContaining({
                from: second.id,
                to: tool.id,
                label: 'Recorded tool effect',
            }),
        ]))
    })

    it('uses confirmed connections instead of enrollment and never links unobserved parents', () => {
        const source = session()
        source.participants = [{
            ...participant('helper', 'Review agent'),
            spawnedBy: {
                participantId: 'missing-participant',
                commandId: 'spawn',
            },
        }]
        source.conversation.delegatedBy = {
            workspaceId: 'other',
            workspaceName: 'Parent',
            conversationAssetId: 'inaccessible',
            turnId: 'turn',
            operationId: 'op',
        }
        const state = monitorState(source)
        state.profilesUnavailable = true
        state.enrolledProfiles = [{
            runnerId: 'runner',
            profileId: 'unknown',
            location: 'customer',
        }, {
            runnerId: 'runner',
            profileId: 'live',
            location: 'customer',
        }]
        state.profiles = [{
            runnerId: 'runner',
            profileId: 'live',
            location: 'customer',
            harness: 'codex',
            authMode: 'customer-sign-in',
        }]
        state.harnesses = [
            {
                harness: 'codex',
                connection: 'unavailable',
                runnerAvailability: 'available',
            },
            {
                harness: 'claude-code',
                connection: 'connected',
                runnerAvailability: 'offline',
            },
        ]
        const {
            nodes,
            edges,
        } = projectWorkspaceAgentsGraph(state)

        expect(nodes.filter(node => node.kind === 'harness')).toMatchObject([
            {
                harness: 'lixpi',
                label: 'Lixpi',
                state: 'idle',
            },
            {
                harness: 'claude-code',
                label: 'Claude Code',
                state: 'idle',
                detail: 'Runner offline',
            },
        ])
        expect(edges.map(edge => edge.label)).not.toContain('Spawned helper')
        expect(edges.map(edge => edge.label)).not.toContain('Started this conversation')
    })

    it('shows one idle hub per connected harness across many idle conversations', () => {
        const conversations = Array.from({ length: 30 }, (_value, index) => {
            const entry = session()
            entry.conversation = {
                ...entry.conversation,
                conversationAssetId: `idle-${index}`,
                title: `Idle conversation ${index}`,
                run: index % 2 ? run('completed') : run('queued'),
            }

            return entry
        })
        const state = monitorState(...conversations)
        state.harnesses = [
            {
                harness: 'claude-code',
                connection: 'connected',
                runnerAvailability: 'available',
            },
            {
                harness: 'codex',
                connection: 'connected',
                runnerAvailability: 'available',
            },
        ]

        expect(defaultGraph(state)).toMatchObject({
            nodes: [
                {
                    kind: 'harness',
                    label: 'Lixpi',
                    state: 'idle',
                },
                {
                    kind: 'harness',
                    label: 'Codex',
                    state: 'idle',
                },
                {
                    kind: 'harness',
                    label: 'Claude Code',
                    state: 'idle',
                },
            ],
            edges: [
                {
                    label: 'Connected harness',
                    lineage: true,
                },
                {
                    label: 'Connected harness',
                    lineage: true,
                },
            ],
        })
    })

    it('distinguishes active built-in workers, budget waits, and historical worker records', () => {
        const first = session()
        first.conversation.run = run('running')
        const second = session()
        second.conversation = {
            ...second.conversation,
            conversationAssetId: 'parallel',
            title: 'Parallel request',
            run: run('waiting-input', 'other-run'),
        }
        const waiting = session()
        waiting.conversation = {
            ...waiting.conversation,
            conversationAssetId: 'budget',
            title: 'Budget wait',
            run: {
                ...run('waiting-tools', 'budget-run'),
                budgetBlockedOn: 'modelCalls',
            },
        }
        const state = monitorState(first, second, waiting)
        const active = defaultGraph(state)

        expect(active.nodes).toMatchObject([
            {
                kind: 'harness',
                label: 'Lixpi',
                state: 'working',
            },
            {
                kind: 'agent',
                label: 'Parent conversation',
                active: true,
                state: 'working',
            },
            {
                kind: 'agent',
                label: 'Parallel request',
                active: true,
                state: 'waiting-input',
            },
        ])
        expect(active.edges.filter(edge => edge.label === 'Runs on harness').map(edge => edge.from)).toEqual([active.nodes[0]!.id, active.nodes[0]!.id])

        second.error = 'Could not refresh this agent session.'
        expect(defaultGraph(state).nodes.some(node => node.label === 'Parallel request')).toBe(false)
        second.error = undefined

        first.conversation.run = run('completed')
        second.conversation.run = run('completed', 'other-run')
        const settled = projectWorkspaceAgentsGraph(state)
        const harness = settled.nodes.find(node => node.kind === 'harness')!
        expect(defaultGraph(state).nodes).toMatchObject([{
            label: 'Lixpi',
            state: 'idle',
        }])
        const history = visibleWorkspaceAgentsGraph(settled, new Set([harness.id]), new Set())
        expect(history.nodes.find(node => node.label === 'Parent conversation')).toMatchObject({
            active: false,
            state: 'completed',
        })
        expect(history.nodes.some(node => node.kind === 'task' || node.kind === 'run')).toBe(false)
    })

    it('shows the current attempt from confirmed participant state when event history is incomplete', () => {
        const source = session()
        source.historyComplete = false
        source.participants[1]!.execution = {
            activeTaskId: 'task',
            activeAttemptId: 'current',
        }
        const {
            nodes,
            edges,
        } = projectWorkspaceAgentsGraph(monitorState(source))
        const helper = nodes.find(node => node.label === 'Review agent')!
        const attempt = nodes.find(node => node.kind === 'attempt')!

        expect(helper.state).toBe('working')
        expect(attempt.state).toBeUndefined()
        expect(edges).toContainEqual(expect.objectContaining({
            from: helper.id,
            to: attempt.id,
            label: 'Current attempt',
        }))
        expect(nodes.find(node => node.kind === 'conversation')?.detail).toContain('Some activity')
    })

    it('omits history after Clear and uses known parent operations for child conversations', () => {
        const source = session()
        source.conversation.operations = [{
            operationId: 'op',
            turnId: 'turn',
            responseMessageId: 'reply',
            operationKey: 'delegate',
            state: 'running',
            outputAssetIds: {},
            createdAt: 2,
            updatedAt: 5,
        }]
        const child = session()
        child.conversation = {
            ...child.conversation,
            conversationAssetId: 'child',
            delegatedBy: {
                workspaceId,
                workspaceName: 'Parent',
                conversationAssetId,
                turnId: 'turn',
                operationId: 'op',
            },
        }
        child.status!.lifecycle = 'cleared'
        const state = monitorState(source, child)
        const cleared = projectWorkspaceAgentsGraph(state)
        expect(cleared.nodes.filter(node => node.conversationAssetId === 'child').map(node => node.kind)).toEqual(['conversation'])

        child.status!.lifecycle = 'active'
        const active = projectWorkspaceAgentsGraph(state)
        expect(active.edges.some(edge => edge.label === 'Started this conversation')).toBe(true)
    })
})

describe(WorkspaceAgentsCanvas, () => {
    it('starts with available agents, expands only clicked work, and keeps the same canvas and local positions during updates', () => {
        const setScene = vi.fn<(scene: SceneSnapshot) => void>()
        const destroy = vi.fn()
        const createCanvas = vi.fn((_options: CanvasOptions) => ({
            ready: Promise.resolve(true),
            setScene,
            setConnectionSettings: vi.fn(),
            destroy,
        }))
        const view = new WorkspaceAgentsCanvas(document, { createCanvas })
        document.body.append(view.element)

        try {
            const source = session()
            source.conversation.run = run('running')
            source.participants[1]!.execution = {
                activeTaskId: 'review-task',
                activeAttemptId: 'review-attempt',
            }
            source.participants.push({
                ...participant('disconnected', 'Offline agent'),
                state: 'disconnected',
            })
            source.events = [
                event('session.attempt.changed', {
                    taskId: 'review-task',
                    attemptId: 'review-attempt',
                    participantId: 'helper',
                    state: 'running',
                }, 3),
                event('session.attempt.changed', {
                    taskId: 'different-task',
                    attemptId: 'different-attempt',
                    participantId: 'lixpi',
                    state: 'completed',
                }, 4),
            ]
            source.status!.effects = [{
                participantId: 'helper',
                taskId: 'review-task',
                attemptId: 'review-attempt',
                toolName: 'inspect_canvas',
                state: 'applied',
                resources: ['canvas'],
                updatedAt: 5,
            }, {
                participantId: 'lixpi',
                taskId: 'different-task',
                attemptId: 'different-attempt',
                toolName: 'unrelated_tool',
                state: 'applied',
                resources: [],
                updatedAt: 6,
            }]
            const state = monitorState(source)
            state.harnesses = [{
                harness: 'codex',
                connection: 'connected',
                runnerAvailability: 'available',
            }]
            view.update(state)
            const options = createCanvas.mock.calls[0]![0]!
            const labels = (scene: SceneSnapshot) => scene.nodes.map(node => (node.data as { label: string }).label)
            const latest = () => setScene.mock.lastCall![0]
            expect(options.scrollCapture).toBe('always')
            expect(options.interaction).toMatchObject({ viewport: {
                minZoom: 0.1,
                maxZoom: 2,
            } })
            expect(options.locked).not.toBe(true)
            expect(view.element.matches('.workspace-canvas')).toBe(true)
            expect(view.element.querySelector('.workspace-pane > .workspace-viewport-mount')).toBeTruthy()
            expect(view.element.querySelector('button,select,aside')).toBeNull()
            expect(labels(options.scene)).toEqual(['Lixpi', 'Codex', 'Parent conversation', 'Review agent'])
            expect(options.scene.edges.length).toBe(4)
            const helper = options.scene.nodes.find(node => (node.data as { label: string }).label === 'Review agent')!
            const contentRoot = document.createElement('div')
            const registration = options.registry.get(helper.type)!
            expect(registration.geometry.movable).toBe(true)
            const card = registration.mount(helper, { contentRoot } as ComponentContext)
            expect(contentRoot.textContent).toContain('Review agent')
            expect(contentRoot.textContent).toContain('Working')
            card.destroy()
            expect(contentRoot.childNodes).toHaveLength(0)
            const position = {
                x: 819,
                y: 481,
            }
            options.onIntent({
                kind: 'geometry',
                sceneKey: options.scene.sceneKey,
                revision: options.scene.revision,
                changes: [{
                    nodeId: helper.nodeId,
                    position,
                    dimensions: helper.dimensions,
                }],
            })
            options.onNodeClick?.(helper.nodeId)
            expect(labels(latest())).toEqual(expect.arrayContaining(['Lixpi', 'Codex', 'Review agent', 'Delegated task']))
            expect(latest().nodes.length).toBe(5)
            const task = latest().nodes.find(node => (node.data as { kind: string }).kind === 'task')!
            options.onNodeClick?.(task.nodeId)
            expect(labels(latest())).toContain('inspect_canvas')
            expect(labels(latest())).not.toContain('unrelated_tool')

            source.events.push(event('session.attempt.changed', {
                taskId: 'review-task',
                attemptId: 'review-attempt',
                participantId: 'helper',
                state: 'completed',
            }, 8))
            source.participants[1]!.execution = undefined
            view.update(state)
            expect(latest().nodes.find(node => node.nodeId === helper.nodeId)?.position).toEqual(position)
            expect(latest().nodes.find(node => node.nodeId === helper.nodeId)?.data).toMatchObject({
                active: false,
                state: 'completed',
            })
            expect(latest().nodes.find(node => (node.data as { kind: string }).kind === 'attempt')?.data).toMatchObject({ state: 'completed' })
            options.onNodeClick?.(task.nodeId)
            expect(labels(latest())).not.toContain('inspect_canvas')
            options.onNodeClick?.(helper.nodeId)
            expect(labels(latest())).toEqual(['Lixpi', 'Codex', 'Parent conversation'])
            const hub = latest().nodes.find(node => (node.data as { label: string }).label === 'Codex')!
            options.onNodeClick?.(hub.nodeId)
            expect(labels(latest())).toEqual(['Lixpi', 'Codex', 'Parent conversation', 'Review agent'])
            expect(latest().nodes.find(node => node.nodeId === helper.nodeId)?.data).toMatchObject({
                active: false,
                state: 'completed',
            })
            expect(createCanvas).toHaveBeenCalledOnce()
        } finally {
            view.destroy()
        }

        expect(destroy).toHaveBeenCalledOnce()
        expect(view.element.isConnected).toBe(false)
    })

    it('mounts the Main-style viewport with the idle Lixpi harness in an empty workspace', () => {
        const createCanvas = vi.fn((_options: CanvasOptions) => ({
            ready: Promise.resolve(true),
            setScene: vi.fn(),
            setConnectionSettings: vi.fn(),
            destroy: vi.fn(),
        }))
        const view = new WorkspaceAgentsCanvas(document, { createCanvas })
        view.update(monitorState())

        try {
            expect(createCanvas).toHaveBeenCalledOnce()
            expect(createCanvas.mock.calls[0]![0]).toMatchObject({
                scene: { nodes: [expect.objectContaining({ data: expect.objectContaining({
                    kind: 'harness',
                    harness: 'lixpi',
                    state: 'idle',
                }) })] },
                scrollCapture: 'always',
                interaction: { viewport: {
                    minZoom: 0.1,
                    maxZoom: 2,
                } },
            })
        } finally {
            view.destroy()
        }
    })
})
