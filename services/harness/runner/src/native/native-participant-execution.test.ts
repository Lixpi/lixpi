import {
    describe,
    expect,
    it,
    vi,
} from 'vitest'
import {
    type ConversationParticipantDelivery,
    type ConversationParticipantExecutionRequest,
} from '@lixpi/constants'
import {
    type RunnerTarget,
} from '../runner-protocol.ts'
import {
    type NativeHarness,
    type NativeTurnResult,
} from '@lixpi/agent-runtime/native-harness'
import { NativeParticipantExecution } from './native-participant-execution.ts'

const target: RunnerTarget = {
    instanceId: 'sbx-fixture',
    customerId: 'customer',
    organizationId: 'organization',
    workspaceId: 'workspace',
    conversationId: 'conversation',
    sessionGeneration: 1,
    participantId: 'participant',
}

const delivery: ConversationParticipantDelivery = {
    protocolVersion: 1,
    workspaceId: target.workspaceId,
    conversationAssetId: target.conversationId,
    participantId: target.participantId,
    sessionGeneration: target.sessionGeneration,
    intentSeq: 12,
    kind: 'deliver-message',
    commandId: 'requested',
    attemptId: 'attempt-12',
}

const session = {
    modelId: 'fixture-model',
    resumeHandle: 'native-thread',
    operations: ['prompt'],
}

const setup = (
    duplicate = false,
    deferred?: Promise<NativeTurnResult>,
    approval = false,
    seen = new Set<number>(),
    behavior: {
        denyStart?: true
        rejectLiveResult?: true
        correction?: true
        quotaReceipt?: true
        streamText?: string
    } = {},
) => {
    const requests: ConversationParticipantExecutionRequest[] = []
    const toolsChanged = vi.fn()
    const fence = vi.fn(async () => {})
    let quotaReceipts = 0
    const activeSession = approval ? {
        ...session,
        operations: [...session.operations, 'approval'],
    } : session
    const start = vi.fn(async (_instruction: string, onText?: (delta: string) => void) => {
        if (behavior.streamText)
            onText?.(behavior.streamText)

        return {
            turnId: 'native-turn-12',
            result: deferred ?? Promise.resolve({
                outcome: 'completed' as const,
                text: 'Native answer',
            }),
        }
    })
    const native: NativeHarness = {
        prepare: async () => activeSession,
        isAvailable: () => true,
        start,
        close: () => {},
    }
    const executor = new NativeParticipantExecution(target, activeSession, native, {
        ownerId: 'runner',
        toolsChanged,
        request: async request => {
            requests.push(request)

            if (request.kind === 'accept')
                return {
                    grant: {
                        ...delivery,
                        ownerId: 'runner',
                        ownershipEpoch: 1,
                        taskId: 'turn-12',
                        leaseExpiresAt: Date.now() + 10000,
                        duplicate,
                    },
                    content: {
                        kind: behavior.quotaReceipt ? 'deliver-task' : 'deliver-message',
                        instruction: 'Read the approved file',
                        references: [],
                    },
                }

            if (request.kind === 'renew')
                return {
                    leaseExpiresAt: Date.now() + 10000,
                    ...(request.nativeStart && !behavior.denyStart && { nativeStartGranted: true }),
                }

            if (
                request.kind === 'finish'
                && behavior.rejectLiveResult
            )
                return { code: 'CONVERSATION_ATTEMPT_CLOSED' }

            if (
                request.kind === 'finish'
                && behavior.quotaReceipt
            ) {
                quotaReceipts++

                if (quotaReceipts === 1)
                    throw new Error('The quota receipt acknowledgement was lost.')

                if (quotaReceipts === 2)
                    return { code: 'CONVERSATION_NATIVE_QUOTA_UNCONFIRMED' }

                return { duplicate: true }
            }

            if (request.kind === 'approval-open')
                return { expiresAt: Date.now() + 1000 }

            if (request.kind === 'approval-take')
                return { decision: 'allow' }

            if (request.kind === 'read')
                return behavior.correction ? {
                    kind: 'interrupt',
                    correction: true,
                } : {
                    kind: 'notify-delegator',
                    taskId: 'task-child',
                    attemptId: 'attempt-child',
                    reportSeq: 1,
                }

            if ((request.kind as string) === 'mcp')
                return {
                    jsonrpc: '2.0',
                    id: 'tool-call',
                    result: { accepted: true },
                }

            return { duplicate: false }
        },
        reserveSignal: async seq => {
            if (seen.has(seq))
                return false

            seen.add(seq)

            return true
        },
        fence,
    })

    return {
        executor,
        requests,
        start,
        toolsChanged,
        fence,
    }
}

describe('native participant execution', () => {
    it('retries an unacknowledged exact quota receipt without starting a second native turn', async () => {
        const resetsAt = Date.now() + 60_000
        const task = {
            ...delivery,
            kind: 'deliver-task' as const,
            taskId: 'task',
        }
        const {
            executor,
            start,
            requests,
        } = setup(false, Promise.resolve({
            outcome: 'failed',
            text: '',
            providerQuota: { resetsAt },
        }), false, new Set(), { quotaReceipt: true })

        await executor.offer(task)
        await vi.waitFor(() => expect(requests.filter(request => request.kind === 'finish')).toHaveLength(3))
        const receipts = requests.filter(request => request.kind === 'finish')
        expect(receipts[0]).toMatchObject({
            ownershipEpoch: 1,
            intentSeq: task.intentSeq,
            outcome: 'failed',
            providerQuota: {
                nativeTurnId: 'native-turn-12',
                resetsAt,
            },
        })
        expect(receipts).toEqual([receipts[0], receipts[0], receipts[0]])
        expect(requests.filter(request => request.kind === 'renew' && request.nativeTurnId === 'native-turn-12')).toHaveLength(2)
        expect(start).toHaveBeenCalledOnce()
        executor.close()
    })

    it('fences the exact predecessor when immediate native interruption is unavailable', async () => {
        const pending = Promise.withResolvers<NativeTurnResult>()
        const {
            executor,
            start,
            fence,
        } = setup(false, pending.promise, false, new Set(), { correction: true })
        await executor.offer(delivery)
        await vi.waitFor(() => expect(start).toHaveBeenCalledTimes(1))
        const interruption = {
            ...delivery,
            kind: 'interrupt' as const,
            intentSeq: 13,
        }

        expect(await executor.offer({
            ...interruption,
            attemptId: 'superseded',
        })).toEqual({ status: 'unreachable' })
        expect(fence).not.toHaveBeenCalled()
        expect(await executor.offer(interruption)).toEqual({ status: 'offered' })
        expect(fence).toHaveBeenCalledOnce()
        expect(executor.isClosed()).toBe(true)
        pending.resolve({
            outcome: 'interrupted',
            text: '',
        })
    })

    it('wakes private tool discovery once per durable notice without starting a model turn', async () => {
        const seen = new Set<number>()
        const notice = {
            ...delivery,
            kind: 'notify-delegator' as const,
            intentSeq: 13,
            taskId: 'task-child',
            reportSeq: 1,
        }
        const first = setup(false, undefined, false, seen)
        expect(await first.executor.offer(notice)).toEqual({ status: 'offered' })
        expect(await first.executor.offer(notice)).toEqual({ status: 'offered' })
        expect(first.toolsChanged).toHaveBeenCalledTimes(1)
        expect(first.start).not.toHaveBeenCalled()
        first.executor.close()
        expect(await first.executor.offer(notice)).toEqual({ status: 'unreachable' })

        const reconnected = setup(false, undefined, false, seen)
        expect(await reconnected.executor.offer(notice)).toEqual({ status: 'offered' })
        expect(reconnected.toolsChanged).not.toHaveBeenCalled()
        expect(reconnected.start).not.toHaveBeenCalled()
        await reconnected.executor.offer(delivery)
        await vi.waitFor(() => expect(reconnected.start).toHaveBeenCalledTimes(1))
        reconnected.executor.close()
    })

    it('scopes every MCP call to the active owner and ignores sandbox-supplied identity', async () => {
        const pending = Promise.withResolvers<NativeTurnResult>()
        const {
            executor,
            requests,
            start,
        } = setup(false, pending.promise)
        const toolRequest = {
            jsonrpc: '2.0',
            id: 'tool-call',
            method: 'tools/call',
            params: {
                name: 'canvas',
                arguments: {},
            },
            participantId: 'other-participant',
            ownershipEpoch: 99,
        }
        await expect(executor.mcp(toolRequest)).resolves.toBeUndefined()
        await executor.offer(delivery)
        await vi.waitFor(() => expect(start).toHaveBeenCalledTimes(1))
        await expect(executor.mcp({
            ...toolRequest,
            params: { payload: 'x'.repeat(65_536) },
        })).resolves.toBeUndefined()
        expect(requests.some(request => request.kind === 'mcp')).toBe(false)
        await expect(executor.mcp(toolRequest)).resolves.toMatchObject({ result: { accepted: true } })
        const mcpRequest = requests.find(request => request.kind === 'mcp')
        expect(mcpRequest).toMatchObject({
            kind: 'mcp',
            ownershipEpoch: 1,
            participantId: target.participantId,
            intentSeq: delivery.intentSeq,
            request: {
                jsonrpc: '2.0',
                id: 'tool-call',
                method: 'tools/call',
            },
        })
        expect(mcpRequest).not.toMatchObject({ request: { ownershipEpoch: 99 } })
        pending.resolve({
            outcome: 'completed',
            text: 'Done',
        })
        await vi.waitFor(() => expect(requests.some(request => request.kind === 'finish')).toBe(true))
        await expect(executor.mcp(toolRequest)).resolves.toBeUndefined()
        executor.close()
    })

    it('binds approval registration and one-shot consumption to the accepted attempt', async () => {
        const pending = Promise.withResolvers<NativeTurnResult>()
        const {
            executor,
            requests,
            start,
        } = setup(false, pending.promise, true)
        const approval = {
            kind: 'command-execution' as const,
            preview: 'git status',
            signal: new AbortController().signal,
        }

        await expect(executor.approve(approval)).resolves.toBe(false)
        await executor.offer(delivery)
        await vi.waitFor(() => expect(start).toHaveBeenCalledTimes(1))
        await expect(executor.approve(approval)).resolves.toBe(true)
        const open = requests.find(request => request.kind === 'approval-open')
        const take = requests.find(request => request.kind === 'approval-take')
        const expected = {
            workspaceId: target.workspaceId,
            conversationAssetId: target.conversationId,
            participantId: target.participantId,
            sessionGeneration: target.sessionGeneration,
            intentSeq: delivery.intentSeq,
            ownershipEpoch: 1,
        }
        expect(open).toMatchObject({
            ...expected,
            approvalKind: 'command-execution',
            preview: 'git status',
        })
        expect(take).toMatchObject({
            ...expected,
            approvalId: open?.approvalId,
        })
        pending.resolve({
            outcome: 'completed',
            text: '',
        })
        await vi.waitFor(() => expect(requests.some(request => request.kind === 'finish')).toBe(true))
        executor.close()
        await expect(executor.approve(approval)).resolves.toBe(false)
    })


    it('opens a native turn only after durable acceptance and reports an addressed answer', async () => {
        const {
            executor,
            requests,
            start,
        } = setup()
        expect(await executor.offer({
            ...delivery,
            sessionGeneration: 2,
        })).toEqual({ status: 'unreachable' })
        expect(requests).toHaveLength(0)

        expect(await executor.offer(delivery)).toEqual({ status: 'offered' })
        expect(await executor.offer(delivery)).toEqual({ status: 'offered' })
        await vi.waitFor(() => expect(requests).toHaveLength(4))
        expect(start).toHaveBeenCalledExactlyOnceWith('Read the approved file', expect.any(Function))
        expect(requests.map(request => request.kind)).toEqual(['accept', 'renew', 'renew', 'finish'])
        expect(requests[1]).toMatchObject({ nativeStart: true })
        expect(requests[2]).toMatchObject({ nativeTurnId: 'native-turn-12' })
        expect(requests[3]).toMatchObject({
            ownershipEpoch: 1,
            outcome: 'completed',
            assistantText: 'Native answer',
        })
        executor.close()
    })

    it('relays early native text after the native turn ID is confirmed and before finish', async () => {
        const result = Promise.withResolvers<NativeTurnResult>()
        const {
            executor,
            requests,
            start,
        } = setup(
            false,
            result.promise,
            false,
            new Set(),
            { streamText: 'Hé' },
        )

        try {
            await executor.offer(delivery)
            await vi.waitFor(() => expect(requests.at(-1)).toMatchObject({
                kind: 'text',
                nativeTurnId: 'native-turn-12',
                byteOffset: 0,
                delta: 'Hé',
            }))
            expect(requests.slice(0, 4).map(request => request.kind)).toEqual(['accept', 'renew', 'renew', 'text'])
            start.mock.calls[0]?.[1]?.(' draft')
            await vi.waitFor(() => expect(requests.at(-1)).toMatchObject({
                kind: 'text',
                byteOffset: 3,
                delta: ' draft',
            }))
            result.resolve({
                outcome: 'completed',
                text: 'Final answer',
            })
            await vi.waitFor(() => expect(requests.at(-1)).toMatchObject({
                kind: 'finish',
                assistantText: 'Final answer',
            }))
        } finally {
            result.resolve({
                outcome: 'interrupted',
                text: '',
            })
            executor.close()
        }
    })

    it('keeps the harness idle when the API did not confirm the durable start gate', async () => {
        const {
            executor,
            requests,
            start,
        } = setup(false, undefined, false, new Set(), { denyStart: true })
        await executor.offer(delivery)
        await vi.waitFor(() => expect(requests.at(-1)).toMatchObject({
            kind: 'late-result',
            evidence: { kind: 'not-started' },
        }))
        expect(start).not.toHaveBeenCalled()
        executor.close()
    })

    it('submits the original pinned native turn as evidence after the live lease path rejects completion', async () => {
        const {
            executor,
            requests,
            start,
        } = setup(false, undefined, false, new Set(), { rejectLiveResult: true })
        await executor.offer(delivery)
        await vi.waitFor(() => expect(requests.at(-1)).toMatchObject({
            kind: 'late-result',
            ownershipEpoch: 1,
            intentSeq: delivery.intentSeq,
            evidence: {
                kind: 'completed',
                nativeThreadId: session.resumeHandle,
                nativeTurnId: 'native-turn-12',
                text: 'Native answer',
            },
        }))
        expect(start).toHaveBeenCalledTimes(1)
        executor.close()
    })

    it('never reopens a native turn after a repeated acknowledgement', async () => {
        const {
            executor,
            requests,
            start,
        } = setup(true)
        await executor.offer(delivery)
        await vi.waitFor(() => expect(requests).toHaveLength(1))
        expect(start).not.toHaveBeenCalled()
        executor.close()
    })
})
