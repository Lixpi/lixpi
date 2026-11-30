import {
    request as httpRequest,
    type IncomingHttpHeaders,
    type IncomingMessage,
} from 'node:http'
import { join } from 'node:path'
import {
    type Duplex,
} from 'node:stream'
import { setTimeout as delay } from 'node:timers/promises'
import {
    type ClaudeAccountStatus,
    type ClaudeAccountStatusReply,
    type ClaudeAccountStatusRequest,
    type AgentRunnerTerminalControlReply,
    type AgentRunnerTerminalControlRequest,
} from '@lixpi/constants'
import {
    type AgentRunnerDirectory,
} from '../services/agent-runner-directory.ts'

export const BROWSER_CLAUDE_MOUNT = '/api/browser-claude'
export const browserClaudeId = (value: unknown): value is string => typeof value === 'string' && value.length === 64 && /^[a-f0-9]{64}$/u.test(value)
export const browserClaudeTerminalPath = (id: string): string => `${BROWSER_CLAUDE_MOUNT}/t/${id}/`

export type BrowserClaudeMode = 'login' | 'session'

type TerminalTarget = {
    requestId: string
    customerId: string
    profileScope: string
}
export type BrowserClaudeLaunch = TerminalTarget & { mode: BrowserClaudeMode }

export type BrowserClaudePlacement =
    | {
        kind: 'created'
        id: string
    }
    | { kind: 'busy' }
    | { kind: 'unavailable' }
    | { kind: 'uncertain' }

type TerminalResponse = {
    status: number
    headers: IncomingHttpHeaders
    body: Buffer
}

type TerminalUpgrade = {
    headers: IncomingHttpHeaders
    socket: Duplex
    head: Buffer
}

type RecordPendingStop = (retry: () => Promise<boolean>) => void

export type BrowserClaudeTerminalPort = {
    account: (target: TerminalTarget) => Promise<ClaudeAccountStatus | undefined>
    launch: (
        input: BrowserClaudeLaunch,
        recordPendingStop?: RecordPendingStop,
    ) => Promise<BrowserClaudePlacement>
    read: (
        id: string,
        path: '' | 'token' | 'authorize',
    ) => Promise<TerminalResponse>
    upgrade: (
        id: string,
        key: string,
        protocol: 'tty' | undefined,
    ) => Promise<TerminalUpgrade>
    close: (
        id: string,
        recordPendingStop?: RecordPendingStop,
    ) => Promise<boolean>
}

type BrowserClaudeRunnerRequester = {
    request: (
        subject: string,
        input: AgentRunnerTerminalControlRequest | ClaudeAccountStatusRequest,
        timeout: number,
        signal?: AbortSignal,
    ) => Promise<unknown>
}

type RunnerBrowserClaudeTerminalConfig = {
    runnerId?: string
    directory: Pick<AgentRunnerDirectory, 'enrollment'>
    requester: BrowserClaudeRunnerRequester
    socketDirectory?: string
}

type RunnerTerminal = TerminalTarget & {
    launchExpiresAt: number
}

const LAUNCH_WINDOW_MS = 15_000
const CONTROL_TIMEOUT_MS = 3_000
const STATUS_INTERVAL_MS = 250
const TERMINAL_TIMEOUT_MS = 5_000
const MAX_CONTROL_BODY = 4096
export const MAX_TERMINAL_BODY = 4 * 1024 * 1024

const responseBody = async (
    response: IncomingMessage,
    limit: number,
): Promise<TerminalResponse> => {
    const chunks: Buffer[] = []
    let size = 0

    for await (const chunk of response) {
        const bytes = Buffer.from(chunk)
        size += bytes.length

        if (size > limit)
            throw new Error('Private terminal response exceeded its limit')

        chunks.push(bytes)
    }

    return {
        status: response.statusCode ?? 0,
        headers: response.headers,
        body: Buffer.concat(chunks, size),
    }
}

const verifiedReply = (
    input: unknown,
    target: TerminalTarget,
): AgentRunnerTerminalControlReply | null => {
    if (
        !input
        || typeof input !== 'object'
    )
        return null

    const reply = input as Partial<AgentRunnerTerminalControlReply>

    if (reply.ok === false)
        return reply.code === 'busy'
            || reply.code === 'unavailable'
            || reply.code === 'invalid'
            ? {
                ok: false,
                code: reply.code,
            }
            : null

    if (
        reply.ok !== true
        || reply.requestId !== target.requestId
        || reply.customerId !== target.customerId
        || reply.profileScope !== target.profileScope
        || !browserClaudeId(reply.terminalId)
        || (reply.state !== 'starting' && reply.state !== 'ready' && reply.state !== 'stopped')
    )
        return null

    return {
        ok: true,
        requestId: reply.requestId,
        customerId: reply.customerId,
        profileScope: reply.profileScope,
        terminalId: reply.terminalId,
        state: reply.state,
    }
}

export class RunnerBrowserClaudeTerminal implements BrowserClaudeTerminalPort {
    private readonly terminals = new Map<string, RunnerTerminal>()

    constructor(private readonly config: RunnerBrowserClaudeTerminalConfig) {}

    async account(target: TerminalTarget): Promise<ClaudeAccountStatus | undefined> {
        const runnerId = this.authorizedRunner(target.customerId)

        if (
            !runnerId
            || !browserClaudeId(target.requestId)
            || !browserClaudeId(target.profileScope)
            || !browserClaudeId(target.customerId)
        )
            return undefined

        try {
            const result = (await this.config.requester.request(
                `conversation.runner.${Buffer.from(runnerId).toString('hex')}.control`,
                {
                    kind: 'claude-account',
                    ...target,
                },
                20_000,
            )) as Partial<ClaudeAccountStatusReply> | undefined

            if (
                result?.ok === true
                && result.requestId === target.requestId
                && result.customerId === target.customerId
                && result.profileScope === target.profileScope
                && (result.state === 'signed-in' || result.state === 'signed-out')
            )
                return result.state
        } catch {
            // A missing runner cannot establish the account's sign-in state.
        }

        return undefined
    }

    async launch(
        input: BrowserClaudeLaunch,
        recordPendingStop?: RecordPendingStop,
    ): Promise<BrowserClaudePlacement> {
        if (
            !this.authorizedRunner(input.customerId)
            || !browserClaudeId(input.requestId)
            || !browserClaudeId(input.customerId)
            || !browserClaudeId(input.profileScope)
            || (input.mode !== 'login' && input.mode !== 'session')
        )
            return { kind: 'unavailable' }

        const target: TerminalTarget = {
            requestId: input.requestId,
            customerId: input.customerId,
            profileScope: input.profileScope,
        }
        const launchExpiresAt = Date.now() + LAUNCH_WINDOW_MS
        const signal = AbortSignal.timeout(LAUNCH_WINDOW_MS)
        let terminalId: string | undefined
        let reply = await this.control(
            {
                kind: 'terminal-start',
                ...target,
                mode: input.mode,
                launchExpiresAt,
            },
            signal,
        )

        if (reply?.ok === false)
            return { kind: reply.code === 'busy' ? 'busy' : 'unavailable' }

        while (!signal.aborted) {
            if (
                reply === null
                || reply?.ok === false
            )
                break

            if (reply?.ok === true) {
                if (
                    terminalId
                    && terminalId !== reply.terminalId
                )
                    break

                terminalId = reply.terminalId

                if (reply.state === 'stopped')
                    return { kind: 'unavailable' }

                if (reply.state === 'ready') {
                    if (this.terminals.has(terminalId))
                        break

                    this.terminals.set(
                        terminalId,
                        {
                            ...target,
                            launchExpiresAt,
                        },
                    )

                    return {
                        kind: 'created',
                        id: terminalId,
                    }
                }
            }

            try {
                await delay(
                    STATUS_INTERVAL_MS,
                    undefined,
                    { signal },
                )
            } catch {
                break
            }

            reply = await this.control(
                {
                    kind: 'terminal-status',
                    ...target,
                },
                signal,
            )
        }

        const retry = () =>
            this.cancel(
                {
                    ...target,
                    launchExpiresAt,
                },
                terminalId,
            )
        const stopped = await retry()

        if (!stopped)
            recordPendingStop?.(retry)

        return { kind: stopped ? 'unavailable' : 'uncertain' }
    }

    async read(
        id: string,
        path: '' | 'token' | 'authorize',
    ): Promise<TerminalResponse> {
        const socketPath = this.socketPath(id)

        if (
            path !== ''
            && path !== 'token'
            && path !== 'authorize'
        )
            throw new Error('Invalid terminal path')

        return await new Promise((resolve, reject) => {
            const request = httpRequest(
                {
                    socketPath,
                    method: 'GET',
                    path: browserClaudeTerminalPath(id) + path,
                    agent: false,
                    signal: AbortSignal.timeout(TERMINAL_TIMEOUT_MS),
                },
                response => {
                    void (async () => {
                        try {
                            resolve(await responseBody(response, path === 'authorize' ? MAX_CONTROL_BODY : MAX_TERMINAL_BODY))
                        } catch (error) {
                            reject(error)
                        }
                    })()
                },
            )
            request.once('error', reject)
            request.end()
        })
    }

    async upgrade(
        id: string,
        key: string,
        protocol: 'tty' | undefined,
    ): Promise<TerminalUpgrade> {
        const socketPath = this.socketPath(id)

        return await new Promise((resolve, reject) => {
            const request = httpRequest({
                socketPath,
                method: 'GET',
                path: `${browserClaudeTerminalPath(id)}ws`,
                agent: false,
                headers: {
                    Connection: 'Upgrade',
                    Upgrade: 'websocket',
                    'Sec-WebSocket-Key': key,
                    'Sec-WebSocket-Version': '13',
                    ...(protocol ? { 'Sec-WebSocket-Protocol': protocol } : {}),
                },
            })
            // Successful negotiation transfers ownership to the relay.
            const timer = setTimeout(
                () => request.destroy(
                    new Error('Private terminal negotiation timed out'),
                ),
                TERMINAL_TIMEOUT_MS,
            )
            request.once('upgrade', (
                response,
                socket,
                head,
            ) => {
                clearTimeout(timer)
                socket.on('error', () => socket.destroy())
                resolve({
                    headers: response.headers,
                    socket,
                    head,
                })
            })
            request.once('response', response => {
                clearTimeout(timer)
                response.destroy()
                reject(
                    new Error('Private terminal upgrade was rejected'),
                )
            })
            request.once('error', () => {
                clearTimeout(timer)
                reject(
                    new Error('Private terminal upgrade failed'),
                )
            })
            request.end()
        })
    }

    async close(
        id: string,
        recordPendingStop?: RecordPendingStop,
    ): Promise<boolean> {
        const target = this.terminals.get(id)

        if (!target)
            return false

        this.terminals.delete(id)

        const retry = () => this.cancel(target, id)
        const stopped = await retry()

        if (!stopped)
            recordPendingStop?.(retry)

        return stopped
    }

    private authorizedRunner(customerId: string): string | undefined {
        const runnerId = this.config.runnerId
        const enrollment = runnerId ? this.config.directory.enrollment(runnerId) : undefined

        return enrollment?.runnerId === runnerId
            && enrollment?.location === 'customer'
            && enrollment.customerId === customerId
            && enrollment.capabilities?.includes('direct-terminal')
            ? runnerId
            : undefined
    }

    private socketPath(id: string): string {
        const target = browserClaudeId(id) ? this.terminals.get(id) : undefined

        if (
            !target
            || !this.authorizedRunner(target.customerId)
        )
            throw new Error('Terminal is unavailable')

        return join(this.config.socketDirectory ?? '/run/lixpi-claude', `session-${id}.sock`)
    }

    private async cancel(
        target: RunnerTerminal,
        terminalId?: string,
    ): Promise<boolean> {
        const reply = await this.control({
            kind: 'terminal-cancel',
            ...target,
        })

        return reply?.ok === true && reply.state === 'stopped' && (!terminalId || reply.terminalId === terminalId)
    }

    // A lost reply may hide an accepted start. A malformed reply must never authorize a session.
    private async control(
        input: AgentRunnerTerminalControlRequest,
        signal?: AbortSignal,
    ): Promise<AgentRunnerTerminalControlReply | null | undefined> {
        const runnerId = this.authorizedRunner(input.customerId)

        if (!runnerId)
            return null

        const subject = `conversation.runner.${Buffer.from(runnerId).toString('hex')}.control`

        try {
            const reply = await this.config.requester.request(
                subject,
                input,
                CONTROL_TIMEOUT_MS,
                signal,
            )

            return reply === null
                || reply === undefined
                ? undefined
                : verifiedReply(reply, input)
        } catch {
            return undefined
        }
    }
}
