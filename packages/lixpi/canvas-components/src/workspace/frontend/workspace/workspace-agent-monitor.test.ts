import {
    afterEach,
    describe,
    expect,
    it,
    vi,
} from 'vitest'
import {
    type ConversationEvent,
    type ConversationNativeAgentSummary,
    type ConversationSessionStatus,
    type ConversationSnapshot,
} from '@lixpi/constants'
import { WorkspaceAgentMonitor } from './workspace-agent-monitor.ts'
import { type WorkspaceConversationPorts } from './workspace-conversation-controller.ts'

const workspaceId = 'workspace'
const snapshot = (conversationAssetId: string, eventSeq = 0): ConversationSnapshot => ({
    protocolVersion: 1,
    workspaceId,
    conversationAssetId,
    title: conversationAssetId,
    eventSeq,
    updatedAt: eventSeq,
} as ConversationSnapshot)

const status = (): ConversationSessionStatus => ({
    lifecycle: 'active',
    sessionGeneration: 1,
    leadParticipantId: 'lixpi',
    leadRevision: 0,
    outstandingTasks: [],
    hasMoreTasks: false,
    launchChoices: [{
        runnerId: 'runner',
        profileId: 'codex',
        harness: 'codex',
        authMode: 'customer-sign-in',
        location: 'customer',
    }],
})

const event = (conversationAssetId: string, eventSeq: number): ConversationEvent => ({
    protocolVersion: 1,
    workspaceId,
    conversationAssetId,
    type: 'session.lifecycle.changed',
    eventSeq,
    turnId: null,
    runId: null,
    epoch: 0,
    createdAt: eventSeq,
    payload: {
        state: 'active',
        sessionGeneration: 1,
    },
})

const fixture = (nativeAgents?: NonNullable<WorkspaceConversationPorts['session']>['nativeAgents']) => {
    const saved = new Map([['one', snapshot('one')]])
    const linked = new Map<string, ConversationSnapshot>()
    const recorded = new Map<string, ConversationEvent[]>()
    let receive: (event: ConversationEvent) => void = vi.fn()
    let reconnect: () => void = vi.fn()
    const dispose = vi.fn()
    const childDispose = vi.fn()
    const ports = {
        list: vi.fn(async () => ({ conversations: [...saved.values()] })),
        get: vi.fn<WorkspaceConversationPorts['get']>(async request => (saved.get(request.conversationAssetId) ?? linked.get(request.conversationAssetId))!),
        subscribe: vi.fn<WorkspaceConversationPorts['subscribe']>(() => childDispose),
        agentHarnessInventory: vi.fn<NonNullable<WorkspaceConversationPorts['agentHarnessInventory']>>().mockResolvedValue([]),
        subscribeWorkspace: vi.fn((_workspaceId, handler, reconnected) => {
            receive = handler
            reconnect = reconnected

            return dispose
        }),
        enrolledAgentProfiles: vi.fn(async () => ({
            enrollmentAvailable: true,
            profiles: [{
                runnerId: 'runner',
                profileId: 'codex',
                location: 'customer' as const,
            }],
            tiers: [],
        })),
        replay: vi.fn(async request => {
            const next = (recorded.get(request.conversationAssetId) ?? []).filter(item => item.eventSeq > request.afterEventSeq)

            return {
                events: next.slice(0, 1),
                eventSeq: next.at(-1)?.eventSeq ?? request.afterEventSeq,
                hasMore: next.length > 1,
                snapshotRequired: false,
            }
        }),
        session: {
            nativeAgents,
            status: vi.fn(async () => status()),
            participants: vi.fn(async () => ({
                sessionGeneration: 1,
                leadParticipantId: 'lixpi',
                leadRevision: 0,
                participants: [],
            })),
            activity: vi.fn(async () => ({ commands: [] })),
            reports: vi.fn(async () => ({ reports: [] })),
            command: vi.fn<NonNullable<WorkspaceConversationPorts['session']>['command']>(async request => ({
                status: 'accepted',
                commandId: request.commandId,
                kind: request.command.kind,
                sessionCommandSeq: 1,
                sessionGeneration: 1,
                leadParticipantId: 'lixpi',
                leadRevision: 0,
                eventSeq: 1,
            })),
        },
    }
    const monitor = new WorkspaceAgentMonitor(workspaceId, ports as unknown as WorkspaceConversationPorts)

    return {
        monitor,
        ports,
        saved,
        linked,
        recorded,
        dispose,
        childDispose,
        emit: (value: ConversationEvent) => receive(value),
        reconnect: () => reconnect(),
    }
}

afterEach(() => vi.useRealTimers())

describe(WorkspaceAgentMonitor, () => {
    it('reads the authoritative native tree after replay gaps and refreshes it for child events', async () => {
        vi.useFakeTimers()
        const child: ConversationNativeAgentSummary = {
            origin: 'harness-native',
            observationId: 'native-child',
            sessionGeneration: 1,
            parentParticipantId: 'root',
            parentAttemptId: 'attempt',
            harness: 'codex',
            parentage: 'root',
            state: 'unknown',
            coverage: 'partial',
            revision: 1,
            updatedAt: 1,
        }
        const nativeAgents = vi.fn<NonNullable<NonNullable<WorkspaceConversationPorts['session']>['nativeAgents']>>()
            .mockResolvedValueOnce({
                view: 'native-agents',
                sessionGeneration: 1,
                items: [],
                cursor: 'more',
            })
            .mockResolvedValue({
                view: 'native-agents',
                sessionGeneration: 1,
                items: [child],
            })
        const {
            monitor,
            ports,
            saved,
            emit,
        } = fixture(nativeAgents)
        saved.set('one', snapshot('one', 1))
        ports.replay.mockResolvedValueOnce({
            events: [],
            eventSeq: 1,
            hasMore: false,
            snapshotRequired: true,
        })

        try {
            await monitor.start()
            expect(monitor.state.sessions[0]).toMatchObject({
                historyComplete: false,
                nativeAgents: [child],
            })
            expect(nativeAgents).toHaveBeenNthCalledWith(2, expect.objectContaining({
                view: 'native-agents',
                sessionGeneration: 1,
                conversationAssetId: 'one',
                cursor: 'more',
            }))
            saved.set('one', snapshot('one', 2))
            emit({
                ...event('one', 2),
                type: 'native.child.changed',
                payload: child,
            })
            await vi.advanceTimersByTimeAsync(200)
            expect(nativeAgents).toHaveBeenCalledTimes(3)
        } finally {
            monitor.destroy()
        }
    })

    it('publishes verified connections without launch preferences or active workspace sessions', async () => {
        const {
            monitor,
            ports,
            saved,
        } = fixture()
        const inventory = [
            {
                harness: 'claude-code',
                connection: 'connected',
                runnerAvailability: 'available',
            },
            {
                harness: 'codex',
                connection: 'connected',
                runnerAvailability: 'busy',
            },
        ] as const
        ports.agentHarnessInventory.mockResolvedValue([...inventory])
        saved.clear()

        try {
            await monitor.start()
            expect(monitor.state).toMatchObject({
                sessions: [],
                profiles: [],
                harnesses: inventory,
                inventoryUnavailable: false,
            })
            expect(ports.session.status).not.toHaveBeenCalled()

            for (const id of ['one', 'two', 'three', 'four', 'five'])
                saved.set(id, snapshot(id))

            ports.session.status.mockResolvedValue({
                ...status(),
                launchChoices: [],
            })
            await monitor.refresh()
            expect(monitor.state.sessions).toHaveLength(5)
            expect(monitor.state.sessions.every(session => session.status?.leadParticipantId === 'lixpi')).toBe(true)
            expect(monitor.state.profiles).toEqual([])
            expect(monitor.state.harnesses).toEqual(inventory)
        } finally {
            monitor.destroy()
        }
    })

    it('subscribes before enumerating all pages, replays session history, and deduplicates launch choices', async () => {
        const {
            monitor,
            ports,
            saved,
            recorded,
            dispose,
        } = fixture()
        saved.set('one', snapshot('one', 2))
        saved.set('two', snapshot('two'))
        recorded.set('one', [event('one', 1), event('one', 2)])
        ports.list.mockResolvedValueOnce({
            conversations: [saved.get('one')!],
            cursor: 'next',
        } as never)
        ports.list.mockResolvedValueOnce({ conversations: [snapshot('two')] })

        try {
            await monitor.start()
            expect(ports.subscribeWorkspace.mock.invocationCallOrder[0]).toBeLessThan(ports.list.mock.invocationCallOrder[0]!)
            expect(ports.list).toHaveBeenLastCalledWith(expect.objectContaining({
                workspaceId,
                cursor: 'next',
            }))
            expect(ports.replay).toHaveBeenCalledTimes(2)
            expect(monitor.state.sessions.map(row => row.conversation.conversationAssetId)).toEqual(['one', 'two'])
            expect(monitor.state.sessions[0]).toMatchObject({
                historyComplete: true,
                events: [event('one', 1), event('one', 2)],
            })
            expect(monitor.state.profiles).toHaveLength(1)
            expect(monitor.state.enrolledProfiles).toHaveLength(1)
        } finally {
            monitor.destroy()
        }

        expect(dispose).toHaveBeenCalledOnce()
    })

    it('repairs missed updates on reconnect and coalesces scoped live hints', async () => {
        vi.useFakeTimers()
        const {
            monitor,
            ports,
            saved,
            recorded,
            emit,
            reconnect,
        } = fixture()

        try {
            await monitor.start()
            saved.set('one', snapshot('one', 2))
            recorded.set('one', [event('one', 1), event('one', 2)])
            reconnect()
            await vi.advanceTimersByTimeAsync(0)
            expect(monitor.state.sessions[0]?.events).toHaveLength(2)
            expect(ports.list).toHaveBeenCalledTimes(2)
            ports.get.mockClear()
            saved.set('one', snapshot('one', 3))
            recorded.get('one')!.push(event('one', 3))
            emit({
                ...event('foreign', 1),
                workspaceId: 'other',
            })
            emit(event('one', 3))
            emit(event('one', 3))
            await vi.advanceTimersByTimeAsync(200)
            expect(ports.get).toHaveBeenCalledOnce()
            expect(ports.list).toHaveBeenCalledTimes(2)
            expect(monitor.state.sessions[0]?.events).toHaveLength(3)
        } finally {
            monitor.destroy()
        }
    })

    it('drops cleared history immediately, rejects stale list rows, and cancels timers on destruction', async () => {
        vi.useFakeTimers()
        const {
            monitor,
            ports,
            emit,
            dispose,
        } = fixture()
        await monitor.start()
        const changed = vi.fn()
        monitor.onChange(changed)
        emit({
            ...event('one', 1),
            payload: {
                state: 'clearing',
                sessionGeneration: 1,
            },
        } as ConversationEvent)
        expect(monitor.state.sessions).toEqual([])
        await monitor.refresh()
        expect(monitor.state.sessions).toEqual([])
        expect(ports.session.status).toHaveBeenCalledOnce()
        monitor.destroy()
        changed.mockClear()
        emit(event('two', 1))
        await vi.advanceTimersByTimeAsync(30_000)
        expect(changed).not.toHaveBeenCalled()
        expect(ports.list).toHaveBeenCalledTimes(2)
        expect(dispose).toHaveBeenCalledOnce()
    })

    it('marks a replay gap while keeping a verified snapshot', async () => {
        const {
            monitor,
            ports,
            saved,
        } = fixture()
        saved.set('one', snapshot('one', 3))
        ports.replay.mockResolvedValueOnce({
            events: [],
            eventSeq: 3,
            hasMore: false,
            snapshotRequired: true,
        })

        try {
            await monitor.start()
            expect(monitor.state.sessions[0]).toMatchObject({
                conversation: { eventSeq: 3 },
                status: { lifecycle: 'active' },
                historyComplete: false,
            })
        } finally {
            monitor.destroy()
        }
    })

    it('reads an observed reservation and removes cached scope on workspace access loss', async () => {
        vi.useFakeTimers()
        const {
            monitor,
            ports,
            linked,
            recorded,
            emit,
        } = fixture()

        try {
            await monitor.start()
            recorded.set('reservation', [event('reservation', 1)])
            linked.set('reservation', snapshot('reservation', 1))
            emit(event('reservation', 1))
            await vi.advanceTimersByTimeAsync(200)
            expect(monitor.state.sessions.map(row => row.conversation.conversationAssetId)).toEqual(['reservation', 'one'])

            await monitor.refresh()
            expect(monitor.state.sessions.map(row => row.conversation.conversationAssetId)).toEqual(['reservation', 'one'])
            ports.list.mockRejectedValueOnce(new Error('WORKSPACE_ACCESS_DENIED'))
            await monitor.refresh()
            expect(monitor.state.sessions).toEqual([])
            expect(monitor.state.profiles).toEqual([])
            expect(monitor.state.enrolledProfiles).toEqual([])
        } finally {
            monitor.destroy()
        }
    })

    it('loads exact linked children and recursively prunes their scoped subscriptions', async () => {
        vi.useFakeTimers()
        const {
            monitor,
            ports,
            saved,
            linked,
            recorded,
            childDispose,
        } = fixture()
        const parent = snapshot('one')
        const child = {
            ...snapshot('child', 1),
            workspaceId: 'child-workspace',
        }
        const grandchild = {
            ...snapshot('grandchild'),
            workspaceId: 'grandchild-workspace',
        }
        const link = {
            operationId: 'delegate-1',
            childWorkspaceId: child.workspaceId,
            childConversationAssetId: child.conversationAssetId,
        }
        saved.set('one', {
            ...parent,
            childTraceCursor: 'next-page',
        })
        linked.set('child', {
            ...child,
            childTraces: [
            {
                operationId: 'cycle',
                childWorkspaceId: parent.workspaceId,
                childConversationAssetId: parent.conversationAssetId,
            },
            {
                operationId: 'delegate-2',
                childWorkspaceId: grandchild.workspaceId,
                childConversationAssetId: grandchild.conversationAssetId,
            },
        ],
        })
        linked.set('grandchild', grandchild)
        const normalGet = ports.get.getMockImplementation()!
        ports.get.mockImplementation(async request => request.childTraceCursor === 'next-page' ? {
            ...parent,
            childTraces: [link],
        } : await normalGet(request))
        const firstChildEvent = {
            ...event('child', 1),
            workspaceId: child.workspaceId,
        }
        recorded.set('child', [firstChildEvent])

        try {
            await monitor.start()
            expect(monitor.state.sessions.map(row => row.conversation.conversationAssetId)).toEqual(['child', 'grandchild', 'one'])
            expect(ports.list).toHaveBeenCalledOnce()
            expect(ports.list).toHaveBeenCalledWith(expect.objectContaining({ workspaceId }))
            expect(ports.subscribe.mock.calls.map(call => call.slice(0, 2))).toEqual([[child.workspaceId, 'child'], [grandchild.workspaceId, 'grandchild']])
            expect(monitor.state.sessions.find(row => row.conversation.conversationAssetId === 'child')?.events).toEqual([firstChildEvent])
            const receive = ports.subscribe.mock.calls[0]![2]
            receive({
                ...event('unrelated', 10),
                workspaceId: child.workspaceId,
            })
            const secondChildEvent = {
                ...event('child', 2),
                workspaceId: child.workspaceId,
            }
            recorded.get('child')!.push(secondChildEvent)
            linked.set('child', {
                ...linked.get('child')!,
                eventSeq: 2,
            })
            receive(secondChildEvent)
            await vi.advanceTimersByTimeAsync(200)
            expect(monitor.state.sessions.find(row => row.conversation.conversationAssetId === 'child')?.events).toEqual([firstChildEvent, secondChildEvent])
            expect(ports.get.mock.calls.some(([request]) => request.conversationAssetId === 'unrelated')).toBe(false)

            saved.set('one', parent)
            await monitor.refresh()
            expect(monitor.state.sessions.map(row => row.conversation.conversationAssetId)).toEqual(['one'])
            expect(childDispose).toHaveBeenCalledTimes(2)
            const priorRequests = ports.get.mock.calls.length
            receive(secondChildEvent)
            await vi.advanceTimersByTimeAsync(200)
            expect(ports.get.mock.calls.length).toBe(priorRequests)
        } finally {
            monitor.destroy()
        }
    })

    it('never subscribes when the exact child read denies access', async () => {
        const {
            monitor,
            ports,
            saved,
        } = fixture()
        saved.set('one', {
            ...snapshot('one'),
            childTraces: [{
                operationId: 'delegate',
                childWorkspaceId: 'private-child-workspace',
                childConversationAssetId: 'private-child',
            }],
        })
        const normalGet = ports.get.getMockImplementation()!
        ports.get.mockImplementation(async request => {
            if (request.workspaceId === 'private-child-workspace')
                throw new Error('CONVERSATION_WORKSPACE_ACCESS_DENIED')

            return await normalGet(request)
        })

        try {
            await monitor.start()
            expect(monitor.state.sessions.map(row => row.conversation.conversationAssetId)).toEqual(['one'])
            expect(ports.get).toHaveBeenCalledWith(expect.objectContaining({
                workspaceId: 'private-child-workspace',
                conversationAssetId: 'private-child',
            }))
            expect(ports.session.status).toHaveBeenCalledOnce()
            expect(ports.subscribe).not.toHaveBeenCalled()
        } finally {
            monitor.destroy()
        }
    })
})
