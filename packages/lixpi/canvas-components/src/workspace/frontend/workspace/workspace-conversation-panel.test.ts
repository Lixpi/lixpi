// @vitest-environment happy-dom
import { describe, expect, it, vi } from 'vitest'
import { createConversationSettings, type ConversationSnapshot, type ConversationSessionStatus, type ConversationPendingApproval, type ConversationApprovalRequest, type ConversationApprovalResponse } from '@lixpi/constants'
import { WorkspaceConversationController, type WorkspaceConversationPorts } from './workspace-conversation-controller.ts'
import { WorkspaceConversationPanel } from './workspace-conversation-panel.ts'
import { WorkspaceConversationLayout } from './workspace-conversation-layout.ts'
import { ViewportController } from '@lixpi/canvas-engine/frontend/viewport'
import { type CanvasConversationEditorMount, type CanvasConversationThread } from './canvas-conversation-run.ts'

const fixture = (
    overrides: Partial<ConversationSnapshot> = {},
    session?: WorkspaceConversationPorts['session'],
    composerActions?: HTMLElement,
) => {
    const current: ConversationSnapshot = {
        protocolVersion: 1,
        workspaceId: 'workspace',
        conversationAssetId: 'conversation',
        title: 'Conversation',
        settings: createConversationSettings(),
        settingsRevision: 1,
        queueRevision: 1,
        queuePaused: false,
        queuedTurns: [],
        messages: [{
            messageId: 'message',
            turnId: 'turn',
            role: 'assistant',
            text: 'Command-log text',
            complete: false,
            createdAt: 1,
        }],
        documentRevision: 1,
        eventSeq: 1,
        createdAt: 1,
        updatedAt: 1,
        ...overrides,
    }
    const ports: WorkspaceConversationPorts = {
        session,
        create: async () => current,
        list: async () => ({ conversations: [current] }),
        get: async () => current,
        submit: vi.fn(),
        settings: vi.fn(),
        stop: vi.fn(),
        queue: vi.fn(),
        replay: async () => ({
            events: [],
            eventSeq: 1,
            hasMore: false,
            snapshotRequired: false,
        }),
        subscribe: () => () => {},
    }
    const controller = new WorkspaceConversationController('workspace', 'user', ports, {
        getItem: () => null,
        setItem: vi.fn(),
    }, () => 'id')
    controller.current = current
    controller.session?.attach(current.conversationAssetId)
    controller.conversations = [current]
    const editor = {
        activate: vi.fn(),
        destroy: vi.fn(),
        readContent: vi.fn(),
        readDocumentVersion: vi.fn(() => 8),
        recoverAuthority: vi.fn(async () => {}),
        submitPersisted: vi.fn(),
        renderOperations: vi.fn(),
    }
    const load = vi.fn(async (): Promise<CanvasConversationThread | null> => ({
        threadId: 'conversation',
        organizationId: 'organization',
        proseMirrorVersion: 8,
        content: {
            type: 'doc',
            content: [],
        },
    }))
    const mount = vi.fn((_request: CanvasConversationEditorMount) => editor)
    const panel = new WorkspaceConversationPanel(
        controller,
        document,
        vi.fn(),
        undefined,
        {
            load,
            mount,
        },
        undefined,
        undefined,
        undefined,
        composerActions,
    )
    document.body.append(panel.element)

    return {
        current,
        ports,
        controller,
        editor,
        load,
        mount,
        panel,
    }
}


it('discovers and displays a delayed scratch approval with only the built-in participant', async () => {
    vi.useFakeTimers()
    const status: ConversationSessionStatus = {
        lifecycle: 'active',
        leadParticipantId: 'lixpi',
        leadRevision: 1,
        sessionGeneration: 1,
        outstandingTasks: [],
        hasMoreTasks: false,
    }
    const run: NonNullable<ConversationSnapshot['run']> = {
        runId: 'run-native',
        turnId: 'turn',
        state: 'running',
        epoch: 2,
        instructionRevision: 1,
        continuationEpoch: 0,
        budget: {
            modelCalls: 0,
            toolCalls: 0,
            contextBytes: 0,
            operations: 0,
        } as NonNullable<ConversationSnapshot['run']>['budget'],
        operationIds: [],
        updatedAt: 1,
    }
    let pending: ConversationPendingApproval[] = []
    const approvals = vi.fn(async (): Promise<ConversationApprovalResponse> => ({
        status: 'ok',
        approvals: pending,
    }))
    const f = fixture({ run }, {
        status: async () => status,
        participants: async () => ({
            participants: [{
                participantId: 'lixpi',
                harness: 'lixpi',
                displayName: 'Lixpi',
                state: 'available',
                sessionGeneration: 1,
                createdAt: 1,
                updatedAt: 1,
            }],
            sessionGeneration: 1,
            leadParticipantId: 'lixpi',
            leadRevision: 1,
        }),
        approvals,
        activity: async () => ({ commands: [] }),
        reports: async () => ({ reports: [] }),
        command: vi.fn(),
    })
    const region = f.panel.element.querySelector<HTMLElement>('[aria-label="Agent approval requests"]')!

    try {
        await vi.advanceTimersByTimeAsync(0)
        expect(region.hidden).toBe(true)
        pending = [{
            approvalId: 'scratch-prompt',
            attemptId: run.runId,
            participantId: 'lixpi',
            kind: 'command-execution',
            preview: 'Run a shell script against private /scratch/input.txt',
            operationDetails: {
                kind: 'script',
                script: 'printf "ready"',
                input: '<b>literal input</b>',
            },
            expiresAt: Date.now() + 45_000,
        }]
        await vi.advanceTimersByTimeAsync(3000)
        expect(region.hidden).toBe(false)
        expect(region.textContent).toContain(pending[0].preview)
        expect(region.textContent).toContain('printf "ready"')
        expect(region.textContent).toContain('<b>literal input</b>')
        expect(region.querySelector('b')).toBeNull()
    } finally {
        f.panel.destroy()
        f.controller.session?.attach(undefined)
        vi.useRealTimers()
    }
})


it('shows participant actions only when the attempt advertises them and waits for the actual lead update', async () => {
    const status: ConversationSessionStatus = {
        lifecycle: 'active',
        leadParticipantId: 'lixpi',
        leadRevision: 9,
        sessionGeneration: 1,
        outstandingTasks: [],
        hasMoreTasks: false,
        effects: [{
            participantId: 'helper',
            taskId: 'task',
            attemptId: 'attempt',
            toolName: 'move_node',
            state: 'outcome-unknown',
            resources: ['node-7'],
            updatedAt: 2,
        }],
        resourceClaims: [
            {
                kind: 'host-file',
                runnerId: 'local',
                resourceId: 'docs',
                revision: 'v1',
                access: 'read-only',
                participantId: 'helper',
                state: 'held',
            },
            {
                kind: 'host-file',
                runnerId: 'local',
                resourceId: 'drafts',
                revision: 'v1',
                access: 'read-write',
                participantId: 'helper',
                state: 'outcome-unknown',
            },
            {
                kind: 'host-file',
                runnerId: 'local',
                resourceId: 'reports',
                revision: 'v1',
                access: 'read-only',
                participantId: 'helper',
                state: 'releasing',
            },
        ],
        hasMoreResourceClaims: true,
        launchChoices: [{
            runnerId:"local",
            profileId:"codex-test",
            harness:"codex",
            location:"customer",
            authMode:"customer-api-key",
            fileResources:[{
                resourceId:"docs",
                revision:"v1",
                label:"Project documents",
                accessModes:["read-only"],
            }],
        }],
    }
    const command = vi.fn(async () => ({
        status: 'accepted' as const,
        commandId: 'id',
        kind: 'promote' as const,
        sessionCommandSeq: 1,
        sessionGeneration: 1,
        leadParticipantId: 'helper',
        leadRevision: 10,
        eventSeq: 2,
    }))
    const readStatus = vi.fn(async () => status)
    const actions = document.createElement('div')
    const f = fixture({}, {
        status: readStatus,
        participants: async () => ({
            sessionGeneration: 1,
            leadParticipantId: 'lixpi',
            leadRevision: 9,
            participants: [{
                participantId: 'helper',
                harness: 'codex',
                displayName: 'Assistant',
                state: 'available',
                sessionGeneration: 1,
                supportedOperations: ['steer'],
                execution: {
                    activeAttemptId: 'attempt',
                    activeTaskId: 'task',
                },
                createdAt: 1,
                updatedAt: 1,
            }],
        }),
        activity: async () => ({ commands: [] }),
        reports: async () => ({ reports: [] }),
        command,
    }, actions)
    const button = (label: string) => [...f.panel.element.querySelectorAll('button')].find(candidate => candidate.textContent?.trim() === label)

    try {
        await vi.waitFor(() => expect(f.panel.element.querySelector('[aria-label="Message recipient"]')?.textContent).toContain('Assistant'))
        const participants = actions.querySelector<HTMLButtonElement>('.workspace-conversation-participants')!
        expect(participants.hidden).toBe(false)
        expect(button('Participants')).toBeUndefined()
        participants.click()
        expect(participants.ariaExpanded).toBe('true')
        expect(button('Steer')).toBeDefined()
        expect(button('Interrupt')).toBeUndefined()
        expect(f.panel.element.textContent).toContain('File grants in use')
        expect(f.panel.element.textContent).toContain('docs · local')
        expect(f.panel.element.textContent).toContain('Read only · Held')
        expect(f.panel.element.textContent).toContain('Read and write · Owner availability is uncertain')
        expect(f.panel.element.textContent).toContain('Read only · Releasing')
        expect(f.panel.element.textContent).toContain('Additional file grants are in use.')
        status.launchChoicesUnavailable = true
        await f.controller.session!.refresh()
        expect(f.panel.element.textContent).toContain('Runner profiles are temporarily unavailable.')
        expect(button('Add codex-test · local · customer-api-key')).toBeUndefined()
        const attempts = readStatus.mock.calls.length
        status.launchChoicesUnavailable = false
        button('Refresh runner profiles')!.click()
        await vi.waitFor(() => expect(readStatus.mock.calls.length).toBeGreaterThan(attempts))
        await vi.waitFor(() => expect(button('Refresh runner profiles')).toBeUndefined())
        const resource = f.panel.element.querySelector<HTMLSelectElement>('select[aria-label="Project documents"]')!
        expect(resource.value).toBe("")
        expect([...resource.options].map(option => option.value)).toEqual(["","read-only"])
        resource.value = "read-only"
        button("Add codex-test · local · customer-api-key")!.click()
        await vi.waitFor(() => expect(command).toHaveBeenCalledWith(expect.objectContaining({command:expect.objectContaining({
            kind:"request-child",
            fileGrants:[{
                resourceId:'docs',
                revision:'v1',
                access:'read-only',
            }],
            harness:"codex",
            runnerId:"local",
            profileId:"codex-test",
            parentParticipantId:"lixpi",
        })})))
        await vi.waitFor(() => expect(f.controller.session?.sending).toBe(false))
        expect(button('Make lead')).toBeUndefined()
        expect(f.controller.session?.status?.leadParticipantId).toBe('lixpi')
        button('View activity')!.click()
        expect(f.panel.element.textContent).toContain('Assistant · move_node')
        expect([...f.panel.element.querySelectorAll('h3')].map(heading => heading.textContent)).toEqual([
            'File grants in use',
            'Outstanding assignments',
            'Tool effects',
            'Reports',
            'Activity',
        ])
        expect(f.panel.element.textContent).toContain('Effect outcome is uncertain')
        expect(f.panel.element.textContent).toContain('node-7')

        status.lifecycle = 'closing'
        await f.controller.session!.refresh()
        expect(f.panel.element.textContent).toContain('Stopping session...')
        expect(button('Stop session')).toBeUndefined()
    } finally {
        f.panel.destroy()
    }
})

it('keeps pending approval focus stable and removes previews when Clear begins', async () => {
    const status: ConversationSessionStatus = {
        lifecycle: 'active',
        leadParticipantId: 'lixpi',
        leadRevision: 1,
        sessionGeneration: 1,
        outstandingTasks: [],
        hasMoreTasks: false,
    }
    const participant = {
        participantId: 'helper',
        harness: 'codex' as const,
        displayName: 'Assistant',
        state: 'available' as const,
        sessionGeneration: 1,
        createdAt: 1,
        updatedAt: 1,
    }
    const command: ConversationPendingApproval = {
        approvalId: 'approval-command',
        participantId: 'helper',
        attemptId: 'attempt',
        kind: 'command-execution',
        preview: 'Print a status message',
        expiresAt: Date.now() + 60_000,
    }
    const file: ConversationPendingApproval = {
        ...command,
        approvalId: 'approval-file',
        kind: 'file-change',
        preview: 'Update a project note',
    }
    const composition: ConversationPendingApproval = {
        ...command,
        approvalId: 'approval-composition',
        kind: 'composition-change',
        preview: 'Composition visibility: fixture/service',
        operationDetails: {
            kind: 'composition-change',
            summary: 'Composition visibility: fixture/service',
            proposal: JSON.stringify({
                revisions: [1, 2],
                audience: { kind: 'public' },
            }),
        },
    }
    let pending = [command, file, composition, {
        ...file,
        approvalId: 'expired',
        preview: 'Expired preview',
        expiresAt: Date.now() - 1,
    }]
    const approvals = vi.fn(async (request: ConversationApprovalRequest): Promise<ConversationApprovalResponse> => {
        if (request.kind === 'list')
            return {
                status: 'ok',
                approvals: pending,
            }

        pending = pending.filter(approval => approval.approvalId !== request.approvalId)

        return { status: 'accepted' }
    })
    const f = fixture({}, {
        status: async () => status,
        participants: async () => ({
            sessionGeneration: 1,
            leadParticipantId: 'lixpi',
            leadRevision: 1,
            participants: [participant],
        }),
        approvals,
        activity: async () => ({ commands: [] }),
        reports: async () => ({ reports: [] }),
        command: vi.fn(),
    })
    const region = f.panel.element.querySelector<HTMLElement>('[aria-label="Agent approval requests"]')!

    try {
        await vi.waitFor(() => expect(region.textContent).toContain('Assistant · Run a command'))
        expect(region.textContent).toContain('Assistant · Change files')
        expect(region.textContent).toContain('Assistant · Review composition change')
        expect(region.querySelector('details pre')?.textContent).toBe(composition.operationDetails!.kind === 'composition-change' ? composition.operationDetails!.proposal : '')
        expect(region.querySelector('pre')?.textContent).toBe(command.preview)
        expect(region.textContent).not.toContain('Expired preview')
        const allow = region.querySelector<HTMLButtonElement>('[data-approval-id="approval-command"][data-approval-decision="allow"]')!
        allow.focus()
        participant.updatedAt = 2
        await f.controller.session!.refresh()
        expect(document.activeElement).toBe(allow)

        allow.click()
        await vi.waitFor(() => expect(approvals).toHaveBeenCalledWith(expect.objectContaining({
            kind: 'respond',
            approvalId: 'approval-command',
            decision: 'allow',
            sessionGeneration: 1,
        })))
        await vi.waitFor(() => expect(region.textContent).not.toContain(command.preview))
        region.querySelector<HTMLButtonElement>('[data-approval-id="approval-file"][data-approval-decision="deny"]')!.click()
        await vi.waitFor(() => expect(approvals).toHaveBeenCalledWith(expect.objectContaining({
            kind: 'respond',
            approvalId: 'approval-file',
            decision: 'deny',
        })))
        await vi.waitFor(() => expect(region.textContent).not.toContain(file.preview))
        region.querySelector<HTMLButtonElement>('[data-approval-id="approval-composition"][data-approval-decision="deny"]')!.click()
        await vi.waitFor(() => expect(approvals).toHaveBeenCalledWith(expect.objectContaining({
            kind: 'respond',
            approvalId: 'approval-composition',
            decision: 'deny',
        })))
        await vi.waitFor(() => expect(region.hidden).toBe(true))

        pending = [{
            ...file,
            approvalId: 'approval-cleared',
            preview: 'Preview before Clear',
        }]
        await f.controller.session!.refresh()
        expect(region.textContent).toContain('Preview before Clear')
        status.lifecycle = 'clearing'
        await f.controller.session!.refresh()
        expect(region.hidden).toBe(true)
        expect(region.childNodes).toHaveLength(0)
    } finally {
        f.panel.destroy()
        f.controller.destroy()
    }
})

const dispatchChatWheel = (
    target: HTMLElement,
    deltaY: number,
    ctrlKey: boolean,
): Event => {
    // Happy DOM's WheelEvent omits MouseEvent coordinates and modifier keys.
    const event = new MouseEvent('wheel', {
        bubbles: true,
        cancelable: true,
        clientX: 300,
        clientY: 250,
        ctrlKey,
    })
    Object.defineProperties(event, {
        deltaX: { value: 0 },
        deltaY: { value: deltaY },
        deltaMode: { value: 0 },
    })
    target.dispatchEvent(event)

    return event
}

// =============================================================================
// CANVAS ZOOM AND TRANSCRIPT SCROLLING
// =============================================================================

describe('WorkspaceConversationPanel canvas gestures', () => {
    it.each(['center', 'left', 'right', 'detached'] as const)(
        'zooms the canvas over %s chat while retaining ordinary text scrolling',
        async mode => {
            const f = fixture()
            const pane = document.createElement('main')
            const composer = document.createElement('div')
            composer.className = 'workspace-canvas-global-composer-host nopan'
            const input = document.createElement('textarea')
            composer.append(f.panel.element, input)
            pane.append(composer)
            document.body.append(pane)
            Object.defineProperties(pane, {
                clientWidth: { value: 1200 },
                clientHeight: { value: 900 },
            })
            const bounds = vi.spyOn(pane, 'getBoundingClientRect')
                .mockReturnValue(new DOMRect(25, 50, 1200, 900))
            const onTransformChange = vi.fn()
            const viewport = new ViewportController({
                root: pane,
                viewport: {
                    x: 0,
                    y: 0,
                    zoom: 1,
                },
                onTransformChange,
            })
            const layout = new WorkspaceConversationLayout({
                pane,
                element: composer,
                storage: {
                    getItem: () => null,
                    setItem: vi.fn(),
                },
                settings: {
                    dimensions: {
                        minWidth: 320,
                        maxPaneMargin: 48,
                    },
                    resizeHandle: {
                        offset: 4,
                        grabWidth: 20,
                    },
                },
                getViewport: () => viewport.getViewport(),
            })

            try {
                await vi.waitFor(() => expect(f.mount).toHaveBeenCalledOnce())
                layout.setMode(mode)
                const messages = f.panel.element.querySelector<HTMLElement>('.workspace-conversation-messages')!
                const text = document.createElement('p')
                messages.append(text)
                messages.scrollTop = 120
                const resize = [...composer.querySelectorAll<HTMLElement>('.workspace-conversation-layout-resize')]
                    .find(handle => !handle.hidden)!

                for (const target of [text, input, resize]) {
                    onTransformChange.mockClear()
                    const scroll = dispatchChatWheel(target, 40, false)
                    expect(scroll.defaultPrevented).toBe(false)
                    expect(onTransformChange).not.toHaveBeenCalled()
                    expect(messages.scrollTop).toBe(120)

                    const pinchIn = dispatchChatWheel(target, -20, true)
                    expect(pinchIn.defaultPrevented).toBe(true)
                    expect(onTransformChange).toHaveBeenCalledOnce()
                    const zoomed = viewport.getViewport()
                    expect(zoomed.zoom).toBeGreaterThan(1)
                    expect((275 - zoomed.x) / zoomed.zoom).toBeCloseTo(275)
                    expect((200 - zoomed.y) / zoomed.zoom).toBeCloseTo(200)
                    expect(messages.scrollTop).toBe(120)

                    const pinchOut = dispatchChatWheel(target, 20, true)
                    expect(pinchOut.defaultPrevented).toBe(true)
                    expect(onTransformChange).toHaveBeenCalledTimes(2)
                    expect(viewport.getViewport().zoom).toBeCloseTo(1)
                    expect(messages.scrollTop).toBe(120)
                }

                layout.destroy()
                onTransformChange.mockClear()
                const scrollAfterDestroy = dispatchChatWheel(input, 40, false)
                expect(scrollAfterDestroy.defaultPrevented).toBe(true)
                expect(onTransformChange).toHaveBeenCalledOnce()
            } finally {
                layout.destroy()
                viewport.destroy()
                f.panel.destroy()
                bounds.mockRestore()
                pane.remove()
            }
        },
    )
})

describe('WorkspaceConversationPanel native conversation editor', () => {
    it('shows the followed transcript through authority with the local selection parked', async () => {
        const f = fixture()
        const select = vi.spyOn(f.controller, 'select')

        try {
            await vi.waitFor(() => expect(f.mount).toHaveBeenCalledOnce())
            f.panel.setFollowedConversation(true, 'peer-conversation')
            await vi.waitFor(() => expect(f.load).toHaveBeenLastCalledWith('peer-conversation'))
            await vi.waitFor(() => expect(f.mount).toHaveBeenCalledTimes(2))
            expect(f.mount.mock.lastCall?.[0].readOnly).toBe(true)
            expect(f.controller.current?.conversationAssetId).toBe('conversation')
            expect(select).not.toHaveBeenCalled()

            f.panel.setFollowedConversation(false)
            await vi.waitFor(() => expect(f.load).toHaveBeenLastCalledWith('conversation'))
            expect(select).not.toHaveBeenCalled()
        } finally {
            f.panel.destroy()
        }
    })

    it('mounts the authoritative conversation once and never renders command-log text as messages', async () => {
        const f = fixture()

        try {
            await vi.waitFor(() => expect(f.mount).toHaveBeenCalledOnce())
            const request = f.mount.mock.calls[0][0]
            expect(request.readOnly).toBe(true)
            expect(request.thread.proseMirrorVersion).toBe(8)
            expect(f.editor.activate).toHaveBeenCalledOnce()
            const text = document.createTextNode('Authority-rendered text')
            request.container.append(text)
            const range = document.createRange()
            range.setStart(text, 0)
            range.setEnd(text, 9)
            document.getSelection()!.addRange(range)
            f.current.messages[0].text += ' is only recovery state'
            await f.controller.refreshList()
            expect(f.mount).toHaveBeenCalledOnce()
            expect(request.container.firstChild).toBe(text)
            expect(document.getSelection()!.toString()).toBe('Authority')
            expect(f.panel.element.textContent).not.toContain('Command-log text')
            expect(f.panel.element.querySelector('article')).toBeNull()
            expect(f.editor.submitPersisted).not.toHaveBeenCalled()
            const stop = vi.spyOn(f.controller, 'stop').mockResolvedValue()
            request.onStop()
            expect(stop).toHaveBeenCalledOnce()
        } finally {
            f.panel.destroy()
            document.getSelection()?.removeAllRanges()
        }

        expect(f.editor.destroy).toHaveBeenCalledOnce()
    })

    it('preserves a scrolled native editor when authority transactions arrive', async () => {
        const f = fixture()

        try {
            await vi.waitFor(() => expect(f.mount).toHaveBeenCalledOnce())
            const transcript = f.panel.element.querySelector<HTMLElement>('.workspace-conversation-messages')!
            Object.defineProperties(transcript, {
                scrollHeight: { value: 1000 },
                clientHeight: { value: 200 },
            })
            transcript.scrollTop = 120
            transcript.dispatchEvent(new Event('scroll'))
            f.mount.mock.calls[0][0].onStreaming({ type: 'doc' })
            expect(transcript.scrollTop).toBe(120)
            const newMessages = f.panel.element.querySelector<HTMLButtonElement>('.workspace-conversation-new-messages')!
            expect(newMessages.hidden).toBe(false)
            newMessages.click()
            expect(transcript.scrollTop).toBe(1000)
        } finally { f.panel.destroy() }
    })

    it('does not mount a stale document after switching conversations or destroy', async () => {
        const f = fixture()
        await vi.waitFor(() => expect(f.mount).toHaveBeenCalledOnce())
        let resolve!: (thread: CanvasConversationThread | null) => void
        f.load.mockImplementationOnce(() => new Promise(done => void (resolve = done)))
        f.controller.current = {
            ...f.current,
            conversationAssetId: 'second',
        }
        await f.controller.refreshList()
        f.panel.destroy()
        resolve({
            threadId: 'second',
            organizationId: 'organization',
        })
        await Promise.resolve()
        expect(f.mount).toHaveBeenCalledOnce()
        expect(f.editor.destroy).toHaveBeenCalledOnce()
    })

    it('keeps an accepted interrupt answer out of ordinary queue cancellation', async () => {
        const f = fixture()

        try {
            f.current.queuedTurns = [{
                turnId: 'answer',
                clientMessageId: 'answer-client',
                commandSeq: 2,
                state: 'queued',
                createdAt: 1,
                interruptId: 'question',
            }]
            await f.controller.refreshList()
            expect(f.panel.element.querySelector('.workspace-conversation-queue')!.textContent).not.toContain('Cancel')
            expect(f.ports.queue).not.toHaveBeenCalled()
        } finally { f.panel.destroy() }
    })
})

describe('WorkspaceConversationPanel delegated conversations', () => {
    it('names the agent that started a delegated conversation and links back to its parent', async () => {
        const f = fixture()
        f.panel.destroy()
        const delegatedBy = {
            workspaceId: 'parent-workspace',
            workspaceName: 'Campaign',
            conversationAssetId: 'parent-conversation',
            turnId: 'parent-turn',
            operationId: 'delegation:abc',
        }
        const controller = new WorkspaceConversationController('workspace', 'user', f.ports, {
            getItem: () => null,
            setItem: vi.fn(),
        }, () => 'id')
        controller.current = {
            ...f.current,
            delegatedBy,
        }
        controller.conversations = [controller.current]
        const openConversation = vi.fn()
        const panel = new WorkspaceConversationPanel(
            controller,
            document,
            vi.fn(),
            undefined,
            {
                load: f.load,
                mount: f.mount,
            },
            openConversation,
        )

        try {
            const origin = panel.element.querySelector('.workspace-conversation-origin') as HTMLElement
            expect(origin.hidden).toBe(false)
            expect(origin.textContent).toContain('Started by Campaign agent')
            expect(panel.element.querySelector('option')!.textContent).toContain('Started by Campaign agent')

            ;(origin.querySelector('button') as HTMLButtonElement).click()
            expect(openConversation).toHaveBeenCalledWith('parent-workspace', 'parent-conversation')
        } finally { panel.destroy() }
    })

    it('hides the origin for a conversation a person started', () => {
        const f = fixture()

        try {
            expect((f.panel.element.querySelector('.workspace-conversation-origin') as HTMLElement).hidden).toBe(true)
        } finally { f.panel.destroy() }
    })
})

describe('WorkspaceConversationPanel presentation', () => {
    it('keeps a new empty conversation hidden until an accepted message arrives', async () => {
        const f = fixture({
            messages: [],
            documentRevision: 0,
        })

        try {
            expect(f.panel.element.hidden).toBe(true)
            expect(f.mount).not.toHaveBeenCalled()
            expect(f.panel.element.querySelector('.workspace-conversation-settings')).toBeNull()
            expect(f.panel.element.querySelector('select[aria-label="Next message policy"]')).toBeNull()
            f.current.messages.push({
                messageId: 'accepted-message',
                turnId: 'accepted-turn',
                role: 'user',
                text: 'Help me compare these experiments.',
                complete: true,
                createdAt: 2,
            })
            f.current.documentRevision = 1
            await f.controller.refreshList()
            await vi.waitFor(() => expect(f.mount).toHaveBeenCalledOnce())
            expect(f.panel.element.hidden).toBe(false)
            expect((f.panel.element.querySelector('.workspace-conversation-messages') as HTMLElement).hidden).toBe(false)
        } finally {
            f.panel.destroy()
        }
    })

    it('keeps previous conversations reachable without an empty transcript panel', async () => {
        const f = fixture({
            messages: [],
            documentRevision: 0,
        })
        const previous: ConversationSnapshot = {
            ...f.current,
            conversationAssetId: 'previous',
            title: 'Earlier discussion',
            documentRevision: 3,
        }
        f.ports.list = async () => ({ conversations: [f.current, previous] })

        try {
            await f.controller.refreshList()
            expect(f.panel.element.hidden).toBe(false)
            expect((f.panel.element.querySelector('.workspace-conversation-footer') as HTMLElement).hidden).toBe(false)
            expect((f.panel.element.querySelector('.workspace-conversation-messages') as HTMLElement).hidden).toBe(true)
            expect(f.mount).not.toHaveBeenCalled()
            const select = vi.spyOn(f.controller, 'select').mockResolvedValue(true)
            const picker = f.panel.element.querySelector<HTMLSelectElement>('.workspace-conversation-picker')!
            picker.value = 'previous'
            picker.dispatchEvent(new Event('change'))
            expect(select).toHaveBeenCalledWith('previous')
        } finally {
            f.panel.destroy()
        }
    })

    it('preserves the mounted transcript while collapsing and keeps Stop available', async () => {
        const f = fixture({
            run: {
                runId: 'run',
                turnId: 'turn',
                state: 'running',
                epoch: 1,
                instructionRevision: 1,
                continuationEpoch: 0,
                operationIds: [],
                updatedAt: 1,
                budget: {
                    modelCalls: 0,
                    toolCalls: 0,
                    specialistCalls: 0,
                    delegationCalls: 0,
                    maxModelCalls: 10,
                    maxToolCalls: 10,
                    maxSpecialistCalls: 10,
                    maxDelegationCalls: 10,
                },
            },
        })

        try {
            await vi.waitFor(() => expect(f.mount).toHaveBeenCalledOnce())
            const transcript = f.panel.element.querySelector<HTMLElement>('.workspace-conversation-messages')!
            Object.defineProperties(transcript, {
                scrollHeight: { value: 1000 },
                clientHeight: { value: 200 },
            })
            transcript.scrollTop = 120
            transcript.dispatchEvent(new Event('scroll'))
            const collapse = f.panel.element.querySelector<HTMLButtonElement>('[aria-label="Collapse conversation"]')!
            collapse.click()
            transcript.scrollTop = 0
            transcript.dispatchEvent(new Event('scroll'))
            f.mount.mock.calls[0][0].onStreaming({ type: 'doc' })
            expect(f.panel.element.dataset.collapsed).toBe('true')
            expect(collapse.ariaExpanded).toBe('false')
            expect(collapse.ariaLabel).toBe('Expand conversation')
            const stop = f.panel.element.querySelector<HTMLButtonElement>('[aria-label="Stop response"]')!
            expect(stop.hidden).toBe(false)
            const stopResponse = vi.spyOn(f.controller, 'stop').mockResolvedValue()
            stop.click()
            expect(stopResponse).toHaveBeenCalledOnce()
            collapse.click()
            expect(f.panel.element.dataset.collapsed).toBe('false')
            expect(transcript.scrollTop).toBe(120)
            expect(f.mount).toHaveBeenCalledOnce()
            expect(f.editor.destroy).not.toHaveBeenCalled()
            f.current.run!.state = 'completed'
            await f.controller.refreshList()
            expect(stop.hidden).toBe(true)
            expect((f.panel.element.querySelector('.workspace-conversation-state') as HTMLElement).hidden).toBe(true)
        } finally {
            f.panel.destroy()
        }
    })

    it('shows a recoverable connection error before the first message', async () => {
        const f = fixture({
            messages: [],
            documentRevision: 0,
        })
        f.ports.list = async () => { throw new Error('Connection unavailable') }

        try {
            await f.controller.refreshList()
            expect(f.panel.element.hidden).toBe(false)
            const status = f.panel.element.querySelector<HTMLElement>('.workspace-conversation-state')!
            expect(status.hidden).toBe(false)
            expect(status.textContent).toBe('Connection unavailable')
            f.ports.list = async () => ({ conversations: [f.current] })
            await f.controller.refreshList()
            expect(f.panel.element.hidden).toBe(true)
        } finally {
            f.panel.destroy()
        }
    })

    it('shows the starting lead while a first message waits', async () => {
        const f = fixture({
            messages: [],
            documentRevision: 0,
        })

        try {
            f.controller.submitting = true
            f.controller.waitingForLead = 'Claude Code'
            await f.controller.refreshList()
            const status = f.panel.element.querySelector<HTMLElement>('.workspace-conversation-state')!
            expect(f.panel.element.hidden).toBe(false)
            expect(status.getAttribute('role')).toBe('status')
            expect(status.textContent).toBe('Waiting for Claude Code to start before sending your message.')
            expect(status.dataset.error).toBe('false')

            f.controller.waitingForLead = undefined
            await f.controller.refreshList()
            expect(status.textContent).toBe('Sending...')

            f.controller.submitting = false
            await f.controller.refreshList()
            expect(status.hidden).toBe(true)
        } finally {
            f.panel.destroy()
        }
    })
})

describe('WorkspaceConversationPanel failure copy', () => {
    it('shows selection recovery before a previous error and keeps the draft action explicit', async () => {
        const f = fixture()

        try {
            f.controller.selecting = true
            f.controller.error = 'An earlier response failed.'
            await f.controller.refreshList()
            const status = f.panel.element.querySelector<HTMLElement>('.workspace-conversation-state')!
            expect(status.textContent).toBe('Loading conversation...')
            expect(status.dataset.error).toBe('false')
        } finally {
            f.panel.destroy()
        }
    })

    it('keeps authorization diagnostics in state while showing an actionable message', async () => {
        const f = fixture()
        f.ports.list = async () => { throw new Error('AGENT_MODEL_CALL_NOT_AUTHORIZED') }

        try {
            await f.controller.refreshList()
            expect(f.controller.error).toBe('AGENT_MODEL_CALL_NOT_AUTHORIZED')
            const status = f.panel.element.querySelector<HTMLElement>('.workspace-conversation-state')!
            expect(status.textContent).toBe('The response could not start. Check your account settings.')
            expect(status.dataset.error).toBe('true')
        } finally {
            f.panel.destroy()
        }
    })
})

describe('Conversation history menu', () => {
    it('lets the composer trigger open and close History without a second trigger in the transcript', () => {
        const actions = document.createElement('div')
        document.body.append(actions)
        const f = fixture({}, undefined, actions)

        try {
            const trigger = actions.querySelector<HTMLButtonElement>('.workspace-conversation-history')!
            expect(f.panel.element.querySelector('.workspace-conversation-history')).toBeNull()
            trigger.click()
            expect(trigger.ariaExpanded).toBe('true')
            trigger.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }))
            trigger.click()
            expect(trigger.ariaExpanded).toBe('false')
        } finally {
            f.panel.destroy()
            actions.remove()
        }
    })

    it('keeps management controls in one menu and closes it on Escape or an outside pointer', async () => {
        const f = fixture()

        try {
            await vi.waitFor(() => expect(f.mount).toHaveBeenCalledOnce())
            const trigger = f.panel.element.querySelector<HTMLButtonElement>('.workspace-conversation-history')!
            const menu = f.panel.element.querySelector<HTMLElement>('.workspace-conversation-menu')!
            expect(f.panel.element.querySelector('.workspace-conversation-header')).toBeNull()
            expect(menu.contains(f.panel.element.querySelector('[aria-label="New conversation"]'))).toBe(true)
            expect(menu.contains(f.panel.element.querySelector('.workspace-conversation-picker'))).toBe(true)
            expect(menu.classList.contains('is-visible')).toBe(false)
            trigger.click()
            expect(menu.classList.contains('is-visible')).toBe(true)
            expect(trigger.ariaExpanded).toBe('true')
            document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))
            expect(menu.classList.contains('is-visible')).toBe(false)
            expect(document.activeElement).toBe(trigger)
            trigger.click()
            document.body.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }))
            expect(menu.classList.contains('is-visible')).toBe(false)
            expect(trigger.ariaExpanded).toBe('false')
        } finally {
            f.panel.destroy()
        }
    })
})

describe('Projected conversation failures', () => {
    it('keeps the footer fallback until the matching error node is present and preserves transport errors', async () => {
        const failure = {
            code: 'AGENT_MODEL_CALL_NOT_AUTHORIZED',
            message: 'The response could not start. Check your account settings.',
            recoverable: false,
        }
        const f = fixture({
            messages: [{
                messageId: 'failed-message',
                turnId: 'failed-turn',
                role: 'assistant',
                text: failure.message,
                failure,
                complete: true,
                createdAt: 1,
            }],
            run: {
                runId: 'failed-run',
                turnId: 'failed-turn',
                state: 'failed',
                error: failure,
                epoch: 1,
                instructionRevision: 1,
                continuationEpoch: 0,
                operationIds: [],
                updatedAt: 1,
                budget: {
                    modelCalls: 0,
                    toolCalls: 0,
                    specialistCalls: 0,
                    delegationCalls: 0,
                    maxModelCalls: 10,
                    maxToolCalls: 10,
                    maxSpecialistCalls: 10,
                    maxDelegationCalls: 10,
                },
            },
        })

        try {
            await vi.waitFor(() => expect(f.mount).toHaveBeenCalledOnce())
            const status = f.panel.element.querySelector<HTMLElement>('.workspace-conversation-state')!
            expect(status.hidden).toBe(false)
            expect(status.textContent).toBe(failure.message)
            const errorNode = document.createElement('div')
            errorNode.dataset.messageId = 'failed-message'
            errorNode.dataset.failureCode = failure.code
            f.mount.mock.calls[0][0].container.append(errorNode)
            f.mount.mock.calls[0][0].onStreaming({ type: 'doc' })
            expect(status.hidden).toBe(true)
            f.controller.reportSubmissionError(new Error('Connection unavailable'))
            expect(status.hidden).toBe(false)
            expect(status.textContent).toBe('Connection unavailable')
            f.controller.error = ''
            f.panel.element.querySelector<HTMLButtonElement>('[aria-label="Collapse conversation"]')!.click()
            expect(status.hidden).toBe(false)
            expect(status.textContent).toBe(failure.message)
        } finally {
            f.panel.destroy()
        }
    })
})

describe('Native transcript recovery', () => {
    const activeRun: NonNullable<ConversationSnapshot['run']> = {
        runId: 'run',
        turnId: 'turn',
        state: 'running',
        epoch: 1,
        instructionRevision: 1,
        continuationEpoch: 0,
        operationIds: [],
        updatedAt: 1,
        budget: {
            modelCalls: 0,
            toolCalls: 0,
            specialistCalls: 0,
            delegationCalls: 0,
            maxModelCalls: 10,
            maxToolCalls: 10,
            maxSpecialistCalls: 10,
            maxDelegationCalls: 10,
        },
    }

    it('reopens the relay on run transitions and stalled native progress without per-delta requests or remounts', async () => {
        vi.useFakeTimers()
        const f = fixture({
            run: structuredClone(activeRun),
            documentRevision: 8,
        })

        try {
            await vi.advanceTimersByTimeAsync(0)
            expect(f.editor.recoverAuthority).toHaveBeenCalledOnce()
            const transcript = f.panel.element.querySelector<HTMLElement>('.workspace-conversation-messages')!
            transcript.scrollTop = 120
            const content = document.createTextNode('Selected native response')
            f.mount.mock.calls[0][0].container.append(content)
            const range = document.createRange()
            range.setStart(content, 0)
            range.setEnd(content, 8)
            document.getSelection()!.addRange(range)
            f.current.run!.epoch = 2
            await f.controller.refreshList()
            await vi.advanceTimersByTimeAsync(0)
            expect(f.editor.recoverAuthority).toHaveBeenCalledTimes(2)

            for (let index = 0; index < 3; index += 1) {
                f.current.messages[0].text += 'delta'
                await f.controller.refreshList()
            }

            expect(f.editor.recoverAuthority).toHaveBeenCalledTimes(2)
            await vi.advanceTimersByTimeAsync(2500)
            expect(f.editor.recoverAuthority).toHaveBeenCalledTimes(3)
            f.editor.readDocumentVersion.mockReturnValue(9)
            await vi.advanceTimersByTimeAsync(2500)
            expect(f.editor.recoverAuthority).toHaveBeenCalledTimes(3)
            f.current.run!.state = 'completed'
            await f.controller.refreshList()
            await vi.advanceTimersByTimeAsync(0)
            expect(f.editor.recoverAuthority).toHaveBeenCalledTimes(4)
            await vi.advanceTimersByTimeAsync(2500)
            expect(f.editor.recoverAuthority).toHaveBeenCalledTimes(4)

            f.editor.recoverAuthority.mockImplementationOnce(async () => void f.editor.readDocumentVersion.mockReturnValue(10))
            f.current.documentRevision = 10
            await f.controller.refreshList()
            await vi.advanceTimersByTimeAsync(0)
            expect(f.editor.recoverAuthority).toHaveBeenCalledTimes(5)
            expect(f.mount).toHaveBeenCalledOnce()
            expect(f.editor.destroy).not.toHaveBeenCalled()
            expect(transcript.scrollTop).toBe(120)
            expect(document.getSelection()!.toString()).toBe('Selected')
        } finally {
            f.panel.destroy()
            document.getSelection()?.removeAllRanges()
            vi.useRealTimers()
        }
    })

    it('retries failed authority recovery only on the existing recovery tick', async () => {
        vi.useFakeTimers()
        const f = fixture()
        f.editor.recoverAuthority.mockRejectedValueOnce(new Error('Relay unavailable'))

        try {
            await vi.advanceTimersByTimeAsync(0)
            expect(f.editor.recoverAuthority).toHaveBeenCalledOnce()
            await f.controller.refreshList()
            await f.controller.refreshList()
            await vi.advanceTimersByTimeAsync(2499)
            expect(f.editor.recoverAuthority).toHaveBeenCalledOnce()
            await vi.advanceTimersByTimeAsync(1)
            expect(f.editor.recoverAuthority).toHaveBeenCalledTimes(2)
            await vi.advanceTimersByTimeAsync(2500)
            expect(f.editor.recoverAuthority).toHaveBeenCalledTimes(2)
        } finally {
            f.panel.destroy()
            vi.useRealTimers()
        }
    })
})
