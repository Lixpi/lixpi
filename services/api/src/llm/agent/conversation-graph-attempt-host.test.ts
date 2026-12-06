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
import {
    AgentGraphIsolatePool,
    runAgentGraphIsolate,
} from '@lixpi/agent-runtime/graph-isolate'
import {
    type AgentGraphCall,
    type AgentGraphManifest,
} from '@lixpi/agent-runtime/wire'
import { createConversationExecutionFixture } from './conversation-test-support.ts'
import { ConversationGraphAttemptHost } from './conversation-graph-attempt-host.ts'
import {
    localGraphProcess,
    localGraphProcessExited,
} from './conversation-local-graph-process.ts'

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

    it.each([false, true])('terminates an isolated graph with a pending callback (warm: %s)', async warm => {
        const manifest: AgentGraphManifest = {
            kind: 'agent',
            environment: {
                participantKey: 'a'.repeat(64),
                isolation: 'shared',
            },
            checkpointThreadId: 'graph-thread',
            pinnedContext: '',
            systemPrompt: 'Continue the task.',
            model: {
                route: 'aws-bedrock',
                profile: {
                    inferenceProviderCalledByThePlatform: 'aws-bedrock',
                    model: 'test-model',
                    modelVersion: 'test-model-version',
                    contextWindow: 10_000,
                    maxCompletionSize: 1_000,
                    inferenceCapabilities: {
                        thinkingMode: 'none',
                        requiresAutoToolChoiceWithThinking: false,
                        supportsTemperature: false,
                        supportsSystemPrompt: true,
                        requiresClosedJsonSchema: false,
                        supportedInputKinds: [],
                    },
                },
                maxTokens: 1_000,
            },
            tools: [],
            skillSources: [],
            multiStep: true,
            maxGraphSteps: 5,
        }
        const lifetime = new AbortController()
        const pool = warm ? new AgentGraphIsolatePool(lifetime.signal) : undefined
        const execute = pool ? pool.run.bind(pool) : runAgentGraphIsolate
        const cancel = async () => {
            const started = Promise.withResolvers<void>()
            const abort = new AbortController()
            const stop = new Error('CONVERSATION_HEARTBEAT_EXPIRED')
            const call: AgentGraphCall = async <T>(_callback) => {
                started.resolve()

                return Promise.withResolvers<T>().promise
            }
            const done = execute(manifest, call, abort.signal)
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
        }

        try {
            await pool?.ready()
            await cancel()

            if (pool)
                await cancel()
        } finally {
            lifetime.abort()
            await pool?.close()
        }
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
            .mockResolvedValueOnce(undefined)
            .mockResolvedValueOnce(40_000)
        const stop = vi.fn(async () => {})
        const host = new ConversationGraphAttemptHost(repository, ports.publish, () => 41_000, {
            read,
            stop,
        })
        const lifecycle = host.bind(owner, assigned)!
        await lifecycle.assigned('graph-nonce', 'conversation.internal.graph.host')

        if (budgetBlocked)
            await owner.waitForBudget('modelCalls')
        else
            await lifecycle.admit('graph-nonce', 'execution-nonce')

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
        expect(stop).toHaveBeenCalledExactlyOnceWith('conversation.internal.graph.host', 'graph-nonce', 'execution-nonce')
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
