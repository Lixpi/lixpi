import { spawn } from 'node:child_process'
import {
    describe,
    expect,
    it,
    vi,
} from 'vitest'
import {
    acceptsClaudeSignedOutExit,
    ClaudeCodeCli,
    ClaudeSubscriptionSignInRequired,
} from 'lixpi-claude-code/adapter'
import * as debugTools from '@lixpi/debug-tools'
import { NativeJsonLinesProcess } from './native-json-lines.ts'
import { NativeRunnerParticipants } from './native-runner-participants.ts'
import { CodexAppServer } from 'lixpi-codex/adapter'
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

    constructor(private readonly handle?: (message: NativeMessage) => void) {}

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
            resumeHandle: 'native-thread',
            operations: ['prompt', 'steer', 'interrupt'],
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

describe('Claude Code CLI', () => {
    it('keeps one initialized process across turns and ignores a result received before the prompt acknowledgment', async () => {
        const deltas: string[] = []
        const stream = claudeStreamFixture({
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
