import { randomUUID } from 'node:crypto'
import { warn } from '@lixpi/debug-tools'
import {
    nativeQuotaResetAt,
    nativeIdentifier,
    nativeObject,
    type NativeHarness,
    type NativeHarnessSession,
    type NativeJsonLines,
    type NativeMessage,
    type NativePreparationStage,
    type NativeTurn,
    type NativeTurnResult,
} from '@lixpi/agent-runtime/native-harness'

import { ClaudeNativeAgents } from './claude-native-agents.ts'

const PROBE_TIMEOUT_MS = 15000
const MAX_REPLY_TEXT = 16000

// Claude Code 2.1.323 accepts Agent in --tools and lists the enabled
// subagent tool as Task when a turn starts.
const SUBAGENT_TOOLS = new Set([
    'Agent',
    'Task',
])

// Settings-backed participants have no other built-in tools.
export const claudeRestrictedToolArguments = (nativeSubagents: boolean): string[] => ['--tools', nativeSubagents ? 'Agent' : '']

// API-key participants keep their default tools and deny only the subagent tool.
export const claudeApiKeyToolArguments = (nativeSubagents: boolean): string[] => (nativeSubagents ? [] : ['--disallowedTools', 'Agent', 'Task'])

type OpenClaude = (
    args: string[],
    format?: 'json',
) => NativeJsonLines

type ActiveClaudeTurn = {
    id: string
    result: PromiseWithResolvers<NativeTurnResult>
    acknowledged: boolean
    confirmedModel: boolean
    interrupted: boolean
    commandCompleted: boolean
    idle: boolean
    onText?: (delta: string) => void
    streamedCharacters: number
    quota?: NativeTurnResult['providerQuota']
    terminal?: NativeTurnResult
}

const unknownOutcome: NativeTurnResult = {
    outcome: 'outcome-unknown',
    text: '',
}

const isSignedOut = (message: NativeMessage): boolean =>
    message.loggedIn === false && message.authMethod === 'none' && message.apiProvider === 'firstParty'

export const acceptsClaudeSignedOutExit = (
    status: number,
    message: NativeMessage,
): boolean => status === 1 && isSignedOut(message)

export class ClaudeSubscriptionSignInRequired extends Error {
    constructor() {
        super('Connect Claude Code in Settings before opening this participant.')
    }
}

export class ClaudeCodeCli implements NativeHarness {
    private readonly pendingControls = new Map<string, PromiseWithResolvers<NativeMessage>>()
    private process?: NativeJsonLines
    private readonly nativeAgents?: ClaudeNativeAgents
    private authProcess?: NativeJsonLines
    private restartProcess?: NativeJsonLines
    private session?: NativeHarnessSession
    private active?: ActiveClaudeTurn
    private starting = false
    private interrupting?: ActiveClaudeTurn
    private closed = false

    constructor(
        private readonly openClaude: OpenClaude,
        private readonly mcpArguments: string[] = [],
        private readonly authentication: 'api_key' | 'claude.ai' = 'api_key',
        private readonly disconnectMcpClients?: () => void,
        private readonly nativeSubagents = false,
    ) {
        if (nativeSubagents)
            this.nativeAgents = new ClaudeNativeAgents()
    }

    get agentObservations() {
        return this.nativeAgents?.log
    }

    private verifyAuthentication = async (): Promise<void> => {
        const auth = await this.probe(
            ['auth', 'status'],
            'json',
            () => true,
        )

        if (
            this.authentication === 'claude.ai'
            && isSignedOut(auth)
        )
            throw new ClaudeSubscriptionSignInRequired()

        if (
            auth.authMethod !== this.authentication
            || (this.authentication === 'claude.ai' && (auth.loggedIn !== true || auth.apiProvider !== 'firstParty'))
        )
            throw new Error(
                this.authentication === 'api_key'
                    ? 'Claude Code is unavailable with customer API-key authentication.'
                    : 'Claude Code could not confirm the selected subscription sign-in.',
            )
    }

    prepare = async (
        resumeHandle?: string,
        reportStage?: (stage: NativePreparationStage) => void,
    ): Promise<NativeHarnessSession> => {
        try {
            reportStage?.('authentication')
            await this.verifyAuthentication()
            reportStage?.('handshake')

            if (
                this.closed
                || this.process
            )
                throw new Error('Claude Code cannot prepare this session.')

            const sessionId = resumeHandle ?? randomUUID()
            this.nativeAgents?.bind(sessionId)
            const process = this.openClaude([
                '-p', '--verbose',
                '--input-format', 'stream-json',
                '--output-format', 'stream-json',
                '--permission-prompts', 'none',
                '--replay-user-messages',
                '--include-partial-messages',
                ...this.mcpArguments,
                resumeHandle ? '--resume' : '--session-id', sessionId,
            ])
            this.process = process
            void this.read(process)

            const initialized = await this.control({ subtype: 'initialize' })
            const {
                modelId,
                reasoningEffort,
            } = await this.appliedModelSettings()

            if (
                !modelId
                || this.closed
            )
                throw new Error('Claude Code did not return a verified model.')

            this.session = {
                modelId,
                ...(reasoningEffort && { reasoningEffort }),
                resumeHandle: sessionId,
                operations: Array.isArray(initialized.capabilities)
                    && initialized.capabilities.includes('interrupt_receipt_v1')
                    ? ['prompt', 'interrupt']
                    : ['prompt'],
                nativeDelegation: {
                    control: 'supported',
                    observation: this.nativeAgents ? 'supported' : 'unsupported',
                    effectiveMode: this.nativeSubagents ? 'native-allowed' : 'managed-only',
                },
            }

            return this.session
        } catch (error) {
            this.close()

            throw error
        }
    }

    private probe = async (
        args: string[],
        format: 'json' | undefined,
        matches: (message: NativeMessage) => boolean,
    ): Promise<NativeMessage> => {
        if (
            this.closed
            || this.authProcess
        )
            throw new Error('Claude Code cannot verify authentication.')

        const process = this.openClaude(args, format)
        this.authProcess = process
        process.endInput()
        const timeout = setTimeout(process.close, PROBE_TIMEOUT_MS)

        try {
            let found: NativeMessage | undefined
            let message = await process.next()

            while (message) {
                if (matches(message))
                    found = message

                message = await process.next()
            }

            if (!found)
                throw new Error('Claude Code did not confirm the requested native state.')

            return found
        } finally {
            this.authProcess = undefined
            clearTimeout(timeout)
            process.close()
        }
    }

    start = async (
        text: string,
        onText?: (delta: string) => void,
    ): Promise<NativeTurn> => {
        const session = this.session
        const transport = this.process

        if (
            !session
            || !transport
            || this.active
            || this.starting
        )
            throw new Error('Claude Code cannot start another turn.')

        this.starting = true
        let stage = 'account-check'

        try {
            if (this.authentication === 'claude.ai')
                await this.verifyAuthentication()

            if (this.disconnectMcpClients) {
                stage = 'mcp-reconnect'
                this.disconnectMcpClients()
                await this.control({
                    subtype: 'mcp_reconnect',
                    serverName: 'lixpi',
                })
                stage = 'mcp-status'
                const status = await this.control({ subtype: 'mcp_status' })
                const servers = status.mcpServers

                if (
                    !Array.isArray(servers)
                    || !servers.some(server => nativeObject(server)?.name === 'lixpi' && nativeObject(server)?.status === 'connected')
                )
                    throw new Error('Claude Code did not reconnect the scoped MCP relay.')
            }

            stage = 'model-settings'
            const {
                modelId,
                reasoningEffort,
            } = await this.appliedModelSettings()

            if (
                modelId !== session.modelId
                || reasoningEffort !== session.reasoningEffort
            )
                throw new Error('Claude Code changed the model or reasoning effort for this session.')

            stage = 'prompt-submit'

            if (this.process !== transport)
                throw new Error('Claude Code cannot start another turn.')

            const active: ActiveClaudeTurn = {
                id: randomUUID(),
                result: Promise.withResolvers<NativeTurnResult>(),
                acknowledged: false,
                confirmedModel: false,
                interrupted: false,
                commandCompleted: false,
                idle: false,
                onText,
                streamedCharacters: 0,
            }
            this.active = active

            await transport.send({
                type: 'user',
                uuid: active.id,
                session_id: session.resumeHandle,
                parent_tool_use_id: null,
                message: {
                    role: 'user',
                    content: text,
                },
            })

            return {
                turnId: active.id,
                result: active.result.promise,
            }
        } catch (error) {
            if (process.env.AGENT_TURN_TIMING_DEBUG === 'true')
                warn('Claude Code did not confirm the native turn start.', { stage })

            this.close()

            throw error
        } finally {
            this.starting = false
        }
    }

    interrupt = async (turnId: string): Promise<void> => {
        const active = this.active

        if (
            !this.session?.operations.includes('interrupt')
            || active?.id !== turnId
            || this.interrupting
        )
            throw new Error('Claude Code cannot interrupt this turn.')

        this.interrupting = active

        try {
            const receipt = await this.control({ subtype: 'interrupt' })

            if (!Array.isArray(receipt.still_queued))
                throw new Error('Claude Code did not confirm the interrupt receipt.')

            active.interrupted = true
        } finally {
            this.interrupting = undefined
            this.finishTurn(active)
        }
    }

    private appliedModelSettings = async (): Promise<Pick<NativeHarnessSession, 'modelId' | 'reasoningEffort'>> => {
        const settings = await this.control({ subtype: 'get_settings' })
        const applied = nativeObject(settings.applied)

        return {
            modelId: nativeIdentifier(applied?.model),
            reasoningEffort: nativeIdentifier(applied?.effort),
        }
    }

    // Claude Code lists its tools when a turn starts. A turn whose subagent
    // tool contradicts the launch setting does not continue.
    private subagentToolsMatch = (tools: unknown): boolean => Array.isArray(tools)
        && tools.every(tool => typeof tool === 'string')
        && tools.some(tool => SUBAGENT_TOOLS.has(tool)) === this.nativeSubagents

    private control = async (request: NativeMessage): Promise<NativeMessage> => {
        const process = this.process

        if (!process)
            throw new Error('Claude Code is not connected.')

        const requestId = randomUUID()
        const pending = Promise.withResolvers<NativeMessage>()
        this.pendingControls.set(requestId, pending)
        const timeout = setTimeout(this.close, PROBE_TIMEOUT_MS)

        try {
            const [reply] = await Promise.all([
                pending.promise,
                process.send({
                    type: 'control_request',
                    request_id: requestId,
                    request,
                }),
            ])

            return reply
        } finally {
            clearTimeout(timeout)
            this.pendingControls.delete(requestId)
        }
    }

    private interruptQuotaLimitedTurn = async (turnId: string): Promise<void> => {
        try {
            await this.interrupt(turnId)
        } catch {
            // The result reader still needs to consume the provider's terminal receipt.
        }
    }

    private read = async (process: NativeJsonLines): Promise<void> => {
        try {
            while (this.process === process) {
                const message = await process.next()

                if (
                    !message
                    || this.process !== process
                )
                    break

                if (message.type === 'control_response') {
                    const response = nativeObject(message.response)
                    const pending = typeof response?.request_id === 'string'
                        ? this.pendingControls.get(response.request_id)
                        : undefined
                    const reply = response?.subtype === 'success' ? (nativeObject(response.response) ?? {}) : undefined

                    if (reply)
                        pending?.resolve(reply)
                    else
                        pending?.reject(
                            new Error('Claude Code did not confirm the requested native state.'),
                        )
                } else {
                    this.nativeAgents?.observe(message)
                    this.receiveTurnMessage(message)
                }
            }
        } catch {
            // Closing the transport settles its pending controls and active turn.
        } finally {
            if (this.process === process)
                this.close()
        }
    }

    private receiveTurnMessage = (message: NativeMessage): void => {
        const active = this.active
        const session = this.session

        if (
            !active
            || !session
        )
            return

        if (
            message.type === 'system'
            && message.subtype === 'init'
        ) {
            if (
                message.session_id !== session.resumeHandle
                || message.model !== session.modelId
                || !this.subagentToolsMatch(message.tools)
            ) {
                this.close()

                return
            }

            active.confirmedModel = true
        }

        if (message.session_id !== session.resumeHandle)
            return

        if (
            message.type === 'user'
            && message.uuid === active.id
            && message.isReplay === true
        )
            active.acknowledged = true

        if (!active.acknowledged)
            return

        if (
            message.type === 'stream_event'
            && message.parent_tool_use_id === null
            && active.confirmedModel
            && active.onText
            && !active.terminal
        ) {
            const event = nativeObject(message.event)
            const delta = nativeObject(event?.delta)

            if (
                event?.type === 'content_block_delta'
                && delta?.type === 'text_delta'
                && typeof delta.text === 'string'
            ) {
                const text = delta.text.slice(0, MAX_REPLY_TEXT - active.streamedCharacters)
                active.streamedCharacters += text.length

                if (text)
                    active.onText(text)
            }
        }

        if (
            message.type === 'rate_limit_event'
            && !active.quota
        ) {
            const limit = nativeObject(message.rate_limit_info)

            if (limit?.status === 'rejected') {
                active.quota = { resetsAt: nativeQuotaResetAt(limit.resetsAt) }

                if (session.operations.includes('interrupt'))
                    void this.interruptQuotaLimitedTurn(active.id)
            }
        }

        if (
            message.type === 'result'
            && active.confirmedModel
            && !active.commandCompleted
        ) {
            const completed = message.subtype === 'success' && message.is_error === false
            active.terminal = {
                outcome: completed ? 'completed' : 'failed',
                text: typeof message.result === 'string' ? message.result.slice(0, MAX_REPLY_TEXT) : '',
                ...(!completed && (active.quota || message.api_error_status === 429) && { providerQuota: active.quota ?? {} }),
            }
        }

        if (
            message.type === 'command_lifecycle'
            && message.command_uuid === active.id
            && message.state === 'completed'
        )
            active.commandCompleted = true

        if (
            message.type === 'system'
            && message.subtype === 'session_state_changed'
        )
            active.idle = message.state === 'idle'

        this.finishTurn(active)
    }

    private finishTurn = (active: ActiveClaudeTurn): void => {
        if (
            this.active !== active
            || !active.commandCompleted
            || !active.idle
            || this.interrupting === active
        )
            return

        const terminal = active.terminal

        if (!terminal) {
            this.close()

            return
        }

        this.active = undefined
        active.result.resolve(active.interrupted ? {
            ...terminal,
            outcome: 'interrupted',
        } : terminal)
    }

    isAvailable = (): boolean => !!this.session && !!this.process

    closeGracefully = async (): Promise<boolean> => {
        this.restartProcess ??= this.process

        return (await this.restartProcess?.closeGracefully?.()) === true
    }

    close = (): void => {
        this.nativeAgents?.log.close()
        this.closed = true
        const process = this.process
        this.process = undefined
        this.session = undefined
        this.authProcess?.close()
        this.active?.result.resolve(unknownOutcome)
        this.active = undefined

        for (const pending of this.pendingControls.values())
            pending.reject(
                new Error('Claude Code ended before confirming the requested native state.'),
            )

        process?.close()
    }
}
