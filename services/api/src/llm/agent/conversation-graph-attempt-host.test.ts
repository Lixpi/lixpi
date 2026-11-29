import { spawn } from 'node:child_process'
import { once } from 'node:events'
import {
    describe,
    expect,
    it,
    vi,
} from 'vitest'
import {
    type ConversationMeta,
    conversationSessionKeys,
} from './conversation-repository.ts'
import { createConversationExecutionFixture } from './conversation-test-support.ts'
import { ConversationGraphAttemptHost } from './conversation-graph-attempt-host.ts'
import { runConversationGraphIsolate } from './conversation-graph-isolate.ts'
import {
    localGraphProcess,
    localGraphProcessExited,
} from './conversation-local-graph-process.ts'
import {
    type ConversationGraphCall,
} from './conversation-graph-worker-ports.ts'

describe('built-in session attempt host', () => {
    it('attests a previous local process incarnation without mistaking an active process for an exit', async () => {
        const processUnderTest = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' })
        const exited = once(processUnderTest, 'exit')
        await once(processUnderTest, 'spawn')
        const assigned = await localGraphProcess(processUnderTest.pid)

        try {
            expect(assigned).toBeDefined()
            expect(await localGraphProcessExited(assigned!)).toBe(false)
        } finally {
            processUnderTest.kill()
            await exited
        }

        expect(await localGraphProcessExited(assigned!)).toBe(true)
        expect(await localGraphProcessExited({
            ...assigned!,
            pidNamespace: 'different-namespace',
        })).toBe(false)
    })

    it('terminates an isolated graph that has an unresolved callback', async () => {
        const started = Promise.withResolvers<void>()
        const abort = new AbortController()
        const stop = new Error('CONVERSATION_HEARTBEAT_EXPIRED')
        const call: ConversationGraphCall = <T>() => {
            started.resolve()

            return Promise.withResolvers<T>().promise
        }
        const done = runConversationGraphIsolate({
            checkpointThreadId: 'graph-thread',
            pinnedContext: '',
            systemPrompt: 'Continue the task.',
            contextWindow: 10_000,
            maxTokens: 1_000,
            tools: [],
            skillSources: [],
            multiStep: true,
            maxGraphSteps: 5,
        }, call, abort.signal)
        const settled = (async () => {
            try {
                return await done
            } catch (error) {
                return error
            }
        })()

        try {
            await Promise.race([
                started.promise,
                done,
            ])
        } finally {
            abort.abort(stop)
        }

        expect(await settled).toBe(stop)
    }, 20_000)

    it.each([false, true])('reconciles the host without restarting budget-blocked work: %s', async budgetBlocked => {
        const {
            owner,
            repository,
            partition,
            turn,
            ports,
        } = await createConversationExecutionFixture()
        const sessionTask = {
            taskId: 'task',
            attemptId: 'old-attempt',
        }
        const attemptKey = conversationSessionKeys.attempt(sessionTask.taskId, sessionTask.attemptId)
        const taskKey = conversationSessionKeys.task(sessionTask.taskId)
        const assigned = {
            ...turn,
            sessionTask,
            state: 'running' as const,
        }
        await repository.commit([
            repository.replace(partition, `TURN#${turn.turnId}`, assigned),
            repository.put(partition, attemptKey, {
                ...sessionTask,
                state: 'running',
                participantId: 'lixpi',
                sessionGeneration: 1,
                turnId: turn.turnId,
                createdAt: 1000,
                updatedAt: 1000,
            }),
            repository.put(partition, taskKey, {
                taskId: sessionTask.taskId,
                currentAttemptId: sessionTask.attemptId,
                state: 'running',
            }),
        ])
        const read = vi.fn<() => Promise<number | undefined>>()
            .mockResolvedValueOnce(undefined)
            .mockResolvedValueOnce(40_000)
        const stop = vi.fn(async () => {})
        const host = new ConversationGraphAttemptHost(repository, ports.publish, () => 41_000, {
            read,
            stop,
        })
        await host.bind(owner, assigned)!.assigned('graph-nonce', 'conversation.internal.graph.host')

        if (budgetBlocked)
            await owner.waitForBudget('modelCalls')

        await owner.release()
        const meta = async () => (await repository.read<ConversationMeta>(partition, 'META'))!

        if (budgetBlocked) {
            expect(await host.reconcile(await meta())).toBe(true)
            expect(stop).not.toHaveBeenCalled()
            expect(read).not.toHaveBeenCalled()
            expect((await meta()).run?.budgetBlockedOn).toBe('modelCalls')
            expect(await repository.read(partition, taskKey)).toMatchObject({ currentAttemptId: sessionTask.attemptId })

            return
        }

        expect(await host.reconcile(await meta())).toBe(false)
        expect(stop).toHaveBeenCalledExactlyOnceWith('conversation.internal.graph.host', 'graph-nonce')
        expect(await repository.read(partition, attemptKey)).toMatchObject({ state: 'termination-requested' })
        expect(await repository.read(partition, taskKey)).toMatchObject({ currentAttemptId: sessionTask.attemptId })
        expect(await host.reconcile(await meta())).toBe(true)
        expect(await repository.read(partition, attemptKey)).toMatchObject({
            state: 'unexpectedly-terminated',
            terminationConfirmedAt: 40_000,
        })
        expect(await repository.read(partition, conversationSessionKeys.attempt(sessionTask.taskId, 'recovery-graph-nonce'))).toMatchObject({
            predecessorAttemptId: sessionTask.attemptId,
            recoveryOrigin: 'heartbeat-recovery',
        })
    })
})
