import { createHash } from 'node:crypto'
import { lstat } from 'node:fs/promises'
import { request as httpRequest } from 'node:http'
import { join } from 'node:path'
import {
    type AgentRunnerTerminalControlReply,
    type AgentRunnerTerminalControlRequest,
} from '@lixpi/constants'
import {
    type SandboxEngine,
    type SandboxEngineContainer,
} from '../sandbox/sandbox-engine.ts'
import {
    type SandboxRunnerConfig,
} from '../sandbox/sandbox-types.ts'
import {
    authorizeSettingsProfile,
    CLAUDE_SCOPE,
    CLAUDE_TERMINAL_SOCKET_DIRECTORY,
} from './claude-settings-profile.ts'

const launchWindowMs = 300_000
const terminalLifetimeMs = 1_800_000
const requestIdPattern = /^[a-zA-Z0-9][a-zA-Z0-9._:@-]{0,127}$/
const controllerLabel = 'lixpi.direct-terminal.runner'
const terminalLabel = 'lixpi.direct-terminal.id'

export type TerminalLease = {
    terminalId: string
    requestId: string
    customerId: string
    profileScope: string
    launchExpiresAt: number
    mode?: 'login' | 'session'
    lifetimeEndsAt: number
    phase: 'reserved' | 'active' | 'stopping' | 'stopped'
}

export type TerminalState = {
    loadTerminals: () => Promise<TerminalLease[]>
    saveTerminals: (leases: TerminalLease[]) => Promise<void>
}

const nameOf = (id: string): string => `lixpi-terminal-${id}`

const terminalReady = async (id: string): Promise<boolean> => {
    const path = join(CLAUDE_TERMINAL_SOCKET_DIRECTORY, `session-${id}.sock`)
    const metadata = await lstat(path).catch(() => undefined)

    if (
        !metadata?.isSocket()
        || metadata.uid !== 0
        || (metadata.mode & 0o777) !== 0o600
    )
        return false

    return new Promise(resolve => {
        const request = httpRequest(
            {
                socketPath: path,
                path: `/api/browser-claude/t/${id}/token`,
                agent: false,
                signal: AbortSignal.timeout(500),
            },
            response => {
                response.resume()
                resolve(response.statusCode === 200)
            },
        )
        request.on('error', () => resolve(false))
        request.end()
    })
}

export class RunnerDirectTerminals {
    private leases = new Map<string, TerminalLease>()

    constructor(
        private readonly config: SandboxRunnerConfig,
        private readonly engine: SandboxEngine,
        private readonly store: TerminalState,
        private readonly now = Date.now,
        private readonly ready = terminalReady,
    ) {}

    initialize = async (): Promise<void> => {
        const stored = await this.store.loadTerminals()
        this.leases = new Map(
            stored.map(lease => [lease.terminalId, lease]),
        )
        await this.maintain()
    }

    count = (): number => [...this.leases.values()].filter(lease => lease.phase !== 'stopped').length

    signingIn = (): boolean => [...this.leases.values()].some(lease => lease.mode === 'login' && lease.phase !== 'stopped')

    private save = async (lease: TerminalLease): Promise<void> => {
        const next = new Map(this.leases)
        next.set(lease.terminalId, lease)
        await this.store.saveTerminals([...next.values()])
        this.leases = next
    }

    private container = async (lease: TerminalLease): Promise<SandboxEngineContainer | null> => {
        const container = await this.engine.inspect(
            nameOf(lease.terminalId),
        )

        if (
            container
            && (container.labels[controllerLabel] !== this.config.runnerId || container.labels[terminalLabel] !== lease.terminalId)
        )
            throw new Error('Unexpected direct terminal owner')

        return container
    }

    private stop = async (lease: TerminalLease): Promise<void> => {
        if (lease.phase === 'stopped')
            return

        if (lease.phase !== 'stopping')
            await this.save({
                ...lease,
                phase: 'stopping',
            })

        const container = await this.container(lease)

        if (container) {
            // Let the workload unlink its private session socket before removal.
            if (container.state === 'running')
                await this.engine.stopDirectTerminal?.(container.id, this.config.stopTimeoutSeconds)

            await this.engine.remove(container.id)
        }

        await this.save({
            ...lease,
            phase: 'stopped',
        })
    }

    maintain = async (): Promise<void> => {
        const now = this.now()

        for (const lease of this.leases.values()) {
            if (lease.phase === 'stopped')
                continue

            try {
                if (
                    lease.phase === 'stopping'
                    || lease.lifetimeEndsAt <= now
                    || !this.config.claudeSettings
                    || !this.config.allowedCustomerIds.includes(lease.customerId)
                    || lease.profileScope !== this.config.claudeSettings.accountScope
                ) {
                    await this.stop(lease)

                    continue
                }

                const container = await this.container(lease)

                if (lease.phase === 'reserved') {
                    if (
                        container?.state === 'running'
                        && lease.launchExpiresAt > now
                    )
                        await this.save({
                            ...lease,
                            phase: 'active',
                        })
                    else if (lease.launchExpiresAt <= now)
                        await this.stop(lease)
                } else if (
                    !container
                    || container.state === 'exited'
                    || container.state === 'dead'
                )
                    await this.stop(lease)
            } catch {
                // Keep capacity reserved until the engine can verify the owned workload.
            }
        }

        const retained = [...this.leases.values()].filter(lease => lease.phase !== 'stopped' || lease.launchExpiresAt > now)

        if (retained.length !== this.leases.size) {
            await this.store.saveTerminals(retained)
            this.leases = new Map(
                retained.map(lease => [lease.terminalId, lease]),
            )
        }
    }

    shutdown = async (): Promise<void> => {
        let failed = false

        for (const lease of this.leases.values()) {
            try {
                await this.stop(lease)
            } catch {
                failed = true
            }
        }

        if (failed)
            throw new Error('Could not confirm direct terminal shutdown')
    }

    control = async (
        request: AgentRunnerTerminalControlRequest,
        accepts: boolean,
        hasCapacity: boolean,
        participantUsingProfile: boolean,
    ): Promise<AgentRunnerTerminalControlReply> => {
        if (
            !request
            || typeof request.requestId !== 'string'
            || !requestIdPattern.test(request.requestId)
            || typeof request.profileScope !== 'string'
            || !CLAUDE_SCOPE.test(request.profileScope)
            || typeof request.customerId !== 'string'
            || !requestIdPattern.test(request.customerId)
        )
            return {
                ok: false,
                code: 'invalid',
            }

        let startingLease: TerminalLease | undefined

        try {
            const settings = authorizeSettingsProfile(
                this.config,
                request.customerId,
                request.profileScope,
            )
            const terminalId = createHash('sha256').update(
                JSON.stringify([
                    this.config.runnerId, request.requestId, request.customerId, request.profileScope,
                ]),
            ).digest('hex')
            const scope = {
                terminalId,
                requestId: request.requestId,
                customerId: request.customerId,
                profileScope: request.profileScope,
            }
            const previous = this.leases.get(terminalId)
            const reply = (state: 'starting' | 'ready' | 'stopped'): AgentRunnerTerminalControlReply => ({
                ok: true,
                ...scope,
                state,
            })

            if (request.kind === 'terminal-status') {
                if (
                    !previous
                    || previous.phase === 'stopped'
                )
                    return reply('stopped')

                return reply(previous.phase === 'active'
                    && await this.ready(terminalId)
                    ? 'ready'
                    : 'starting')
            }

            const now = this.now()

            if (
                !Number.isSafeInteger(request.launchExpiresAt)
                || request.launchExpiresAt > now + launchWindowMs
                || (previous && previous.launchExpiresAt !== request.launchExpiresAt)
            )
                return {
                    ok: false,
                    code: 'invalid',
                }

            if (request.kind === 'terminal-cancel') {
                if (previous)
                    await this.stop(previous)
                else if (request.launchExpiresAt > now)
                    await this.save({
                        ...scope,
                        launchExpiresAt: request.launchExpiresAt,
                        lifetimeEndsAt: now,
                        phase: 'stopped',
                    })

                return reply('stopped')
            }

            if (
                request.kind !== 'terminal-start'
                || (request.mode !== 'login' && request.mode !== 'session')
                || (previous?.mode !== undefined && previous.mode !== request.mode)
            )
                return {
                    ok: false,
                    code: 'invalid',
                }

            if (
                previous?.phase === 'stopped'
                || previous?.phase === 'stopping'
            )
                return reply(previous.phase === 'stopped' ? 'stopped' : 'starting')

            if (previous?.phase === 'active')
                return reply((await this.ready(terminalId)) ? 'ready' : 'starting')

            if (
                !accepts
                || request.launchExpiresAt <= now
                || !this.engine.claudeProfile
                || !this.engine.createDirectTerminal
            )
                return {
                    ok: false,
                    code: 'unavailable',
                }

            const profileBusy = [...this.leases.values()].some(
                lease => lease.terminalId !== terminalId && lease.phase !== 'stopped' && (lease.mode === 'login' || request.mode === 'login'),
            )

            if (
                (!previous && !hasCapacity)
                || profileBusy
                || (request.mode === 'login' && participantUsingProfile)
            )
                return {
                    ok: false,
                    code: 'busy',
                }

            const lease: TerminalLease = previous ?? {
                ...scope,
                launchExpiresAt: request.launchExpiresAt,
                lifetimeEndsAt: now + terminalLifetimeMs,
                mode: request.mode,
                phase: 'reserved',
            }

            if (!previous)
                await this.save(lease)

            startingLease = lease
            let container = await this.container(lease)

            if (!container) {
                const profile = await this.engine.claudeProfile(settings, 'allocate')

                if (this.now() >= request.launchExpiresAt) {
                    await this.stop(lease)

                    return reply('stopped')
                }

                await this.engine.createDirectTerminal({
                    name: nameOf(terminalId),
                    id: terminalId,
                    mode: request.mode,
                    config: this.config,
                    settings,
                    profile,
                    labels: {
                        [controllerLabel]: this.config.runnerId,
                        [terminalLabel]: terminalId,
                    },
                })
                container = await this.container(lease)
            }

            if (
                !container
                || this.now() >= request.launchExpiresAt
            ) {
                await this.stop(lease)

                return reply('stopped')
            }

            if (container.state === 'created')
                await this.engine.start(container.id)
            else if (container.state !== 'running') {
                await this.stop(lease)

                return reply('stopped')
            }

            await this.save({
                ...lease,
                phase: 'active',
            })

            return reply((await this.ready(terminalId)) ? 'ready' : 'starting')
        } catch {
            if (startingLease) {
                try {
                    await this.stop(startingLease)
                } catch {
                    // Maintenance retries removal until the engine confirms this terminal has stopped.
                }
            }

            return {
                ok: false,
                code: 'unavailable',
            }
        }
    }
}
