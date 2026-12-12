import { setTimeout as delay } from 'node:timers/promises'
import { CodexNativeAgents } from './codex-native-agents.ts'
import { warn } from '@lixpi/debug-tools'
import {
    isConversationApprovalPreview,
    paidCodexAccount,
} from '@lixpi/constants'
import {
    nativeIdentifier,
    nativeObject,
    nativeQuotaResetAt,
    type NativeHarness,
    type NativeApproval,
    type NativeClarification,
    type NativeHarnessSession,
    type NativeJsonLines,
    type NativeMessage,
    type NativePreparationStage,
    type NativeTurn,
    type NativeTurnResult,
} from '@lixpi/agent-runtime/native-harness'

const MAX_TEXT_SIZE = 16000
const REQUEST_TIMEOUT_MS = 15000
const MCP_REFRESH_TIMEOUT_MS = 5000
const MCP_REFRESH_POLL_MS = 100
const NEUTRAL_THREAD_NAME = 'Lixpi conversation'

// Codex writes an empty root thread to disk only once it has a title.
const threadTitle = (value: unknown): string => typeof value === 'string'
    && value.trim()
    ? value
    : NEUTRAL_THREAD_NAME

const textInput = (text: string) => [{
    type: 'text',
    text,
    text_elements: [],
}]

// Codex 0.172.0 removes its collaboration tools for the v2 model catalog
// when disable_native_tools is set. The multi_agent switch is meant for the
// earlier catalog and has not been verified at runtime.
export const codexNativeSubagentArguments = (enabled: boolean): string[] => [
    ...(!enabled ? ['--config', 'features.multi_agent=false'] : []),
    '--config',
    `features.multi_agent_v2.disable_native_tools=${!enabled}`,
]

type PendingRequest = {
    result: PromiseWithResolvers<NativeMessage>
    timeout: ReturnType<typeof setTimeout>
}

type ActiveTurn = {
    id?: string
    result: PromiseWithResolvers<NativeTurnResult>
    text: string
    onText?: (delta: string) => void
    approvals: Map<string | number, AbortController>
    fileChanges: Map<string, string>
    quotaRejected?: true
    quotaResetsAt?: number
}

const quotaErrors = new Set([
    'usageLimitExceeded',
    'rateLimitExceeded',
    'apiKeySpendLimitExceeded',
    'projectSpendLimitExceeded',
    'organizationSpendLimitExceeded',
    'sessionBudgetExceeded',
])

const isQuotaError = (error: unknown): boolean => {
    const details = nativeObject(error)?.codexErrorInfo

    return (typeof details === 'string' && quotaErrors.has(details))
        || nativeObject(nativeObject(details)?.responseTooManyFailedAttempts)?.httpStatusCode === 429
}

export class CodexAppServer implements NativeHarness {
    private nextRequestId = 0
    private readonly requests = new Map<number, PendingRequest>()
    private readonly earlyTurnMessages: NativeMessage[] = []
    private threadId?: string
    private readonly nativeAgents?: CodexNativeAgents
    private activeTurn?: ActiveTurn
    private closed = false

    constructor(
        private readonly transport: NativeJsonLines,
        private readonly auth: 'apiKey' | 'chatgpt',
        private readonly approve?: (request: NativeApproval) => Promise<boolean>,
        private readonly clarify?: (request: NativeClarification) => Promise<string | undefined>,
        private readonly subscriptionWorkspace = false,
        private readonly disconnectMcpClients?: () => void,
        private readonly workspace = '/workspace',
        private readonly nativeSubagents = false,
    ) {
        if (nativeSubagents)
            this.nativeAgents = new CodexNativeAgents(async (method, params) => await this.request(method, params))

        void this.read()
    }

    get agentObservations() {
        return this.nativeAgents?.log
    }

    prepare = async (
        resumeHandle?: string,
        reportStage?: (stage: NativePreparationStage) => void,
    ): Promise<NativeHarnessSession> => {
        await this.request(
            'initialize',
            {
                clientInfo: {
                    name: 'lixpi_agent_runner',
                    title: 'Lixpi Agent Runner',
                    version: '0.1.0',
                },
                ...((this.clarify || this.subscriptionWorkspace || this.disconnectMcpClients) && { capabilities: { experimentalApi: true } }),
            },
        )
        await this.transport.send({ method: 'initialized' })
        reportStage?.('authentication')
        await this.verifyAccount()
        reportStage?.('handshake')

        if (this.subscriptionWorkspace) {
            const environment = await this.request('environment/info', { environmentId: 'workspace' })

            if (
                environment.cwd !== `file://${this.workspace}`
                || !nativeObject(environment.shell)
            )
                throw new Error('The isolated Codex workspace is unavailable.')
        }

        const execution = this.subscriptionWorkspace ? { environments:[{
            environmentId:'workspace',
            cwd:this.workspace,
        }] } : {}

        const thread = resumeHandle
            ? await this.request(
                'thread/resume',
                {
                    threadId: resumeHandle,
                    excludeTurns: true,
                    ...execution,
                },
            )
            : await this.request(
                'thread/start',
                {
                    cwd: this.workspace,
                    ...execution,
                },
            )
        const threadId = nativeIdentifier(nativeObject(thread.thread)?.id)
        const modelId = nativeIdentifier(thread.model)
        const reasoningEffort = nativeIdentifier(thread.reasoningEffort)
        const provider = nativeObject(thread.thread)?.modelProvider ?? thread.modelProvider

        if (
            !threadId
            || !modelId
            || provider !== 'openai'
            || (resumeHandle && threadId !== resumeHandle)
        )
            throw new Error('Codex did not return a verified thread and model.')

        if (!resumeHandle)
            await this.request(
                'thread/name/set',
                {
                    threadId,
                    name: threadTitle(nativeObject(thread.thread)?.name),
                },
            )

        this.threadId = threadId
        this.nativeAgents?.bind(threadId, resumeHandle !== undefined)
        const catalog = await this.nativeAgentCatalog(modelId)

        return {
            modelId,
            ...(reasoningEffort && { reasoningEffort }),
            resumeHandle: threadId,
            operations: ['prompt', 'steer', 'interrupt', ...(this.approve ? ['approval'] : []), ...(this.clarify ? ['clarification'] : [])],
            nativeDelegation: {
                control: catalog === 'v2'
                    ? 'supported'
                    : catalog === 'disabled'
                        ? 'unsupported'
                        : 'unknown',
                observation: this.nativeAgents ? 'supported' : 'unsupported',
                ...(catalog === 'v2' && { effectiveMode: this.nativeSubagents ? 'native-allowed' as const : 'managed-only' as const }),
            },
        }
    }

    private async nativeAgentCatalog(modelId: string): Promise<string | undefined> {
        let cursor: string | undefined

        try {
            for (let page = 0; page < 4; page++) {
                const response = await this.request(
                    'model/list',
                    {
                        modelProvider: 'openai',
                        includeHidden: true,
                        limit: 100,
                        ...(cursor && { cursor }),
                    },
                    2500,
                )

                if (!Array.isArray(response.data))
                    return undefined

                const model = response.data.map(nativeObject).find(entry => entry?.id === modelId || entry?.model === modelId)

                if (model)
                    return nativeIdentifier(model.multiAgentVersion)

                const next = nativeIdentifier(response.nextCursor)

                if (
                    !next
                    || next === cursor
                )
                    return undefined

                cursor = next
            }
        } catch {
            // Older catalogs may omit model capability evidence.
        }

        return undefined
    }

    private verifyAccount = async (): Promise<void> => {
        const account = await this.request('account/read', { refreshToken: false })

        if (
            nativeObject(account.account)?.type !== this.auth
            || account.requiresOpenaiAuth !== true
            || (this.subscriptionWorkspace && !paidCodexAccount(nativeObject(account.account)?.planType))
        )
            throw new Error('Codex is unavailable with the selected authentication mode.')
    }

    private refreshScopedMcp = async (
        threadId: string,
        disconnectClients: () => void,
    ): Promise<void> => {
        const deadline = Date.now() + MCP_REFRESH_TIMEOUT_MS

        // Codex reloads a disconnected MCP client. It can keep the previous
        // catalog if its connection is still open, even after list_changed.
        await this.waitForMcpServer(
            threadId,
            deadline,
            false,
            disconnectClients,
        )
        await this.request(
            'config/mcpServer/reload',
            undefined,
            Math.max(1, deadline - Date.now()),
        )
        await this.waitForMcpServer(
            threadId,
            deadline,
            true,
        )
    }

    private waitForMcpServer = async (
        threadId: string,
        deadline: number,
        ready: boolean,
        disconnectClients?: () => void,
    ): Promise<void> => {
        while (Date.now() < deadline) {
            disconnectClients?.()
            const status = await this.request(
                'mcpServerStatus/list',
                {
                    threadId,
                    serverName: 'lixpi',
                    detail: 'toolsAndAuthOnly',
                },
                Math.max(1, deadline - Date.now()),
            )
            const server = Array.isArray(status.data)
                ? nativeObject(
                    status.data.find(entry => nativeObject(entry)?.name === 'lixpi'),
                )
                : undefined
            const state = server?.runtimeStatus

            if (ready) {
                const tools = nativeObject(server?.tools)

                if (
                    state === 'connected'
                    && server?.toolsError === null
                    && tools
                    && Object.keys(tools).length > 0
                )
                    return
            } else if (
                state === 'failed'
                || state === 'cancelled'
                || state === 'notStarted'
            )
                return

            await delay(
                Math.min(
                    MCP_REFRESH_POLL_MS,
                    Math.max(1, deadline - Date.now()),
                ),
            )
        }

        throw new Error('Codex could not refresh the scoped MCP catalog.')
    }

    start = async (
        text: string,
        onText?: (delta: string) => void,
    ): Promise<NativeTurn> => {
        if (
            !this.threadId
            || this.activeTurn
        )
            throw new Error('Codex cannot start another turn.')

        const active: ActiveTurn = {
            result: Promise.withResolvers<NativeTurnResult>(),
            text: '',
            onText,
            approvals: new Map(),
            fileChanges: new Map(),
        }
        this.activeTurn = active

        let stage = 'account-check'

        try {
            await this.verifyAccount()

            stage = 'mcp-refresh'

            if (this.disconnectMcpClients)
                await this.refreshScopedMcp(this.threadId, this.disconnectMcpClients)

            stage = 'turn-start'
            const response = await this.request(
                'turn/start',
                {
                    threadId: this.threadId,
                    input: textInput(text),
                    ...(this.subscriptionWorkspace && { sandboxPolicy:{
                        type:'externalSandbox',
                        networkAccess:'restricted',
                    } }),
                    ...(this.approve && { approvalPolicy: 'on-request' }),
                },
            )
            const turnId = nativeIdentifier(nativeObject(response.turn)?.id)

            if (!turnId)
                throw new Error('Codex did not confirm the native turn.')

            active.id = turnId
            this.nativeAgents?.begin(turnId)

            for (const message of this.earlyTurnMessages.splice(0)) {
                this.nativeAgents?.observe(message.method, message.params)
                this.handleTurnNotification(message, active)
            }

            return {
                turnId,
                result: active.result.promise,
            }
        } catch (error) {
            if (process.env.AGENT_TURN_TIMING_DEBUG === 'true')
                warn('Codex did not confirm the native turn start.', { stage })

            // A missing reply is an uncertain write. Close this adapter rather
            // than start another turn on a thread that may still be running.
            this.close()

            throw error
        }
    }

    steer = async (
        turnId: string,
        text: string,
    ): Promise<void> => {
        const threadId = this.activeThread(turnId)
        await this.request(
            'turn/steer',
            {
                threadId,
                expectedTurnId: turnId,
                input: textInput(text),
            },
        )
    }

    interrupt = async (turnId: string): Promise<void> => {
        const threadId = this.activeThread(turnId)
        this.abortApprovals()
        await this.request(
            'turn/interrupt',
            {
                threadId,
                turnId,
            },
        )
    }

    private activeThread = (turnId: string): string => {
        if (
            !this.threadId
            || this.activeTurn?.id !== turnId
        )
            throw new Error('The Codex turn is no longer active.')

        return this.threadId
    }

    private request = async (
        method: string,
        params: NativeMessage | undefined,
        timeoutMs = REQUEST_TIMEOUT_MS,
    ): Promise<NativeMessage> => {
        if (this.closed)
            throw new Error('The Codex App Server is unavailable.')

        const id = ++this.nextRequestId
        const result = Promise.withResolvers<NativeMessage>()
        const timeout = setTimeout(
            () => {
                this.requests.delete(id)
                result.reject(
                    new Error('The Codex App Server did not confirm the requested operation.'),
                )
            },
            timeoutMs,
        )
        this.requests.set(
            id,
            {
                result,
                timeout,
            },
        )

        try {
            const sending = this.transport.send({
                id,
                method,
                params,
            })
            const [response] = await Promise.all([result.promise, sending])

            return response
        } finally {
            clearTimeout(timeout)
            this.requests.delete(id)
        }
    }

    private read = async (): Promise<void> => {
        try {
            let message = await this.transport.next()

            while (message) {
                await this.handle(message)
                message = await this.transport.next()
            }
        } catch {
            // Transport failure leaves an active native turn unconfirmed.
        }

        this.close()
    }

    private handle = async (message: NativeMessage): Promise<void> => {
        if (message.method === 'account/updated') {
            const expected = this.auth === 'apiKey' ? 'apikey' : 'chatgpt'

            if (nativeObject(message.params)?.authMode !== expected)
                this.close()

            return
        }

        if (
            'id' in message
            && 'method' in message
        ) {
            switch (message.method) {
                case 'item/tool/requestUserInput':
                    void (async () => {
                        try {
                            await this.answerClarification(message)
                        } catch {
                            this.close()
                        }
                    })()

                    return
                case 'item/commandExecution/requestApproval':
                case 'item/fileChange/requestApproval':
                    void (async () => {
                        try {
                            await this.answerApproval(message)
                        } catch {
                            this.close()
                        }
                    })()

                    return
                default:
                    await this.transport.send({
                        id: message.id,
                        error: {
                            code: -32601,
                            message: 'Approval action unavailable',
                        },
                    })

                    return
            }
        }

        if (typeof message.id === 'number') {
            const request = this.requests.get(message.id)

            if (request) {
                const result = nativeObject(message.result)

                if (result)
                    request.result.resolve(result)
                else
                    request.result.reject(
                        new Error('The Codex App Server rejected the requested operation.'),
                    )
            }

            return
        }

        if (message.method === 'serverRequest/resolved') {
            const id = nativeObject(message.params)?.requestId

            if (
                typeof id === 'number'
                || typeof id === 'string'
            )
                this.activeTurn?.approvals.get(id)?.abort()

            return
        }

        if (
            this.activeTurn
            && message.method === 'account/rateLimits/updated'
        ) {
            const limits = nativeObject(nativeObject(message.params)?.rateLimits)
            const windows = [nativeObject(limits?.primary), nativeObject(limits?.secondary)]
            const resets = windows.flatMap(
                window =>
                    typeof window?.usedPercent === 'number'
                        && window.usedPercent >= 100
                        ? [nativeQuotaResetAt(window.resetsAt) ?? 0]
                        : [],
            )
            const spend = nativeObject(limits?.individualLimit)
            const spendReset = spend?.remainingPercent === 0 ? nativeQuotaResetAt(spend.resetsAt) : undefined
            this.activeTurn.quotaResetsAt = Math.max(
                this.activeTurn.quotaResetsAt ?? 0,
                spendReset ?? 0,
                ...resets,
            ) || undefined

            return
        }

        // Native child events wait for the confirmed root turn, so each one is
        // attributed to the root attempt that caused it.
        if (
            this.activeTurn
            && !this.activeTurn.id
        ) {
            if (this.earlyTurnMessages.length >= 128)
                throw new Error('Codex sent too many events before turn start was confirmed.')

            this.earlyTurnMessages.push(message)

            return
        }

        this.nativeAgents?.observe(message.method, message.params)

        if (this.activeTurn)
            this.handleTurnNotification(message, this.activeTurn)
    }

    private async answerClarification(message: NativeMessage): Promise<void> {
        const id = message.id
        const active = this.activeTurn
        const params = nativeObject(message.params)

        if (
            (typeof id !== 'string' && typeof id !== 'number')
            || this.closed
        )
            return

        if (
            !this.clarify
            || !active?.id
            || params?.threadId !== this.threadId
            || params?.turnId !== active.id
            || !Array.isArray(params.questions)
            || params.questions.length > 4
        ) {
            await this.transport.send({
                id,
                result: { answers: {} },
            })

            return
        }

        if (active.approvals.has(id))
            return

        if (active.approvals.size >= 8) {
            await this.transport.send({
                id,
                result: { answers: {} },
            })

            return
        }

        const stop = new AbortController()
        active.approvals.set(id, stop)
        const entries = await Promise.all(
            params.questions.map(async value => {
                const question = nativeObject(value)
                const key = nativeIdentifier(question?.id)
                const text = typeof question?.question === 'string' ? question.question.trim() : undefined

                if (
                    !key
                    || !text
                    || question?.isSecret === true
                )
                    return undefined

                const options = Array.isArray(question?.options) ? question.options.slice(0, 12).flatMap(option => {
                    const item = nativeObject(option)
                    const label = nativeIdentifier(item?.label)
                    const description = nativeIdentifier(item?.description)

                    return label ? [{
                        label,
                        description,
                    }] : []
                }) : []
                const prompt = [text, ...options.map(option => `${option.label}${option.description ? ` (${option.description})` : ''}`)].join('\n')
                const answer = await this.clarify!({
                    key: JSON.stringify([id, key]),
                    text: prompt.slice(0, 1000),
                    signal: stop.signal,
                }).catch(() => undefined)

                if (!answer)
                    return undefined

                const selected = options.find(option => option.label === answer.trim())

                return [key, { answers: [selected ? selected.label : `user_note: ${answer}`] }] as const
            }),
        )

        if (
            !this.closed
            && !stop.signal.aborted
            && this.activeTurn === active
        )
            await this.transport.send({
                id,
                result: { answers: Object.fromEntries(
                    entries.filter(entry => entry !== undefined),
                ) },
            })

        active.approvals.delete(id)
    }

    private answerApproval = async (message: NativeMessage): Promise<void> => {
        const id = message.id

        if (
            (typeof id !== 'number' && typeof id !== 'string')
            || this.closed
        )
            return

        const active = this.activeTurn
        const params = nativeObject(message.params)

        if (active?.approvals.has(id))
            return

        const kind = message.method === 'item/commandExecution/requestApproval' ? 'command-execution' : 'file-change'
        const expansion = ['additionalPermissions', 'grantRoot', 'environmentId', 'networkApprovalContext', 'proposedExecpolicyAmendment', 'proposedNetworkPolicyAmendments']
        const decisions = params?.availableDecisions
        const cwd = params?.cwd
        const commandScope = kind !== 'command-execution'
            || ((params?.kind === undefined || params.kind === 'command')
                && typeof cwd === 'string'
                && !cwd.includes('\n')
                && (cwd === this.workspace || cwd === '/scratch' || isConversationApprovalPreview('file-change', cwd)))
        const safe = this.approve
            && active?.id
            && params?.turnId === active.id
            && params.threadId === this.threadId
            && commandScope
            && !expansion.some(field => params[field] != null)
            && (decisions === undefined || (Array.isArray(decisions) && decisions.includes('accept') && decisions.includes('decline')))
            && active.approvals.size < 8
        const itemId = nativeIdentifier(params?.itemId)
        const preview = kind === 'command-execution' ? params?.command : itemId && active?.fileChanges.get(itemId)

        if (
            !safe
            || !active
            || !itemId
            || !isConversationApprovalPreview(kind, preview)
        ) {
            await this.transport.send({
                id,
                result: { decision: 'decline' },
            })

            return
        }

        const stop = new AbortController()
        active.approvals.set(id, stop)
        const allowed = await this.approve!({
            kind,
            preview,
            signal: stop.signal,
        }).catch(() => false)

        if (
            !this.closed
            && !stop.signal.aborted
            && this.activeTurn === active
        )
            await this.transport.send({
                id,
                result: { decision: allowed ? 'accept' : 'decline' },
            })
    }

    private abortApprovals = (active = this.activeTurn): void => {
        for (const controller of active?.approvals.values() ?? [])
            controller.abort()
    }

    private interruptQuotaTurn = async (turnId: string): Promise<void> => {
        try {
            await this.interrupt(turnId)
        } catch {
            // The provider's terminal notification still settles the rejected turn.
        }
    }

    private handleTurnNotification = (
        event: NativeMessage,
        active: ActiveTurn,
    ): void => {
        const params = nativeObject(event.params)

        if (
            !params
            || params.threadId !== this.threadId
        )
            return

        if (
            event.method === 'error'
            && params.turnId === active.id
            && isQuotaError(params.error)
        ) {
            const quotaInterrupt = !active.quotaRejected && params.willRetry !== false
            active.quotaRejected = true

            if (
                quotaInterrupt
                && active.id
            )
                void this.interruptQuotaTurn(active.id)

            return
        }

        if (
            event.method === 'item/agentMessage/delta'
            && params.turnId === active.id
            && typeof params.delta === 'string'
        ) {
            const delta = params.delta.slice(0, MAX_TEXT_SIZE - active.text.length)
            active.text += delta

            if (delta)
                active.onText?.(delta)

            return
        }

        if (
            event.method === 'item/completed'
            && params.turnId === active.id
            && !active.text
        ) {
            const item = nativeObject(params.item)

            if (
                item?.type === 'agentMessage'
                && typeof item.text === 'string'
            ) {
                active.text = item.text.slice(0, MAX_TEXT_SIZE)

                if (active.text)
                    active.onText?.(active.text)
            }

            return
        }

        if (
            event.method === 'item/started'
            && params.turnId === active.id
            && active.fileChanges.size < 32
        ) {
            const item = nativeObject(params.item)
            const id = nativeIdentifier(item?.id)

            if (
                item?.type === 'fileChange'
                && id
                && Array.isArray(item.changes)
                && item.changes.length <= 8
            ) {
                const validated = item.changes.map(change => {
                    const data = nativeObject(change)
                    const kind = nativeObject(data?.kind)

                    return (
                        kind?.type === 'add'
                        || kind?.type === 'delete'
                        || (kind?.type === 'update' && kind.move_path === null)
                    )
                        ? data?.path
                        : undefined
                })

                if (validated.every(path => typeof path === 'string')) {
                    const preview = validated.join('\n')

                    if (isConversationApprovalPreview('file-change', preview))
                        active.fileChanges.set(id, preview)
                }
            }

            return
        }

        if (event.method !== 'turn/completed')
            return

        const turn = nativeObject(params.turn)

        if (
            !turn
            || turn.id !== active.id
            || this.activeTurn !== active
        )
            return

        const status = turn.status

        if (
            status !== 'completed'
            && status !== 'failed'
            && status !== 'interrupted'
        )
            throw new Error('Codex sent an unrecognized final turn status.')

        this.abortApprovals()
        this.activeTurn = undefined
        active.result.resolve({
            outcome: status,
            text: active.text,
            ...(status !== 'completed' && (active.quotaRejected || isQuotaError(turn.error)) && {
                providerQuota: active.quotaResetsAt === undefined ? {} : { resetsAt: active.quotaResetsAt },
            }),
        })
    }

    isAvailable = (): boolean => !this.closed && !!this.threadId

    closeGracefully = async (): Promise<boolean> => (await this.transport.closeGracefully?.()) === true

    close = (): void => {
        this.nativeAgents?.close()

        if (this.closed)
            return

        this.closed = true
        const failure = new Error('The Codex App Server connection closed before confirming native state.')

        for (const request of this.requests.values()) {
            clearTimeout(request.timeout)
            request.result.reject(failure)
        }

        this.requests.clear()
        const active = this.activeTurn
        this.abortApprovals()
        this.activeTurn = undefined

        if (active?.id)
            active.result.resolve({
                outcome: 'outcome-unknown',
                text: '',
            })

        this.transport.close()
    }
}
