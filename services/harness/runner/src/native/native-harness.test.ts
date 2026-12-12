import { spawn } from 'node:child_process'
import {
    describe,
    expect,
    it,
    vi,
} from 'vitest'
import {
    acceptsClaudeSignedOutExit,
    claudeApiKeyToolArguments,
    ClaudeCodeCli,
    claudeRestrictedToolArguments,
    ClaudeSubscriptionSignInRequired,
} from 'lixpi-claude-code/adapter'
import * as debugTools from '@lixpi/debug-tools'
import { NativeJsonLinesProcess } from './native-json-lines.ts'
import { NativeRunnerParticipants } from './native-runner-participants.ts'
import {
    codexNativeSubagentArguments,
    CodexAppServer,
} from 'lixpi-codex/adapter'
import { CustomAgentAdapter } from './custom-agent-adapter.ts'
import { NativeParticipantExecution } from './native-participant-execution.ts'
import { type ConversationParticipantDelivery, type ConversationParticipantExecutionRequest } from '@lixpi/constants'
import {
    type NativeJsonLines,
    type NativeMessage,
} from '@lixpi/agent-runtime/native-harness'

class NativeFixture implements NativeJsonLines {
    readonly requests: NativeMessage[] = []
    readonly input: string[] = []
    private readonly queue: NativeMessage[] = []
    private waiting?: PromiseWithResolvers<NativeMessage | null>
    private ended = false
    failRename = false

    constructor(private readonly handle?: (message: NativeMessage) => void, private readonly models: NativeMessage[] = []) {}

    response = (message: NativeMessage): void => {
        if (!this.waiting) {
            this.queue.push(message)

            return
        }

        this.waiting.resolve(message)
        this.waiting = undefined
    }

    next = async (): Promise<NativeMessage | null> => {
        const message = this.queue.shift()

        if (message)
            return message

        if (this.ended)
            return null

        this.waiting = Promise.withResolvers()

        return this.waiting.promise
    }

    send = async (message: NativeMessage): Promise<void> => {
        this.requests.push(message)

        if (message.method === 'model/list')
            this.response({
                id: message.id,
                result: {
                    data: this.models,
                    nextCursor: null,
                },
            })
        else if (message.method === 'thread/name/set')
            this.response(this.failRename ? {
                id: message.id,
                error: { code: -32603 },
            } : {
                id: message.id,
                result: {},
            })
        else
            this.handle?.(message)
    }

    sendText = async (text: string): Promise<void> => void this.input.push(text)

    endInput = (): void => {}

    close = (): void => {
        this.ended = true
        this.waiting?.resolve(null)
        this.waiting = undefined
    }
}

describe('customer custom participant adapter', () => {
    it.each([false, true])('records a scoped custom terminal turn, quota exhausted: %s', async quotaExhausted => {
        const resetsAt = 1_800_000_000_000
        const target = {
            instanceId: 'custom-instance',
            customerId: 'customer',
            workspaceId: 'workspace',
            organizationId: 'organization',
            conversationId: 'conversation',
            sessionGeneration: 7,
            participantId: 'custom-participant',
        }
        const delivery: ConversationParticipantDelivery = {
            protocolVersion: 1,
            workspaceId: target.workspaceId,
            conversationAssetId: target.conversationId,
            sessionGeneration: target.sessionGeneration,
            participantId: target.participantId,
            intentSeq: 5,
            commandId: 'addressed',
            attemptId: 'attempt',
            kind: 'deliver-message',
        }
        const finish = Promise.withResolvers<ConversationParticipantExecutionRequest>()
        const reply = (request: NativeMessage, result: NativeMessage) => transport.response({
            protocolVersion: 1,
            id: request.id,
            result,
        })
        const transport = new NativeFixture(message => {
            if (message.method === 'hello') {
                expect(message.params).toEqual({
                    authMode: 'customer-api-key',
                    resumeHandle: 'custom-thread',
                })
                reply(message, {
                    authMode: 'customer-api-key',
                    resumeHandle: 'custom-thread',
                    operations: ['prompt', 'interrupt'],
                })
            }

            if (message.method === 'start') {
                const params = message.params as {
                    turnId: string
                    text: string
                }
                expect(params.text).toBe('Accepted instruction')
                reply(message, {
                    turnId: params.turnId,
                    accepted: true,
                })
                transport.response({
                    protocolVersion: 1,
                    kind: 'turn-finished',
                    turnId: params.turnId,
                    outcome: quotaExhausted ? 'failed' : 'completed',
                    text: quotaExhausted ? '' : 'Custom answer',
                    ...(quotaExhausted && { providerQuota: { resetsAt } }),
                })
            }
        })
        const harness = new CustomAgentAdapter(transport, 'customer-api-key', false)
        const session = await harness.prepare('custom-thread')
        expect(session).toEqual({
            resumeHandle: 'custom-thread',
            operations: ['prompt', 'interrupt'],
        })
        const executor = new NativeParticipantExecution(target, session, harness, {
            ownerId: 'scoped-runner-subject',
            request: async request => {
                if (request.kind === 'accept')
                    return {
                        grant: {
                            ...delivery,
                            ownerId: 'scoped-runner-subject',
                            ownershipEpoch: 2,
                            leaseExpiresAt: Date.now() + 10_000,
                            duplicate: false,
                        },
                        content: {
                            kind: 'deliver-message',
                            instruction: 'Accepted instruction',
                            references: [],
                        },
                    }

                if (request.kind === 'renew')
                    return {
                        leaseExpiresAt: Date.now() + 10_000,
                        ...(request.nativeStart && { nativeStartGranted: true }),
                    }

                if (request.kind === 'finish') {
                    finish.resolve(request)

                    return { duplicate: false }
                }

                return {}
            },
            reserveSignal: async () => true,
            fence: async () => {},
        })

        try {
            await expect(executor.offer({
                ...delivery,
                sessionGeneration: 6,
            })).resolves.toEqual({ status: 'unreachable' })
            await expect(executor.offer(delivery)).resolves.toEqual({ status: 'offered' })
            await expect(finish.promise).resolves.toMatchObject({
                outcome: quotaExhausted ? 'failed' : 'completed',
                ...(quotaExhausted
                    ? { providerQuota: {
                        nativeTurnId: expect.any(String),
                        resetsAt,
                    } }
                    : { assistantText: 'Custom answer' }),
                participantId: target.participantId,
                sessionGeneration: 7,
                ownershipEpoch: 2,
            })
        } finally {
            executor.close()
            harness.close()
        }
    })

    it.each([
        { protocolVersion: 2 },
        { result: {
            authMode: 'customer-sign-in',
            resumeHandle: 'custom-thread',
            operations: ['prompt'],
        } },
        { result: {
            authMode: 'customer-api-key',
            resumeHandle: 'wrong-thread',
            operations: ['prompt'],
        } },
        { result: {
            authMode: 'customer-api-key',
            resumeHandle: 'custom-thread',
            operations: ['prompt', 'mcp'],
        } },
    ])('keeps the custom adapter unavailable after an incompatible handshake', async override => {
        const transport = new NativeFixture(message => transport.response({
            protocolVersion: 1,
            id: message.id,
            result: {
                authMode: 'customer-api-key',
                resumeHandle: 'custom-thread',
                operations: ['prompt'],
            },
            ...override,
        }))
        const harness = new CustomAgentAdapter(transport, 'customer-api-key', false)

        await expect(harness.prepare('custom-thread')).rejects.toThrow()
        expect(harness.isAvailable()).toBe(false)
        await expect(harness.start('never submitted')).rejects.toThrow()
    })
})

describe('Codex App Server', () => {
    it.each([false, true])('waits for the native stop before recording quota, harness retry: %s', async willRetry => {
        const replies: Record<string, unknown> = {
            initialize: {},
            'account/read': {
                account: { type: 'chatgpt' },
                requiresOpenaiAuth: true,
            },
            'thread/start': {
                thread: {
                    id: 'native-thread',
                    modelProvider: 'openai',
                },
                model: 'fixture-codex',
            },
            'turn/start': { turn: {
                id: 'native-turn',
                status: 'inProgress',
            } },
            'turn/interrupt': {},
        }
        const transport = new NativeFixture(message => {
            if (
                typeof message.method === 'string'
                && replies[message.method]
            )
                transport.response({
                    id: message.id,
                    result: replies[message.method],
                })
        })
        const harness = new CodexAppServer(transport, 'chatgpt')
        await harness.prepare()
        const turn = await harness.start('Continue the task')
        transport.response({
            method: 'account/rateLimits/updated',
            params: {
                rateLimits: {
                    primary: {
                        usedPercent: 100,
                        resetsAt: 1_800_000_000,
                    },
                    secondary: {
                        usedPercent: 10,
                        resetsAt: 1_900_000_000,
                    },
                },
            },
        })

        if (willRetry) {
            transport.response({
                method: 'error',
                params: {
                    threadId: 'native-thread',
                    turnId: 'native-turn',
                    willRetry,
                    error: { codexErrorInfo: 'usageLimitExceeded' },
                },
            })
            await vi.waitFor(() => void expect(transport.requests.filter(request => request.method === 'turn/interrupt')).toHaveLength(1))
        }

        transport.response({
            method: 'turn/completed',
            params: {
                threadId: 'native-thread',
                turn: {
                    id: 'native-turn',
                    status: willRetry ? 'interrupted' : 'failed',
                    ...(!willRetry && { error: { codexErrorInfo: 'usageLimitExceeded' } }),
                },
            },
        })
        await expect(turn.result).resolves.toMatchObject({
            outcome: willRetry ? 'interrupted' : 'failed',
            providerQuota: { resetsAt: 1_800_000_000_000 },
        })
        harness.close()
    })

    it('refuses to open a new turn after the native account changes modes', async () => {
        let auth: 'chatgpt' | 'apiKey' = 'chatgpt'
        const transport = new NativeFixture(message => {
            if (message.method === 'initialize')
                transport.response({
                    id: message.id,
                    result: {},
                })

            if (message.method === 'account/read')
                transport.response({
                    id: message.id,
                    result: {
                        account: { type: auth },
                        requiresOpenaiAuth: true,
                    },
                })

            if (message.method === 'thread/start')
                transport.response({
                    id: message.id,
                    result: {
                        thread: {
                            id: 'native-thread',
                            modelProvider: 'openai',
                        },
                        model: 'fixture-codex',
                    },
                })
        })
        const harness = new CodexAppServer(transport, 'chatgpt')
        await harness.prepare()
        auth = 'apiKey'
        await expect(harness.start('Read the project')).rejects.toThrow('selected authentication mode')
        expect(transport.requests.some(message => message.method === 'turn/start')).toBe(false)
        harness.close()
    })
    it.each([true, false])('requires a fresh scoped Codex tool catalog before opening a turn (reload succeeds: %s)', async reloadSucceeds => {
        const disconnect = vi.fn()
        let reloaded = false
        let readyChecks = 0
        const replies = {
            initialize: {},
            'account/read': {
                account: {
                    type: 'chatgpt',
                    planType: 'pro',
                },
                requiresOpenaiAuth: true,
            },
            'environment/info': {
                cwd: 'file:///workspace',
                shell: { name: 'sh' },
            },
            'thread/start': {
                thread: {
                    id: 'native-thread',
                    modelProvider: 'openai',
                },
                model: 'fixture-codex',
            },
            'turn/start': {
                turn: { id: 'native-turn' },
            },
        }
        const transport = new NativeFixture(message => {
            if (message.method === 'mcpServerStatus/list') {
                expect(disconnect).toHaveBeenCalled()
                expect(message.params).toEqual({
                    threadId: 'native-thread',
                    serverName: 'lixpi',
                    detail: 'toolsAndAuthOnly',
                })
                transport.response({
                    id: message.id,
                    result: {
                        data: [{
                            name: 'lixpi',
                            runtimeStatus: reloaded ? 'connected' : 'failed',
                            toolsError: null,
                            tools: reloaded
                                ? readyChecks++ === 0 ? {} : { tool_for_current_attempt: {} }
                                : { stale_tool: {} },
                        }],
                    },
                })

                return
            }

            if (message.method === 'config/mcpServer/reload') {
                reloaded = reloadSucceeds
                transport.response({
                    id: message.id,
                    ...(reloadSucceeds ? { result: {} } : { error: { code: -32603 } }),
                })

                return
            }

            if (
                typeof message.method === 'string'
                && message.method in replies
            )
                transport.response({
                    id: message.id,
                    result: replies[message.method as keyof typeof replies],
                })
        })
        const harness = new CodexAppServer(
            transport,
            'chatgpt',
            undefined,
            undefined,
            true,
            disconnect,
        )

        try {
            await harness.prepare()
            expect(disconnect).not.toHaveBeenCalled()

            if (reloadSucceeds) {
                await expect(harness.start('Use the current scoped tool')).resolves.toMatchObject({ turnId: 'native-turn' })
                expect(transport.requests.slice(-5).map(message => message.method)).toEqual([
                    'mcpServerStatus/list',
                    'config/mcpServer/reload',
                    'mcpServerStatus/list',
                    'mcpServerStatus/list',
                    'turn/start',
                ])
            } else {
                await expect(harness.start('Use the current scoped tool')).rejects.toThrow()
                expect(transport.requests.some(message => message.method === 'turn/start')).toBe(false)
            }
        } finally {
            harness.close()
        }
    })

    it('relays a scoped Codex input request and excludes secret or wrong-turn questions', async () => {
        const replies = {
            initialize: {},
            'account/read': {
                account: { type: 'chatgpt' },
                requiresOpenaiAuth: true,
            },
            'thread/start': {
                thread: {
                    id: 'native-thread',
                    modelProvider: 'openai',
                },
                model: 'fixture-codex',
            },
            'turn/start': { turn: { id: 'native-turn' } },
        }
        const transport = new NativeFixture(message => {
            if (
                typeof message.method === 'string'
                && message.method in replies
            )
                transport.response({
                    id: message.id,
                    result: replies[message.method as keyof typeof replies],
                })
        })
        const clarify = vi.fn(async () => 'Production')
        const harness = new CodexAppServer(transport, 'chatgpt', undefined, clarify)
        expect((await harness.prepare()).operations).toContain('clarification')
        await harness.start('Check the chosen environment')
        const params = {
            threadId: 'native-thread',
            turnId: 'native-turn',
            questions: [
                {
                    id: 'environment',
                    question: 'Which environment?',
                    options: [{
                        label: 'Production',
                        description: 'Use the read-only deployment.',
                    }],
                },
                {
                    id: 'key',
                    question: 'Secret?',
                    isSecret: true,
                },
            ],
        }
        transport.response({
            id: 'stale',
            method: 'item/tool/requestUserInput',
            params: {
                ...params,
                turnId: 'stale-turn',
            },
        })
        transport.response({
            id: 'question-1',
            method: 'item/tool/requestUserInput',
            params,
        })
        await vi.waitFor(() => expect(transport.requests).toContainEqual({
            id: 'question-1',
            result: { answers: { environment: { answers: ['Production'] } } },
        }))
        expect(transport.requests).toContainEqual({
            id: 'stale',
            result: { answers: {} },
        })
        expect(clarify).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
            key: JSON.stringify(['question-1', 'environment']),
            text: expect.stringContaining('Which environment?'),
        }))
        harness.close()
    })
    it('uses each exact Codex approval once and declines unsafe, expanded or wrong-turn requests', async () => {
        const replies = {
            initialize: {},
            'account/read': {
                account: { type: 'chatgpt' },
                requiresOpenaiAuth: true,
            },
            'thread/start': {
                thread: {
                    id: 'native-thread',
                    modelProvider: 'openai',
                },
                model: 'fixture-codex',
            },
            'turn/start': { turn: { id: 'native-turn' } },
        }
        const transport = new NativeFixture(message => {
            if (
                typeof message.method === 'string'
                && message.method in replies
            )
                transport.response({
                    id: message.id,
                    result: replies[message.method as keyof typeof replies],
                })
        })
        const approve = vi.fn(async () => true)
        const harness = new CodexAppServer(transport, 'chatgpt', approve)
        expect((await harness.prepare()).operations).toContain('approval')
        await harness.start('Inspect the workspace')
        const scope = {
            threadId: 'native-thread',
            turnId: 'native-turn',
            itemId: 'command-1',
            cwd: '/workspace',
        }
        const request = (id: string, changes: Record<string, unknown> = {}) => transport.response({
            id,
            method: 'item/commandExecution/requestApproval',
            params: {
                ...scope,
                command: 'git status',
                ...changes,
            },
        })
        request('ordinary')
        request('ordinary')
        request('expanded', { additionalPermissions: { fileSystem: { write: ['/'] } } })
        request('sensitive', { command: 'echo unreleasable-private-content' })
        request('wrong', { turnId: 'other-turn' })
        request('remote', { environmentId: 'other-environment' })
        request('stdin', { kind: 'writeStdin' })
        transport.response({
            method: 'item/started',
            params: {
                ...scope,
                item: {
                    id: 'change-1',
                    type: 'fileChange',
                    changes: [{
                        path: '/workspace/notes.txt',
                        kind: {
                            type: 'update',
                            move_path: null,
                        },
                    }],
                },
            },
        })
        transport.response({
            id: 'file',
            method: 'item/fileChange/requestApproval',
            params: {
                ...scope,
                itemId: 'change-1',
                grantRoot: null,
            },
        })

        await vi.waitFor(() => {
            for (const id of ['ordinary', 'file'])
                expect(transport.requests.filter(row => row.id === id)).toEqual([{
                    id,
                    result: { decision: 'accept' },
                }])

            for (const id of ['expanded', 'sensitive', 'wrong', 'remote', 'stdin'])
                expect(transport.requests).toContainEqual({
                    id,
                    result: { decision: 'decline' },
                })
        })
        expect(approve).toHaveBeenCalledTimes(2)
        expect(approve.mock.calls).toEqual([
            [expect.objectContaining({
                kind: 'command-execution',
                preview: 'git status',
            })],
            [expect.objectContaining({
                kind: 'file-change',
                preview: '/workspace/notes.txt',
            })],
        ])
        harness.close()
    })


    it('authenticates the expected account type and scopes native controls to the active turn', async () => {
        const transport = new NativeFixture(message => {
            if (message.method === 'initialize')
                transport.response({
                    id: message.id,
                    result: {},
                })

            if (message.method === 'account/read')
                transport.response({
                    id: message.id,
                    result: {
                        account: { type: 'chatgpt' },
                        requiresOpenaiAuth: true,
                    },
                })

            if (message.method === 'thread/start')
                transport.response({
                    id: message.id,
                    result: {
                        thread: {
                            id: 'native-thread',
                            modelProvider: 'openai',
                        },
                        model: 'fixture-codex',
                        reasoningEffort: 'high',
                    },
                })

            if (message.method === 'turn/start') {
                transport.response({
                    method: 'item/agentMessage/delta',
                    params: {
                        threadId: 'native-thread',
                        turnId: 'native-turn',
                        delta: 'Result',
                    },
                })
                transport.response({
                    id: message.id,
                    result: { turn: { id: 'native-turn' } },
                })
            }

            if (
                message.method === 'turn/steer'
                || message.method === 'turn/interrupt'
            )
                transport.response({
                    id: message.id,
                    result: {},
                })
        })
        const harness = new CodexAppServer(transport, 'chatgpt')
        await expect(harness.prepare()).resolves.toEqual({
            modelId: 'fixture-codex',
            reasoningEffort: 'high',
            resumeHandle: 'native-thread',
            operations: ['prompt', 'steer', 'interrupt'],
            nativeDelegation: {
                control: 'unknown',
                observation: 'unsupported',
            },
        })

        const turn = await harness.start('Inspect the workspace')
        transport.response({
            id: 'permission-request',
            method: 'item/fileChange/requestApproval',
            params: {},
        })
        await vi.waitFor(() => expect(transport.requests).toContainEqual({
            id: 'permission-request',
            result: { decision: 'decline' },
        }))
        await expect(harness.steer('other-turn', 'Wrong scope')).rejects.toThrow('no longer active')
        await harness.steer(turn.turnId, 'Focus on one file')
        await harness.interrupt(turn.turnId)
        expect(transport.requests).toContainEqual(expect.objectContaining({
            method: 'turn/interrupt',
            params: {
                threadId: 'native-thread',
                turnId: 'native-turn',
            },
        }))
        transport.response({
            method: 'turn/completed',
            params: {
                threadId: 'native-thread',
                turn: {
                    id: 'native-turn',
                    status: 'interrupted',
                },
            },
        })
        await expect(turn.result).resolves.toEqual({
            outcome: 'interrupted',
            text: 'Result',
        })
        harness.close()
    })

    it.each([false, true])('omits effective mode for an explicitly unsupported Codex catalog when opt-in is %s', async enabled => {
        const transport = new NativeFixture(message => {
            if (message.method === 'initialize')
                transport.response({
                    id: message.id,
                    result: {},
                })

            if (message.method === 'account/read')
                transport.response({
                    id: message.id,
                    result: {
                        account: { type: 'apiKey' },
                        requiresOpenaiAuth: true,
                    },
                })

            if (message.method === 'thread/start')
                transport.response({
                    id: message.id,
                    result: {
                        thread: {
                            id: 'native-root',
                            modelProvider: 'openai',
                        },
                        model: 'fixture-codex',
                    },
                })
        }, [{
            model: 'fixture-codex',
            multiAgentVersion: 'disabled',
        }])
        const harness = new CodexAppServer(transport, 'apiKey', undefined, undefined, false, undefined, '/workspace', enabled)

        try {
            const session = await harness.prepare()
            expect(session.nativeDelegation?.control).toBe('unsupported')
            expect(session.nativeDelegation?.effectiveMode).toBeUndefined()
        } finally {
            harness.close()
        }
    })

    it('uses the prepared model capability and reads history only after a native spawn proves descent', async () => {
        const transport = new NativeFixture(message => {
            if (message.method === 'initialize')
                transport.response({
                    id: message.id,
                    result: {},
                })

            if (message.method === 'account/read')
                transport.response({
                    id: message.id,
                    result: {
                        account: { type: 'apiKey' },
                        requiresOpenaiAuth: true,
                    },
                })

            if (message.method === 'thread/start')
                transport.response({
                    id: message.id,
                    result: {
                        thread: {
                            id: 'native-root',
                            modelProvider: 'openai',
                        },
                        model: 'fixture-codex',
                    },
                })

            if (message.method === 'thread/items/list')
                transport.response({
                    id: message.id,
                    result: {
                        data: [
                            { item: {
                                id: 'private',
                                type: 'reasoning',
                                text: 'Hidden chain',
                            } },
                            { item: {
                                id: 'summary',
                                type: 'agentMessage',
                                text: 'Visible child answer',
                            } },
                        ],
                        nextCursor: null,
                    },
                })
        }, [{
            model: 'fixture-codex',
            multiAgentVersion: 'v2',
        }])
        const harness = new CodexAppServer(transport, 'apiKey', undefined, undefined, false, undefined, '/workspace', true)

        try {
            await expect(harness.prepare()).resolves.toMatchObject({
                nativeDelegation: {
                    control: 'supported',
                    observation: 'supported',
                    effectiveMode: 'native-allowed',
                },
            })
            transport.response({
                method: 'item/completed',
                params: {
                    threadId: 'native-root',
                    item: {
                        id: 'unrelated',
                        type: 'collabAgentToolCall',
                        senderThreadId: 'native-root',
                        receiverThreadIds: ['unrelated-root'],
                        tool: 'sendMessage',
                    },
                },
            })
            transport.response({
                method: 'item/completed',
                params: {
                    threadId: 'native-root',
                    item: {
                        id: 'spawn',
                        type: 'collabAgentToolCall',
                        senderThreadId: 'native-root',
                        receiverThreadIds: ['native-child'],
                        agentsStates: { 'native-child': {
                            status: 'completed',
                            message: 'Child result',
                        } },
                        tool: 'spawnAgent',
                        prompt: 'Read one file.',
                    },
                },
            })
            await vi.waitFor(() => expect(harness.agentObservations?.pending()).toBeGreaterThanOrEqual(4))
            expect(transport.requests.filter(message => message.method === 'thread/items/list').map(message => (message.params as NativeMessage).threadId)).toEqual(['native-child'])
            expect(harness.agentObservations?.take()).toEqual(expect.arrayContaining([
                expect.objectContaining({
                    kind: 'state',
                    nativeChildId: 'native-child',
                    state: 'completed',
                }),
                expect.objectContaining({
                    role: 'delegated-instruction',
                    text: 'Read one file.',
                }),
                expect.objectContaining({
                    role: 'assistant',
                    text: 'Visible child answer',
                    historical: true,
                }),
            ]))
            expect(harness.agentObservations?.activeChildren()).toBe(0)
        } finally {
            harness.close()
        }
    })

    type SubagentFixture = {
        parents: Record<string, string>
        turns?: (threadId: unknown) => NativeMessage[] | Promise<NativeMessage[]>
        rootItems?: NativeMessage[]
        readFailures?: number
    }

    const subagentHarness = (fixture: SubagentFixture) => {
        let rootTurns = 0
        let readFailures = fixture.readFailures ?? 0
        const transport = new NativeFixture(message => {
            const params = (message.params ?? {}) as NativeMessage
            const reply = (result: NativeMessage) => transport.response({
                id: message.id,
                result,
            })

            if (message.method === 'initialize')
                reply({})

            if (message.method === 'account/read')
                reply({
                    account: { type: 'apiKey' },
                    requiresOpenaiAuth: true,
                })

            if (
                message.method === 'thread/start'
                || message.method === 'thread/resume'
            )
                reply({
                    thread: {
                        id: 'native-root',
                        modelProvider: 'openai',
                    },
                    model: 'fixture-codex',
                })

            if (message.method === 'turn/start') {
                rootTurns++
                reply({ turn: { id: `root-turn-${rootTurns}` } })
            }

            if (message.method === 'thread/read') {
                if (readFailures > 0) {
                    readFailures--
                    transport.response({
                        id: message.id,
                        error: { code: -32603 },
                    })
                } else
                    reply({ thread: {
                        id: params.threadId,
                        parentThreadId: fixture.parents[String(params.threadId)] ?? null,
                        status: { type: 'idle' },
                    } })
            }

            if (message.method === 'thread/items/list')
                reply({
                    data: params.threadId === 'native-root' ? fixture.rootItems ?? [] : [],
                    nextCursor: null,
                })

            if (message.method === 'thread/turns/list') {
                const data = fixture.turns?.(params.threadId) ?? []

                if (data instanceof Promise)
                    void (async () => reply({
                        data: await data,
                        nextCursor: null,
                    }))()
                else
                    reply({
                        data,
                        nextCursor: null,
                    })
            }
        }, [{
            model: 'fixture-codex',
            multiAgentVersion: 'v2',
        }])
        const harness = new CodexAppServer(
            transport,
            'apiKey',
            undefined,
            undefined,
            false,
            undefined,
            '/workspace',
            true,
        )

        return {
            transport,
            harness,
        }
    }

    const requested = (
        transport: NativeFixture,
        method: string,
    ): NativeMessage[] => transport.requests.flatMap(message => message.method === method ? [message.params as NativeMessage] : [])

    const settle = async (): Promise<void> => await new Promise<void>(resolve => setImmediate(resolve))

    const send = (
        transport: NativeFixture,
        messages: NativeMessage[],
    ): void => {
        for (const message of messages)
            transport.response(message)
    }

    const codexEvent = (
        method: string,
        threadId: string,
        details: NativeMessage,
    ): NativeMessage => ({
        method,
        params: {
            threadId,
            ...details,
        },
    })

    // Codex 0.172.0 reports v2 child work only as activity on the root turn.
    const rootActivity = (
        rootTurn: string,
        kind: string,
    ): NativeMessage[] => ['item/started', 'item/completed'].map(method => codexEvent(
        method,
        'native-root',
        {
            turnId: rootTurn,
            item: {
                id: `activity-${rootTurn}-${kind}`,
                type: 'subAgentActivity',
                kind,
                agentThreadId: 'native-child',
                agentPath: '/root/native-child',
                startedAtMs: 0,
                completedAtMs: null,
            },
        },
    ))

    const childTurnEvent = (
        method: string,
        turnId: string,
        rootTurn: string,
        status: string,
    ): NativeMessage => codexEvent(
        method,
        'native-child',
        { turn: {
            id: turnId,
            rootTurnId: rootTurn,
            status,
            items: [],
        } },
    )

    const childMessage = (
        turnId: string,
        text: string,
    ): NativeMessage => codexEvent(
        'item/completed',
        'native-child',
        {
            turnId,
            item: {
                id: `${turnId}-${text}`,
                type: 'agentMessage',
                text,
            },
        },
    )

    const persistedTurn = (
        turnId: string,
        rootTurn: string,
        status: string,
        text?: string,
    ): NativeMessage => ({
        id: turnId,
        rootTurnId: rootTurn,
        status,
        startedAt: 0,
        itemsView: 'full',
        items: text ? [{
            id: `${turnId}-${text}`,
            type: 'agentMessage',
            text,
        }] : [],
    })

    const rootDone = (rootTurn: string): NativeMessage => codexEvent(
        'turn/completed',
        'native-root',
        { turn: {
            id: rootTurn,
            status: 'completed',
        } },
    )

    const drain = (harness: CodexAppServer) => harness.agentObservations?.take(10_000, 100_000_000) ?? []

    const texts = (harness: CodexAppServer): string[] => drain(harness).flatMap(observation => observation.kind === 'message' ? [observation.text] : [])

    it('keeps Codex v2 child work held after the root turn and imports the finishing child turn', async () => {
        const persisted: NativeMessage[] = []
        const {
            transport,
            harness,
        } = subagentHarness({
            parents: { 'native-child': 'native-root' },
            turns: () => persisted,
        })

        try {
            await harness.prepare()
            const turn = await harness.start('Delegate the review')
            send(transport, rootActivity('root-turn-1', 'started'))
            await vi.waitFor(() => expect(requested(transport, 'thread/turns/list')).toHaveLength(1))
            await settle()
            expect(requested(transport, 'thread/read')).toEqual([{
                threadId: 'native-child',
                includeTurns: false,
            }])

            send(transport, [
                childTurnEvent('turn/started', 'child-turn-1', 'root-turn-1', 'inProgress'),
                ...rootActivity('root-turn-1', 'completed'),
                rootDone('root-turn-1'),
            ])
            await expect(turn.result).resolves.toMatchObject({ outcome: 'completed' })
            await settle()
            expect(harness.agentObservations?.stateOf('native-child')).toBe('running')
            expect(harness.agentObservations?.activeChildren()).toBeGreaterThan(0)

            persisted.push(persistedTurn('child-turn-1', 'root-turn-1', 'completed', 'Child answer'))
            send(transport, [childTurnEvent('turn/completed', 'child-turn-1', 'root-turn-1', 'completed')])
            await vi.waitFor(() => expect(harness.agentObservations?.activeChildren()).toBe(0))
            const observations = drain(harness)
            const terminal = observations.find(observation => observation.kind === 'state' && observation.state === 'completed')

            expect(terminal).toMatchObject({
                nativeChildId: 'native-child',
                lineage: 'verified-parent',
                parentNativeChildId: null,
            })
            expect(terminal?.historical).toBeUndefined()
            expect(observations).toEqual(expect.arrayContaining([expect.objectContaining({
                role: 'assistant',
                text: 'Child answer',
                historical: true,
            })]))
        } finally {
            harness.close()
        }
    })

    it('applies buffered child events when the result and final status arrive before the proof', async () => {
        const {
            transport,
            harness,
        } = subagentHarness({ parents: { 'native-child': 'native-root' } })

        try {
            await harness.prepare()
            await harness.start('Delegate the review')

            // Every event is queued before the metadata reply, and the first
            // persisted turn page is empty.
            send(transport, [
                ...rootActivity('root-turn-1', 'started'),
                childTurnEvent('turn/started', 'child-turn-1', 'root-turn-1', 'inProgress'),
                childMessage('child-turn-1', 'Early answer'),
                childTurnEvent('turn/completed', 'child-turn-1', 'root-turn-1', 'completed'),
            ])
            await vi.waitFor(() => expect(harness.agentObservations?.stateOf('native-child')).toBe('completed'))
            expect(harness.agentObservations?.activeChildren()).toBe(0)
            expect(texts(harness)).toEqual(['Early answer'])
        } finally {
            harness.close()
        }
    })

    it('rejects a Codex v2 candidate whose metadata names another parent and keeps its work held', async () => {
        const {
            transport,
            harness,
        } = subagentHarness({ parents: { 'native-child': 'other-root' } })

        try {
            await harness.prepare()
            await harness.start('Delegate the review')
            send(transport, [
                ...rootActivity('root-turn-1', 'started'),
                childTurnEvent('turn/started', 'child-turn-1', 'root-turn-1', 'inProgress'),
                childMessage('child-turn-1', 'Foreign answer'),
            ])
            await vi.waitFor(() => expect(requested(transport, 'thread/read')).toHaveLength(1))
            await settle()
            expect(requested(transport, 'thread/turns/list')).toEqual([])
            expect(requested(transport, 'thread/items/list')).toEqual([])
            expect(harness.agentObservations?.pending()).toBe(0)
            expect(harness.agentObservations?.has('native-child')).toBe(false)
            expect(harness.agentObservations?.activeChildren()).toBe(1)
        } finally {
            harness.close()
        }
    })

    it('retries a failed metadata read while the reported work stays held', async () => {
        const {
            transport,
            harness,
        } = subagentHarness({
            parents: { 'native-child': 'native-root' },
            readFailures: 1,
        })

        try {
            await harness.prepare()
            await harness.start('Delegate the review')
            send(transport, rootActivity('root-turn-1', 'started'))
            await vi.waitFor(() => expect(requested(transport, 'thread/read')).toHaveLength(1))
            await settle()
            expect(harness.agentObservations?.activeChildren()).toBe(1)
            await vi.waitFor(() => expect(harness.agentObservations?.has('native-child')).toBe(true))
            expect(requested(transport, 'thread/read')).toHaveLength(2)
            expect(harness.agentObservations?.activeChildren()).toBeGreaterThan(0)
        } finally {
            harness.close()
        }
    })

    it('keeps new work under the same root turn busy when an earlier child turn replays as completed', async () => {
        const persisted: NativeMessage[] = []
        const {
            transport,
            harness,
        } = subagentHarness({
            parents: { 'native-child': 'native-root' },
            turns: () => persisted,
        })

        try {
            await harness.prepare()
            await harness.start('Delegate the review')
            send(transport, rootActivity('root-turn-1', 'started'))
            await vi.waitFor(() => expect(requested(transport, 'thread/turns/list')).toHaveLength(1))
            await settle()
            send(transport, [childTurnEvent('turn/started', 'child-turn-a', 'root-turn-1', 'inProgress')])
            persisted.push(persistedTurn('child-turn-a', 'root-turn-1', 'completed', 'First answer'))
            send(transport, [childTurnEvent('turn/completed', 'child-turn-a', 'root-turn-1', 'completed')])
            await vi.waitFor(() => expect(harness.agentObservations?.activeChildren()).toBe(0))

            const reads = requested(transport, 'thread/turns/list').length
            send(transport, rootActivity('root-turn-1', 'interacted'))
            await vi.waitFor(() => expect(requested(transport, 'thread/turns/list').length).toBeGreaterThan(reads))
            await settle()
            expect(harness.agentObservations?.activeChildren()).toBe(1)

            send(transport, [childTurnEvent('turn/started', 'child-turn-b', 'root-turn-1', 'inProgress')])
            persisted.push(persistedTurn('child-turn-b', 'root-turn-1', 'completed', 'Second answer'))
            send(transport, [childTurnEvent('turn/completed', 'child-turn-b', 'root-turn-1', 'completed')])
            await vi.waitFor(() => expect(harness.agentObservations?.activeChildren()).toBe(0))
            expect(texts(harness)).toEqual(expect.arrayContaining([
                'First answer',
                'Second answer',
            ]))
        } finally {
            harness.close()
        }
    })

    it('waits for a fresh turn read when the child finishes while an earlier read is in flight', async () => {
        const reads: PromiseWithResolvers<NativeMessage[]>[] = []
        const {
            transport,
            harness,
        } = subagentHarness({
            parents: { 'native-child': 'native-root' },
            turns: () => {
                const read = Promise.withResolvers<NativeMessage[]>()
                reads.push(read)

                return read.promise
            },
        })

        try {
            await harness.prepare()
            await harness.start('Delegate the review')
            send(transport, rootActivity('root-turn-1', 'started'))
            await vi.waitFor(() => expect(reads).toHaveLength(1))

            send(transport, [
                childTurnEvent('turn/started', 'child-turn-1', 'root-turn-1', 'inProgress'),
                childTurnEvent('turn/completed', 'child-turn-1', 'root-turn-1', 'completed'),
            ])
            await settle()
            reads[0].resolve([persistedTurn('child-turn-1', 'root-turn-1', 'inProgress')])
            await vi.waitFor(() => expect(reads).toHaveLength(2))
            await settle()
            expect(harness.agentObservations?.activeChildren()).toBeGreaterThan(0)

            reads[1].resolve([persistedTurn('child-turn-1', 'root-turn-1', 'completed', 'Child answer')])
            await vi.waitFor(() => expect(harness.agentObservations?.activeChildren()).toBe(0))
            expect(harness.agentObservations?.stateOf('native-child')).toBe('completed')
            expect(texts(harness)).toContain('Child answer')
        } finally {
            harness.close()
        }
    })

    it('holds a descendant reported only in the finishing child turn history', async () => {
        const childTurns: NativeMessage[] = []
        const grandchildTurns: NativeMessage[] = []
        const {
            transport,
            harness,
        } = subagentHarness({
            parents: {
                'native-child': 'native-root',
                'native-grandchild': 'native-child',
            },
            turns: threadId => threadId === 'native-grandchild' ? grandchildTurns : childTurns,
        })
        const grandchildTurn = (
            method: string,
            status: string,
        ): NativeMessage => codexEvent(
            method,
            'native-grandchild',
            { turn: {
                id: 'grandchild-turn-1',
                rootTurnId: 'root-turn-1',
                status,
                items: [],
            } },
        )

        try {
            await harness.prepare()
            await harness.start('Delegate the review')
            send(transport, rootActivity('root-turn-1', 'started'))
            await vi.waitFor(() => expect(requested(transport, 'thread/turns/list')).toHaveLength(1))
            await settle()
            send(transport, [childTurnEvent('turn/started', 'child-turn-1', 'root-turn-1', 'inProgress')])

            // The live spawn report was missed and exists only in history.
            childTurns.push({
                ...persistedTurn('child-turn-1', 'root-turn-1', 'completed', 'Child answer'),
                items: [
                    {
                        id: 'nested-activity',
                        type: 'subAgentActivity',
                        kind: 'started',
                        agentThreadId: 'native-grandchild',
                        agentPath: '/root/native-child/native-grandchild',
                    },
                    {
                        id: 'child-turn-1-Child answer',
                        type: 'agentMessage',
                        text: 'Child answer',
                    },
                ],
            })
            send(transport, [childTurnEvent('turn/completed', 'child-turn-1', 'root-turn-1', 'completed')])
            await vi.waitFor(() => expect(harness.agentObservations?.has('native-grandchild')).toBe(true))
            await settle()
            expect(harness.agentObservations?.stateOf('native-child')).toBe('completed')
            expect(harness.agentObservations?.activeChildren()).toBeGreaterThan(0)

            grandchildTurns.push(persistedTurn('grandchild-turn-1', 'root-turn-1', 'completed', 'Grandchild answer'))
            send(transport, [
                grandchildTurn('turn/started', 'inProgress'),
                grandchildTurn('turn/completed', 'completed'),
            ])
            await vi.waitFor(() => expect(harness.agentObservations?.activeChildren()).toBe(0))
            const observations = drain(harness)

            expect(observations).toEqual(expect.arrayContaining([
                expect.objectContaining({
                    kind: 'state',
                    nativeChildId: 'native-grandchild',
                    parentNativeChildId: 'native-child',
                    state: 'completed',
                }),
                expect.objectContaining({
                    role: 'assistant',
                    text: 'Grandchild answer',
                }),
            ]))
        } finally {
            harness.close()
        }
    })

    it('keeps an old child turn out of the next root turn when Codex reuses the child', async () => {
        const persisted: NativeMessage[] = []
        const {
            transport,
            harness,
        } = subagentHarness({
            parents: { 'native-child': 'native-root' },
            turns: () => persisted,
        })

        try {
            await harness.prepare()
            const first = await harness.start('Delegate the review')
            send(transport, rootActivity('root-turn-1', 'started'))
            await vi.waitFor(() => expect(requested(transport, 'thread/turns/list')).toHaveLength(1))
            await settle()
            persisted.push(persistedTurn('child-turn-1', 'root-turn-1', 'completed', 'First answer'))
            send(transport, [
                childTurnEvent('turn/started', 'child-turn-1', 'root-turn-1', 'inProgress'),
                childTurnEvent('turn/completed', 'child-turn-1', 'root-turn-1', 'completed'),
                rootDone('root-turn-1'),
            ])
            await first.result
            await vi.waitFor(() => expect(harness.agentObservations?.activeChildren()).toBe(0))
            drain(harness)

            const second = await harness.start('Follow up')
            persisted.push(persistedTurn('child-turn-2', 'root-turn-2', 'completed', 'Second answer'))
            send(transport, [
                childMessage('child-turn-1', 'Stale answer'),
                childTurnEvent('turn/completed', 'child-turn-1', 'root-turn-1', 'completed'),
                ...rootActivity('root-turn-2', 'interacted'),
                childTurnEvent('turn/started', 'child-turn-2', 'root-turn-2', 'inProgress'),
                childMessage('child-turn-2', 'Second answer'),
                childTurnEvent('turn/completed', 'child-turn-2', 'root-turn-2', 'completed'),
                rootDone('root-turn-2'),
            ])
            await second.result
            await vi.waitFor(() => expect(harness.agentObservations?.activeChildren()).toBe(0))
            const messages = texts(harness)

            expect(messages).toContain('Second answer')
            expect(messages).not.toContain('Stale answer')
            expect(messages).not.toContain('First answer')
        } finally {
            harness.close()
        }
    })

    it.each([
        {
            history: [persistedTurn('child-turn-0', 'root-turn-0', 'completed', 'Earlier answer')],
            state: 'completed',
        },
        {
            history: [
                {
                    ...persistedTurn('new-turn', 'new-root', 'inProgress'),
                    startedAt: 100,
                },
                {
                    ...persistedTurn('old-turn', 'old-root', 'completed'),
                    startedAt: 100,
                },
            ],
            state: 'unknown',
        },
        {
            history: [],
            state: 'unknown',
        },
    ])('introduces a resumed Codex v2 child with its proved final state: $state', async ({
        history,
        state,
    }) => {
        const {
            transport,
            harness,
        } = subagentHarness({
            parents: { 'native-child': 'native-root' },
            rootItems: [{
                turnId: 'root-turn-0',
                item: {
                    id: 'earlier-activity',
                    type: 'subAgentActivity',
                    kind: 'started',
                    agentThreadId: 'native-child',
                    agentPath: '/root/native-child',
                },
            }],
            turns: () => history,
        })

        try {
            await harness.prepare('native-root')
            await vi.waitFor(() => expect(harness.agentObservations?.has('native-child')).toBe(true))
            await vi.waitFor(() => expect(requested(transport, 'thread/turns/list').length).toBeGreaterThanOrEqual(2))
            await settle()
            const [introduction] = drain(harness).filter(observation => observation.kind === 'state' && observation.nativeChildId === 'native-child')

            expect(introduction).toMatchObject({
                lineage: 'verified-parent',
                parentNativeChildId: null,
                state,
                coverage: 'partial',
                historical: true,
            })
            expect(harness.agentObservations?.activeChildren()).toBe(0)
        } finally {
            harness.close()
        }
    })

    it('introduces a live Codex v2 child as unknown before its own turn settles it', async () => {
        const {
            transport,
            harness,
        } = subagentHarness({
            parents: { 'native-child': 'native-root' },
            turns: () => [persistedTurn('child-turn-0', 'root-turn-0', 'completed')],
        })

        try {
            await harness.prepare()
            await harness.start('Delegate the review')
            send(transport, rootActivity('root-turn-1', 'started'))
            await vi.waitFor(() => expect(requested(transport, 'thread/turns/list')).toHaveLength(1))
            await settle()
            const [introduction] = drain(harness)

            expect(introduction).toMatchObject({
                kind: 'state',
                nativeChildId: 'native-child',
                state: 'unknown',
            })
            expect(introduction.historical).toBeUndefined()
            expect(harness.agentObservations?.activeChildren()).toBeGreaterThan(0)
        } finally {
            harness.close()
        }
    })

    it('rebuilds a resumed Codex v2 child tree as partial history without holding work', async () => {
        const {
            transport,
            harness,
        } = subagentHarness({
            parents: { 'native-child': 'native-root' },
            rootItems: [{
                turnId: 'root-turn-0',
                item: {
                    id: 'earlier-activity',
                    type: 'subAgentActivity',
                    kind: 'started',
                    agentThreadId: 'native-child',
                    agentPath: '/root/native-child',
                },
            }],
            turns: () => [persistedTurn('child-turn-0', 'root-turn-0', 'completed', 'Earlier answer')],
        })

        try {
            await harness.prepare('native-root')
            await vi.waitFor(() => expect(harness.agentObservations?.stateOf('native-child')).toBe('completed'))
            expect(requested(transport, 'thread/read')).toEqual([{
                threadId: 'native-child',
                includeTurns: false,
            }])
            const observations = drain(harness)

            expect(observations).toEqual(expect.arrayContaining([
                expect.objectContaining({
                    kind: 'state',
                    nativeChildId: 'native-child',
                    lineage: 'verified-parent',
                    parentNativeChildId: null,
                    coverage: 'partial',
                }),
                expect.objectContaining({
                    role: 'assistant',
                    text: 'Earlier answer',
                }),
            ]))
            expect(observations.every(observation => observation.historical === true)).toBe(true)
            expect(harness.agentObservations?.activeChildren()).toBe(0)
        } finally {
            harness.close()
        }
    })

    const rootFixture = (
        method: 'thread/start' | 'thread/resume',
        thread: Record<string, unknown> = {},
    ) => {
        const transport = new NativeFixture(message => {
            if (message.method === 'initialize')
                transport.response({
                    id: message.id,
                    result: {},
                })

            if (message.method === 'account/read')
                transport.response({
                    id: message.id,
                    result: {
                        account: { type: 'chatgpt' },
                        requiresOpenaiAuth: true,
                    },
                })

            if (message.method === method)
                transport.response({
                    id: message.id,
                    result: {
                        thread: {
                            id: 'native-root',
                            modelProvider: 'openai',
                            ...thread,
                        },
                        model: 'fixture-codex',
                    },
                })
        })

        return transport
    }

    const threadMethods = (transport: NativeFixture): unknown[] => transport.requests
        .map(message => message.method)
        .filter(method => typeof method === 'string' && method.startsWith('thread/'))

    it.each([
        [{}, 'Lixpi conversation'],
        [{ name: '   ' }, 'Lixpi conversation'],
        [{ name: 'Existing title' }, 'Existing title'],
    ])('persists a new native root with a title before returning the binding: %j', async (thread, name) => {
        const transport = rootFixture('thread/start', thread)
        const harness = new CodexAppServer(transport, 'chatgpt')

        try {
            await expect(harness.prepare()).resolves.toMatchObject({ resumeHandle: 'native-root' })
            expect(threadMethods(transport)).toEqual(['thread/start', 'thread/name/set'])
            expect(transport.requests).toContainEqual(expect.objectContaining({
                method: 'thread/name/set',
                params: {
                    threadId: 'native-root',
                    name,
                },
            }))
            expect(transport.requests.some(message => message.method === 'turn/start')).toBe(false)
        } finally {
            harness.close()
        }
    })

    it('does not rename a resumed native root', async () => {
        const transport = rootFixture('thread/resume')
        const harness = new CodexAppServer(transport, 'chatgpt')

        try {
            await expect(harness.prepare('native-root')).resolves.toMatchObject({ resumeHandle: 'native-root' })
            expect(threadMethods(transport)).toEqual(['thread/resume'])
        } finally {
            harness.close()
        }
    })

    it('refuses to bind a new native root that could not be persisted', async () => {
        const transport = rootFixture('thread/start')
        transport.failRename = true
        const harness = new CodexAppServer(transport, 'chatgpt')

        try {
            await expect(harness.prepare()).rejects.toThrow()
            expect(harness.isAvailable()).toBe(false)
            expect(threadMethods(transport)).toEqual(['thread/start', 'thread/name/set'])
        } finally {
            harness.close()
        }
    })

    it('does not initialize a native thread under a different authentication mode', async () => {
        const transport = new NativeFixture(message => {
            if (message.method === 'initialize')
                transport.response({
                    id: message.id,
                    result: {},
                })

            if (message.method === 'account/read')
                transport.response({
                    id: message.id,
                    result: {
                        account: { type: 'apiKey' },
                        requiresOpenaiAuth: true,
                    },
                })
        })
        const harness = new CodexAppServer(transport, 'chatgpt')
        await expect(harness.prepare()).rejects.toThrow('selected authentication mode')
        expect(transport.requests.some(message => message.method === 'thread/start')).toBe(false)
        harness.close()
    })
})

const readinessFixture = () => {
    const candidate = {
        target: {
            organizationId: 'org',
            customerId: 'customer',
            workspaceId: 'workspace',
            conversationId: 'conversation',
            sessionGeneration: 1,
            participantId: 'participant',
            instanceId: 'instance',
        },
        containerId: 'a'.repeat(64),
        harness: 'claude-code',
        authMode: 'customer-api-key',
        mcpRelay: false,
    } as const
    const nativeCandidates = vi.fn(async () => [candidate])
    type Readiness = ConstructorParameters<typeof NativeRunnerParticipants>
    const runner = {
        nativeCandidates,
        inventory: () => ({ runnerId: 'runner' }),
        setNativeBinding: vi.fn(),
        setNativeRestartGuard: vi.fn(),
    } as unknown as Readiness[1]
    const connection = {
        onReconnect: () => () => {},
        reply: vi.fn(),
    } as unknown as Readiness[2]
    const participants = new NativeRunnerParticipants(
        '',
        runner,
        connection,
        {} as Readiness[3],
        {} as Readiness[4],
    )

    return {
        participants,
        nativeCandidates,
    }
}

describe('native participant readiness diagnostics', () => {
    it('reports a failed candidate poll once and resets after a successful poll', async () => {
        const warning = vi.spyOn(debugTools, 'warn').mockImplementation(() => {})
        const {
            participants,
            nativeCandidates,
        } = readinessFixture()

        try {
            nativeCandidates.mockRejectedValue(new Error('sensitive engine data'))
            await participants.maintain()
            await participants.maintain()
            expect(warning).toHaveBeenCalledExactlyOnceWith(
                'Native participant readiness failed',
                {
                    harness: 'all',
                    stage: 'poll',
                    reason: 'candidates-unavailable',
                },
            )

            nativeCandidates.mockResolvedValueOnce([])
            await participants.maintain()
            await participants.maintain()
            expect(warning).toHaveBeenCalledTimes(2)
        } finally {
            participants.close()
            warning.mockRestore()
        }
    })

    it('deduplicates retries and emits the changed Claude stage without error text', async () => {
        const warning = vi.spyOn(debugTools, 'warn').mockImplementation(() => {})
        const { participants } = readinessFixture()
        let authenticated = false
        const transport = vi.spyOn(NativeJsonLinesProcess, 'inSandbox').mockImplementation((_socket, _container, command) => {
            if (!command.includes('auth'))
                throw new Error('sensitive handshake data')

            if (!authenticated)
                throw new Error('sensitive authentication data')

            const fixture = new NativeFixture()
            fixture.response({ authMethod: 'api_key' })
            fixture.close()

            return fixture as unknown as NativeJsonLinesProcess
        })

        vi.useFakeTimers()

        try {
            await participants.maintain()
            await vi.advanceTimersByTimeAsync(5_000)
            await participants.maintain()
            await vi.advanceTimersByTimeAsync(5_000)
            expect(warning).toHaveBeenCalledExactlyOnceWith(
                'Native participant readiness failed',
                {
                    harness: 'claude-code',
                    stage: 'authentication',
                    reason: 'authentication-unverified',
                },
            )

            authenticated = true
            await participants.maintain()
            await vi.advanceTimersByTimeAsync(0)
            expect(warning).toHaveBeenCalledTimes(2)
            expect(warning).toHaveBeenLastCalledWith(
                'Native participant readiness failed',
                {
                    harness: 'claude-code',
                    stage: 'handshake',
                    reason: 'native-state-unverified',
                },
            )
        } finally {
            participants.close()
            vi.useRealTimers()
            transport.mockRestore()
            warning.mockRestore()
        }
    })
})

type ClaudeFixtureOptions = {
    capabilities?: string[]
    applied?: NativeMessage
    settingsReply?: 'matching' | 'unrelated' | 'error'
    onTurn?: (message: NativeMessage, transport: NativeFixture) => void
    onControl?: (message: NativeMessage, transport: NativeFixture) => void
}

const respondToClaudeControl = (
    message: NativeMessage,
    fixture: NativeFixture,
    response: NativeMessage,
    subtype = 'success',
    requestId = message.request_id,
): void => void fixture.response({
    type: 'control_response',
    response: {
        subtype,
        request_id: requestId,
        response,
    },
})

const claudeStreamFixture = ({
    capabilities = [],
    applied = { model: 'fixture-claude' },
    settingsReply = 'matching',
    onTurn,
    onControl,
}: ClaudeFixtureOptions = {}): NativeFixture => {
    const fixture = new NativeFixture(message => {
        if (message.type === 'user') {
            onTurn?.(message, fixture)

            return
        }

        switch ((message.request as NativeMessage).subtype) {
            case 'initialize':
                respondToClaudeControl(message, fixture, { capabilities })

                break
            case 'get_settings':
                respondToClaudeControl(
                    message,
                    fixture,
                    { applied },
                    settingsReply === 'error' ? 'error' : 'success',
                    settingsReply === 'unrelated' ? 'unrelated' : message.request_id,
                )

                if (settingsReply === 'unrelated')
                    fixture.close()

                break
            default:
                onControl?.(message, fixture)
        }
    })

    return fixture
}

const claudeAuthFixture = (authMethod = 'api_key'): NativeFixture => {
    const fixture = new NativeFixture()
    fixture.response({
        authMethod,
        loggedIn: true,
        apiProvider: 'firstParty',
    })
    fixture.close()

    return fixture
}

const acknowledgeClaudeTurn = (
    message: NativeMessage,
    fixture: NativeFixture,
    model = 'fixture-claude',
): void => {
    fixture.response({
        type: 'system',
        subtype: 'init',
        session_id: message.session_id,
        model,
        tools: [],
    })
    fixture.response({
        type: 'user',
        session_id: message.session_id,
        uuid: message.uuid,
        isReplay: true,
    })
}

const completeClaudeTurn = (
    message: NativeMessage,
    fixture: NativeFixture,
    result: NativeMessage = {
        subtype: 'success',
        is_error: false,
        result: 'Finished',
    },
): void => {
    fixture.response({
        type: 'result',
        session_id: message.session_id,
        ...result,
    })
    fixture.response({
        type: 'command_lifecycle',
        command_uuid: message.uuid,
        session_id: message.session_id,
        state: 'completed',
    })
    fixture.response({
        type: 'system',
        subtype: 'session_state_changed',
        session_id: message.session_id,
        state: 'idle',
    })
}

describe('native subagent launch policy', () => {
    it('builds default-off tool arguments for every launch path', () => {
        expect(claudeRestrictedToolArguments(false)).toEqual(['--tools', ''])
        expect(claudeRestrictedToolArguments(true)).toEqual(['--tools', 'Agent'])
        expect(claudeApiKeyToolArguments(false)).toEqual(['--disallowedTools', 'Agent', 'Task'])
        expect(claudeApiKeyToolArguments(true)).toEqual([])
        expect(codexNativeSubagentArguments(false)).toEqual([
            '--config',
            'features.multi_agent=false',
            '--config',
            'features.multi_agent_v2.disable_native_tools=true',
        ])
        expect(codexNativeSubagentArguments(true)).toEqual(['--config', 'features.multi_agent_v2.disable_native_tools=false'])
    })

    it.each([
        {
            authentication: 'api_key' as const,
            nativeSubagents: false,
            expected: {
                control: 'supported',
                observation: 'unsupported',
                effectiveMode: 'managed-only',
            },
        },
        {
            authentication: 'api_key' as const,
            nativeSubagents: true,
            expected: {
                control: 'supported',
                observation: 'supported',
                effectiveMode: 'native-allowed',
            },
        },
        {
            authentication: 'claude.ai' as const,
            nativeSubagents: false,
            expected: {
                control: 'supported',
                observation: 'unsupported',
                effectiveMode: 'managed-only',
            },
        },
        {
            authentication: 'claude.ai' as const,
            nativeSubagents: true,
            expected: {
                control: 'supported',
                observation: 'supported',
                effectiveMode: 'native-allowed',
            },
        },
    ])('states only the Claude Code delegation mode it can support: %o', async ({
        authentication,
        nativeSubagents,
        expected,
    }) => {
        const stream = claudeStreamFixture()
        const harness = new ClaudeCodeCli(
            args => args[0] === 'auth' ? claudeAuthFixture(authentication) : stream,
            [],
            authentication,
            undefined,
            nativeSubagents,
        )

        try {
            const session = await harness.prepare()
            expect(session.nativeDelegation).toEqual(expected)
        } finally {
            harness.close()
        }
    })

    it.each([
        {
            nativeSubagents: false,
            tools: undefined,
            outcome: 'outcome-unknown',
        },
        {
            nativeSubagents: false,
            tools: ['mcp__lixpi__inspect_inputs', 'Task'],
            outcome: 'outcome-unknown',
        },
        {
            nativeSubagents: true,
            tools: ['mcp__lixpi__inspect_inputs'],
            outcome: 'outcome-unknown',
        },
        {
            nativeSubagents: true,
            tools: ['mcp__lixpi__inspect_inputs', 'Task'],
            outcome: 'completed',
        },
        {
            nativeSubagents: false,
            tools: ['mcp__lixpi__inspect_inputs'],
            outcome: 'completed',
        },
    ])('runs a Claude Code turn only when its subagent tool matches the launch: %o', async ({
        nativeSubagents,
        tools,
        outcome,
    }) => {
        const stream = claudeStreamFixture({
            onTurn: (message, fixture) => {
                fixture.response({
                    type: 'system',
                    subtype: 'init',
                    session_id: message.session_id,
                    model: 'fixture-claude',
                    tools,
                })
                fixture.response({
                    type: 'user',
                    session_id: message.session_id,
                    uuid: message.uuid,
                    isReplay: true,
                })
                completeClaudeTurn(message, fixture)
            },
        })
        const harness = new ClaudeCodeCli(
            args => args[0] === 'auth' ? claudeAuthFixture() : stream,
            [],
            'api_key',
            undefined,
            nativeSubagents,
        )

        try {
            await harness.prepare()
            const turn = await harness.start('Inspect the workspace')
            await expect(turn.result).resolves.toMatchObject({ outcome })
            expect(harness.isAvailable()).toBe(outcome === 'completed')
        } finally {
            harness.close()
        }
    })
})

describe('Claude Code CLI', () => {
    it('tracks proved Task lineage and visible background output after the root result', async () => {
        const stream = claudeStreamFixture({
            onTurn: (message, fixture) => {
                fixture.response({
                    type: 'system',
                    subtype: 'init',
                    session_id: message.session_id,
                    model: 'fixture-claude',
                    tools: ['Task'],
                })
                fixture.response({
                    type: 'user',
                    session_id: message.session_id,
                    uuid: message.uuid,
                    isReplay: true,
                })
                fixture.response({
                    type: 'assistant',
                    session_id: message.session_id,
                    parent_tool_use_id: null,
                    message: { content: [{
                        type: 'tool_use',
                        id: 'verified-child',
                        name: 'Task',
                        input: {
                            prompt: 'Check the project.',
                            run_in_background: true,
                        },
                    }] },
                })
                completeClaudeTurn(message, fixture)
            },
        })
        const harness = new ClaudeCodeCli(args => args[0] === 'auth' ? claudeAuthFixture() : stream, [], 'api_key', undefined, true)

        try {
            const session = await harness.prepare()
            const turn = await harness.start('Ask a helper')
            await expect(turn.result).resolves.toMatchObject({ outcome: 'completed' })
            expect(harness.agentObservations?.activeChildren()).toBe(1)
            stream.response({
                type: 'assistant',
                session_id: session.resumeHandle,
                parent_tool_use_id: 'unproved',
                message: {
                    id: 'ignored',
                    content: [{
                        type: 'text',
                        text: 'Unproved text',
                    }],
                },
            })
            stream.response({
                type: 'system',
                subtype: 'task_notification',
                session_id: session.resumeHandle,
                task_id: 'task-1',
                tool_use_id: 'verified-child',
                status: 'completed',
                result: 'Visible child result',
                output_file: '/internal/never-read',
            })
            await vi.waitFor(() => expect(harness.agentObservations?.activeChildren()).toBe(0))
            const rows = harness.agentObservations?.take()
            expect(rows).toEqual(expect.arrayContaining([
                expect.objectContaining({
                    kind: 'state',
                    nativeChildId: 'verified-child',
                    state: 'completed',
                }),
                expect.objectContaining({
                    role: 'delegated-instruction',
                    text: 'Check the project.',
                }),
                expect.objectContaining({
                    role: 'assistant',
                    text: 'Visible child result',
                }),
            ]))
            expect(rows).not.toEqual(expect.arrayContaining([expect.objectContaining({ text: 'Unproved text' })]))
        } finally {
            harness.close()
        }
    })

    it('keeps one initialized process across turns and ignores a result received before the prompt acknowledgment', async () => {
        const deltas: string[] = []
        const stream = claudeStreamFixture({
            applied: {
                model: 'fixture-claude',
                effort: 'medium',
            },
            onTurn: (message, fixture) => {
                fixture.response({
                    type: 'result',
                    session_id: message.session_id,
                    subtype: 'success',
                    is_error: false,
                    result: 'Stale',
                })
                acknowledgeClaudeTurn(message, fixture)
                fixture.response({
                    type: 'stream_event',
                    session_id: message.session_id,
                    parent_tool_use_id: 'child-agent',
                    event: {
                        type: 'content_block_delta',
                        delta: {
                            type: 'text_delta',
                            text: 'Child',
                        },
                    },
                })
                fixture.response({
                    type: 'stream_event',
                    session_id: message.session_id,
                    parent_tool_use_id: null,
                    event: {
                        type: 'content_block_delta',
                        delta: {
                            type: 'text_delta',
                            text: 'Finished',
                        },
                    },
                })
                completeClaudeTurn(message, fixture)
            },
        })
        const opens = vi.fn((args: string[]) => args[0] === 'auth' ? claudeAuthFixture() : stream)
        const harness = new ClaudeCodeCli(opens)

        try {
            const ready = await harness.prepare()
            expect(ready).toMatchObject({
                modelId: 'fixture-claude',
                reasoningEffort: 'medium',
                operations: ['prompt'],
            })
            expect(stream.requests).toMatchObject([
                {
                    type: 'control_request',
                    request: { subtype: 'initialize' },
                },
                {
                    type: 'control_request',
                    request: { subtype: 'get_settings' },
                },
            ])
            expect(stream.requests[0].request_id).not.toEqual(stream.requests[1].request_id)
            expect(opens.mock.calls[1][0]).toEqual(expect.arrayContaining([
                '--session-id',
                ready.resumeHandle,
                '--replay-user-messages',
                '--permission-prompts',
                'none',
            ]))

            for (const prompt of ['Read the authorized project', 'Continue']) {
                const turn = await harness.start(prompt, delta => void deltas.push(delta))
                await expect(turn.result).resolves.toEqual({
                    outcome: 'completed',
                    text: 'Finished',
                })
                expect(stream.requests.at(-1)).toMatchObject({
                    type: 'user',
                    uuid: turn.turnId,
                    session_id: ready.resumeHandle,
                    message: { content: prompt },
                })
            }

            expect(opens).toHaveBeenCalledTimes(2)
            expect(deltas).toEqual(['Finished', 'Finished'])
            expect(harness.isAvailable()).toBe(true)
        } finally {
            harness.close()
        }
    })

    it('refuses a turn when Claude Code’s applied reasoning effort changed after binding', async () => {
        const applied = {
            model: 'fixture-claude',
            effort: 'medium',
        }
        const stream = claudeStreamFixture({ applied })
        const harness = new ClaudeCodeCli(args => args[0] === 'auth' ? claudeAuthFixture() : stream)

        try {
            await harness.prepare()
            applied.effort = 'high'
            await expect(harness.start('Inspect the workspace')).rejects.toThrow('changed the model or reasoning effort')
            expect(stream.requests.some(message => message.type === 'user')).toBe(false)
        } finally {
            harness.close()
        }
    })

    it.each(['allowed_warning', 'rejected'])('requeues only a rejected rate limit from a terminal stream: %s', async status => {
        const resetSeconds = 1_800_000_000
        const stream = claudeStreamFixture({
            onTurn: (message, fixture) => {
                acknowledgeClaudeTurn(message, fixture)
                fixture.response({
                    type: 'rate_limit_event',
                    session_id: message.session_id,
                    rate_limit_info: {
                        status,
                        resetsAt: resetSeconds,
                    },
                })
                completeClaudeTurn(message, fixture, {
                    subtype: 'error_during_execution',
                    is_error: true,
                })
            },
        })
        const harness = new ClaudeCodeCli(args => args[0] === 'auth' ? claudeAuthFixture() : stream)

        try {
            await harness.prepare()
            const turn = await harness.start('Continue the task')
            const result = await turn.result
            expect(result.outcome).toBe('failed')
            expect(result.providerQuota).toEqual(status === 'rejected' ? { resetsAt: resetSeconds * 1_000 } : undefined)
        } finally {
            harness.close()
        }
    })

    it('interrupts a matching streamed turn and leaves the process ready for another prompt', async () => {
        let prompt: NativeMessage | undefined
        const stream = claudeStreamFixture({
            capabilities: ['interrupt_receipt_v1'],
            onTurn: (message, fixture) => {
                prompt = message
                acknowledgeClaudeTurn(message, fixture)
            },
            onControl: (message, fixture) => {
                expect(message.request).toEqual({ subtype: 'interrupt' })
                respondToClaudeControl(message, fixture, { still_queued: [] })
                completeClaudeTurn(prompt!, fixture, {
                    subtype: 'error_during_execution',
                    is_error: true,
                })
            },
        })
        const harness = new ClaudeCodeCli(args => args[0] === 'auth' ? claudeAuthFixture() : stream)

        try {
            expect((await harness.prepare()).operations).toEqual(['prompt', 'interrupt'])
            const turn = await harness.start('Prepare the report')
            await expect(harness.interrupt('another-turn')).rejects.toThrow('cannot interrupt this turn')
            await harness.interrupt(turn.turnId)
            await expect(turn.result).resolves.toMatchObject({ outcome: 'interrupted' })
            expect(harness.isAvailable()).toBe(true)
        } finally {
            harness.close()
        }
    })

    it.each(['accepted', 'denied'])('refreshes the scoped MCP connection before sending a prompt: %s', async responseType => {
        const disconnect = vi.fn()
        const prompt = vi.fn()
        const stream = claudeStreamFixture({
            onTurn: (message, fixture) => {
                prompt()
                acknowledgeClaudeTurn(message, fixture)
                completeClaudeTurn(message, fixture)
            },
            onControl: (message, fixture) => {
                expect(disconnect).toHaveBeenCalledTimes(1)
                expect(prompt).not.toHaveBeenCalled()

                if ((message.request as NativeMessage).subtype === 'mcp_status') {
                    respondToClaudeControl(message, fixture, { mcpServers: [{
                        name: 'lixpi',
                        status: 'connected',
                    }] })

                    return
                }

                expect(message.request).toEqual({
                    subtype: 'mcp_reconnect',
                    serverName: 'lixpi',
                })
                respondToClaudeControl(message, fixture, {}, responseType === 'accepted' ? 'success' : 'error')
            },
        })
        const harness = new ClaudeCodeCli(
            args => args[0] === 'auth' ? claudeAuthFixture() : stream,
            ['--mcp-config', 'fixture'],
            'api_key',
            disconnect,
        )

        try {
            await harness.prepare()

            if (responseType === 'accepted') {
                await expect((await harness.start('Use a scoped tool')).result).resolves.toMatchObject({ outcome: 'completed' })
                expect(prompt).toHaveBeenCalledTimes(1)
            } else {
                await expect(harness.start('Use a scoped tool')).rejects.toThrow('did not confirm')
                expect(prompt).not.toHaveBeenCalled()
            }
        } finally {
            harness.close()
        }
    })

    it.each([
        [{ model: 'fixture-claude' }, 'unrelated', 'ended before confirming'],
        [{ model: 'fixture-claude' }, 'error', 'did not confirm the requested native state'],
        [{}, 'matching', 'did not return a verified model'],
    ] as const)('fails preparation when the settings reply is invalid: %j %s', async (applied, settingsReply, error) => {
        const stream = claudeStreamFixture({
            applied,
            settingsReply,
        })
        const harness = new ClaudeCodeCli(args => args[0] === 'auth' ? claudeAuthFixture() : stream)

        await expect(harness.prepare()).rejects.toThrow(error)
        expect(harness.isAvailable()).toBe(false)
    })

    it.each(['model', 'session', 'disconnected'] as const)('fences the resumed process after an invalid turn: %s', async mismatch => {
        const resumeHandle = 'native-session-to-resume'
        const stream = claudeStreamFixture({
            onTurn: (message, fixture) => {
                if (mismatch === 'disconnected')
                    fixture.close()
                else
                    acknowledgeClaudeTurn(
                        mismatch === 'session' ? {
                            ...message,
                            session_id: 'another-session',
                        } : message,
                        fixture,
                        mismatch === 'model' ? 'another-model' : undefined,
                    )
            },
        })
        const harness = new ClaudeCodeCli(args => {
            if (args[0] === 'auth')
                return claudeAuthFixture()

            expect(args.slice(-2)).toEqual(['--resume', resumeHandle])

            return stream
        })

        await expect(harness.prepare(resumeHandle)).resolves.toMatchObject({ resumeHandle })
        await expect((await harness.start('Continue the task')).result).resolves.toMatchObject({
            outcome: 'outcome-unknown',
        })
        expect(harness.isAvailable()).toBe(false)
    })

    it.each([1, 2])('distinguishes confirmed sign-out from a CLI failure with exit %s', async code => {
        const opens = vi.fn((_args: string[], format?: 'json') => new NativeJsonLinesProcess(
            spawn(
                process.execPath,
                [
                    '-e',
                    `console.log(JSON.stringify({ loggedIn: false, authMethod: "none", apiProvider: "firstParty" })); process.exitCode = ${code}`,
                ],
            ),
            format,
            acceptsClaudeSignedOutExit,
        ))
        const harness = new ClaudeCodeCli(opens, [], 'claude.ai')

        if (code === 1)
            await expect(harness.prepare()).rejects.toBeInstanceOf(ClaudeSubscriptionSignInRequired)
        else
            await expect(harness.prepare()).rejects.toThrow('The native harness connection ended unexpectedly.')

        expect(opens.mock.calls).toEqual([[['auth', 'status'], 'json']])
    })

    it('requires first-party subscription auth again before sending a turn', async () => {
        let authMethod = 'claude.ai'
        const prompt = vi.fn()
        const stream = claudeStreamFixture({ onTurn: prompt })
        const harness = new ClaudeCodeCli(
            args => args[0] === 'auth' ? claudeAuthFixture(authMethod) : stream,
            [],
            'claude.ai',
        )

        await expect(harness.prepare()).resolves.toMatchObject({ modelId: 'fixture-claude' })
        authMethod = 'api_key'
        await expect(harness.start('This must never be sent')).rejects.toThrow('selected subscription sign-in')
        expect(prompt).not.toHaveBeenCalled()
        harness.close()
    })

    it('rejects an OAuth credential without opening a session as a fallback', async () => {
        const open = vi.fn(() => claudeAuthFixture('claude.ai'))
        const harness = new ClaudeCodeCli(open)

        await expect(harness.prepare()).rejects.toThrow('customer API-key authentication')
        expect(open).toHaveBeenCalledTimes(1)
        harness.close()
    })
})
