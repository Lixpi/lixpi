// @vitest-environment happy-dom
import {
    describe,
    expect,
    it,
    vi,
} from 'vitest'
import {
    createConversationSettings,
    type AgentHarnessInventoryEntry,
    type ConversationEvent,
    type ConversationEventPayloads,
    type ConversationNativeAgentActivityPage,
    type ConversationNativeAgentSummary,
    type ConversationParticipant,
    type ConversationRun,
    type ConversationSessionStatus,
    type WorkspaceAgentConfigurationState,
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
import { WorkspaceNativeAgentActivity } from './workspace-native-agent-activity.ts'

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

const observation = (overrides: Partial<ConversationNativeAgentSummary> = {}): ConversationNativeAgentSummary => ({
    origin: 'harness-native',
    observationId: 'native-child',
    sessionGeneration: 1,
    parentParticipantId: 'helper',
    parentAttemptId: 'review-attempt',
    harness: 'codex',
    parentage: 'root',
    state: 'running',
    coverage: 'partial',
    label: 'Observed reviewer',
    revision: 4,
    updatedAt: 4,
    ...overrides,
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

const workspaceConfiguration = (): WorkspaceAgentConfigurationState => ({
    protocolVersion: 1,
    workspaceId,
    revision: 1,
    applied: {
        settings: {
            lead: { harnessId: 'lixpi' },
            nativeSubagents: {
                codex: false,
                'claude-code': false,
            },
            modelRouting: { kind: 'account-default' },
        },
        appliedAt: '2026-12-06T00:00:00.000Z',
    },
    canEdit: true,
    leadOptions: [{
        lead: { harnessId: 'lixpi' },
        label: 'Lixpi',
        available: true,
    }, {
        lead: {
            harnessId: 'codex',
            profileId: 'codex',
            runnerId: 'runner',
        },
        label: 'Codex',
        available: true,
    }],
    nativeSubagentStatus: {
        codex: {
            control: 'unknown',
            observation: 'unknown',
        },
        'claude-code': {
            control: 'unsupported',
            observation: 'unknown',
        },
    },
    effectiveModelProfile: {
        id: 'default',
        name: 'Lixpi default',
    },
    accountDefaultModelProfileId: 'default',
    accountDefaultModelProfileBelongsToViewer: true,
    effectiveModelProfileBelongsToViewer: true,
    modelProfileOptions: [{
        id: 'default',
        name: 'Lixpi default',
    }],
})

const overview = (
    configuration?: WorkspaceAgentConfigurationState,
    readInventory?: () => Promise<AgentHarnessInventoryEntry[]>,
) => {
    const setScene = vi.fn<(scene: SceneSnapshot) => void>()
    const changeLead = vi.fn()
    const changeModelRouting = vi.fn()
    const changeNativeSubagents = vi.fn()
    const disposeCards: Array<() => void> = []
    const createCanvas = vi.fn((_options: CanvasOptions) => ({
        ready: Promise.resolve(true),
        setScene,
        setConnectionSettings: vi.fn(),
        destroy: () => disposeCards.forEach(dispose => dispose()),
    }))
    const view = new WorkspaceAgentsCanvas(document, {
        createCanvas,
        overview: true,
        workspaceId,
        readInventory,
        changeLead,
        changeModelRouting,
        changeNativeSubagents,
    })
    view.updateConfiguration(configuration)
    const options = createCanvas.mock.calls[0]![0]
    const scene = () => setScene.mock.lastCall?.[0] ?? options.scene
    const card = (nodeId: string) => {
        const node = scene().nodes.find(item => item.nodeId === nodeId)!
        const container = document.createElement('div')
        const mounted = options.registry.get(node.type)!.mount(node, { contentRoot: container } as ComponentContext)
        document.body.append(container)
        disposeCards.push(() => {
            mounted.destroy()
            container.remove()
        })

        return {
            container,
            button: container.querySelector<HTMLButtonElement>('button.button')!,
        }
    }

    return {
        view,
        scene,
        card,
        changeLead,
        changeModelRouting,
        changeNativeSubagents,
    }
}

const menuOptions = (trigger: HTMLButtonElement): HTMLElement[] => {
    trigger.click()

    return Array.from(document.getElementById(trigger.getAttribute('aria-controls')!)!.querySelectorAll<HTMLElement>('[role="menuitem"]'))
}

describe('system Agents overview', () => {
    it('moves the lead and edges after confirmed workspace settings arrive', () => {
        const configuration = workspaceConfiguration()
        const test = overview(configuration)
        const frames: FrameRequestCallback[] = []
        const requestFrame = vi.spyOn(window, 'requestAnimationFrame').mockImplementation(callback => frames.push(callback))
        const reducedMotion = vi.spyOn(window, 'matchMedia').mockReturnValue({ matches: false } as MediaQueryList)

        try {
            const original = test.scene()
            const codex = test.card('codex')
            expect(test.card('lixpi').container.querySelector('.workspace-agents-node-lead')).not.toBeNull()
            expect(codex.button.textContent).toBe('Make lead')
            codex.button.click()
            const target = configuration.leadOptions[1]!.lead
            expect(test.changeLead).toHaveBeenCalledExactlyOnceWith(target)
            expect(test.scene().nodes[0]?.nodeId).toBe('lixpi')
            expect(frames).toHaveLength(0)
            test.view.updateConfiguration(configuration, true, 'Applying workspace agent settings.')
            expect(test.scene().nodes[0]?.nodeId).toBe('lixpi')
            expect(frames).toHaveLength(0)
            configuration.applied.settings.lead = target
            test.view.updateConfiguration(configuration)
            frames.shift()!(100)
            expect(test.scene().edges.every(edge => edge.source.nodeId === 'codex')).toBe(true)
            const previousX = original.nodes.find(node => node.nodeId === 'codex')!.position.x
            expect(test.scene().nodes[0]?.position.x).toBe(previousX)
            frames.shift()!(230)
            expect(test.scene().nodes[0]?.position.x).toBeLessThan(previousX)
            expect(test.scene().nodes[0]?.position.x).toBeGreaterThan(0)
            frames.shift()!(400)
            expect(test.scene().nodes[0]).toMatchObject({
                nodeId: 'codex',
                position: { x: 0 },
                data: { lead: true },
            })
        } finally {
            test.view.destroy()
            requestFrame.mockRestore()
            reducedMotion.mockRestore()
        }
    })

    it('honors reduced motion for a workspace lead that is not in the viewer’s options', () => {
        const configuration = workspaceConfiguration()
        const test = overview(configuration)
        const reducedMotion = vi.spyOn(window, 'matchMedia').mockReturnValue({ matches: true } as MediaQueryList)
        const requestFrame = vi.spyOn(window, 'requestAnimationFrame')

        try {
            configuration.applied.settings.lead = {
                harnessId: 'claude-code',
                profileId: 'unlisted',
            }
            test.view.updateConfiguration(configuration)
            expect(requestFrame).not.toHaveBeenCalled()
            expect(test.scene().nodes[0]).toMatchObject({
                nodeId: 'claude-code',
                data: { lead: true },
            })
        } finally {
            test.view.destroy()
            requestFrame.mockRestore()
            reducedMotion.mockRestore()
        }
    })

    it('draws system links before inventory or workspace settings resolve', async () => {
        const inventory = Promise.withResolvers<AgentHarnessInventoryEntry[]>()
        const test = overview(undefined, () => inventory.promise)

        try {
            const pending = test.view.refreshInventory()
            expect(test.scene().edges).toHaveLength(2)
            expect(test.scene().nodes.map(node => node.nodeId)).toEqual(['lixpi', 'claude-code', 'codex'])
            inventory.resolve([{
                harness: 'codex',
                connection: 'connected',
                runnerAvailability: 'available',
            }])
            await pending
            expect(test.card('codex').container.textContent).toContain('Connected')
            expect(test.card('codex').button.disabled).toBe(true)
            expect(test.scene().edges).toHaveLength(2)
        } finally {
            test.view.destroy()
        }
    })

    it('offers available profiles for the same harness through the shared Make lead control', () => {
        const configuration = workspaceConfiguration()
        const alternate = {
            harnessId: 'codex' as const,
            profileId: 'alternate',
            runnerId: 'other-runner',
        }
        configuration.leadOptions.push({
            lead: alternate,
            available: true,
            label: 'Codex',
        })
        const test = overview(configuration)

        try {
            const control = test.card('codex').button
            expect(control.textContent).toBe('Make lead')
            const options = menuOptions(control)
            expect(options).toHaveLength(2)
            options[1]!.click()
            expect(test.changeLead).toHaveBeenCalledExactlyOnceWith(alternate)
        } finally {
            test.view.destroy()
        }
    })

    it('shows one effective routing policy with the same shared button treatment as Make lead', () => {
        const test = overview(workspaceConfiguration())

        try {
            const lead = test.card('lixpi')
            const policy = lead.container.querySelector<HTMLButtonElement>('.workspace-agents-profile-actions button')!
            const makeLead = test.card('codex').button
            expect(lead.container.textContent).toContain('Model routing policy')
            expect(policy.textContent).toBe('Lixpi default')
            expect(policy.className).toBe(makeLead.className)
            expect(policy.getAttribute('aria-description')).toContain('Applies to every chat in this workspace.')
            expect(policy.hasAttribute('aria-haspopup')).toBe(false)
        } finally {
            test.view.destroy()
        }
    })

    it('displays each effective routing choice once and sends a workspace policy choice', () => {
        const configuration = workspaceConfiguration()
        configuration.modelProfileOptions.push({
            id: 'research',
            name: 'Research',
        })
        const test = overview(configuration)

        try {
            const policy = test.card('lixpi').container.querySelector<HTMLButtonElement>('.workspace-agents-profile-actions button')!
            const options = menuOptions(policy)
            expect(options.map(option => option.textContent)).toEqual(['Research'])
            options[0]!.click()
            expect(test.changeModelRouting).toHaveBeenCalledExactlyOnceWith({
                kind: 'saved-profile',
                profileId: 'research',
            })
        } finally {
            test.view.destroy()
        }
    })

    it('exposes the account-default reset for a workspace pinned to its single available policy', () => {
        const configuration = workspaceConfiguration()
        configuration.applied.settings.modelRouting = {
            kind: 'saved-profile',
            profileId: 'default',
        }
        const test = overview(configuration)

        try {
            const reset = test.card('lixpi').container.querySelector<HTMLButtonElement>('[aria-label="Follow account default"]')!
            reset.click()
            expect(test.changeModelRouting).toHaveBeenCalledExactlyOnceWith({ kind: 'account-default' })
        } finally {
            test.view.destroy()
        }
    })

    it.each(['account-default', 'saved-profile'] as const)('keeps the viewer’s same-ID policy available when %s comes from another account', kind => {
        const configuration = workspaceConfiguration()
        configuration.applied.settings.modelRouting = kind === 'saved-profile' ? {
            kind,
            profileId: 'default',
        } : { kind }
        configuration.accountDefaultModelProfileBelongsToViewer = false
        configuration.effectiveModelProfileBelongsToViewer = false
        const test = overview(configuration)

        try {
            const policy = test.card('lixpi').container.querySelector<HTMLButtonElement>('.workspace-agents-profile-actions button')!
            expect(policy.textContent).toBe('Lixpi default')
            expect(policy.getAttribute('aria-description')).toContain(kind === 'saved-profile' ? 'another account' : 'workspace owner')
            const options = menuOptions(policy)
            expect(options[0]!.textContent).toBe('Lixpi default · Your saved policy')
            options[0]!.click()
            expect(test.changeModelRouting).toHaveBeenCalledExactlyOnceWith({
                kind: 'saved-profile',
                profileId: 'default',
            })
        } finally {
            test.view.destroy()
        }
    })

    it('allows each supported or unknown native permission separately and exposes the running mode', () => {
        const configuration = workspaceConfiguration()
        const test = overview(configuration)

        try {
            const codex = test.card('codex').container.querySelector<HTMLButtonElement>('[aria-label="Codex native subagents"]')!
            const claude = test.card('claude-code').container.querySelector<HTMLButtonElement>('[aria-label="Claude Code native subagents"]')!
            expect(codex.getAttribute('aria-pressed')).toBe('false')
            expect(codex.getAttribute('aria-description')).toContain('running mode is unverified')
            expect(claude.disabled).toBe(true)
            codex.click()
            expect(test.changeNativeSubagents).toHaveBeenCalledExactlyOnceWith('codex', true)
            expect(codex.getAttribute('aria-pressed')).toBe('false')
        } finally {
            test.view.destroy()
        }
    })
})

describe(projectWorkspaceAgentsGraph, () => {
    it('keeps the scoped observed tree and prefers the durable state on duplicate replay', () => {
        const source = session()
        source.nativeAgents = [
            observation({ state: 'unknown' }),
            observation({
                observationId: 'nested',
                parentage: 'linked',
                parentObservationId: 'native-child',
                label: 'Nested worker',
                state: 'completed',
                coverage: 'reported',
            }),
            observation({
                observationId: 'unlinked',
                parentage: 'linked',
                parentObservationId: 'not-present',
            }),
        ]
        source.events = [
            event('session.attempt.changed', {
                taskId: 'review-task',
                attemptId: 'review-attempt',
                participantId: 'helper',
                state: 'completed',
            }, 3),
            event('native.child.changed', observation(), 4),
            event('native.child.changed', observation(), 4),
            event('native.child.changed', observation({
                sessionGeneration: 2,
                observationId: 'another-generation',
            }), 5),
        ]
        const graph = projectWorkspaceAgentsGraph(monitorState(source))
        const observations = graph.nodes.filter(node => node.kind === 'native-agent')
        expect(observations).toHaveLength(3)
        const parent = observations.find(node => node.nativeObservation?.observationId === 'native-child')!
        const nested = observations.find(node => node.nativeObservation?.observationId === 'nested')!
        const unlinked = observations.find(node => node.nativeObservation?.observationId === 'unlinked')!
        const attempt = graph.nodes.find(node => node.kind === 'attempt')!
        expect(parent).toMatchObject({
            state: 'unknown',
            detail: 'Partial visibility',
        })
        expect(graph.edges).toEqual(expect.arrayContaining([
            expect.objectContaining({
                from: attempt.id,
                to: parent.id,
                label: 'Observed native child',
            }),
            expect.objectContaining({
                from: parent.id,
                to: nested.id,
                label: 'Observed native child',
            }),
            expect.objectContaining({
                from: attempt.id,
                to: unlinked.id,
                label: 'Observed under harness',
            }),
        ]))
        expect(defaultGraph(monitorState(source)).nodes).not.toContainEqual(parent)
        const expanded = new Set(graph.nodes.map(node => node.id))
        const visible = visibleWorkspaceAgentsGraph(graph, expanded, expanded)
        expect(visible.nodes.filter(node => node.kind === 'native-agent')).toHaveLength(3)
    })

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
    it.each([
        'CONVERSATION_WORKSPACE_ACCESS_DENIED',
        'CONVERSATION_NOT_FOUND',
        'CONVERSATION_NATIVE_AGENT_NOT_FOUND',
        'STALE_CONVERSATION_SESSION',
    ])('discards an open native activity panel after a refresh returns %s', async code => {
        class ActivityRejection extends Error {
            constructor(readonly code: string) {
                super('This observed activity is unavailable.')
            }
        }

        const container = document.createElement('div')
        document.body.append(container)
        const nativeObservation = {
            workspaceId,
            conversationAssetId,
            sessionGeneration: 1,
            observationId: 'native-child',
        }
        const read = vi.fn().mockResolvedValueOnce({
            view: 'native-agent-activity',
            observationId: nativeObservation.observationId,
            sessionGeneration: nativeObservation.sessionGeneration,
            items: [{
                kind: 'message',
                role: 'assistant',
                text: 'Private observed result',
                observationId: nativeObservation.observationId,
                activityId: 'result',
                parentAttemptId: 'attempt',
                createdAt: 1,
            }],
        }).mockRejectedValueOnce(new Error(`Request timed out after logging ${code}`))
            .mockRejectedValueOnce(new ActivityRejection(code))
        const activity = new WorkspaceNativeAgentActivity(container, read)

        try {
            activity.open({
                id: 'native-child',
                kind: 'native-agent',
                label: 'Observed reviewer',
                nativeObservation,
            })
            await vi.waitFor(() => expect(container.textContent).toContain('Private observed result'))
            const list = container.querySelector('.workspace-native-activity-list')!
            const refresh = container.querySelector<HTMLButtonElement>('.application-panel-footer button')!
            refresh.click()
            await vi.waitFor(() => expect(container.textContent).toContain('Could not load observed activity.'))
            expect(container.textContent).toContain('Private observed result')
            refresh.click()
            await vi.waitFor(() => expect(container.querySelector('[aria-label="Native subagent activity"]')).toBeNull())
            expect(list.textContent).toBe('')
        } finally {
            activity.close()
            container.remove()
        }
    })

    it('opens only read-only native activity, pages it, and drops stale detail after access is removed', async () => {
        const setScene = vi.fn<(scene: SceneSnapshot) => void>()
        const createCanvas = vi.fn((_options: CanvasOptions) => ({
            ready: Promise.resolve(true),
            setScene,
            setConnectionSettings: vi.fn(),
            destroy: vi.fn(),
        }))
        let resolvePage!: (page: ConversationNativeAgentActivityPage) => void
        const pending = new Promise<ConversationNativeAgentActivityPage>(resolve => void (resolvePage = resolve))
        const firstPage = {
            view: 'native-agent-activity' as const,
            observationId: 'native-child',
            sessionGeneration: 1,
            items: [{
                kind: 'message' as const,
                role: 'delegated-instruction' as const,
                text: 'Review <strong>this text</strong>.',
                observationId: 'native-child',
                activityId: 'instruction',
                parentAttemptId: 'review-attempt',
                createdAt: 4,
            }],
            cursor: 'opaque-next',
        }
        const result = {
            ...firstPage.items[0]!,
            role: 'assistant' as const,
            activityId: 'response',
            text: 'Recorded result',
            historical: true as const,
        }
        const readNativeActivity = vi.fn()
            .mockResolvedValueOnce(firstPage)
            .mockResolvedValueOnce({
                ...firstPage,
                cursor: undefined,
                items: [result],
            })
            .mockResolvedValueOnce({
                ...firstPage,
                cursor: undefined,
                items: [{
                    ...result,
                    text: 'Latest result',
                }],
            })
            .mockReturnValueOnce(pending)
        const view = new WorkspaceAgentsCanvas(document, {
            createCanvas,
            readNativeActivity,
            expandWorkflow: true,
        })
        document.body.append(view.element)
        const source = session()
        source.nativeAgents = [observation()]

        try {
            view.update(monitorState(source))
            const options = createCanvas.mock.calls[0]![0]
            const child = options.scene.nodes.find(node => (node.data as { kind: string }).kind === 'native-agent')!
            const contentRoot = document.createElement('div')
            const card = options.registry.get(child.type)!.mount(child, { contentRoot } as ComponentContext)
            expect(contentRoot.textContent).toContain('Partial visibility')
            expect(contentRoot.querySelector('button, select')).toBeNull()
            expect(readNativeActivity).not.toHaveBeenCalled()
            options.onNodeClick?.(child.nodeId)
            await vi.waitFor(() => expect(view.element.textContent).toContain('Review <strong>this text</strong>.'))
            expect(readNativeActivity).toHaveBeenCalledExactlyOnceWith({
                protocolVersion: 1,
                view: 'native-agent-activity',
                workspaceId,
                conversationAssetId,
                sessionGeneration: 1,
                observationId: 'native-child',
                cursor: undefined,
                limit: 30,
            })
            expect(view.element.querySelector('.workspace-native-activity-text strong')).toBeNull()
            const action = (label: string) => Array.from(view.element.querySelectorAll<HTMLButtonElement>('.application-panel-footer button'))
                .find(button => button.textContent === label)!
            action('Load more').click()
            expect(readNativeActivity).toHaveBeenLastCalledWith(expect.objectContaining({ cursor: 'opaque-next' }))
            await vi.waitFor(() => expect(view.element.textContent).toContain('Recorded result'))
            expect(view.element.textContent).toContain('Recovered activity')
            expect(action('Load more').hidden).toBe(true)
            action('Refresh').click()
            expect(readNativeActivity).toHaveBeenLastCalledWith(expect.objectContaining({ cursor: undefined }))
            await vi.waitFor(() => expect(view.element.textContent).toContain('Latest result'))
            expect(view.element.textContent).not.toContain('Recorded result')
            action('Refresh').click()
            view.update(monitorState())
            expect(view.element.querySelector('[aria-label="Native subagent activity"]')).toBeNull()
            resolvePage(firstPage)
            await pending
            expect(view.element.textContent).not.toContain('Review <strong>this text</strong>.')
            card.destroy()
        } finally {
            view.destroy()
        }
    })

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
