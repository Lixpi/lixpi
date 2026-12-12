import {
    type ConversationParticipantDelivery,
    type ConversationParticipantExecutionRequest,
} from '@lixpi/constants'
import { warn } from '@lixpi/debug-tools'
import {
    type default as NatsService,
} from '@lixpi/nats-service'
import {
    type AgentRunner,
    type NativeRunnerCandidate,
} from '../agent-runner.ts'
import { runnerSubjectToken } from '../runner-protocol.ts'
import {
    type FileRunnerState,
} from '../runner-state.ts'
import {
    CLAUDE_ACCOUNT_PATH,
    CLAUDE_HOME_PATH,
} from './claude-settings-profile.ts'
import {
    acceptsClaudeSignedOutExit,
    claudeApiKeyToolArguments,
    ClaudeCodeCli,
    claudeRestrictedToolArguments,
    ClaudeSubscriptionSignInRequired,
} from 'lixpi-claude-code/adapter'
import {
    codexAccountArguments,
    startCodexAccountProcess,
} from './codex-account-process.ts'
import {
    codexNativeSubagentArguments,
    CodexAppServer,
} from 'lixpi-codex/adapter'
import { CustomAgentAdapter } from './custom-agent-adapter.ts'
import {
    type NativeHarness,
    type NativeApproval,
    type NativeClarification,
} from '@lixpi/agent-runtime/native-harness'
import { NativeJsonLinesProcess } from './native-json-lines.ts'
import { NativeParticipantExecution } from './native-participant-execution.ts'
import { startSynadiaParticipantChannel } from './synadia-participant-channel.ts'
import {
    claudeMcpArguments,
    codexMcpArguments,
    type SandboxMcpRelay,
    type SandboxMcpRelays,
} from './sandbox-mcp-relay.ts'
import { SANDBOX_PROVIDER_KEY_PATH } from './sandbox-credential-files.ts'
import {
    SHARED_RELAY_DIRECTORY,
    type SharedNativeEnvironments,
} from './shared-native-environments.ts'

type ParticipantNats = Pick<NatsService, 'reply' | 'request' | 'onReconnect'> & Partial<Pick<NatsService, 'getConnection'>>

type Attached = {
    candidate: NativeRunnerCandidate
    harness?: NativeHarness
    relay?: SandboxMcpRelay
    mcpEnabled?: boolean
    execution?: NativeParticipantExecution
    unsubscribe?: () => void
    synadia?: Awaited<ReturnType<typeof startSynadiaParticipantChannel>>
}

const preparationFailures = {
    relay: 'relay-unavailable',
    device: 'harness-unavailable',
    authentication: 'authentication-unverified',
    handshake: 'native-state-unverified',
    subscribe: 'endpoint-unavailable',
    discovery: 'discovery-unavailable',
    bind: 'binding-rejected',
} as const

type PreparationStage = keyof typeof preparationFailures
type PreparationFailure = typeof preparationFailures[PreparationStage] | 'sign-in-required'

const nativeSubject = (
    runnerId: string,
    instanceId: string,
    operation: 'deliver' | 'execution',
): string => `conversation.participant.${runnerSubjectToken(runnerId)}.${runnerSubjectToken(instanceId)}.${operation}`

export class NativeRunnerParticipants {
    private readonly attached = new Map<string, Attached>()
    private readonly restartReservations = new Set<string>()
    private readonly retryAfter = new Map<string, number>()
    private readonly preparationWarnings = new Map<string, string>()
    private pollWarning = false
    private readonly removeReconnectListener: () => void
    private closed = false

    constructor(
        private readonly socketPath: string,
        private readonly runner: AgentRunner,
        private readonly connection: ParticipantNats,
        private readonly state: FileRunnerState,
        private readonly mcpRelays: SandboxMcpRelays,
        private readonly shared?: SharedNativeEnvironments,
        private readonly sharedMcpRelays?: SandboxMcpRelays,
    ) {
        this.removeReconnectListener = connection.onReconnect(this.resubscribe)
        runner.setNativeRestartGuard(this.reserveRestart)
    }

    private reserveRestart: Parameters<AgentRunner['setNativeRestartGuard']>[0] = (
        target,
        containerId,
        epoch,
        interrupt,
    ) => {
        const attached = this.attached.get(target.instanceId)
        const execution = attached?.execution
        const harness = attached?.harness

        if (interrupt) {
            if (
                attached
                && (attached.candidate.containerId !== containerId || attached.candidate.restartEpoch !== epoch)
            )
                return undefined

            this.restartReservations.add(target.instanceId)
            execution?.fenceForRestart()

            return {
                stop: async () => {
                    if (this.attached.get(target.instanceId) === attached)
                        this.detach(target.instanceId)

                    this.restartReservations.delete(target.instanceId)

                    return true
                },
            }
        }

        if (
            !attached
            || attached.candidate.containerId !== containerId
            || attached.candidate.restartEpoch !== epoch
            || !execution
            || !harness?.closeGracefully
            || !execution.pauseForRestart()
        )
            return undefined

        this.restartReservations.add(target.instanceId)
        let stopped = false

        return {
            stop: async () => {
                if (stopped)
                    return true

                if (this.attached.get(target.instanceId) !== attached)
                    return false

                attached.unsubscribe?.()
                attached.relay?.disconnectClients()

                if (!(await harness.closeGracefully?.()))
                    return false

                stopped = true
                this.detach(target.instanceId)
                this.restartReservations.delete(target.instanceId)

                return true
            },
        }
    }

    maintain = async (): Promise<void> => {
        if (this.closed)
            return

        let candidates: NativeRunnerCandidate[]

        try {
            candidates = await this.runner.nativeCandidates()
        } catch {
            if (
                !this.closed
                && !this.pollWarning
            ) {
                this.pollWarning = true
                warn(
                    'Native participant readiness failed',
                    {
                        harness: 'all',
                        stage: 'poll',
                        reason: 'candidates-unavailable',
                    },
                )
            }

            return
        }

        if (this.closed)
            return

        this.pollWarning = false
        const existing = new Set(
            candidates.map(candidate => candidate.target.instanceId),
        )

        for (const instanceId of this.attached.keys()) {
            if (!existing.has(instanceId))
                this.detach(instanceId)
        }

        for (const instanceId of this.retryAfter.keys()) {
            if (!existing.has(instanceId))
                this.retryAfter.delete(instanceId)
        }

        for (const instanceId of this.preparationWarnings.keys()) {
            if (!existing.has(instanceId))
                this.preparationWarnings.delete(instanceId)
        }

        for (const candidate of candidates) {
            const instanceId = candidate.target.instanceId

            const attached = this.attached.get(instanceId)

            if (
                candidate.restartPendingStop
                || this.restartReservations.has(instanceId)
            )
                continue

            if (
                attached?.execution
                && candidate.harness === 'custom'
                && !attached.harness?.isAvailable()
            ) {
                this.detach(instanceId)
                await this.runner.control({
                    kind: 'stop',
                    target: candidate.target,
                })

                continue
            }

            if (attached?.execution?.isClosed())
                this.detach(instanceId)

            if (
                !this.attached.has(instanceId)
                && (this.retryAfter.get(instanceId) ?? 0) <= Date.now()
            )
                void this.attach(candidate)
        }
    }

    private device = (
        candidate: NativeRunnerCandidate,
        approve: (request: NativeApproval) => Promise<boolean>,
        clarify: (request: NativeClarification) => Promise<string | undefined>,
        disconnectMcpClients?: () => void,
    ): NativeHarness => {
        if (candidate.authMode === 'lixpi-metered')
            throw new Error('Lixpi metering is unavailable for external native sessions.')

        const containerId = candidate.containerId
        const shared = candidate.sharedNative
        const relayDirectory = shared ? `${SHARED_RELAY_DIRECTORY}/mcp/${candidate.target.instanceId}` : undefined
        const nativeSubagents = candidate.nativeSubagents === true

        if (candidate.harness === 'custom') {
            if (!candidate.customAdapter)
                throw new Error('The custom participant adapter is unavailable.')

            return new CustomAgentAdapter(
                NativeJsonLinesProcess.inSandbox(
                    this.socketPath,
                    containerId,
                    candidate.customAdapter.command,
                ),
                candidate.authMode,
                candidate.mcpRelay,
            )
        }

        if (candidate.harness === 'codex') {
            if (candidate.codexAccount)
                return new CodexAppServer(
                    startCodexAccountProcess(
                        this.socketPath,
                        codexAccountArguments(
                            candidate.codexAccount,
                            '',
                            candidate.target.instanceId,
                            shared ? undefined : containerId,
                            shared,
                        ),
                    ),
                    'chatgpt',
                    approve,
                    clarify,
                    true,
                    disconnectMcpClients,
                    shared?.workspace,
                    nativeSubagents,
                )

            const nativeLogin = candidate.authMode === 'customer-sign-in'
            const command = nativeLogin
                ? 'unset OPENAI_API_KEY CODEX_API_KEY; exec codex "$@"'
                : `unset OPENAI_API_KEY CODEX_API_KEY; codex login --with-api-key < ${SANDBOX_PROVIDER_KEY_PATH} >/dev/null 2>&1 && exec codex "$@"`

            return new CodexAppServer(
                NativeJsonLinesProcess.inSandbox(
                    this.socketPath,
                    containerId,
                    ['/bin/sh', '-c', command, 'codex', ...(candidate.mcpRelay ? codexMcpArguments() : []), ...codexNativeSubagentArguments(nativeSubagents), 'app-server'],
                ),
                nativeLogin ? 'chatgpt' : 'apiKey',
                approve,
                clarify,
                false,
                disconnectMcpClients,
                undefined,
                nativeSubagents,
            )
        }

        if (candidate.authMode === 'customer-sign-in') {
            if (!candidate.sandboxUser)
                throw new Error('The verified Claude account profile is unavailable.')

            return new ClaudeCodeCli(
                (args, format) => {
                    const acceptsExit = args[0] === 'auth'
                        && args[1] === 'status'
                        ? acceptsClaudeSignedOutExit
                        : undefined

                    if (shared) {
                        if (!this.shared)
                            throw new Error('The shared Claude environment is unavailable.')

                        return this.shared.openClaude(
                            shared.id,
                            args[0] === '-p' ? [...args, ...claudeRestrictedToolArguments(nativeSubagents)] : args,
                            format,
                            acceptsExit,
                        )
                    }

                    const nativeOptions = args[0] === '-p' ? [
                        '--restricted', ...claudeRestrictedToolArguments(nativeSubagents), '--strict-mcp-config',
                    ] : []

                    return NativeJsonLinesProcess.inSandbox(
                        this.socketPath,
                        containerId,
                        ['/usr/bin/env', '-i', 'PATH=/usr/local/bin:/usr/bin:/bin',
                            `HOME=${CLAUDE_HOME_PATH}`, `CLAUDE_CONFIG_DIR=${CLAUDE_ACCOUNT_PATH}`,
                            'DISABLE_UPDATES=1', 'CLAUDE_CODE_DISABLE_FILE_CHECKPOINTING=1', 'CLAUDE_CODE_SDK_READS_SESSION_STATE=1',
                            '/usr/bin/claude', ...args, ...nativeOptions],
                        format,
                        acceptsExit,
                    )
                },
                candidate.mcpRelay ? claudeMcpArguments(relayDirectory) : [],
                'claude.ai',
                disconnectMcpClients,
                nativeSubagents,
            )
        }

        if (candidate.authMode !== 'customer-api-key')
            throw new Error('The selected Claude Code authentication mode is unavailable.')

        const command = `set -eu; unset ANTHROPIC_AUTH_TOKEN CLAUDE_CODE_OAUTH_TOKEN; IFS= read -r ANTHROPIC_API_KEY < ${SANDBOX_PROVIDER_KEY_PATH} || [ -n "${'$'}ANTHROPIC_API_KEY" ]; export ANTHROPIC_API_KEY CLAUDE_CODE_SDK_READS_SESSION_STATE=1; exec claude "${'$'}@"`

        return new ClaudeCodeCli(
            (args, format) => NativeJsonLinesProcess.inSandbox(
                this.socketPath,
                containerId,
                ['/bin/sh', '-c', command, 'claude', ...args, ...(args[0] === '-p' ? claudeApiKeyToolArguments(nativeSubagents) : [])],
                format,
            ),
            candidate.mcpRelay ? claudeMcpArguments() : [],
            'api_key',
            disconnectMcpClients,
            nativeSubagents,
        )
    }

    private reportPreparationFailure = (
        candidate: NativeRunnerCandidate,
        stage: PreparationStage,
        reason: PreparationFailure = preparationFailures[stage],
    ): void => {
        const instanceId = candidate.target.instanceId
        const key = `${candidate.harness}:${stage}:${reason}`

        if (this.preparationWarnings.get(instanceId) === key)
            return

        this.preparationWarnings.set(instanceId, key)
        warn(
            'Native participant readiness failed',
            {
                harness: candidate.harness,
                stage,
                reason,
            },
        )
    }

    private attach = async (candidate: NativeRunnerCandidate): Promise<void> => {
        const instanceId = candidate.target.instanceId

        const attached: Attached = { candidate }
        let stage: PreparationStage = 'relay'
        let discoveryUnavailable = false

        try {
            this.attached.set(instanceId, attached)

            if (candidate.mcpRelay) {
                const relays = candidate.sharedNative ? this.sharedMcpRelays : this.mcpRelays

                if (!relays)
                    throw new Error('The native MCP relay is unavailable.')

                const relay = relays.create(
                    instanceId,
                    async request => (attached.mcpEnabled ? attached.execution?.mcp(request) : undefined),
                    candidate.sandboxUser,
                    candidate.sharedNative?.gid,
                )
                attached.relay = relay
                await relay.start()

                if (
                    this.attached.get(instanceId) !== attached
                    || this.closed
                ) {
                    relay.close()

                    return
                }
            }

            stage = 'device'
            const harness = this.device(
                candidate,
                async approval => (await attached.execution?.approve(approval)) ?? false,
                async question => await attached.execution?.clarify(question),
                attached.relay?.disconnectClients,
            )
            attached.harness = harness
            stage = 'handshake'
            const session = await harness.prepare(candidate.resumeHandle, reported => void (stage = reported))

            if (
                candidate.harness === 'custom'
                && !harness.isAvailable()
            )
                throw new Error('The custom participant adapter disconnected during negotiation.')

            attached.mcpEnabled = Boolean(attached.relay && (candidate.harness !== 'custom' || session.operations.includes('mcp')))

            if (
                this.attached.get(instanceId) !== attached
                || this.closed
            )
                return

            stage = 'subscribe'
            const runnerId = this.runner.inventory().runnerId
            const executionSubject = nativeSubject(
                runnerId,
                instanceId,
                'execution',
            )
            const operations = [
                ...session.operations.filter(operation => operation !== 'mcp'),
                ...(attached.mcpEnabled ? ['mcp'] : []),
            ]
            const execution = new NativeParticipantExecution(
                candidate.target,
                {
                    ...session,
                    operations,
                },
                harness,
                {
                    ownerId: executionSubject,
                    toolsChanged: () => attached.relay?.listChanged(),
                    disconnectMcpClients: attached.relay?.disconnectClients,
                    request: (input: ConversationParticipantExecutionRequest) => this.connection.request(executionSubject, input),
                    reserveSignal: (intentSeq: number) => this.state.reserveNativeSignal(instanceId, intentSeq),
                    fence: async () => {
                        const reply = await this.runner.control({
                            kind: 'stop',
                            target: candidate.target,
                        })

                        if (
                            !reply.ok
                            || reply.instance?.availability !== 'stopped'
                        )
                            throw new Error('CONVERSATION_STOP_UNCONFIRMED')
                    },
                },
            )
            attached.execution = execution

            if (
                candidate.restartEpoch !== undefined
                || this.restartReservations.has(instanceId)
            )
                execution.suspendAdmission()

            this.subscribe(attached)
            const nats = this.connection.getConnection?.()

            if (
                nats
                && candidate.harness !== 'custom'
            ) {
                try {
                    attached.synadia = await startSynadiaParticipantChannel(
                        nats,
                        runnerId,
                        instanceId,
                        candidate.harness,
                        execution,
                    )
                } catch {
                    // The scoped native route remains available.
                    discoveryUnavailable = true
                }
            }

            if (
                this.attached.get(instanceId) !== attached
                || this.closed
            ) {
                await this.stopSynadia(attached)

                return
            }

            stage = 'bind'
            const binding = {
                ...(candidate.harness === 'custom' && { customProtocolVersion: 1 as const }),
                ...(session.modelId && { modelId: session.modelId }),
                ...(session.reasoningEffort && { reasoningEffort: session.reasoningEffort }),
                nativeResumeHandle: session.resumeHandle,
                ...(session.nativeDelegation && { nativeDelegation: session.nativeDelegation }),
                supportedOperations: [...operations, ...(attached.synadia ? ['synadia-delivery'] : [])],
            }
            this.runner.setNativeBinding(candidate.target, binding)

            if (candidate.restartEpoch !== undefined) {
                const reply = await this.runner.control({
                    kind: 'bind',
                    target: candidate.target,
                    binding,
                })

                if (
                    !reply.ok
                    || !('instance' in reply)
                    || reply.instance.availability !== 'ready'
                    || reply.instance.restartEpoch !== candidate.restartEpoch
                )
                    throw new Error('The native restart binding could not be confirmed.')

                execution.resumeAdmission()
            }

            this.preparationWarnings.delete(instanceId)

            if (discoveryUnavailable)
                this.reportPreparationFailure(candidate, 'discovery')
        } catch (error) {
            if (this.attached.get(instanceId) !== attached)
                return

            const signedOut = error instanceof ClaudeSubscriptionSignInRequired
            this.reportPreparationFailure(
                candidate,
                stage,
                signedOut ? 'sign-in-required' : undefined,
            )
            this.retryAfter.set(instanceId, Date.now() + 5000)
            this.detach(instanceId)

            if (
                signedOut
                && !this.closed
            ) {
                // Keep the launch unconfirmed if the lease closed or the observation could not be saved.
                await this.runner.recordClaudeSignInRequired(candidate.target).catch(() => undefined)
            }

            if (candidate.harness === 'custom')
                await this.runner.control({
                    kind: 'stop',
                    target: candidate.target,
                })
        }
    }

    private subscribe = (attached: Attached): void => {
        attached.unsubscribe?.()
        const execution = attached.execution

        if (!execution)
            return

        const runnerId = this.runner.inventory().runnerId
        const subject = nativeSubject(
            runnerId,
            attached.candidate.target.instanceId,
            'deliver',
        )
        const subscription = this.connection.reply<ConversationParticipantDelivery>(
            subject,
            (delivery, message) => message.subject === subject
                && message.data.byteLength <= 8192
                ? execution.offer(delivery)
                : { status: 'unreachable' },
        )

        if (!subscription)
            throw new Error('The native participant endpoint is unavailable.')

        attached.unsubscribe = () => subscription.unsubscribe()
    }

    private resubscribe = (): void => {
        for (const [instanceId, attached] of this.attached) {
            try {
                this.subscribe(attached)
            } catch {
                this.reportPreparationFailure(attached.candidate, 'subscribe')
                this.detach(instanceId)
            }
        }
    }

    private detach = (instanceId: string): void => {
        const attached = this.attached.get(instanceId)

        if (!attached)
            return

        this.attached.delete(instanceId)
        attached.unsubscribe?.()
        void this.stopSynadia(attached)
        attached.execution?.close()
        attached.harness?.close()
        attached.relay?.close()
        this.runner.setNativeBinding(attached.candidate.target)
    }

    private async stopSynadia(attached: Attached): Promise<void> {
        try {
            await attached.synadia?.stop()
        } catch {
            // The signed connection's shutdown removes its remaining subscriptions.
        }
    }

    close = (): void => {
        this.closed = true
        this.removeReconnectListener()
        this.runner.setNativeRestartGuard(undefined)

        for (const id of this.attached.keys())
            this.detach(id)

        this.preparationWarnings.clear()
        this.restartReservations.clear()
    }
}
