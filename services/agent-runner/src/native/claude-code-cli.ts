import { randomUUID } from 'node:crypto'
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
} from './native-harness.ts'

const PROBE_TIMEOUT_MS = 15000

type OpenClaude = (
    args: string[],
    format?: 'json',
) => NativeJsonLines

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
    private session?: NativeHarnessSession
    private hasHistory = false
    private current?: NativeJsonLines
    private turnId?: string
    private pendingInterrupt?: {
        requestId: string
        acknowledgement: PromiseWithResolvers<void>
    }
    private interrupted = false

    constructor(
        private readonly openClaude: OpenClaude,
        private readonly mcpArguments: string[] = [],
        private readonly authentication: 'api_key' | 'claude.ai' = 'api_key',
    ) {}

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
        reportStage?.('authentication')
        await this.verifyAuthentication()
        reportStage?.('handshake')

        const sessionId = resumeHandle ?? randomUUID()
        const identity = resumeHandle ? ['--resume', sessionId] : ['--session-id', sessionId]
        const {
            modelId,
            interruptible,
        } = await this.discoverModel(identity)
        this.hasHistory = !!resumeHandle
        this.session = {
            modelId,
            resumeHandle: sessionId,
            operations: interruptible ? ['prompt', 'interrupt'] : ['prompt'],
        }

        return this.session
    }

    private discoverModel = async (identity: string[]): Promise<{
        modelId: string
        interruptible: boolean
    }> => {
        const process = this.openClaude([
            '-p', '--verbose',
            '--input-format', 'stream-json',
            '--output-format', 'stream-json',
            '--permission-prompts', 'none',
            '--no-session-persistence',
            ...identity,
        ])
        const requests = new Map([
            [randomUUID(), 'initialize'],
            [randomUUID(), 'get_settings'],
        ])
        const replies = new Map<string, NativeMessage>()
        const timeout = setTimeout(process.close, PROBE_TIMEOUT_MS)

        try {
            for (const [requestId, subtype] of requests)
                await process.send({
                    type: 'control_request',
                    request_id: requestId,
                    request: { subtype },
                })

            process.endInput()

            let message = await process.next()

            while (message) {
                const response = message.type === 'control_response' ? nativeObject(message.response) : undefined
                const subtype = typeof response?.request_id === 'string' ? requests.get(response.request_id) : undefined

                if (subtype) {
                    const reply = response?.subtype === 'success' ? nativeObject(response.response) : undefined

                    if (
                        !reply
                        || replies.has(subtype)
                    )
                        throw new Error('Claude Code did not confirm the requested native state.')

                    replies.set(subtype, reply)
                }

                message = await process.next()
            }

            const capabilities = replies.get('initialize')?.capabilities
            const modelId = nativeIdentifier(nativeObject(replies.get('get_settings')?.applied)?.model)

            if (
                !replies.has('initialize')
                || !modelId
            )
                throw new Error('Claude Code did not return a verified model.')

            return {
                modelId,
                interruptible: Array.isArray(capabilities) && capabilities.includes('interrupt_receipt_v1'),
            }
        } finally {
            clearTimeout(timeout)
            process.close()
        }
    }

    private probe = async (
        args: string[],
        format: 'json' | undefined,
        matches: (message: NativeMessage) => boolean,
    ): Promise<NativeMessage> => {
        const process = this.openClaude(args, format)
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
            clearTimeout(timeout)
            process.close()
        }
    }

    start = async (text: string): Promise<NativeTurn> => {
        const session = this.session

        if (
            !session
            || this.current
        )
            throw new Error('Claude Code cannot start another turn.')

        if (this.authentication === 'claude.ai') {
            await this.verifyAuthentication()

            if (
                this.current
                || this.session !== session
            )
                throw new Error('Claude Code cannot start another turn.')
        }

        const identity = this.hasHistory ? '--resume' : '--session-id'
        const process = this.openClaude([
            '-p',
            '--output-format', 'stream-json',
            '--input-format', 'stream-json',
            '--permission-prompts', 'none',
            '--verbose',
            ...this.mcpArguments,
            identity, session.resumeHandle,
        ])
        const turnId = randomUUID()
        this.current = process
        this.turnId = turnId
        this.interrupted = false

        try {
            await process.send({
                type: 'user',
                uuid: turnId,
                session_id: session.resumeHandle,
                parent_tool_use_id: null,
                message: {
                    role: 'user',
                    content: text,
                },
            })

            return {
                turnId,
                result: this.result(process, session),
            }
        } catch (error) {
            this.close()

            throw error
        }
    }

    interrupt = async (turnId: string): Promise<void> => {
        if (
            !this.session?.operations.includes('interrupt')
            || !this.current
            || this.turnId !== turnId
            || this.pendingInterrupt
        )
            throw new Error('Claude Code cannot interrupt this turn.')

        const requestId = randomUUID()
        const acknowledgement = Promise.withResolvers<void>()
        this.pendingInterrupt = {
            requestId,
            acknowledgement,
        }
        const timeout = setTimeout(
            () => acknowledgement.reject(
                new Error('Claude Code did not acknowledge interruption.'),
            ),
            PROBE_TIMEOUT_MS,
        )

        try {
            await Promise.all([
                this.current.send({
                    type: 'control_request',
                    request_id: requestId,
                    request: { subtype: 'interrupt' },
                }),
                acknowledgement.promise,
            ])
        } finally {
            this.pendingInterrupt = undefined
            clearTimeout(timeout)
        }
    }

    private handleInterrupt = (message: NativeMessage): void => {
        const response = nativeObject(message.response)
        const pending = this.pendingInterrupt

        if (
            !pending
            || response?.request_id !== pending.requestId
        )
            return

        const receipt = nativeObject(response.response)

        if (
            response.subtype !== 'success'
            || !Array.isArray(receipt?.still_queued)
        ) {
            pending.acknowledgement.reject(
                new Error('Claude Code did not confirm the interrupt receipt.'),
            )

            return
        }

        this.interrupted = true
        pending.acknowledgement.resolve()
    }

    private interruptQuotaLimitedTurn = async (turnId: string): Promise<void> => {
        try {
            await this.interrupt(turnId)
        } catch {
            // The result reader still needs to consume the provider's terminal receipt.
        }
    }

    private result = async (
        process: NativeJsonLines,
        session: NativeHarnessSession,
    ): Promise<NativeTurnResult> => {
        let confirmedModel = false
        let quota: NativeTurnResult['providerQuota']
        let result: NativeTurnResult = {
            outcome: 'outcome-unknown',
            text: '',
        }

        try {
            let message = await process.next()

            while (message) {
                if (message.type === 'control_response')
                    this.handleInterrupt(message)

                if (
                    message.type === 'rate_limit_event'
                    && message.session_id === session.resumeHandle
                ) {
                    const limit = nativeObject(message.rate_limit_info)

                    if (
                        limit?.status === 'rejected'
                        && !quota
                    ) {
                        quota = { resetsAt: nativeQuotaResetAt(limit.resetsAt) }

                        if (
                            this.turnId
                            && session.operations.includes('interrupt')
                        )
                            void this.interruptQuotaLimitedTurn(this.turnId)
                    }
                }

                if (
                    message.type === 'system'
                    && message.subtype === 'init'
                    && message.session_id === session.resumeHandle
                ) {
                    if (message.model !== session.modelId)
                        break

                    confirmedModel = true
                    this.hasHistory = true
                }

                if (
                    confirmedModel
                    && message.type === 'result'
                    && message.session_id === session.resumeHandle
                ) {
                    const completed = message.subtype === 'success' && message.is_error === false
                    const outcome = this.interrupted
                        ? 'interrupted'
                        : completed
                            ? 'completed'
                            : 'failed'
                    result = {
                        outcome,
                        text: typeof message.result === 'string' ? message.result.slice(0, 16000) : '',
                        ...(outcome !== 'completed' && (quota || message.api_error_status === 429) && { providerQuota: quota ?? {} }),
                    }
                    process.endInput()
                }

                message = await process.next()
            }

            return result
        } catch {
            return result
        } finally {
            this.current = undefined
            this.turnId = undefined
            this.pendingInterrupt?.acknowledgement.reject(
                new Error('Claude Code ended before confirming interruption.'),
            )
            process.close()
        }
    }

    isAvailable = (): boolean => !!this.session

    close = (): void => {
        this.current?.close()
        this.current = undefined
        this.turnId = undefined
        this.session = undefined
    }
}
