import {
    authorizeSettingsProfile,
    isClaudeSettingsLaunch,
    type ClaudeSettingsProfile,
} from './native/claude-settings-profile.ts'
import {
    RunnerDirectTerminals,
    type TerminalState,
} from './native/runner-direct-terminals.ts'
import {
    supportsManagedAuthMode,
    type SandboxCredential,
    type SandboxCredentialFiles,
} from './native/sandbox-credential-files.ts'
import {
    type SandboxMcpRelays,
} from './native/sandbox-mcp-relay.ts'
import {
    type RunnerBinding,
    type RunnerControlReply,
    type RunnerControlRequest,
    type RunnerInstance,
    type RunnerInventory,
    type RunnerTarget,
} from './runner-protocol.ts'
import {
    AGENT_OWNER_LEASE_MS,
    AGENT_PRIVATE_SANDBOX_EXECUTION_MS,
    agentPrivateSandboxOperation,
    allowsAgentFileGrant,
    paidCodexAccount,
    type ClaudeAccountStatus,
    type ClaudeAccountStatusRequest,
    type ClaudeAccountStatusReply,
    type AgentRunnerTerminalControlReply,
    type AgentRunnerTerminalControlRequest,
    type CodexAccountControl,
    type CodexAccountReply,
} from '@lixpi/constants'
import {
    type RunnerCancellation,
    type RunnerLease,
    type RunnerState,
} from './runner-state.ts'
import {
    SANDBOX_LABELS,
    SANDBOX_LIVE_STATES,
    buildSandboxContainerSpec,
    canonicalHash,
    sandboxContainerName,
    sandboxInstanceId,
    sandboxSpecHash,
    sandboxVolumeNames,
    validateSandboxLaunchRequest,
    validateSandboxRunnerConfig,
} from './sandbox/sandbox-container-spec.ts'
import {
    type SandboxEngine,
    type SandboxEngineContainer,
} from './sandbox/sandbox-engine.ts'
import {
    BUILT_IN_PROTECTED_PATHS,
    SANDBOX_WORKSPACE_ROOT,
    assertGrantsWithinParent,
    resolveSandboxGrants,
    type SandboxPathResolver,
} from './sandbox/sandbox-grants.ts'
import {
    SandboxLaunchError,
    type SandboxGrant,
    type SandboxLaunchRequest,
    type SandboxProfile,
    type SandboxRunnerConfig,
} from './sandbox/sandbox-types.ts'

import {
    CodexAccountSessions,
    CodexAccountStorageFull,
} from 'lixpi-codex/account-session'
import {
    codexAccountRuntime,
    type CodexParticipantAccount,
} from './native/codex-account-process.ts'
import {
    type WorkspaceFilesystem,
} from './sandbox/workspace-filesystem.ts'
import {
    type SharedNativeWorkload,
} from './native/shared-native-environments.ts'

type PendingLaunch = {
    target: RunnerTarget
    requestHash: string
    launchRequestId: string
    launchExpiresAt: number
    parentInstanceId?: string
    parentStopped?: true
    claudeSettings?: true
    privateTools?: boolean
    cancelled: boolean
    cleanupFailed?: true
    result: Promise<RunnerInstance>
}

type RunnerDependencies = {
    workspaceFilesystem?: Pick<WorkspaceFilesystem, 'mount' | 'control' | 'lease' | 'stop' | 'socketPath'>
    engine: SandboxEngine
    store: RunnerState
    terminalState?: TerminalState
    credentials?: SandboxCredentialFiles
    mcpRelays?: Pick<SandboxMcpRelays, 'mount' | 'cleanup'>
    sharedMcpRelays?: Pick<SandboxMcpRelays, 'mount' | 'cleanup'>
    resolvePath: SandboxPathResolver
    readSourceIdentity: (path: string) => Promise<string | null>
    now?: () => number
}

export type NativeRunnerCandidate = {
    target: RunnerTarget
    containerId: string
    harness: 'codex' | 'claude-code' | 'custom'
    customAdapter?: SandboxProfile['customAdapter']
    authMode: SandboxLaunchRequest['authMode']
    codexAccount?: CodexParticipantAccount
    sharedNative?: SharedNativeWorkload
    sandboxUser?: string
    resumeHandle?: string
    mcpRelay: boolean
    nativeSubagents: boolean
    bound: boolean
    restartEpoch?: number
    restartPendingStop?: true
}

export type NativeRestartPermit = {
    stop: () => Promise<boolean>
}

const isManaged = (harness: SandboxProfile['harness']): harness is 'codex' | 'claude-code' => harness === 'codex' || harness === 'claude-code'

const usesNativeBinding = (harness: SandboxProfile['harness']): harness is NativeRunnerCandidate['harness'] =>
    isManaged(harness) || harness === 'custom'

const unavailable = () => new SandboxLaunchError('unavailable', 'The runner cannot accept this operation.')

const validBindingField = (candidate: unknown): boolean =>
    candidate === undefined || (typeof candidate === 'string' && candidate.length > 0 && candidate.length <= 256)

const delegationSupport = new Set([
    'supported',
    'unsupported',
    'unknown',
])

const validDelegation = (value: unknown): boolean => {
    if (value === undefined)
        return true

    if (
        !value
        || typeof value !== 'object'
        || Array.isArray(value)
    )
        return false

    const delegation = value as Record<string, unknown>

    return (
        Object.keys(delegation).every(key => key === 'control' || key === 'observation' || key === 'effectiveMode')
            && delegationSupport.has(delegation.control as string)
            && delegationSupport.has(delegation.observation as string)
            && (delegation.effectiveMode === undefined || delegation.effectiveMode === 'managed-only' || delegation.effectiveMode === 'native-allowed')
    )
}

// Only managed harnesses report native delegation, and a reported mode must
// be the one the launch requested.
const delegationMatchesLaunch = (
    binding: RunnerBinding,
    lease: RunnerLease,
): boolean => {
    const mode = binding.nativeDelegation?.effectiveMode

    return (!binding.nativeDelegation || isManaged(lease.harness))
        && (mode === undefined || (mode === 'native-allowed') === (lease.nativeSubagents === true))
}

const validateBinding = (binding: RunnerBinding): void => {
    if (
        !binding
        || !validBindingField(binding.modelClass)
        || !validBindingField(binding.modelId)
        || !validBindingField(binding.reasoningEffort)
        || !validBindingField(binding.nativeResumeHandle)
        || !Array.isArray(binding.supportedOperations)
        || binding.supportedOperations.length > 24
        || !binding.supportedOperations.every(operation => typeof operation === 'string' && /^[a-z][a-z-]{0,40}$/.test(operation))
        || !validDelegation(binding.nativeDelegation)
    )
        throw new SandboxLaunchError('invalid-request', 'Participant binding is invalid.')
}

export class AgentRunner {
    private leases = new Map<string, RunnerLease>()
    private operations = Promise.resolve()
    private readonly pendingLaunches = new Map<string, PendingLaunch>()
    private readonly launchReservations = new Set<string>()
    private readonly stoppingInstances = new Set<string>()
    private cancellations = new Map<string, RunnerCancellation>()
    private readonly nativeBindings = new Map<string, RunnerBinding>()
    private readonly nativeRestarts = new Map<string, NativeRestartPermit & {
        epoch: number
        running?: true
    }>()
    private nativeRestartGuard?: (
        target: RunnerTarget,
        containerId: string,
        epoch: number | undefined,
        interrupt: boolean,
    ) => NativeRestartPermit | undefined
    private readonly builtInSlots = new Map<symbol, string | undefined>()
    private builtInInventory?: Pick<NonNullable<RunnerInventory['builtInAgent']>, 'routes' | 'models' | 'environments'> & {
        readDedicatedFreeSlots?: () => number
    }
    private settingsStartPending = false
    private accepting = false
    private draining = false
    private healthy = true
    private readonly now: () => number
    private readonly terminals?: RunnerDirectTerminals
    private claudeAccountProbe?: Promise<ClaudeAccountStatus>
    private readonly codexAccounts?: CodexAccountSessions

    constructor(
        private readonly config: SandboxRunnerConfig,
        private readonly dependencies: RunnerDependencies,
    ) {
        validateSandboxRunnerConfig(config)
        this.now = dependencies.now ?? Date.now

        if (
            config.codexSettings
            && dependencies.engine.openCodexAccount
        ) {
            const open = dependencies.engine.openCodexAccount
            this.codexAccounts = new CodexAccountSessions(
                (actor, forLogin) => open(
                    config,
                    actor,
                    forLogin,
                ),
                this.now,
            )
        }

        if (dependencies.terminalState)
            this.terminals = new RunnerDirectTerminals(
                config,
                dependencies.engine,
                dependencies.terminalState,
                this.now,
            )
    }

    private serialize = async <Result>(operation: () => Promise<Result>): Promise<Result> => {
        const previous = this.operations
        const pending = Promise.withResolvers<void>()
        this.operations = pending.promise
        await previous

        try {
            return await operation()
        } finally {
            pending.resolve()
        }
    }

    initialize = async (): Promise<void> => {
        await this.serialize(async () => {
            const leases = await this.dependencies.store.load()
            this.leases = new Map(
                leases.filter(entry => !('prelaunch' in entry)).map(lease => [lease.target.instanceId, lease]),
            )
            this.cancellations = new Map(
                leases.filter(entry => 'prelaunch' in entry).map(entry => [entry.target.instanceId, entry]),
            )
            const containers = await this.dependencies.engine.list()

            for (const container of containers) {
                const instanceId = container.labels[SANDBOX_LABELS.instanceId]
                const owned = container.labels[SANDBOX_LABELS.runnerId] === this.config.runnerId
                const lease = this.leases.get(instanceId)

                if (
                    owned
                    && (!lease || lease.phase === 'stopped' || container.labels[SANDBOX_LABELS.privateOperation] !== undefined || container.labels['lixpi.sandbox.file-worker'] === 'true' || container.labels['lixpi.sandbox.codex-account'] === 'true')
                )
                    await this.dependencies.engine.remove(container.id)
            }

            // A controller restart drops the kernel's 9P connection. Confirm
            // removal of each write-capable workload before handing off its
            // locks. This also fences pre-upgrade writable bind mounts.
            for (const lease of this.active())
                if (lease.grants.some(grant => grant.access === 'read-write'))
                    await this.stop(lease)

            await this.terminals?.initialize()
            await this.expire()
        })
    }

    setEnrolled = (enrolled: boolean): void => void (this.accepting = enrolled)

    setBuiltInInventory = (inventory?: typeof this.builtInInventory): void => void (this.builtInInventory = inventory)

    acquireBuiltInSlot = (privateSandboxLaunchRequestId?: string): (() => void) | undefined => {
        if (!this.acceptsLaunch())
            return undefined

        const privateLaunches = this.pairedPrivateLaunches()

        if (
            privateSandboxLaunchRequestId
            && privateLaunches.has(privateSandboxLaunchRequestId)
        )
            return undefined

        // An existing private sandbox can belong to a resumed root. Reserving
        // that root transfers the same slot without publishing extra capacity.
        if (privateSandboxLaunchRequestId)
            privateLaunches.add(privateSandboxLaunchRequestId)

        if (this.occupiedSlots(privateLaunches) + Number(this.settingsStartPending) >= this.config.capacity)
            return undefined

        const slot = Symbol()
        this.builtInSlots.set(slot, privateSandboxLaunchRequestId)

        return () => void this.builtInSlots.delete(slot)
    }

    drain = (): void => void (this.draining = true)

    maintain = async (): Promise<void> => this.serialize(this.expire)

    shutdown = async (): Promise<void> => {
        this.drain()
        await Promise.allSettled(
            [...this.pendingLaunches.values()].map(launch => launch.result),
        )
        await this.serialize(async () => {
            let failed = false

            for (const lease of this.active()) {
                try {
                    await this.stop(lease)
                } catch {
                    failed = true
                }
            }

            try {
                this.codexAccounts?.close()
                await this.terminals?.shutdown()
            } catch {
                failed = true
            }

            if (failed)
                throw unavailable()
        })
    }

    nativeCandidates = async (): Promise<NativeRunnerCandidate[]> =>
        this.serialize(async () => {
            const candidates: NativeRunnerCandidate[] = []

            for (const lease of this.active()) {
                if (
                    !usesNativeBinding(lease.harness)
                    || lease.nativePreparationFailure
                    || lease.leaseExpiresAt <= this.now()
                    || (lease.phase !== 'starting' && lease.phase !== 'bound')
                )
                    continue

                const profile = this.config.profiles.find(candidate => candidate.profileId === lease.profileId)

                if (
                    lease.harness === 'custom'
                    && (!profile?.customAdapter || canonicalHash(profile) !== lease.profileHash)
                )
                    continue

                const container = await this.currentContainer(lease)

                if (
                    container?.state === 'running'
                    && (!lease.restartContainerId || lease.restartContainerId === container.id)
                )
                    candidates.push({
                        target: lease.target,
                        containerId: container.id,
                        harness: lease.harness,
                        customAdapter: profile?.customAdapter,
                        authMode: lease.authMode,
                        ...(lease.harness === 'codex' && lease.profileScope && {
                            codexAccount: {
                                ...codexAccountRuntime(
                                    this.config,
                                    {
                                        customerId:lease.target.customerId,
                                        profileScope:lease.profileScope,
                                    },
                                ),
                                relay:lease.mcpRelay,
                                nativeSubagents:lease.nativeSubagents === true,
                            },
                        }),
                        sandboxUser: lease.sandboxUser,
                        sharedNative: container.sharedNative,
                        resumeHandle: lease.binding?.nativeResumeHandle,
                        mcpRelay: lease.mcpRelay === true,
                        nativeSubagents: lease.nativeSubagents === true,
                        bound: lease.phase === 'bound',
                        restartEpoch: lease.restartEpoch,
                        restartPendingStop: lease.restartPendingStop,
                    })
            }

            return candidates
        })

    setNativeRestartGuard = (guard: AgentRunner['nativeRestartGuard']): void => void (this.nativeRestartGuard = guard)

    recordClaudeSignInRequired = async (target: RunnerTarget): Promise<void> =>
        this.serialize(async () => {
            const lease = this.findLease(target)

            if (
                lease.harness === 'claude-code'
                && lease.authMode === 'customer-sign-in'
                && lease.phase === 'starting'
                && lease.profileScope
                && lease.leaseExpiresAt > this.now()
                && !this.nativeBindings.has(target.instanceId)
                && !lease.nativePreparationFailure
            )
                await this.replace({
                    ...lease,
                    nativePreparationFailure: 'claude-sign-in-required',
                })
        })

    setNativeBinding = (
        target: RunnerTarget,
        binding?: RunnerBinding,
    ): void => {
        if (binding) {
            validateBinding(binding)
            const lease = this.findLease(target)

            if (
                !usesNativeBinding(lease.harness)
                || (binding.supportedOperations.includes('mcp') && lease.mcpRelay !== true)
                || (lease.harness === 'custom' ? binding.customProtocolVersion !== 1 || !binding.nativeResumeHandle || !binding.supportedOperations.includes('prompt') : binding.customProtocolVersion !== undefined)
            )
                throw unavailable()

            if (!delegationMatchesLaunch(binding, lease))
                throw unavailable()

            if (
                lease.restartPendingStop
                || (lease.restartEpoch !== undefined && (binding.nativeResumeHandle !== lease.binding?.nativeResumeHandle || binding.nativeDelegation?.effectiveMode !== (lease.nativeSubagents ? 'native-allowed' : 'managed-only')))
            )
                throw unavailable()

            if (
                lease.harness === 'custom'
                && lease.phase === 'bound'
                && canonicalHash(lease.binding) !== canonicalHash(binding)
            )
                throw unavailable()

            this.nativeBindings.set(target.instanceId, binding)
        } else
            this.nativeBindings.delete(target.instanceId)
    }

    private acceptsLaunch(proposedEnrollment = false): boolean {
        return (this.accepting || proposedEnrollment) && !this.draining && this.healthy
    }

    private pairedPrivateLaunches(): Set<string> {
        return new Set(
            [...this.builtInSlots.values()].filter(launch => launch !== undefined),
        )
    }

    private occupiedSlots(paired = this.pairedPrivateLaunches()): number {
        const reserved = [...this.launchReservations].filter(instanceId => {
            const launch = this.pendingLaunches.get(instanceId)

            return !this.leases.has(instanceId) && (!launch?.privateTools || !paired.has(launch.launchRequestId))
        }).length
        const running = this.active().filter(lease => !lease.privateTools || !paired.has(lease.launchRequestId)).length

        return running + reserved + this.builtInSlots.size + (this.terminals?.count() ?? 0) + Number(this.codexAccounts?.active === true)
    }

    inventory = (proposedEnrollment = false): RunnerInventory => {
        const activeInstances = this.occupiedSlots()
        const accepting = this.acceptsLaunch(proposedEnrollment)
        const dedicatedFreeSlots = this.builtInInventory?.readDedicatedFreeSlots?.()

        return {
            runnerId: this.config.runnerId,
            location: this.config.location,
            profiles: this.config.profiles.filter(profile => !profile.privateTools && this.profileAllowed(profile)).map(
                ({
                    profileId,
                    harness,
                    owner,
                    image,
                    authModes,
                    fileResources,
                }) => ({
                    profileId,
                    harness,
                    owner,
                    ...(harness === 'codex' && owner === 'customer' && !!this.codexAccounts && this.config.codexSettings?.image === image && { codexSettingsSignIn: true as const }),
                    authModes: authModes?.filter(
                        mode => this.supportsMode(
                            {
                                harness,
                                owner,
                                image,
                            },
                            mode,
                        ),
                    ),
                    ...(fileResources?.length && { fileResources: fileResources.map(
                        ({
                            resourceId,
                            revision,
                            label,
                            accessModes,
                        }) => ({
                            resourceId,
                            revision,
                            label,
                            accessModes,
                        }),
                    ) }),
                }),
            ),
            accepting,
            capacity: this.config.capacity,
            freeSlots: accepting ? Math.max(0, this.config.capacity - activeInstances) : 0,
            activeInstances,
            drained: this.draining && activeInstances === 0,
            ...(this.builtInInventory && { builtInAgent: {
                routes: this.builtInInventory.routes,
                ...(this.builtInInventory.models && { models: this.builtInInventory.models }),
                ...(this.builtInInventory.environments && { environments: this.builtInInventory.environments }),
                ...(dedicatedFreeSlots !== undefined && { dedicatedFreeSlots }),
                capacity: this.config.capacity,
                active: this.builtInSlots.size,
            } }),
        }
    }

    controlClaudeAccount = async (request: ClaudeAccountStatusRequest): Promise<ClaudeAccountStatusReply> => {
        try {
            if (
                !this.accepting
                || !this.healthy
                || !request
                || request.kind !== 'claude-account'
                || typeof request.requestId !== 'string'
                || !/^[a-f0-9]{64}$/u.test(request.requestId)
            )
                return {
                    ok: false,
                    code: 'unavailable',
                }

            const {
                customerId,
                profileScope,
                requestId,
            } = request
            const settings = authorizeSettingsProfile(
                this.config,
                customerId,
                profileScope,
            )
            const {
                claudeProfile,
                probeClaudeProfile,
            } = this.dependencies.engine

            if (
                !claudeProfile
                || !probeClaudeProfile
            )
                return {
                    ok: false,
                    code: 'unavailable',
                }

            // A runner has one configured Claude account scope. Every caller is checked before sharing its probe.
            this.claudeAccountProbe ??= (async (): Promise<ClaudeAccountStatus> => {
                try {
                    const profile = await claudeProfile(settings, 'existing')
                    await probeClaudeProfile(
                        settings,
                        profile,
                        this.config.limits,
                    )

                    return 'signed-in'
                } catch (error) {
                    if (
                        error instanceof SandboxLaunchError
                        && error.code === 'claude-sign-in-required'
                    )
                        return 'signed-out'

                    throw error
                } finally {
                    this.claudeAccountProbe = undefined
                }
            })()

            const state = await this.claudeAccountProbe

            return {
                ok: true,
                requestId,
                customerId,
                profileScope,
                state,
            }
        } catch {
            return {
                ok: false,
                code: 'unavailable',
            }
        }
    }

    controlTerminal = async (request: AgentRunnerTerminalControlRequest): Promise<AgentRunnerTerminalControlReply> => {
        const terminals = this.terminals

        if (!terminals)
            return {
                ok: false,
                code: 'unavailable',
            }

        try {
            return await this.serialize(async () => {
                await this.expire()
                const inventory = this.inventory()

                this.settingsStartPending = request.kind === 'terminal-start' && inventory.freeSlots > 0

                try {
                    return await terminals.control(
                        request,
                        inventory.accepting,
                        inventory.freeSlots > 0,
                        this.active().some(lease => lease.harness === 'claude-code' && lease.authMode === 'customer-sign-in')
                            || [...this.pendingLaunches.values()].some(
                                launch => launch.claudeSettings && this.launchReservations.has(launch.target.instanceId),
                            ),
                    )
                } finally {
                    this.settingsStartPending = false
                }
            })
        } catch {
            return {
                ok: false,
                code: 'unavailable',
            }
        }
    }

    controlCodexAccount = async (request: CodexAccountControl): Promise<CodexAccountReply> => {
        try {
            return await this.serialize(async () => {
                if (
                    !this.accepting
                    || !this.healthy
                    || this.draining
                    || !this.codexAccounts
                    || this.config.location !== 'customer'
                    || !this.config.allowedCustomerIds.includes(request.customerId)
                    || request.profileScope !== this.config.codexSettings?.accountScope
                )
                    return {
                        ok:false,
                        code:'unavailable',
                    }

                const hasCapacity = this.inventory().freeSlots > 0
                this.settingsStartPending = request.action === 'start' && hasCapacity

                try {
                    return await this.codexAccounts.control(request, hasCapacity)
                } finally {
                    this.settingsStartPending = false
                }
            })
        } catch (error) {
            return {
                ok:false,
                code:error instanceof CodexAccountStorageFull ? 'storage-full':'unavailable',
            }
        }
    }

    control = async (request: RunnerControlRequest): Promise<RunnerControlReply> => {
        try {
            if (
                !request
                || typeof request !== 'object'
            )
                throw new SandboxLaunchError('invalid-request', 'A runner operation is required.')

            if (request.kind === 'inventory')
                return {
                    ok: true,
                    inventory: this.inventory(),
                }

            if (request.kind === 'launch')
                return {
                    ok: true,
                    instance: await this.launch(
                        request.request,
                        request.leaseExpiresAt,
                        request.launchExpiresAt,
                    ),
                }

            if (request.kind === 'stop')
                return await this.cancelPendingLaunch(request)

            return await this.serialize(async () => {
                await this.expire()
                const lease = this.findLease(request.target)

                switch (request.kind) {
                    case 'restart-native':
                        return await this.restartNative(lease, request)
                    case 'file-lock': {
                        if (
                            !this.dependencies.workspaceFilesystem
                            || !this.healthy
                            || !this.accepting
                            || (request.action !== 'list' && (lease.phase !== 'bound' || lease.leaseExpiresAt <= this.now()))
                        )
                            throw unavailable()

                        const rows = await this.dependencies.workspaceFilesystem.control(lease.target, request)

                        if (request.action !== 'list')
                            return {
                                ok: true,
                                fileLocks: rows,
                            }

                        if (
                            request.cursor !== undefined
                            && !/^[a-f0-9]{64}$/u.test(request.cursor)
                        )
                            throw new SandboxLaunchError('invalid-request', 'The file lock cursor is invalid.')

                        const ordered = rows.filter(row => !request.cursor || row.claimId > request.cursor).sort(
                            (a, b) => a.claimId.localeCompare(b.claimId),
                        )
                        const fileLocks = ordered.slice(0, 32)

                        return {
                            ok: true,
                            fileLocks,
                            ...(ordered.length > fileLocks.length && { nextCursor: fileLocks.at(-1)!.claimId }),
                        }
                    }
                    case 'private-tool':
                        return {
                            ok: true,
                            privateTool: await this.privateTool(lease, request),
                        }
                    case 'inspect':
                        return {
                            ok: true,
                            instance: await this.describe(lease),
                        }
                    case 'interrupt':
                        return {
                            ok: true,
                            instance: await this.interrupt(lease),
                        }
                    case 'suspend-writes':
                        return {
                            ok: true,
                            instance: await this.suspend(lease),
                        }
                    case 'renew':
                        return {
                            ok: true,
                            instance: await this.renew(lease, request.leaseExpiresAt),
                        }
                    case 'bind':
                        return {
                            ok: true,
                            instance: await this.bind(lease, request.binding),
                        }
                    default:
                        throw new SandboxLaunchError('invalid-request', 'The runner operation is not recognized.')
                }
            })
        } catch (error) {
            const failure = error instanceof SandboxLaunchError ? error : unavailable()

            return {
                ok: false,
                code: failure.code,
                error: failure.message,
            }
        }
    }

    private async restartNative(
        lease: RunnerLease,
        request: Extract<RunnerControlRequest, { kind: 'restart-native' }>,
    ): Promise<RunnerControlReply> {
        const {
            restartEpoch,
            nativeSubagents,
        } = request
        const interrupt = request.interruptActive === true

        if (
            !Number.isSafeInteger(restartEpoch)
            || restartEpoch < 1
            || typeof nativeSubagents !== 'boolean'
            || (request.interruptActive !== undefined && !interrupt)
        )
            throw new SandboxLaunchError('invalid-request', 'A native restart requires a positive epoch and an explicit mode.')

        const previousEpoch = lease.restartEpoch ?? 0

        if (
            restartEpoch < previousEpoch
            || (restartEpoch === previousEpoch && (nativeSubagents !== (lease.nativeSubagents === true) || interrupt !== (lease.restartInterrupt === true)))
        )
            throw new SandboxLaunchError('restart-stale', 'This native restart has been superseded.')

        if (restartEpoch === previousEpoch) {
            this.continueNativeRestart(lease)

            return {
                ok: true,
                instance: await this.describe(lease),
            }
        }

        if (
            !this.healthy
            || !this.accepting
            || !isManaged(lease.harness)
            || lease.phase !== 'bound'
            || !lease.binding?.nativeResumeHandle
            || lease.leaseExpiresAt <= this.now()
        )
            throw unavailable()

        if (
            interrupt
            && !this.dependencies.engine.quiesceNative
        )
            throw unavailable()

        if (lease.binding.nativeDelegation?.control !== 'supported')
            throw new SandboxLaunchError('native-control-unverified', 'The native participant cannot verify the requested delegation mode.')

        const container = await this.currentContainer(lease)

        if (
            container?.state !== 'running'
            || (lease.restartContainerId && lease.restartContainerId !== container.id)
            || (!interrupt && this.nativeBindings.get(lease.target.instanceId)?.nativeResumeHandle !== lease.binding.nativeResumeHandle)
        )
            throw unavailable()

        const permit = this.nativeRestartGuard?.(
            lease.target,
            container.id,
            lease.restartEpoch,
            interrupt,
        )

        if (!permit)
            throw new SandboxLaunchError('native-busy', 'The native participant is busy or its idle state cannot be confirmed.')

        const next: RunnerLease = {
            ...lease,
            nativeSubagents: nativeSubagents ? true : undefined,
            restartEpoch,
            restartContainerId: container.id,
            restartPendingStop: true,
            restartInterrupt: interrupt ? true : undefined,
            restartQuiesced: undefined,
            phase: 'starting',
        }

        // A persistence error leaves admission fenced because the state file may already contain the fence.
        await this.replace(next)
        this.nativeRestarts.set(
            lease.target.instanceId,
            {
                ...permit,
                epoch: restartEpoch,
            },
        )
        this.continueNativeRestart(next)

        return {
            ok: true,
            instance: await this.describe(next),
        }
    }

    private continueNativeRestart = (lease: RunnerLease): void => {
        const instanceId = lease.target.instanceId
        let pending = this.nativeRestarts.get(instanceId)

        if (
            !pending
            && lease.restartPendingStop
            && lease.restartInterrupt
            && lease.restartEpoch !== undefined
        ) {
            pending = {
                epoch: lease.restartEpoch,
                stop: async () => true,
            }
            this.nativeRestarts.set(instanceId, pending)
        }

        if (
            !lease.restartPendingStop
            || !pending
            || pending.epoch !== lease.restartEpoch
            || pending.running
        )
            return

        pending.running = true
        void this.finishNativeRestart(instanceId, pending)
    }

    private async finishNativeRestart(
        instanceId: string,
        pending: NativeRestartPermit & {
            epoch: number
            running?: true
        },
    ): Promise<void> {
        try {
            if (!(await pending.stop()))
                return

            await this.serialize(async () => {
                const current = this.leases.get(instanceId)

                if (
                    !current?.restartPendingStop
                    || current.restartEpoch !== pending.epoch
                    || current.phase !== 'starting'
                )
                    return

                const container = await this.currentContainer(current)

                if (
                    !container
                    || container.id !== current.restartContainerId
                )
                    return

                if (current.restartInterrupt)
                    await this.quiesceNativeRuntime(current, container)
                else if (container.state !== 'running')
                    return

                await this.replace({
                    ...current,
                    restartQuiesced: true,
                    restartPendingStop: undefined,
                })
                this.nativeRestarts.delete(instanceId)
            })
        } catch {
            // The durable stop fence stays in place until another attempt can confirm closure.
        } finally {
            delete pending.running
        }
    }

    private async quiesceNativeRuntime(
        lease: RunnerLease,
        container: SandboxEngineContainer,
    ): Promise<void> {
        const engine = this.dependencies.engine

        if (!engine.quiesceNative)
            throw unavailable()

        if (!lease.restartQuiesced) {
            await engine.quiesceNative(
                container.id,
                this.config.runnerId,
                lease.target.instanceId,
                this.config.stopTimeoutSeconds,
            )
            const stopped = await this.currentContainer(lease)

            if (
                !stopped
                || stopped.id !== container.id
                || (stopped.state !== 'created' && stopped.state !== 'exited')
            )
                throw unavailable()

            await this.replace({
                ...lease,
                restartQuiesced: true,
            })
        }

        const current = await this.currentContainer(lease)

        if (
            !current
            || current.id !== container.id
        )
            throw unavailable()

        if (
            current.state === 'created'
            || current.state === 'exited'
        )
            await engine.start(container.id)

        const running = await this.currentContainer(lease)

        if (
            !running
            || running.id !== container.id
            || running.state !== 'running'
        )
            throw unavailable()
    }

    private active = (): RunnerLease[] => Array.from(
        this.leases.values(),
    ).filter(lease => lease.phase !== 'stopped')

    private replace = async (lease: RunnerLease): Promise<void> => {
        const next = new Map(this.leases)
        next.set(lease.target.instanceId, lease)

        await this.persist(next, this.cancellations)
    }

    private persist = async (
        leases: Map<string, RunnerLease>,
        cancellations: Map<string, RunnerCancellation>,
    ): Promise<void> => {
        try {
            await this.dependencies.store.save([...leases.values(), ...cancellations.values()])
        } catch (error) {
            // The rename may have committed even when fsync failed. Freeze new work.
            this.healthy = false

            throw error
        }

        this.leases = leases
        this.cancellations = cancellations
    }

    private profileAllowed = ({
        owner,
        harness,
        customAdapter,
    }: SandboxProfile): boolean => harness === 'custom'
        ? this.config.location === 'customer' && owner === 'customer' && customAdapter?.version === 1
        : this.config.location === 'customer' || owner === 'lixpi'

    private target = (request: SandboxLaunchRequest): RunnerTarget => ({
        instanceId: sandboxInstanceId(request.customerId, request.launchRequestId),
        customerId: request.customerId,
        organizationId: request.organizationId,
        workspaceId: request.workspaceId,
        conversationId: request.conversationId,
        participantId: request.participantId,
        sessionGeneration: request.sessionGeneration,
    })

    private findLease = (target: RunnerTarget): RunnerLease => {
        const lease = target && this.leases.get(target.instanceId)

        if (
            !lease
            || Object.entries(lease.target).some(([key, value]) => target[key as keyof RunnerTarget] !== value)
        )
            throw new SandboxLaunchError('instance-unknown', 'The instance is not recorded in this session.')

        return lease
    }

    private authorizeLease = (leaseExpiresAt: number): void => {
        const duration = leaseExpiresAt - this.now()

        if (
            !Number.isSafeInteger(leaseExpiresAt)
            || !(duration > 0)
            || duration > this.config.maxLeaseMs
        )
            throw new SandboxLaunchError('lease-invalid', 'The execution lease is expired or exceeds the runner limit.')
    }

    private currentContainer = async (lease: RunnerLease): Promise<SandboxEngineContainer | null> => {
        const container = await this.dependencies.engine.inspect(
            sandboxContainerName(lease.target.instanceId),
            lease.sharedWorkload ?? (lease.sharedNative
                && isManaged(lease.harness)
                ? { harness: lease.harness }
                : undefined),
        )

        if (
            container
            && (container.labels[SANDBOX_LABELS.instanceId] !== lease.target.instanceId || container.labels[SANDBOX_LABELS.runnerId] !== this.config.runnerId || container.labels[SANDBOX_LABELS.specHash] !== lease.requestHash || !!container.sharedNative !== !!lease.sharedNative)
        )
            throw unavailable()

        return container
    }

    private describe = async (lease: RunnerLease): Promise<RunnerInstance> => {
        const container = await this.currentContainer(lease)
        const nativeBinding = this.nativeBindings.get(lease.target.instanceId)
        let availability: RunnerInstance['availability'] = 'outcome-unknown'

        if (lease.phase === 'stopped')
            availability = 'stopped'
        else if (container?.state === 'paused')
            availability = 'suspended'
        else if (
            lease.restartPendingStop
            && !this.nativeRestarts.get(lease.target.instanceId)?.running
        )
            availability = 'outcome-unknown'
        else if (container?.state === 'running') {
            if (
                lease.phase === 'bound'
                && (!usesNativeBinding(lease.harness) || nativeBinding)
            )
                availability = 'ready'
            else if (
                lease.phase === 'starting'
                || lease.phase === 'bound'
            )
                availability = 'starting'
        }

        return {
            ...lease.target,
            launchRequestId: lease.launchRequestId,
            profileId: lease.profileId,
            authMode: lease.authMode,
            ...(lease.profileScope && { profileScope: lease.profileScope }),
            billingPrincipalId: lease.billingPrincipalId,
            harness: lease.harness,
            parentInstanceId: lease.parentInstanceId,
            state: container?.state ?? 'missing',
            availability,
            binding: availability === 'ready' ? lease.binding : undefined,
            nativeBinding: container?.state === 'running'
                && !lease.restartPendingStop
                ? nativeBinding
                : undefined,
            ...(lease.restartEpoch !== undefined && { restartEpoch: lease.restartEpoch }),
            ...(lease.restartQuiesced && {
                restartQuiesced: true as const,
                restartContainerId: lease.restartContainerId,
                restartResumeHandle: lease.binding?.nativeResumeHandle,
            }),
            ...(lease.nativePreparationFailure && { nativePreparationFailure: lease.nativePreparationFailure }),
            leaseExpiresAt: lease.leaseExpiresAt,
        }
    }

    private resolveGrants = async (
        request: SandboxLaunchRequest,
        profile: SandboxProfile,
    ): Promise<SandboxGrant[]> => {
        if (!request.grants.length)
            return []

        if (this.config.location !== 'customer')
            throw new SandboxLaunchError('grant-invalid', 'Host file grants require a customer runner.')

        const requests = request.grants.map(selection => {
            const resource = profile.fileResources?.find(candidate => allowsAgentFileGrant(candidate, selection))

            if (!resource)
                throw new SandboxLaunchError('grant-invalid', 'The selected file resource or access mode is unavailable.')

            return {
                hostPath: resource.hostPath,
                containerPath: `${SANDBOX_WORKSPACE_ROOT}/resources/${resource.resourceId}`,
                access: selection.access,
            }
        })

        return resolveSandboxGrants({
            requests,
            grantRoots: this.config.grantRoots,
            protectedPaths: [...BUILT_IN_PROTECTED_PATHS, ...this.config.protectedPaths],
            resolvePath: this.dependencies.resolvePath,
        })
    }

    private grantSourceIdentities = async (grants: SandboxGrant[]): Promise<string[]> => {
        const identities = await Promise.all(
            grants.map(grant => this.dependencies.readSourceIdentity(grant.hostPath)),
        )

        if (!identities.every(identity => typeof identity === 'string'))
            throw new SandboxLaunchError('grant-invalid', 'The runner could not verify a stable grant source.')

        return identities
    }

    private parentLease(
        target: RunnerTarget,
        parentInstanceId: string,
    ): RunnerLease {
        const parent = this.leases.get(parentInstanceId)

        if (
            !parent
            || parent.target.customerId !== target.customerId
            || parent.target.organizationId !== target.organizationId
            || parent.target.workspaceId !== target.workspaceId
            || parent.target.conversationId !== target.conversationId
            || parent.target.sessionGeneration !== target.sessionGeneration
            || parent.phase !== 'bound'
            || this.stoppingInstances.has(parentInstanceId)
            || parent.leaseExpiresAt <= this.now()
        )
            throw new SandboxLaunchError('parent-unavailable', 'The parent sandbox must be ready in the same session.')

        return parent
    }

    private authorizeGrants = async (
        request: SandboxLaunchRequest,
        target: RunnerTarget,
        profile: SandboxProfile,
    ): Promise<SandboxGrant[]> => {
        const grants = await this.resolveGrants(request, profile)

        if (request.parentInstanceId) {
            const parent = this.parentLease(target, request.parentInstanceId)

            if ((await this.currentContainer(parent))?.state !== 'running')
                throw new SandboxLaunchError('parent-unavailable', 'The parent sandbox must be ready in the same session.')

            assertGrantsWithinParent(grants, parent.grants)
        }

        return grants
    }

    private launch = async (
        request: SandboxLaunchRequest,
        leaseExpiresAt: number,
        launchExpiresAt: number,
    ): Promise<RunnerInstance> => {
        validateSandboxLaunchRequest(request)
        const target = this.target(request)
        const requestHash = sandboxSpecHash(request)
        const existing = this.pendingLaunches.get(target.instanceId)

        if (existing) {
            if (
                existing.requestHash !== requestHash
                || existing.launchExpiresAt !== launchExpiresAt
            )
                throw new SandboxLaunchError('launch-request-conflict', 'The launch request ID already has different inputs.')

            if (existing.cancelled)
                throw new SandboxLaunchError('launch-cancelled', 'The launch request was cancelled.')

            return await existing.result
        }

        const completion = Promise.withResolvers<RunnerInstance>()
        const pending: PendingLaunch = {
            target,
            requestHash,
            launchRequestId: request.launchRequestId,
            launchExpiresAt,
            ...(request.parentInstanceId && { parentInstanceId: request.parentInstanceId }),
            privateTools: request.privateTools,
            cancelled: false,
            result: completion.promise,
        }
        this.pendingLaunches.set(target.instanceId, pending)
        const prepare = async (): Promise<RunnerInstance> => {
            try {
                return await this.prepareLaunch(
                    request,
                    leaseExpiresAt,
                    pending,
                )
            } catch (error) {
                if (pending.cancelled)
                    await this.cleanupCancelledLaunch(pending)

                throw error
            } finally {
                this.launchReservations.delete(target.instanceId)

                if (!pending.cancelled)
                    this.pendingLaunches.delete(target.instanceId)
            }
        }
        completion.resolve(
            prepare(),
        )

        return await pending.result
    }

    private assertLaunchOpen(pending: PendingLaunch): void {
        if (pending.parentStopped)
            throw new SandboxLaunchError('parent-unavailable', 'The parent sandbox must be ready in the same session.')

        if (pending.cancelled)
            throw new SandboxLaunchError('launch-cancelled', 'The launch request was cancelled.')

        if (!this.inventory().accepting)
            throw unavailable()
    }

    private async prepareLaunch(
        request: SandboxLaunchRequest,
        leaseExpiresAt: number,
        pending: PendingLaunch,
    ): Promise<RunnerInstance> {
        const {
            target,
            requestHash,
            launchExpiresAt,
        } = pending
        const admission = await this.serialize(async () => {
            await this.expire()

            if (
                pending.cancelled
                || this.cancellations.has(target.instanceId)
            )
                throw new SandboxLaunchError('launch-cancelled', 'The launch request was cancelled.')

            const previous = this.leases.get(target.instanceId)
            const profile = this.config.profiles.find(candidate => candidate.profileId === request.profileId)

            if (
                previous
                && (requestHash !== previous.requestHash || (previous.launchExpiresAt !== undefined && launchExpiresAt !== previous.launchExpiresAt))
            )
                throw new SandboxLaunchError('launch-request-conflict', 'The launch request ID already has different inputs.')

            if (
                previous
                && previous.phase !== 'reserved'
            )
                return {
                    kind: 'replay',
                    replay: previous,
                    profile,
                } as const

            this.assertLaunchOpen(pending)
            this.authorizeLaunchDeadline(launchExpiresAt)
            this.authorizeLease(previous?.leaseExpiresAt ?? leaseExpiresAt)

            if (
                (this.config.location === 'customer' || request.privateTools)
                && !this.config.allowedCustomerIds.includes(request.customerId)
            )
                throw new SandboxLaunchError('tenant-mismatch', 'The runner is enrolled to a different customer.')

            if (!profile)
                throw new SandboxLaunchError('unknown-profile', 'The runner does not have this profile.')

            if (
                !this.profileAllowed(profile)
                || Boolean(profile.privateTools) !== Boolean(request.privateTools)
            )
                throw new SandboxLaunchError('profile-not-allowed-on-runner', 'The profile requires a customer runner.')

            if (
                !profile.authModes?.includes(request.authMode)
                || (!profile.privateTools && !this.supportsMode(profile, request.authMode))
            )
                throw new SandboxLaunchError('auth-mode-unavailable', 'The selected authentication mode is unavailable on this profile.')

            if (
                request.nativeSubagents === true
                && !isManaged(profile.harness)
            )
                throw new SandboxLaunchError('invalid-request', 'Native subagents are available only for Claude Code and Codex participants.')

            const sharesBuiltInSlot = request.privateTools && this.pairedPrivateLaunches().has(request.launchRequestId)

            if (
                !previous
                && !sharesBuiltInSlot
                && this.occupiedSlots() >= this.config.capacity
            )
                throw new SandboxLaunchError('capacity-exhausted', 'The runner has no free sandbox slots.')

            if (isClaudeSettingsLaunch(profile, request.authMode))
                pending.claudeSettings = true

            // Count preparation before the durable reservation exists, so a
            // second launch cannot take its slot while Docker or auth is slow.
            this.launchReservations.add(target.instanceId)

            return {
                kind: 'prepare',
                previous,
                profile,
            } as const
        })

        if (admission.kind === 'replay') {
            const {
                replay,
                profile,
            } = admission

            if (
                request.grants.length
                && replay.phase !== 'stopped'
                && (!profile || canonicalHash(await this.resolveGrants(request, profile)) !== canonicalHash(replay.grants))
            )
                throw new SandboxLaunchError('grant-invalid', 'The selected file resource or access mode is unavailable.')

            return this.describe(replay)
        }

        const {
            previous,
            profile,
        } = admission
        const containers = await this.dependencies.engine.list()

        if (containers.some(
            container => SANDBOX_LIVE_STATES.has(container.state) && container.labels[SANDBOX_LABELS.runnerId] !== this.config.runnerId,
        ))
            throw unavailable()

        const grants = await this.authorizeGrants(
            request,
            target,
            profile,
        )
        const grantSources = await this.grantSourceIdentities(grants)
        const sharedNative = previous ? previous.sharedNative === true : await this.selectSharedNative(
            profile,
            request,
            grants,
        )
        const claudeProfile = await this.resolveClaudeProfile(
            profile,
            request,
            !sharedNative,
        )
        const codexSubscription = profile.harness === 'codex'
            && request.authMode === 'customer-sign-in'
            && (request.profileScope !== undefined || profile.image === this.config.codexSettings?.image)

        if (codexSubscription) {
            if (
                !request.profileScope
                || !this.codexAccounts
                || this.config.codexSettings?.image !== profile.image
                || profile.owner !== 'customer'
                || this.config.codexSettings.accountScope !== request.profileScope
            )
                throw unavailable()

            const account = await this.codexAccounts.account({
                customerId:request.customerId,
                profileScope:request.profileScope,
            })

            if (
                account.state !== 'signed-in'
                || !paidCodexAccount(account.planType)
            )
                throw new SandboxLaunchError('codex-sign-in-required', 'Connect a paid ChatGPT account in Settings.')
        }

        const credential = claudeProfile ? undefined : await this.resolveCredential(profile, request)
        const credentialIdentity = claudeProfile ? canonicalHash(claudeProfile) : credential?.identity
        const mcpRelay = usesNativeBinding(profile.harness) && profile.mcpRelay === true
        const relays = sharedNative ? this.dependencies.sharedMcpRelays : this.dependencies.mcpRelays
        const mcpRelayDirectory = mcpRelay ? await relays?.mount(target.instanceId) : undefined

        if (
            mcpRelay
            && !mcpRelayDirectory
        )
            throw unavailable()

        const writes = grants.some(grant => grant.access === 'read-write')
        const workspaceSocket = writes ? this.dependencies.workspaceFilesystem?.socketPath(target.instanceId, true) : undefined
        const spec = buildSandboxContainerSpec({
            workspaceSocket,
            config: this.config,
            profile,
            request,
            grants,
            credential,
            claudeProfile,
            mcpRelayDirectory,
        })

        if (
            sharedNative
            && isManaged(profile.harness)
        ) {
            spec.sharedNative = {
                harness: profile.harness,
                name: spec.name,
                labels: spec.labels,
                expiresAt: previous?.leaseExpiresAt ?? leaseExpiresAt,
                uid: Number(spec.sandboxUser.split(':')[0]),
                profile: claudeProfile?.profile,
                profilesVolume: claudeProfile?.volume,
            }
            spec.volumes = codexSubscription ? spec.volumes.filter(volume => volume.name.endsWith('-codex-home')) : []
        }

        const lease: RunnerLease = previous ?? {
            target,
            launchRequestId: request.launchRequestId,
            profileId: profile.profileId,
            authMode: request.authMode,
            billingPrincipalId: request.billingPrincipalId,
            parentInstanceId: request.parentInstanceId,
            harness: profile.harness,
            requestHash,
            profileHash: canonicalHash(profile),
            credentialIdentity,
            ...((claudeProfile || codexSubscription) && {
                sandboxUser: spec.sandboxUser,
                profileScope: request.profileScope,
            }),
            mcpRelay,
            ...(request.nativeSubagents === true && { nativeSubagents: true as const }),
            ...(sharedNative && { sharedNative: true }),
            ...(profile.privateTools && { privateTools: true }),
            grants,
            grantSources,
            volumes: spec.volumes,
            leaseExpiresAt,
            launchExpiresAt,
            phase: 'reserved',
        }

        await this.serialize(async () => {
            this.assertLaunchOpen(pending)
            this.authorizeLaunchDeadline(launchExpiresAt)

            if (!previous) {
                this.authorizeLease(lease.leaseExpiresAt)
                await this.replace(lease)
            }
        })

        if (
            canonicalHash(profile) !== lease.profileHash
            || credentialIdentity !== lease.credentialIdentity
        )
            throw unavailable()

        if (canonicalHash([grants, grantSources]) !== canonicalHash([lease.grants, lease.grantSources]))
            throw unavailable()

        if (workspaceSocket) {
            const mounted = await this.dependencies.workspaceFilesystem!.mount(
                target,
                grants,
                grantSources,
                spec.sandboxUser,
                this.findLease(target).leaseExpiresAt,
            )

            if (mounted !== workspaceSocket)
                throw unavailable()

            await this.dependencies.workspaceFilesystem!.lease(
                target.instanceId,
                this.findLease(target).leaseExpiresAt,
                false,
            )
        }

        const existing = await this.currentContainer(lease)

        if (!existing)
            await this.dependencies.engine.create(spec, profile.image)

        const created = await this.currentContainer(lease)

        if (created?.state !== 'created')
            throw unavailable()

        await this.dependencies.engine.prepareVolumeOwners(spec)

        const verifiedGrants = await this.authorizeGrants(
            request,
            target,
            profile,
        )
        const verifiedSources = await this.grantSourceIdentities(verifiedGrants)

        if (canonicalHash([verifiedGrants, verifiedSources]) !== canonicalHash([lease.grants, lease.grantSources]))
            throw unavailable()

        const verifiedClaude = await this.resolveClaudeProfile(
            profile,
            request,
            false,
        )
        const verifiedCredential = verifiedClaude ? undefined : await this.resolveCredential(profile, request)
        const verifiedIdentity = verifiedClaude ? canonicalHash(verifiedClaude) : verifiedCredential?.identity

        if (verifiedIdentity !== lease.credentialIdentity)
            throw unavailable()

        await this.serialize(async () => {
            try {
                this.assertLaunchOpen(pending)
                this.authorizeLaunchDeadline(launchExpiresAt)

                const current = this.findLease(target)

                if (current.phase !== 'reserved')
                    throw unavailable()

                this.authorizeLease(current.leaseExpiresAt)

                if (request.parentInstanceId)
                    assertGrantsWithinParent(current.grants, this.parentLease(target, request.parentInstanceId).grants)

                const workload = created.sharedNative
                await this.replace({
                    ...current,
                    phase: 'starting',
                    ...(workload && isManaged(profile.harness) && { sharedWorkload: {
                        harness: profile.harness,
                        id: workload.id,
                        host: workload.host,
                    } }),
                })
            } catch (error) {
                pending.cancelled = true

                throw error
            }
        })
        this.assertLaunchOpen(pending)
        this.authorizeLaunchDeadline(launchExpiresAt)
        this.authorizeLease(this.findLease(target).leaseExpiresAt)

        if (request.parentInstanceId)
            this.parentLease(target, request.parentInstanceId)

        await this.dependencies.engine.start(created.id)

        try {
            this.assertLaunchOpen(pending)
            this.authorizeLaunchDeadline(launchExpiresAt)
            this.authorizeLease(this.findLease(target).leaseExpiresAt)

            if (request.parentInstanceId)
                this.parentLease(target, request.parentInstanceId)
        } catch (error) {
            await this.cleanupCancelledLaunch(pending)

            throw error
        }

        return this.describe(
            this.findLease(target),
        )
    }

    private async selectSharedNative(
        profile: SandboxProfile,
        request: SandboxLaunchRequest,
        grants: readonly SandboxGrant[],
    ): Promise<boolean> {
        if (
            profile.isolation === 'dedicated'
            || !isManaged(profile.harness)
            || grants.length > 0
            || request.authMode !== 'customer-sign-in'
            || this.config.location !== 'customer'
            || this.config.allowedCustomerIds.length !== 1
            || (profile.mcpRelay && !this.dependencies.sharedMcpRelays)
        )
            return false

        const settings = profile.harness === 'claude-code' ? this.config.claudeSettings : this.config.codexSettings

        if (
            !settings
            || profile.image !== settings.image
            || request.profileScope !== settings.accountScope
        )
            return false

        const available = await this.dependencies.engine.supportsSharedNative?.(
            profile.harness,
            profile.image,
            profile.harness === 'claude-code' ? this.config.claudeSettings?.profilesVolume : undefined,
        )

        if (
            !available
            && profile.isolation === 'shared'
        )
            throw new SandboxLaunchError('unavailable', 'Start the shared native environment before launching this profile.')

        return available === true
    }

    private cleanupCancelledLaunch = async (pending: PendingLaunch): Promise<void> => {
        const lease = this.leases.get(pending.target.instanceId)

        if (
            !lease
            || lease.phase === 'stopped'
        )
            return

        try {
            await this.stop(lease, lease.privateTools === true)
        } catch {
            pending.cleanupFailed = true

            throw unavailable()
        }
    }

    private supportsMode = (
        profile: Pick<SandboxProfile, 'harness' | 'owner' | 'image'>,
        mode: SandboxLaunchRequest['authMode'],
    ): boolean =>
        isClaudeSettingsLaunch(profile, mode)
            ? this.config.location === 'customer'
                && profile.owner === 'customer'
                && this.config.claudeSettings?.image === profile.image
                && !!this.dependencies.engine.claudeProfile
                && !!this.dependencies.engine.probeClaudeProfile
            : supportsManagedAuthMode(profile, mode)

    private resolveClaudeProfile = async (
        profile: SandboxProfile,
        request: SandboxLaunchRequest,
        probe: boolean,
    ): Promise<ClaudeSettingsProfile | undefined> => {
        if (!isClaudeSettingsLaunch(profile, request.authMode)) {
            if (
                request.profileScope !== undefined
                && !(profile.harness === 'codex' && request.authMode === 'customer-sign-in')
            )
                throw new SandboxLaunchError('invalid-request', 'This launch cannot use a Claude account scope.')

            return undefined
        }

        const settings = authorizeSettingsProfile(
            this.config,
            request.customerId,
            request.profileScope,
        )
        const resolve = this.dependencies.engine.claudeProfile
        const verify = this.dependencies.engine.probeClaudeProfile

        if (
            !resolve
            || !verify
            || this.terminals?.signingIn()
        )
            throw new SandboxLaunchError('auth-mode-unavailable', 'Finish signing in to Claude Code before launching a participant.')

        try {
            const selected = await resolve(settings, 'existing')

            if (probe)
                await verify(
                    settings,
                    selected,
                    this.config.limits,
                )

            return selected
        } catch (error) {
            if (error instanceof SandboxLaunchError)
                throw error

            throw new SandboxLaunchError('engine-failure', 'The runner could not verify the Claude subscription profile.')
        }
    }

    private resolveCredential = async (
        profile: SandboxProfile,
        request: SandboxLaunchRequest,
    ): Promise<SandboxCredential | undefined> => (profile.privateTools ? undefined : this.dependencies.credentials?.resolve(profile, request))

    private privateTool = async (
        lease: RunnerLease,
        request: Extract<RunnerControlRequest, { kind: 'private-tool' }>,
    ) => {
        const implementation = this.dependencies.engine.privateTool
        const profile = this.config.profiles.find(entry => entry.profileId === lease.profileId)
        const operation = agentPrivateSandboxOperation(request.operation)
        const operations = lease.privateToolOperations ?? []
        const now = this.now()

        if (
            !operation
            || !/^[a-f0-9]{64}$/.test(request.operationId)
            || !Number.isSafeInteger(request.expiresAt)
            || request.expiresAt <= now
            || request.expiresAt > now + AGENT_PRIVATE_SANDBOX_EXECUTION_MS
            || request.expiresAt > lease.leaseExpiresAt
        )
            throw new SandboxLaunchError('invalid-request', 'The private sandbox operation is invalid or expired.')

        if (
            !this.healthy
            || !this.accepting
            || !implementation
            || !this.dependencies.engine.removePrivateTools
            || !lease.privateTools
            || !profile?.privateTools
            || canonicalHash(profile) !== lease.profileHash
            || lease.volumes.length !== 1
            || lease.phase !== 'starting'
            || (await this.currentContainer(lease))?.state !== 'running'
        )
            throw unavailable()

        if (
            operations.includes(request.operationId)
            || operations.length >= 128
        )
            throw new SandboxLaunchError('unavailable', 'The private sandbox operation has already been attempted or the attempt limit was reached.')

        await this.replace({
            ...lease,
            privateToolOperations: [...operations, request.operationId],
        })

        try {
            return await implementation({
                runnerId: this.config.runnerId,
                instanceId: lease.target.instanceId,
                operationId: request.operationId,
                expiresAt: request.expiresAt,
                image: profile.image,
                sandboxUser: this.config.sandboxUser,
                limits: this.config.limits,
                volume: lease.volumes[0],
                operation,
            })
        } catch (error) {
            // A detached process may outlive its CLI on failure. Fence this
            // folder until the runner confirms cleanup of all tool containers.
            await this.stop(
                this.findLease(lease.target),
                true,
            )

            throw error
        }
    }

    private bind = async (
        lease: RunnerLease,
        binding: RunnerBinding,
    ): Promise<RunnerInstance> => {
        validateBinding(binding)

        if (
            lease.privateTools
            || lease.nativePreparationFailure
            || lease.restartPendingStop
        )
            throw unavailable()

        if (
            binding.supportedOperations.includes('approval')
            && lease.harness !== 'codex'
        )
            throw unavailable()

        const nativeBinding = this.nativeBindings.get(lease.target.instanceId)

        if (
            binding.supportedOperations.includes('mcp')
            && (!usesNativeBinding(lease.harness) || lease.mcpRelay !== true)
        )
            throw unavailable()

        if (
            usesNativeBinding(lease.harness)
            && (!nativeBinding || canonicalHash(nativeBinding) !== canonicalHash(binding))
        )
            throw unavailable()

        if (
            !this.healthy
            || !this.accepting
        )
            throw unavailable()

        if (
            lease.phase === 'bound'
            && canonicalHash(lease.binding) === canonicalHash(binding)
        )
            return this.describe(lease)

        if (
            lease.phase !== 'starting'
            || (await this.currentContainer(lease))?.state !== 'running'
        )
            throw unavailable()

        const bound: RunnerLease = {
            ...lease,
            phase: 'bound',
            binding: {
                ...(binding.customProtocolVersion === 1 && { customProtocolVersion: 1 }),
                modelClass: binding.modelClass,
                modelId: binding.modelId,
                ...(binding.reasoningEffort && { reasoningEffort: binding.reasoningEffort }),
                supportedOperations: binding.supportedOperations,
                nativeResumeHandle: binding.nativeResumeHandle,
                ...(binding.nativeDelegation && { nativeDelegation: binding.nativeDelegation }),
            },
        }
        await this.replace(bound)

        return this.describe(bound)
    }
    private renew = async (
        lease: RunnerLease,
        leaseExpiresAt: number,
    ): Promise<RunnerInstance> => {
        if (
            !this.healthy
            || !this.accepting
            || lease.phase === 'stopped'
            || lease.phase === 'stopping'
        )
            throw unavailable()

        this.authorizeLease(leaseExpiresAt)
        const renewed = {
            ...lease,
            leaseExpiresAt: Math.max(leaseExpiresAt, lease.leaseExpiresAt),
        }

        if (lease.sharedNative) {
            const workload = await this.currentContainer(lease)

            if (
                !workload
                && lease.sharedWorkload
            )
                return this.stop(lease)

            if (
                !workload?.sharedNative
                || !this.dependencies.engine.renewSharedNative
            )
                throw unavailable()

            await this.dependencies.engine.renewSharedNative(workload.id, renewed.leaseExpiresAt)
        }

        await this.replace(renewed)
        await this.dependencies.workspaceFilesystem?.lease(
            lease.target.instanceId,
            renewed.leaseExpiresAt,
            renewed.phase === 'suspended',
        )

        return this.describe(renewed)
    }

    private interrupt = async (lease: RunnerLease): Promise<RunnerInstance> => {
        const container = await this.currentContainer(lease)

        if (container?.state === 'running')
            await this.dependencies.engine.interrupt(container.id)

        return this.describe(lease)
    }

    private suspend = async (lease: RunnerLease): Promise<RunnerInstance> => {
        const container = await this.currentContainer(lease)

        if (
            container?.state !== 'running'
            && container?.state !== 'paused'
        )
            throw unavailable()

        if (container.state === 'running')
            await this.dependencies.engine.pause(container.id)

        if ((await this.currentContainer(lease))?.state !== 'paused')
            throw unavailable()

        const suspended: RunnerLease = {
            ...lease,
            phase: 'suspended',
        }
        await this.dependencies.workspaceFilesystem?.lease(
            lease.target.instanceId,
            lease.leaseExpiresAt,
            true,
        )
        await this.replace(suspended)

        return this.describe(suspended)
    }

    private authorizeLaunchDeadline = (deadline: number): void => {
        const now = this.now()

        if (
            !Number.isSafeInteger(deadline)
            || deadline <= now
            || deadline > now + 10 * AGENT_OWNER_LEASE_MS
        )
            throw new SandboxLaunchError('launch-expired', 'The launch ticket expired or has an invalid deadline.')
    }

    private async cancelPendingLaunch(request: Extract<RunnerControlRequest, { kind: 'stop' }>): Promise<RunnerControlReply> {
        const {
            target,
            cancellation,
            clearState,
        } = request
        const pending = target && this.pendingLaunches.get(target.instanceId)

        if (pending) {
            if (
                Object.entries(pending.target).some(([key, value]) => target[key as keyof RunnerTarget] !== value)
                || (cancellation && (cancellation.launchRequestId !== pending.launchRequestId || cancellation.launchExpiresAt !== pending.launchExpiresAt))
            )
                throw new SandboxLaunchError('instance-unknown', 'The instance is not recorded in this session.')

            pending.cancelled = true
            await pending.result.catch(() => undefined)
        }

        const lease = target && this.leases.get(target.instanceId)
        const stoppingParent = Boolean(lease)

        if (stoppingParent) {
            this.findLease(target)
            this.stoppingInstances.add(target.instanceId)
            const children = this.invalidateDependentLaunches(target.instanceId)

            await Promise.allSettled(
                children.map(child => child.result),
            )

            if (children.some(child => child.cleanupFailed))
                throw unavailable()

            for (const child of children)
                if (this.pendingLaunches.get(child.target.instanceId) === child)
                    this.pendingLaunches.delete(child.target.instanceId)
        }

        let stopped = false

        try {
            const reply = await this.serialize(async () => {
                await this.expire()

                return await this.cancel(
                    target,
                    clearState === true,
                    cancellation ?? (pending && {
                        launchRequestId: pending.launchRequestId,
                        launchExpiresAt: pending.launchExpiresAt,
                    }),
                )
            })

            stopped = Boolean(reply.ok && reply.instance?.availability === 'stopped')

            return reply
        } finally {
            if (
                pending
                && this.pendingLaunches.get(target.instanceId) === pending
            )
                this.pendingLaunches.delete(target.instanceId)

            if (
                stoppingParent
                && stopped
            )
                this.stoppingInstances.delete(target.instanceId)
        }
    }

    private cancel = async (
        target: RunnerTarget,
        clearState: boolean,
        receipt?: {
            launchRequestId: string
            launchExpiresAt: number
        },
    ): Promise<RunnerControlReply> => {
        const lease = target && this.leases.get(target.instanceId)

        if (lease)
            return {
                ok: true,
                instance: await this.stop(
                    this.findLease(target),
                    clearState,
                ),
            }

        if (
            !target
            || !receipt
            || !/^[a-zA-Z0-9][a-zA-Z0-9._:@-]{0,127}$/.test(receipt.launchRequestId)
            || typeof target.customerId !== 'string'
            || target.instanceId !== sandboxInstanceId(target.customerId, receipt.launchRequestId)
            || !Number.isSafeInteger(receipt.launchExpiresAt)
            || receipt.launchExpiresAt > this.now() + 10 * AGENT_OWNER_LEASE_MS
        )
            throw new SandboxLaunchError('instance-unknown', 'The instance is not recorded in this session.')

        if (
            this.config.location === 'customer'
            && !this.config.allowedCustomerIds.includes(target.customerId)
        )
            throw new SandboxLaunchError('tenant-mismatch', 'The runner is enrolled to a different customer.')

        const prior = this.cancellations.get(target.instanceId)

        if (
            prior
            && (canonicalHash(prior.target) !== canonicalHash(target) || prior.launchExpiresAt !== receipt.launchExpiresAt)
        )
            throw new SandboxLaunchError('instance-unknown', 'The instance is not recorded in this session.')

        if (await this.dependencies.engine.inspect(
            sandboxContainerName(target.instanceId),
        ))
            throw unavailable()

        if (
            !prior
            && receipt.launchExpiresAt > this.now()
        ) {
            const cancellations = new Map(this.cancellations)
            cancellations.set(
                target.instanceId,
                {
                    target,
                    launchRequestId: receipt.launchRequestId,
                    launchExpiresAt: receipt.launchExpiresAt,
                    prelaunch: true,
                },
            )
            await this.persist(this.leases, cancellations)
        }

        return {
            ok: true,
            cancellation: {
                target,
                launchRequestId: receipt.launchRequestId,
            },
        }
    }

    private stop = async (
        lease: RunnerLease,
        clearState = lease.privateTools === true,
    ): Promise<RunnerInstance> => {
        this.stoppingInstances.add(lease.target.instanceId)
        this.invalidateDependentLaunches(lease.target.instanceId)

        if (
            lease.phase === 'stopped'
            && (!clearState || lease.clearState)
        ) {
            this.stoppingInstances.delete(lease.target.instanceId)

            return this.describe(lease)
        }

        const stopping: RunnerLease = {
            ...lease,
            phase: 'stopping',
            clearState: clearState || lease.clearState,
        }
        let saved = false

        try {
            await this.replace(stopping)
            saved = true
        } catch {
            // Still stop the workload when runner storage is unavailable.
        }

        if (stopping.privateTools)
            await this.dependencies.engine.removePrivateTools?.(this.config.runnerId, stopping.target.instanceId)

        if (stopping.grants.some(grant => grant.access === 'read-write'))
            await this.dependencies.workspaceFilesystem?.lease(
                stopping.target.instanceId,
                stopping.leaseExpiresAt,
                true,
            )

        if (
            stopping.profileScope
            || stopping.grants.some(grant => grant.access === 'read-write')
        )
            await this.dependencies.engine.removeCompanions?.(this.config.runnerId, stopping.target.instanceId)

        if (
            stopping.sharedNative
            && stopping.mcpRelay
        )
            await this.dependencies.sharedMcpRelays?.cleanup(stopping.target.instanceId)

        const container = await this.currentContainer(stopping)

        if (container)
            await this.dependencies.engine.remove(container.id)

        if (await this.currentContainer(stopping))
            throw unavailable()

        if (
            stopping.profileScope
            || stopping.grants.some(grant => grant.access === 'read-write')
        )
            await this.dependencies.engine.removeCompanions?.(this.config.runnerId, stopping.target.instanceId)

        if (stopping.grants.some(grant => grant.access === 'read-write'))
            await this.dependencies.workspaceFilesystem?.stop(stopping.target.instanceId)

        const scratch = sandboxVolumeNames(stopping.target.instanceId).scratch
        const volumes = stopping.clearState ? stopping.volumes : stopping.volumes.filter(
            volume => volume.name === scratch || volume.options?.type === '9p',
        )
        await this.dependencies.engine.removeVolumes(volumes)

        if (
            stopping.mcpRelay
            && !stopping.sharedNative
        )
            await this.dependencies.mcpRelays?.cleanup(stopping.target.instanceId)

        if (!saved)
            throw unavailable()

        const stopped: RunnerLease = {
            ...stopping,
            phase: 'stopped',
            binding: undefined,
            grants: [],
            grantSources: [],
        }
        await this.replace(stopped)
        this.stoppingInstances.delete(lease.target.instanceId)

        return this.describe(stopped)
    }

    private invalidateDependentLaunches = (parentInstanceId: string): PendingLaunch[] => {
        const children = [...this.pendingLaunches.values()].filter(launch => launch.parentInstanceId === parentInstanceId)

        for (const child of children) {
            child.cancelled = true
            child.parentStopped = true
        }

        return children
    }

    private expire = async (): Promise<void> => {
        this.codexAccounts?.maintain()
        await this.terminals?.maintain()

        for (const lease of this.active()) {
            if (this.launchReservations.has(lease.target.instanceId))
                continue

            if (
                lease.phase !== 'stopping'
                && lease.leaseExpiresAt > this.now()
                && (lease.privateTools ||
                    (isClaudeSettingsLaunch(lease, lease.authMode)
                        ? Boolean(
                            lease.sandboxUser && lease.profileScope && lease.profileScope === this.config.claudeSettings?.accountScope && this.config.allowedCustomerIds.includes(lease.target.customerId),
                        )
                        : lease.harness === 'codex'
                            && lease.profileScope
                            ? Boolean(
                                this.config.codexSettings?.accountScope === lease.profileScope &&
                                this.config.allowedCustomerIds.includes(lease.target.customerId) &&
                                this.config.profiles.some(
                                    profile =>
                                        profile.profileId === lease.profileId && profile.image === this.config.codexSettings?.image && canonicalHash(profile) === lease.profileHash,
                                ),
                            )
                            : supportsManagedAuthMode(lease, lease.authMode)))
            )
                continue

            try {
                await this.stop(lease, lease.privateTools === true)
            } catch {
                // Keep the reservation until another pass confirms removal.
            }
        }

        const now = this.now()
        const leases = new Map(
            [...this.leases].filter(
                ([, lease]) => lease.phase !== 'stopped' || !lease.clearState || lease.launchExpiresAt === undefined || lease.launchExpiresAt > now,
            ),
        )
        const cancellations = new Map(
            [...this.cancellations].filter(([, entry]) => entry.launchExpiresAt > now),
        )

        if (
            leases.size !== this.leases.size
            || cancellations.size !== this.cancellations.size
        )
            await this.persist(leases, cancellations)
    }
}
