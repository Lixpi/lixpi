import { describe,expect,it,vi } from 'vitest'
import { WorkspaceConversationSession, type WorkspaceConversationSessionPorts } from './workspace-conversation-session.ts'

const fixture = (active = false, browserAgent?: WorkspaceConversationSessionPorts['browserAgent']) => {
    const pending = {
        approvalId:'approval',
        participantId:'codex',
        attemptId:'attempt-1',
        kind:'command-execution' as const,
        preview:'Run the build',
        expiresAt:Date.now()+30_000,
    }
    const approvals = vi.fn<NonNullable<WorkspaceConversationSessionPorts['approvals']>>(async request => request.kind === 'list' ? {
        status:'ok',
        approvals:[pending],
    } : {status:'accepted'})
    const status = vi.fn<WorkspaceConversationSessionPorts['status']>(async () => ({
        lifecycle:'active',
        sessionGeneration:3,
        leadParticipantId:'codex',
        leadRevision:7,
        outstandingTasks:[],
        hasMoreTasks:false,
    }))
    const ports = {
        approvals,
        status,
        browserAgent,
        participants:async () => ({
            participants:active ? [{
                participantId:'codex',
                displayName:'Codex',
                state:'available' as const,
                harness:'codex' as const,
                sessionGeneration:3,
                createdAt:1,
                updatedAt:1,
                supportedOperations:['approval'],
                execution:{activeAttemptId:'attempt-1'},
            }] : [],
            sessionGeneration:3,
            leadParticipantId:'codex',
            leadRevision:7,
        }),
        activity:async () => ({commands:[]}),
        reports:async () => ({reports:[]}),
        command:vi.fn(),
    } satisfies WorkspaceConversationSessionPorts
    const session = new WorkspaceConversationSession('workspace','bob',ports,{
        getItem:() => null,
        setItem:vi.fn(),
    },() => 'id',vi.fn())
    session.attach('conversation')

    return {
        pending,
        approvals,
        status,
        session,
        command: ports.command,
    }
}

describe('user-directed Claude Code from a workspace conversation', () => {
    it('opens the browser terminal only on request and passes no conversation or prompt data', async () => {
        const open = vi.fn(async (_signal: AbortSignal) => {})
        const { session } = fixture(false, {
            available: true,
            open,
        })
        await session.refresh()
        expect(session.canOpenClaudeCode).toBe(true)
        expect(open).not.toHaveBeenCalled()
        await session.openClaudeCode()
        expect(open).toHaveBeenCalledExactlyOnceWith(expect.any(AbortSignal))
        expect(session.feedback).toBe('Claude Code opened in a new tab.')
        session.attach(undefined)
    })

    it('cancels a pending handoff when the workspace conversation changes', async () => {
        const completion = Promise.withResolvers<void>()
        const open = vi.fn(async (_signal: AbortSignal) => await completion.promise)
        const { session } = fixture(false, {
            available: true,
            open,
        })
        await session.refresh()
        const opening = session.openClaudeCode()
        expect(open.mock.calls).toHaveLength(1)
        session.attach(undefined)
        expect(open.mock.calls[0]![0].aborted).toBe(true)
        completion.resolve()
        await opening
        expect(session.feedback).toBe('')
        expect(session.canOpenClaudeCode).toBe(false)
    })
})

describe('native one-time workspace approvals',() => {
    it('discovers prompts during an active attempt and releases its timer on detach',async () => {
        vi.useFakeTimers()

        try {
            const {
                session,
                approvals,
                pending,
            } = fixture(true)
            await vi.advanceTimersByTimeAsync(0)
            approvals.mockResolvedValueOnce({
                status:'ok',
                approvals:[],
            })
            await vi.advanceTimersByTimeAsync(3000)
            expect(session.approvals).toEqual([])
            await vi.advanceTimersByTimeAsync(3000)
            expect(session.approvals).toEqual([pending])
            session.attach(undefined)
            const calls = approvals.mock.calls.length
            await vi.advanceTimersByTimeAsync(30000)
            expect(approvals).toHaveBeenCalledTimes(calls)
            expect(vi.getTimerCount()).toBe(0)
        } finally { vi.useRealTimers() }
    })
    it('sends a decision for the currently visible request and its generation',async () => {
        const {
            session,
            pending,
            approvals,
        } = fixture()
        await vi.waitFor(() => expect(session.approvals).toEqual([pending]))
        await session.respondToApproval('approval','deny')
        expect(approvals).toHaveBeenCalledWith({
            protocolVersion:1,
            workspaceId:'workspace',
            conversationAssetId:'conversation',
            sessionGeneration:3,
            kind:'respond',
            approvalId:'approval',
            decision:'deny',
        })
        expect(session.feedback).toBe('Decision recorded.')
    })
    it('clears previews on lost access or changed conversation',async () => {
        const {
            session,
            status,
            pending,
            approvals,
        } = fixture()
        await vi.waitFor(() => expect(session.approvals).toEqual([pending]))
        status.mockRejectedValue(new Error('access denied'))
        await session.refresh()
        expect(session.approvals).toEqual([])
        await session.respondToApproval('approval','allow')
        expect(approvals.mock.calls.some(([request]) => request.kind === 'respond')).toBe(false)
        session.attach(undefined)
        expect(session.approvals).toEqual([])
    })
})
