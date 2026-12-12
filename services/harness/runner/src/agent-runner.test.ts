import {
    describe,
    expect,
    it,
    vi,
} from 'vitest'
import { provisionClaudeSettings } from './provision-claude-settings.ts'
import { provisionCodexSettings } from './provision-codex-settings.ts'
import { codexAccountArguments, codexAccountRuntime, codexAccountVolume, codexTranscriptVolume } from './native/codex-account-process.ts'
import { buildSandboxContainerSpec,
    SANDBOX_LABELS,
    sandboxContainerName,
    sandboxInstanceId,
    sandboxVolumeNames,
    type SandboxContainerSpec } from './sandbox/sandbox-container-spec.ts'
import { AgentRunner } from './agent-runner.ts'
import { type TerminalLease } from './native/runner-direct-terminals.ts'
import { AGENT_PRIVATE_SANDBOX_NO_BILLING, CONVERSATION_DEFAULT_PARTICIPANT_ID } from '@lixpi/constants'
import {
    type RunnerControlReply,
    type RunnerTarget,
} from './runner-protocol.ts'
import {
    type RunnerStateRecord,
    type RunnerState,
} from './runner-state.ts'
import {
    type SandboxEngine,
    type SandboxEngineContainer,
} from './sandbox/sandbox-engine.ts'
import {
    type SandboxLaunchRequest,
    SandboxLaunchError,
    type SandboxRunnerConfig,
} from './sandbox/sandbox-types.ts'

class FakeEngine implements SandboxEngine {
    containers = new Map<string, SandboxEngineContainer>()
    specs: SandboxContainerSpec[] = []
    starts: string[] = []
    interrupts: string[] = []
    quiesced: string[] = []
    removals: string[] = []
    stoppedTerminals: string[] = []

    stopDirectTerminal = async (id: string): Promise<void> => void this.stoppedTerminals.push(id)
    removedVolumes: string[] = []
    loseCreateReply = false
    loseStartReply = false
    failedPause = false
    failedRemoval = false
    claudeProfileProbeFailure?: 'claude-sign-in-required' | 'engine-failure'
    directTerminalCreates: Parameters<NonNullable<SandboxEngine['createDirectTerminal']>>[0][] = []
    privateToolRequests: Parameters<NonNullable<SandboxEngine['privateTool']>>[0][] = []
    privateToolCleanups: string[] = []

    claudeProfile = async (settings: NonNullable<SandboxRunnerConfig['claudeSettings']>) => ({
        uid: 123456,
        volume: settings.profilesVolume,
        profile: '9'.repeat(64),
    })

    probeClaudeProfile = async () => {
        if (this.claudeProfileProbeFailure)
            throw new SandboxLaunchError(this.claudeProfileProbeFailure, 'The test profile probe rejected the launch.')
    }

    createDirectTerminal = async (spec: Parameters<NonNullable<SandboxEngine['createDirectTerminal']>>[0]) => {
        this.directTerminalCreates.push(spec)
        this.containers.set(spec.name, {
            id: spec.name,
            state: 'created',
            labels: spec.labels,
        })
    }

    privateTool = async (input: Parameters<NonNullable<SandboxEngine['privateTool']>>[0]) => {
        this.privateToolRequests.push(input)

        return {
            text: 'processed',
            exitCode: 0,
        }
    }

    removePrivateTools = async (_runnerId: string, instanceId: string) => void this.privateToolCleanups.push(instanceId)

    list = async () => Array.from(this.containers.values())

    inspect = async (name: string) => this.containers.get(name) ?? null

    supportsSharedNative = async () => false

    create = async (spec: SandboxContainerSpec) => {
        this.specs.push(spec)
        const labels = Object.fromEntries(spec.createArguments
            .flatMap((argument, index) => argument === '--label' ? [spec.createArguments[index + 1]] : [])
            .map(label => label.split('=')))
        this.containers.set(spec.name, {
            id: spec.name,
            state: 'created',
            labels,
            ...(spec.sharedNative && { sharedNative: {
                id: 'a'.repeat(64),
                name: spec.name,
                state: 'running',
                labels,
                host: 'b'.repeat(12),
                workspace: '/fixture-workspace',
                uid: spec.sharedNative.uid,
                gid: 300_000,
            } }),
        })

        if (this.loseCreateReply) {
            this.loseCreateReply = false

            throw new Error('Engine acknowledgement lost')
        }
    }

    prepareVolumeOwners = async () => {}

    start = async (id: string) => {
        this.starts.push(id)
        const container = this.containers.get(id)

        if (!container)
            throw new Error('Container missing')

        container.state = 'running'

        if (this.loseStartReply) {
            this.loseStartReply = false

            throw new Error('Engine acknowledgement lost')
        }
    }

    pause = async (id: string) => {
        const container = this.containers.get(id)

        if (
            container
            && !this.failedPause
        )
            container.state = 'paused'
    }

    quiesceNative = async (id: string): Promise<void> => {
        const container = this.containers.get(id)!
        this.quiesced.push(id)
        this.containers.set(id, {
            ...container,
            state: 'exited',
        })
    }

    interrupt = async (id: string): Promise<void> => void this.interrupts.push(id)

    remove = async (id: string) => {
        if (this.failedRemoval)
            throw new Error('Engine unavailable')

        this.removals.push(id)
        this.containers.delete(id)
    }

    removeVolumes = async (volumes: SandboxContainerSpec['volumes']) => void this.removedVolumes.push(...volumes.map(volume => volume.name))
}

class MemoryState implements RunnerState {
    private leases: RunnerStateRecord[] = []
    private terminals: TerminalLease[] = []

    loadTerminals = async () => structuredClone(this.terminals)

    saveTerminals = async (leases: TerminalLease[]) => void (this.terminals = structuredClone(leases))

    load = async () => structuredClone(this.leases)

    save = async (leases: RunnerStateRecord[]) => void (this.leases = structuredClone(leases))
}

const fileSelection = (
    resourceId: string,
    access: 'read-only' | 'read-write' = 'read-only',
) => ({
    resourceId,
    revision: 'v1',
    access,
})

const fileResources = [
    ['app', '/projects/app'],
    ['sub', '/projects/app/sub'],
    ['outside', '/elsewhere'],
    ['link', '/projects/untrusted-link'],
    ['private', '/projects/private'],
    ['unstable', '/projects/unstable'],
    ['replaced', '/projects/replaced'],
    ['root', '/projects'],
].map(([resourceId, hostPath]) => ({
    resourceId,
    hostPath,
    revision: 'v1',
    label: resourceId,
    accessModes: ['read-only', 'read-write'] as const,
})).map(resource => ({
    ...resource,
    accessModes: [...resource.accessModes],
}))

const config: SandboxRunnerConfig = {
    runnerId: 'test-runner',
    location: 'customer',
    network: 'agent-sandboxes',
    capacity: 4,
    maxLeaseMs: 10000,
    allowedCustomerIds: ['customer-a'],
    sandboxUser: '1001:1001',
    grantRoots: ['/projects'],
    protectedPaths: ['/projects/private'],
    profiles: [{
        profileId: 'custom-builder',
        fileResources,
        harness: 'custom',
        owner: 'customer',
        customAdapter: {
            version: 1,
            command: ['/adapter'],
        },
        authModes: ['customer-api-key'],
        image: `builder@sha256:${'f'.repeat(64)}`,
        command: ['run'],
        environment: {},
    }],
    limits: {
        memoryBytes: 128 * 1024 * 1024,
        cpus: 1,
        pids: 32,
        tmpBytes: 4 * 1024 * 1024,
    },
    stopTimeoutSeconds: 1,
}

const request = (overrides: Partial<SandboxLaunchRequest> = {}): SandboxLaunchRequest => ({
    launchRequestId: 'launch-a',
    customerId: 'customer-a',
    organizationId: 'org-a',
    workspaceId: 'workspace-a',
    conversationId: 'conversation-a',
    sessionGeneration: 1,
    participantId: 'participant-a',
    profileId: 'custom-builder',
    authMode: 'customer-api-key',
    billingPrincipalId: 'billing-a',
    grants: [],
    ...overrides,
})

const settings: NonNullable<SandboxRunnerConfig['claudeSettings']> = {
    accountScope: 'a'.repeat(64),
    image: `agent-sandbox-claude-code@sha256:${'b'.repeat(64)}`,
    profilesVolume: 'settings-profiles',
    controlVolume: 'settings-control',
}

const claudeProfile: SandboxRunnerConfig['profiles'][number] = {
    owner: 'customer',
    harness: 'claude-code',
    profileId: 'claude',
    image: settings.image,
    environment: { CUSTOM_SERVICE_OPTION: 'ignored-synthetic-option' },
    command: ['ignored-fixed-claude-command'],
    authModes: ['customer-sign-in'],
}

const settingsLaunch = (overrides: Partial<SandboxLaunchRequest> = {}) => request({
    profileId: claudeProfile.profileId,
    authMode: 'customer-sign-in',
    profileScope: settings.accountScope,
    ...overrides,
})

const directTicket = {
    customerId: 'customer-a',
    profileScope: settings.accountScope,
    requestId: 'terminal-a',
    launchExpiresAt: 10000,
}

const target = (payload: SandboxLaunchRequest): RunnerTarget => ({
    instanceId: sandboxInstanceId(payload.customerId, payload.launchRequestId),
    customerId: payload.customerId,
    organizationId: payload.organizationId,
    workspaceId: payload.workspaceId,
    conversationId: payload.conversationId,
    sessionGeneration: payload.sessionGeneration,
    participantId: payload.participantId,
})

const launch = (runner: AgentRunner, payload = request(), leaseExpiresAt = 5000): Promise<RunnerControlReply> =>
    runner.control({
        kind: 'launch',
        request: payload,
        leaseExpiresAt,
        launchExpiresAt: 10_000,
    })

const codexImage = `agent-sandbox-codex@sha256:${'c'.repeat(64)}`

describe('Native Settings workload images', () => {
    it('keeps Claude Code and Codex on separate images while moving each harness independently', () => {
        const combined = `agent-sandbox@sha256:${'d'.repeat(64)}`
        const original = provisionCodexSettings(
            {
                ...config,
                claudeSettings: {
                    ...settings,
                    image: combined,
                },
                profiles: [
                    ...config.profiles,
                    {
                        ...claudeProfile,
                        image: combined,
                    },
                ],
            },
            codexImage,
            'codex-local',
        )
        const claude = provisionClaudeSettings(
            original,
            settings.image,
        )

        expect(claude.claudeSettings).toEqual(settings)
        expect(claude.profiles.find(profile => profile.harness === 'claude-code')?.image).toBe(settings.image)
        expect(claude.profiles.find(profile => profile.harness === 'codex')?.image).toBe(codexImage)
        expect(claude.codexSettings?.image).toBe(codexImage)
        expect(claude.profiles[0]).toEqual(config.profiles[0])
        expect(provisionClaudeSettings(
            claude,
            settings.image,
        )).toEqual(claude)
        expect(() => provisionClaudeSettings(
            claude,
            codexImage,
        )).toThrow()
        expect(() => provisionCodexSettings(
            claude,
            settings.image,
            'codex-local',
        )).toThrow()
        expect(() => provisionClaudeSettings(
            config,
            settings.image,
        )).toThrow()
    })
})

describe('Codex Settings subscription launches', () => {
    it('provisions the authorized account idempotently and isolates the remote workspace from transcript and account credentials', () => {
        const original = {
            ...config,
            claudeSettings:settings,
        }
        const updated = provisionCodexSettings(original,codexImage,'codex-local')
        expect(updated.profiles[0]).toEqual(original.profiles[0])
        expect(provisionCodexSettings(updated,codexImage,'codex-local')).toEqual(updated)
        expect(() => provisionCodexSettings(original,codexImage,'custom-builder')).toThrow()
        expect(() => provisionCodexSettings(original,settings.image,'codex-local')).toThrow()
        const profile = updated.profiles[1]
        const selected = settingsLaunch({profileId:profile.profileId})
        const instanceId = target(selected).instanceId
        const actor = {
            customerId:selected.customerId,
            profileScope:selected.profileScope!,
        }
        const volume = codexAccountVolume(updated.runnerId,actor).name
        const transcript = codexTranscriptVolume(instanceId)
        const spec = buildSandboxContainerSpec({
            config:updated,
            profile,
            request:selected,
            grants:[],
            mcpRelayDirectory:'/relay',
        })
        expect(spec.createArguments).toContain('exec-server')
        expect(spec.createArguments.join(' ')).not.toContain(volume)
        expect(spec.createArguments.join(' ')).not.toContain(transcript)
        expect(spec.createArguments).toContain('type=bind,source=/relay,target=/run/lixpi-mcp,bind-recursive=disabled,readonly')
        expect(codexAccountVolume(updated.runnerId,{
            ...actor,
            profileScope:'c'.repeat(64),
        }).name).not.toBe(volume)
        expect(() => codexAccountRuntime(updated,{
            ...actor,
            profileScope:'c'.repeat(64),
        })).toThrow()
        const arguments_ = codexAccountArguments({
            ...codexAccountRuntime(updated,actor),
            relay:true,
        },'',instanceId,'e'.repeat(64))
        expect(arguments_).toContain(`container:${'e'.repeat(64)}`)
        expect(arguments_.join(' ')).toContain(volume)
        expect(arguments_.join(' ')).toContain(transcript)
        expect(arguments_.join(' ')).not.toContain('target=/run/lixpi-mcp')
        expect(arguments_).toContain('features.multi_agent_v2.disable_native_tools=true')
        expect(codexAccountArguments({
            ...codexAccountRuntime(updated,actor),
            relay:true,
            nativeSubagents:true,
        },'',instanceId,'e'.repeat(64))).toContain('features.multi_agent_v2.disable_native_tools=false')
        expect(arguments_.slice(-4)).toEqual([
            '--config',
            'mcp_servers.lixpi.environment_id="workspace"',
            '--config',
            'mcp_servers.lixpi.cwd="/workspace"',
        ])
    })
})

describe('Claude Settings subscription launches', () => {
    it('mounts only the authorized account slice and excludes provider API keys', async () => {
        const {
            runner,
            engine,
        } = await setup({
            claudeSettings: settings,
            profiles: [claudeProfile],
        })
        const selected = settingsLaunch()
        await expect(launch(runner, selected)).resolves.toMatchObject({
            ok: true,
            instance: { authMode: 'customer-sign-in' },
        })
        expect(engine.specs).toHaveLength(1)
        const spec = engine.specs[0]
        expect(spec.sandboxUser).toBe('123456:123456')
        expect(spec.createArguments).toContain(
            `type=volume,source=${settings.profilesVolume},target=/var/lib/lixpi-claude-profile,volume-subpath=profiles/${'9'.repeat(64)},volume-nocopy`,
        )
        expect(spec.createArguments.join(' ')).not.toMatch(/ANTHROPIC_API_KEY|CUSTOM_SERVICE_OPTION|provider-key|settings-control|\/var\/lib\/lixpi-interactive/)
        await expect(runner.nativeCandidates()).resolves.toMatchObject([{
            sandboxUser: '123456:123456',
            authMode: 'customer-sign-in',
        }])
        await expect(runner.controlTerminal({
            kind: 'terminal-start',
            ...directTicket,
            mode: 'login',
        })).resolves.toEqual({
            ok: false,
            code: 'busy',
        })
    })

    it('keeps the confirmed unsigned account scoped to its failed launch, including on stop', async () => {
        const {
            runner,
            engine,
        } = await setup({
            claudeSettings: settings,
            profiles: [claudeProfile],
        })
        const selected = settingsLaunch()
        const instanceTarget = target(selected)

        await launch(runner, selected)
        await expect(runner.recordClaudeSignInRequired({
            ...instanceTarget,
            customerId: 'another-customer',
        })).rejects.toThrow('not recorded in this session')
        const inspection = await runner.control({
            kind: 'inspect',
            target: instanceTarget,
        })
        expect(inspection.ok).toBe(true)
        expect(inspection.instance?.nativePreparationFailure).toBeUndefined()
        await runner.recordClaudeSignInRequired(instanceTarget)
        expect(await runner.nativeCandidates()).toEqual([])
        await expect(launch(runner, selected)).resolves.toMatchObject({
            ok: true,
            instance: { nativePreparationFailure: 'claude-sign-in-required' },
        })
        expect(engine.specs).toHaveLength(1)
        await expect(runner.control({
            kind: 'stop',
            target: instanceTarget,
        })).resolves.toMatchObject({
            ok: true,
            instance: {
                availability: 'stopped',
                nativePreparationFailure: 'claude-sign-in-required',
            },
        })
    })

    it('rejects another account scope or unavailable native login without creating a container', async () => {
        const {
            runner,
            engine,
        } = await setup({
            claudeSettings: settings,
            profiles: [claudeProfile],
        })
        await expect(launch(runner, settingsLaunch({ profileScope: 'b'.repeat(64) }))).resolves.toMatchObject({
            ok: false,
            code: 'auth-mode-unavailable',
        })

        for (const code of ['claude-sign-in-required', 'engine-failure'] as const) {
            engine.claudeProfileProbeFailure = code
            await expect(launch(runner, settingsLaunch())).resolves.toMatchObject({
                ok: false,
                code,
            })
        }

        expect(engine.specs).toHaveLength(0)
    })

    it('reads the scoped account during a login and distinguishes signed-out from probe failure', async () => {
        const {
            runner,
            engine,
        } = await setup({ claudeSettings: settings })
        const owner = {
            kind: 'claude-account',
            customerId: directTicket.customerId,
            profileScope: settings.accountScope,
            requestId: 'a'.repeat(64),
        } as const
        await runner.controlTerminal({
            ...directTicket,
            kind: 'terminal-start',
            mode: 'login',
        })
        await expect(runner.controlClaudeAccount(owner)).resolves.toMatchObject({
            ok: true,
            state: 'signed-in',
        })
        engine.claudeProfileProbeFailure = 'claude-sign-in-required'
        await expect(runner.controlClaudeAccount(owner)).resolves.toMatchObject({
            ok: true,
            state: 'signed-out',
        })
        engine.claudeProfileProbeFailure = 'engine-failure'
        await expect(runner.controlClaudeAccount(owner)).resolves.toEqual({
            ok: false,
            code: 'unavailable',
        })
        await expect(runner.controlClaudeAccount({
            ...owner,
            customerId: 'other',
        })).resolves.toEqual({
            ok: false,
            code: 'unavailable',
        })
        expect(engine.stoppedTerminals).toEqual([])
    })

    it('shares capacity and replays one on-demand terminal across runner restart', async () => {
        const {
            runner,
            engine,
            createRunner,
        } = await setup({
            claudeSettings: settings,
            capacity: 1,
        })
        const initial = {
            kind: 'terminal-start',
            ...directTicket,
            mode: 'session',
        } as const
        const accepted = await runner.controlTerminal(initial)
        expect(accepted).toMatchObject({
            ok: true,
            state: 'starting',
        })
        expect(runner.inventory().freeSlots).toBe(0)
        const restarted = await createRunner()
        await expect(restarted.controlTerminal(initial)).resolves.toEqual(accepted)
        expect(engine.directTerminalCreates).toHaveLength(1)
        await expect(restarted.controlTerminal({
            kind: 'terminal-cancel',
            ...directTicket,
        })).resolves.toMatchObject({
            ok: true,
            state: 'stopped',
        })
        expect(engine.stoppedTerminals).toHaveLength(1)
        expect(restarted.inventory().freeSlots).toBe(1)
    })

    it('frees the reserved slot immediately when the Settings workload image cannot start', async () => {
        const {
            runner,
            engine,
        } = await setup({
            claudeSettings: settings,
            capacity: 1,
        })
        vi.spyOn(engine, 'claudeProfile').mockRejectedValueOnce(new Error('image missing'))
        const start = {
            kind: 'terminal-start',
            ...directTicket,
            mode: 'login',
        } as const
        await expect(runner.controlTerminal(start)).resolves.toEqual({
            ok: false,
            code: 'unavailable',
        })
        expect(runner.inventory().freeSlots).toBe(1)
        await expect(runner.controlTerminal(start)).resolves.toMatchObject({
            ok: true,
            state: 'stopped',
        })
        await expect(runner.controlTerminal({
            ...start,
            requestId: 'b'.repeat(64),
        })).resolves.toMatchObject({
            ok: true,
            state: 'starting',
        })
    })

    it('durably fences cancellation that arrives before the start', async () => {
        const {
            runner,
            engine,
            createRunner,
        } = await setup({ claudeSettings: settings })
        const stopped = await runner.controlTerminal({
            kind: 'terminal-cancel',
            ...directTicket,
        })
        expect(stopped).toMatchObject({
            ok: true,
            state: 'stopped',
        })
        const restarted = await createRunner()
        await expect(restarted.controlTerminal({
            kind: 'terminal-start',
            ...directTicket,
            mode: 'login',
        })).resolves.toEqual(stopped)
        expect(engine.directTerminalCreates).toHaveLength(0)
    })
})

const setup = async (overrides: Partial<SandboxRunnerConfig> = {}, relay = false) => {
    const engine = new FakeEngine()
    const store = new MemoryState()
    let now = 1000
    const fresh = async () => {
        const runner = new AgentRunner(
            {
                ...config,
                ...overrides,
            },
            {
                engine,
                store,
                terminalState: store,
                workspaceFilesystem: {
                    socketPath: id => `/runner/fs/${id}`,
                    mount: async target => `/runner/fs/${target.instanceId}`,
                    control: async () => [],
                    lease: async () => {},
                    stop: async () => {},
                },
                ...(relay && { mcpRelays: {
                    mount: async () => '/runner-state/fixture-relay',
                    cleanup: async () => {},
                } }),
                resolvePath: async path => path === '/projects/untrusted-link' ? '/elsewhere' : path,
                readSourceIdentity: async path => {
                    if (path === '/projects/unstable')
                        return null

                    return path === '/projects/replaced' ? String(engine.specs.length) : path
                },
                now: () => now,
            },
        )
        await runner.initialize()
        runner.setEnrolled(true)

        return runner
    }

    return {
        engine,
        createRunner: fresh,
        store,
        runner: await fresh(),
        setTime: (value: number) => void (now = value),
    }
}

describe('agent runner', () => {
    it('keeps controller provider keys out of native workloads', async () => {
        vi.stubEnv('GOOGLE_API_KEY', 'sample-controller-key')

        try {
            const {
                runner,
                engine,
            } = await setup()
            expect(await launch(runner)).toMatchObject({ ok: true })
            expect(engine.specs[0].createArguments.join(' ')).not.toContain('GOOGLE_API_KEY')
            expect(engine.specs[0].createArguments.join(' ')).not.toContain('sample-controller-key')
        } finally {
            vi.unstubAllEnvs()
        }
    })

    it('keeps another instance reachable and reserves capacity during a slow launch', async () => {
        const {
            runner,
            engine,
        } = await setup({ capacity: 2 })
        const original = request()
        const child = request({
            launchRequestId: 'launch-b',
            participantId: 'participant-b',
        })
        expect(await launch(runner, original)).toMatchObject({ ok: true })

        const preparing = Promise.withResolvers<void>()
        const resume = Promise.withResolvers<void>()
        const list = engine.list
        engine.list = async () => {
            preparing.resolve()
            await resume.promise

            return await list()
        }
        const launched = launch(runner, child)
        await preparing.promise
        const replay = launch(runner, child)
        let control: RunnerControlReply[] | undefined
        const responses = (async () => {
            control = await Promise.all([
                runner.control({
                    kind: 'inspect',
                    target: target(original),
                }),
                runner.control({
                    kind: 'renew',
                    target: target(original),
                    leaseExpiresAt: 7000,
                }),
                launch(runner, request({
                    launchRequestId: 'launch-c',
                    participantId: 'participant-c',
                })),
            ])
        })()

        try {
            await vi.waitFor(() => expect(control).toMatchObject([
                {
                    ok: true,
                    instance: { state: 'running' },
                },
                {
                    ok: true,
                    instance: { leaseExpiresAt: 7000 },
                },
                {
                    ok: false,
                    code: 'capacity-exhausted',
                },
            ]))
            expect(runner.inventory()).toMatchObject({
                activeInstances: 2,
                freeSlots: 0,
            })
            expect(engine.starts).toHaveLength(1)
        } finally {
            resume.resolve()
            await responses
        }

        const result = await launched
        expect(result).toMatchObject({
            ok: true,
            instance: target(child),
        })
        expect(await replay).toEqual(result)
        expect(engine.starts).toHaveLength(2)
    })

    it('waits for cancelled preparation to settle and confirms stop without starting the sandbox', async () => {
        const {
            runner,
            engine,
        } = await setup()
        const preparing = Promise.withResolvers<void>()
        const resume = Promise.withResolvers<void>()
        engine.prepareVolumeOwners = async () => {
            preparing.resolve()
            await resume.promise
        }
        const payload = request()
        const launched = launch(runner, payload)
        await preparing.promise
        const stopped = runner.control({
            kind: 'stop',
            target: target(payload),
        })
        resume.resolve()

        expect(await launched).toMatchObject({
            ok: false,
            code: 'launch-cancelled',
        })
        expect(await stopped).toMatchObject({
            ok: true,
            instance: {
                availability: 'stopped',
                state: 'missing',
            },
        })
        expect(engine.starts).toHaveLength(0)
        expect(engine.containers.size).toBe(0)
    })

    it('rejects a nested launch if its parent stops during volume preparation', async () => {
        const {
            runner,
            engine,
        } = await setup()
        const original = request()
        expect(await launch(runner, original)).toMatchObject({ ok: true })

        const binding = {
            customProtocolVersion: 1 as const,
            supportedOperations: ['prompt'],
            nativeResumeHandle: 'parent-thread',
        }
        runner.setNativeBinding(target(original), binding)
        expect(await runner.control({
            kind: 'bind',
            target: target(original),
            binding,
        })).toMatchObject({ ok: true })

        const preparing = Promise.withResolvers<void>()
        const resume = Promise.withResolvers<void>()
        engine.prepareVolumeOwners = async () => {
            preparing.resolve()
            await resume.promise
        }
        const child = request({
            launchRequestId: 'launch-child',
            participantId: 'participant-child',
            parentInstanceId: target(original).instanceId,
        })
        const launched = launch(runner, child)
        await preparing.promise
        let stop: RunnerControlReply | undefined
        const stopped = async (): Promise<void> => void (stop = await runner.control({
            kind: 'stop',
            target: target(original),
        }))
        const stopping = stopped()

        try {
            await Promise.resolve()
            expect(stop).toBeUndefined()
            resume.resolve()
            await stopping
            expect(stop).toMatchObject({
                ok: true,
                instance: { availability: 'stopped' },
            })
        } finally {
            resume.resolve()
            await stopping
        }

        expect(await launched).toMatchObject({
            ok: false,
            code: 'parent-unavailable',
        })
        expect(engine.starts).toEqual([sandboxContainerName(target(original).instanceId)])
    })

    it('stops a child whose parent exits while the child start is in flight', async () => {
        const {
            runner,
            engine,
        } = await setup()
        const original = request()
        expect(await launch(runner, original)).toMatchObject({ ok: true })

        const binding = {
            customProtocolVersion: 1 as const,
            supportedOperations: ['prompt'],
            nativeResumeHandle: 'parent-thread',
        }
        runner.setNativeBinding(target(original), binding)
        expect(await runner.control({
            kind: 'bind',
            target: target(original),
            binding,
        })).toMatchObject({ ok: true })

        const starting = Promise.withResolvers<void>()
        const resume = Promise.withResolvers<void>()
        engine.start = async id => {
            engine.starts.push(id)
            const container = engine.containers.get(id)

            if (!container)
                throw new Error('Container missing')

            container.state = 'running'
            starting.resolve()
            await resume.promise
        }

        const child = request({
            launchRequestId: 'launch-child',
            participantId: 'participant-child',
            parentInstanceId: target(original).instanceId,
        })
        const launched = launch(runner, child)
        await starting.promise
        let stopSettled = false
        const stopped = async (): Promise<RunnerControlReply> => {
            const reply = await runner.control({
                kind: 'stop',
                target: target(original),
            })
            stopSettled = true

            return reply
        }
        const stopping = stopped()

        await Promise.resolve()
        expect(stopSettled).toBe(false)
        resume.resolve()

        expect(await launched).toMatchObject({
            ok: false,
            code: 'parent-unavailable',
        })
        expect(await stopping).toMatchObject({
            ok: true,
            instance: { availability: 'stopped' },
        })
        expect(engine.containers.has(sandboxContainerName(target(child).instanceId))).toBe(false)
    })

    it('isolates built-in private scratch and rejects duplicate effects after restart', async () => {
        const {
            runner,
            createRunner,
            engine,
        } = await setup({
            location: 'lixpi-hosted',
            capacity: 1,
            grantRoots: [],
            profiles: [{
                profileId: 'private-text',
                harness: 'lixpi',
                owner: 'lixpi',
                authModes: ['lixpi-metered'],
                image: `scratch@sha256:${'a'.repeat(64)}`,
                command: [],
                environment: {},
                privateTools: true,
            }],
        })
        const payload = request({
            launchRequestId: 'b'.repeat(64),
            profileId: 'private-text',
            authMode: 'lixpi-metered',
            billingPrincipalId: AGENT_PRIVATE_SANDBOX_NO_BILLING,
            participantId: CONVERSATION_DEFAULT_PARTICIPANT_ID,
            privateTools: true,
        })
        expect(runner.inventory().profiles).toEqual([])
        expect(await launch(runner, {
            ...payload,
            privateTools: false,
        })).toMatchObject({ ok: false })
        expect(await launch(runner, {
            ...payload,
            customerId: 'customer-b',
        })).toMatchObject({
            ok: false,
            code: 'tenant-mismatch',
        })
        const release = runner.acquireBuiltInSlot(payload.launchRequestId)
        expect(release).toBeTypeOf('function')
        expect(runner.inventory()).toMatchObject({
            activeInstances: 1,
            freeSlots: 0,
        })
        expect(await launch(runner, {
            ...payload,
            launchRequestId: 'c'.repeat(64),
        })).toMatchObject({
            ok: false,
            code: 'capacity-exhausted',
        })
        expect(await launch(runner, payload)).toMatchObject({ ok: true })
        expect(runner.inventory()).toMatchObject({
            activeInstances: 1,
            freeSlots: 0,
        })
        expect(runner.acquireBuiltInSlot()).toBeUndefined()
        expect(runner.acquireBuiltInSlot(payload.launchRequestId)).toBeUndefined()
        const spec = engine.specs[0]
        const network = spec.createArguments.indexOf('--network')
        expect(spec.createArguments[network + 1]).toBe('none')
        expect(spec.volumes).toHaveLength(1)
        expect(spec.createArguments.filter(value => value === '--mount')).toHaveLength(1)

        const control = {
            kind: 'private-tool' as const,
            target: target(payload),
            operationId: 'a'.repeat(64),
            expiresAt: 3000,
            operation: {
                kind: 'script' as const,
                script: 'wc -l < input.txt',
                input: 'one\ntwo\n',
            },
        }
        expect(await runner.control({
            ...control,
            target: {
                ...control.target,
                sessionGeneration: 2,
            },
        })).toMatchObject({
            ok: false,
            code: 'instance-unknown',
        })
        expect(await runner.control({
            ...control,
            expiresAt: 6000,
        })).toMatchObject({
            ok: false,
            code: 'invalid-request',
        })
        expect(await runner.control(control)).toMatchObject({
            ok: true,
            privateTool: {
                text: 'processed',
                exitCode: 0,
            },
        })
        release?.()
        const restarted = await createRunner()
        expect(restarted.acquireBuiltInSlot()).toBeUndefined()
        const releaseResumed = restarted.acquireBuiltInSlot(payload.launchRequestId)
        expect(releaseResumed).toBeTypeOf('function')
        expect(restarted.inventory()).toMatchObject({
            activeInstances: 1,
            freeSlots: 0,
        })
        expect(await restarted.control(control)).toMatchObject({ ok: false })
        expect(engine.privateToolRequests).toHaveLength(1)
        expect(await restarted.control({
            kind: 'stop',
            target: control.target,
            clearState: true,
        })).toMatchObject({ ok: true })
        expect(engine.privateToolCleanups).toEqual([control.target.instanceId])
        expect(engine.removedVolumes).toEqual([spec.volumes[0].name])
        expect(restarted.inventory().freeSlots).toBe(0)
        releaseResumed?.()
        expect(restarted.inventory().freeSlots).toBe(1)
    })

    it('shares slots between built-in turns and native participants and respects drain', async () => {
        const { runner } = await setup({ capacity: 1 })
        const release = runner.acquireBuiltInSlot()
        expect(release).toBeTypeOf('function')
        expect(await launch(runner)).toMatchObject({
            ok: false,
            code: 'capacity-exhausted',
        })

        release?.()
        const next = request({ launchRequestId: 'another-launch' })
        expect(await launch(runner, next)).toMatchObject({ ok: true })
        expect(runner.acquireBuiltInSlot()).toBeUndefined()
        await runner.control({
            kind: 'stop',
            target: target(next),
        })

        const admitted = runner.acquireBuiltInSlot()
        expect(admitted).toBeTypeOf('function')
        runner.drain()
        expect(runner.inventory()).toMatchObject({
            accepting: false,
            drained: false,
        })
        admitted?.()
        expect(runner.inventory()).toMatchObject({
            accepting: false,
            drained: true,
        })
        expect(runner.acquireBuiltInSlot()).toBeUndefined()
    })

    it('rejects metered native launch before looking up credentials or creating a sandbox', async () => {
        const {
            runner,
            engine,
        } = await setup({
            profiles: [{
                ...config.profiles[0],
                customAdapter: undefined,
                harness: 'codex',
                owner: 'lixpi',
                authModes: ['lixpi-metered', 'customer-api-key'],
            }],
        })
        expect(runner.inventory().profiles[0].authModes).toEqual(['customer-api-key'])
        expect(await launch(runner, request({ authMode: 'lixpi-metered' }))).toMatchObject({
            ok: false,
            code: 'auth-mode-unavailable',
        })
        expect(engine.specs).toHaveLength(0)
    })

    it('cancels a launch before it reaches the engine and expires only its immutable replay window', async () => {
        const {
            runner,
            engine,
            createRunner,
            setTime,
            store,
        } = await setup()
        const payload = request()
        const receipt = {
            kind: 'stop' as const,
            target: target(payload),
            clearState: true,
            cancellation: {
                launchRequestId: payload.launchRequestId,
                launchExpiresAt: 10_000,
            },
        }
        expect(await runner.control(receipt)).toMatchObject({
            ok: true,
            cancellation: { target: target(payload) },
        })
        expect(await runner.control(receipt)).toMatchObject({ ok: true })
        const restarted = await createRunner()
        expect(await launch(restarted, payload)).toMatchObject({
            ok: false,
            code: 'launch-cancelled',
        })
        expect(await store.load()).toHaveLength(1)
        expect(engine.starts).toHaveLength(0)

        setTime(10_001)
        await restarted.maintain()
        expect(await store.load()).toHaveLength(0)
        expect(await launch(restarted, payload, 12_000)).toMatchObject({
            ok: false,
            code: 'launch-expired',
        })
        expect(await restarted.control(receipt)).toMatchObject({ ok: true })
        expect(engine.starts).toHaveLength(0)
    })

    it('stops an existing launch and never recreates it from a retained launch envelope after clear', async () => {
        const {
            runner,
            engine,
            setTime,
            store,
        } = await setup()
        const payload = request()
        expect(await launch(runner, payload)).toMatchObject({ ok: true })
        const receipt = {
            kind: 'stop' as const,
            target: target(payload),
            clearState: true,
            cancellation: {
                launchRequestId: payload.launchRequestId,
                launchExpiresAt: 10_000,
            },
        }
        expect(await runner.control(receipt)).toMatchObject({
            ok: true,
            instance: { availability: 'stopped' },
        })
        expect(await launch(runner, payload)).toMatchObject({
            ok: true,
            instance: { availability: 'stopped' },
        })

        setTime(10_001)
        await runner.maintain()
        expect(await store.load()).toHaveLength(0)
        expect(await launch(runner, payload, 12_000)).toMatchObject({
            ok: false,
            code: 'launch-expired',
        })
        expect(engine.starts).toHaveLength(1)
    })

    it('binds managed harness availability only to independently verified native metadata', async () => {
        const { runner } = await setup({
            profiles: [{
                ...config.profiles[0],
                customAdapter: undefined,
                profileId: 'codex',
                harness: 'codex',
                owner: 'lixpi',
                authModes: ['customer-sign-in'],
            }],
        })
        const payload = request({
            profileId: 'codex',
            authMode: 'customer-sign-in',
        })
        const instanceTarget = target(payload)
        const binding = {
            modelId: 'fixture-model',
            nativeResumeHandle: 'native-thread',
            supportedOperations: ['prompt'],
        }
        expect(await launch(runner, payload)).toMatchObject({
            ok: true,
            instance: { availability: 'starting' },
        })
        expect(await runner.control({
            kind: 'bind',
            target: instanceTarget,
            binding,
        })).toMatchObject({ ok: false })
        runner.setNativeBinding(instanceTarget, binding)
        expect(await runner.control({
            kind: 'inspect',
            target: instanceTarget,
        })).toMatchObject({
            ok: true,
            instance: {
                availability: 'starting',
                nativeBinding: binding,
            },
        })
        expect(await runner.control({
            kind: 'bind',
            target: instanceTarget,
            binding,
        })).toMatchObject({
            ok: true,
            instance: {
                availability: 'ready',
                binding,
            },
        })
        runner.setNativeBinding(instanceTarget)
        expect(await runner.control({
            kind: 'inspect',
            target: instanceTarget,
        })).toMatchObject({
            ok: true,
            instance: { availability: 'starting' },
        })
    })

    it('fences a native restart until the same instance and resume handle are verified', async () => {
        const {
            runner,
            engine,
        } = await setup({
            profiles: [claudeProfile],
            claudeSettings: settings,
        })
        const payload = settingsLaunch()
        const instanceTarget = target(payload)
        const starting = {
            kind: 'restart-native' as const,
            target: instanceTarget,
            restartEpoch: 7,
            nativeSubagents: true,
        }
        const managed = {
            modelId: 'fixture-model',
            nativeResumeHandle: 'original-chat',
            supportedOperations: ['prompt'],
            nativeDelegation: {
                control: 'supported' as const,
                observation: 'unsupported' as const,
                effectiveMode: 'managed-only' as const,
            },
        }
        const allowed = {
            ...managed,
            nativeDelegation: {
                ...managed.nativeDelegation,
                effectiveMode: 'native-allowed' as const,
            },
        }
        expect(await launch(runner, payload)).toMatchObject({ ok: true })
        runner.setNativeBinding(instanceTarget, managed)
        expect(await runner.control({
            kind: 'bind',
            target: instanceTarget,
            binding: managed,
        })).toMatchObject({ ok: true })

        expect(await runner.control(starting)).toMatchObject({
            ok: false,
            code: 'native-busy',
        })
        const exit = Promise.withResolvers<boolean>()
        const stop = vi.fn(async () => await exit.promise)
        const guard = vi.fn(() => ({ stop }))
        runner.setNativeRestartGuard(guard)

        expect(await runner.control(starting)).toMatchObject({
            ok: true,
            instance: {
                availability: 'starting',
                restartEpoch: 7,
                instanceId: instanceTarget.instanceId,
            },
        })
        expect(await runner.control(starting)).toMatchObject({
            ok: true,
            instance: { restartEpoch: 7 },
        })
        expect(await runner.control({
            ...starting,
            nativeSubagents: false,
        })).toMatchObject({
            ok: false,
            code: 'restart-stale',
        })
        expect(() => runner.setNativeBinding(instanceTarget, allowed)).toThrow()
        expect(stop).toHaveBeenCalledOnce()

        const [before] = await runner.nativeCandidates()
        expect(before).toMatchObject({
            restartPendingStop: true,
            resumeHandle: 'original-chat',
        })
        exit.resolve(true)
        await vi.waitFor(async () => expect((await runner.nativeCandidates())[0].restartPendingStop).toBeUndefined())
        const [after] = await runner.nativeCandidates()
        expect(after.containerId).toBe(before.containerId)
        expect(after.resumeHandle).toBe('original-chat')
        expect(after.nativeSubagents).toBe(true)
        expect(() => runner.setNativeBinding(instanceTarget, {
            ...allowed,
            nativeResumeHandle: 'new-chat',
        })).toThrow()
        runner.setNativeBinding(instanceTarget, allowed)
        expect(await runner.control({
            kind: 'bind',
            target: instanceTarget,
            binding: allowed,
        })).toMatchObject({
            ok: true,
            instance: {
                availability: 'ready',
                restartEpoch: 7,
                binding: allowed,
            },
        })
        expect(await runner.control(starting)).toMatchObject({
            ok: true,
            instance: {
                availability: 'ready',
                restartEpoch: 7,
            },
        })
        expect(await runner.control({
            ...starting,
            restartEpoch: 6,
        })).toMatchObject({
            ok: false,
            code: 'restart-stale',
        })
        expect(guard).toHaveBeenCalledOnce()
        expect(engine.containers.size).toBe(1)
    })

    it('quiesces the confirmed busy runtime without removing its container, volumes or resume handle', async () => {
        const {
            runner,
            engine,
        } = await setup({
            profiles: [claudeProfile],
            claudeSettings: settings,
        })
        const payload = settingsLaunch()
        const instanceTarget = target(payload)
        const request = {
            kind: 'restart-native' as const,
            target: instanceTarget,
            restartEpoch: 2,
            nativeSubagents: true,
        }
        const binding = {
            modelId: 'fixture-model',
            nativeResumeHandle: 'existing-claude-chat',
            supportedOperations: ['prompt', 'mcp'],
            nativeDelegation: {
                control: 'supported' as const,
                observation: 'unsupported' as const,
                effectiveMode: 'managed-only' as const,
            },
        }
        const bound = {
            ...binding,
            supportedOperations: ['prompt'],
        }
        expect(await launch(runner, payload)).toMatchObject({ ok: true })
        runner.setNativeBinding(instanceTarget, bound)
        expect(await runner.control({
            kind: 'bind',
            target: instanceTarget,
            binding: bound,
        })).toMatchObject({ ok: true })
        const stop = vi.fn(async () => true)
        runner.setNativeRestartGuard((_target, _container, _epoch, interrupt) => interrupt ? { stop } : undefined)

        expect(await runner.control(request)).toMatchObject({
            ok: false,
            code: 'native-busy',
        })
        expect(engine.quiesced).toEqual([])
        const [before] = await runner.nativeCandidates()
        const interrupted = {
            ...request,
            interruptActive: true as const,
        }
        expect(await runner.control(interrupted)).toMatchObject({
            ok: true,
            instance: { restartEpoch: 2 },
        })

        await vi.waitFor(async () => expect(await runner.control(interrupted)).toMatchObject({
            ok: true,
            instance: {
                restartEpoch: 2,
                restartQuiesced: true,
                restartContainerId: before.containerId,
                restartResumeHandle: binding.nativeResumeHandle,
            },
        }))
        expect(await runner.control(request)).toMatchObject({
            ok: false,
            code: 'restart-stale',
        })
        expect(stop).toHaveBeenCalledOnce()
        expect(engine.quiesced).toEqual([before.containerId])
        expect(engine.starts).toEqual([before.containerId, before.containerId])
        expect(engine.specs).toHaveLength(1)
        expect(engine.removals).toEqual([])
        expect(engine.removedVolumes).toEqual([])
        expect((await runner.nativeCandidates())[0]).toMatchObject({
            containerId: before.containerId,
            resumeHandle: bound.nativeResumeHandle,
            nativeSubagents: true,
        })
    })

    it('keeps the native subagent choice in the launch identity and binds only a matching mode', async () => {
        const { runner } = await setup({
            profiles: [
                config.profiles[0],
                {
                    ...config.profiles[0],
                    customAdapter: undefined,
                    profileId: 'codex',
                    harness: 'codex',
                    owner: 'lixpi',
                    authModes: ['customer-sign-in'],
                },
            ],
        })
        const enabled = request({
            profileId: 'codex',
            authMode: 'customer-sign-in',
            nativeSubagents: true,
        })
        const enabledTarget = target(enabled)
        const managedOnly = {
            modelId: 'fixture-model',
            nativeResumeHandle: 'native-thread',
            supportedOperations: ['prompt'],
            nativeDelegation: {
                control: 'unknown' as const,
                observation: 'unsupported' as const,
                effectiveMode: 'managed-only' as const,
            },
        }
        const allowed = {
            ...managedOnly,
            nativeDelegation: {
                control: 'unknown' as const,
                observation: 'unsupported' as const,
                effectiveMode: 'native-allowed' as const,
            },
        }

        expect(await launch(runner, enabled)).toMatchObject({ ok: true })
        expect(await launch(runner, {
            ...enabled,
            nativeSubagents: false,
        })).toMatchObject({
            ok: false,
            code: 'launch-request-conflict',
        })
        await expect(runner.nativeCandidates()).resolves.toMatchObject([{ nativeSubagents: true }])
        expect(() => runner.setNativeBinding(enabledTarget, managedOnly)).toThrow()
        runner.setNativeBinding(enabledTarget, allowed)
        expect(await runner.control({
            kind: 'bind',
            target: enabledTarget,
            binding: allowed,
        })).toMatchObject({
            ok: true,
            instance: { binding: { nativeDelegation: allowed.nativeDelegation } },
        })

        const disabled = request({
            launchRequestId: 'launch-b',
            profileId: 'codex',
            authMode: 'customer-sign-in',
        })
        expect(await launch(runner, disabled)).toMatchObject({ ok: true })
        expect(() => runner.setNativeBinding(target(disabled), allowed)).toThrow()
        expect(() => runner.setNativeBinding(target(disabled), {
            ...managedOnly,
            nativeDelegation: {
                control: 'maybe',
                observation: 'unsupported',
            } as never,
        })).toThrow()
        runner.setNativeBinding(target(disabled), managedOnly)

        expect(await launch(runner, request({
            launchRequestId: 'launch-c',
            nativeSubagents: true,
        }))).toMatchObject({
            ok: false,
            code: 'invalid-request',
        })
        expect(await launch(runner, request({
            launchRequestId: 'launch-d',
            nativeSubagents: 'yes' as never,
        }))).toMatchObject({
            ok: false,
            code: 'invalid-request',
        })
    })

    it('accepts a managed MCP binding only for a sandbox with an opt-in relay', async () => {
        const payload = request({
            profileId: 'codex',
            authMode: 'customer-sign-in',
        })
        const instanceTarget = target(payload)
        const binding = {
            modelId: 'fixture-model',
            supportedOperations: ['prompt', 'mcp'],
        }

        for (const mcpRelay of [false, true]) {
            const { runner } = await setup({
                profiles: [{
                    ...config.profiles[0],
                    customAdapter: undefined,
                    profileId: 'codex',
                    harness: 'codex',
                    owner: 'lixpi',
                    authModes: ['customer-sign-in'],
                    mcpRelay,
                }],
            }, true)
            expect(await launch(runner, payload)).toMatchObject({ ok: true })

            if (!mcpRelay) {
                expect(() => runner.setNativeBinding(instanceTarget, binding)).toThrow()

                continue
            }

            runner.setNativeBinding(instanceTarget, binding)
            expect(await runner.control({
                kind: 'bind',
                target: instanceTarget,
                binding,
            })).toMatchObject({
                ok: true,
                instance: { binding },
            })
        }
    })


    it('retains the native resume handle while the supervisor lives and retires only a confirmed missing workload', async () => {
        const {
            runner,
            engine,
            createRunner,
        } = await setup({
            capacity: 1,
            claudeSettings: settings,
            profiles: [claudeProfile],
        })
        vi.spyOn(engine, 'supportsSharedNative').mockResolvedValue(true)
        const payload = settingsLaunch()
        const instanceTarget = target(payload)
        const binding = {
            modelId: 'fixture-model',
            nativeResumeHandle: 'fixture-session',
            supportedOperations: ['prompt'],
        }
        expect(await launch(runner, payload)).toMatchObject({ ok: true })
        runner.setNativeBinding(instanceTarget, binding)
        expect(await runner.control({
            kind: 'bind',
            target: instanceTarget,
            binding,
        })).toMatchObject({ ok: true })

        const restarted = await createRunner()
        expect(await restarted.nativeCandidates()).toMatchObject([{ resumeHandle: binding.nativeResumeHandle }])

        const renew = {
            kind: 'renew',
            target: instanceTarget,
            leaseExpiresAt: 7000,
        } as const
        vi.spyOn(engine, 'inspect').mockRejectedValueOnce(new Error('Supervisor unavailable'))
        expect(await restarted.control(renew)).toMatchObject({ ok: false })
        expect(restarted.inventory().freeSlots).toBe(0)

        engine.containers.clear()
        expect(await restarted.control(renew)).toMatchObject({
            ok: true,
            instance: { availability: 'stopped' },
        })
        expect(restarted.inventory().freeSlots).toBe(1)
        expect(await restarted.nativeCandidates()).toEqual([])
        expect(await launch(restarted, payload)).toMatchObject({
            ok: true,
            instance: { availability: 'stopped' },
        })
        expect(engine.specs).toHaveLength(1)
    })

    it('rejects unavailable authentication modes without selecting another mode', async () => {
        const {
            runner,
            engine,
        } = await setup()
        expect(await launch(runner, request({ authMode: 'customer-sign-in' }))).toMatchObject({
            ok: false,
            code: 'auth-mode-unavailable',
        })
        expect(engine.specs).toHaveLength(0)
        expect(runner.inventory().profiles).toMatchObject([{ authModes: ['customer-api-key'] }])

        expect(await launch(runner)).toMatchObject({
            ok: true,
            instance: {
                authMode: 'customer-api-key',
                billingPrincipalId: 'billing-a',
            },
        })
        expect(await launch(runner, request({ billingPrincipalId: 'billing-b' }))).toMatchObject({
            ok: false,
            code: 'launch-request-conflict',
        })
    })

    it('keeps changed file identities out of a sandbox before process startup', async () => {
        const {
            runner,
            engine,
        } = await setup()
        const payload = request({
            grants: [fileSelection('replaced')],
        })
        expect(await launch(runner, payload)).toMatchObject({
            ok: false,
            code: 'unavailable',
        })
        expect(engine.starts).toHaveLength(0)
        expect(runner.inventory().activeInstances).toBe(1)
    })

    it('retains private home state on stop until the same scoped session explicitly clears it', async () => {
        const {
            runner,
            engine,
        } = await setup()
        const payload = request()
        expect(await launch(runner, payload)).toMatchObject({ ok: true })
        const names = sandboxVolumeNames(target(payload).instanceId)
        expect(await runner.control({
            kind: 'stop',
            target: target(payload),
        })).toMatchObject({ ok: true })
        expect(engine.removedVolumes).toEqual([names.scratch])
        expect(await runner.control({
            kind: 'stop',
            target: {
                ...target(payload),
                sessionGeneration: 2,
            },
            clearState: true,
        })).toMatchObject({
            ok: false,
            code: 'instance-unknown',
        })
        expect(engine.removedVolumes).not.toContain(names.home)
        expect(await runner.control({
            kind: 'stop',
            target: target(payload),
            clearState: true,
        })).toMatchObject({ ok: true })
        expect(engine.removedVolumes).toContain(names.home)
    })
    it('binds an enrolled customer profile to the requested session after startup', async () => {
        const {
            runner,
            engine,
        } = await setup()
        const payload = request({
            grants: [fileSelection('app')],
        })

        runner.setEnrolled(false)
        expect(await launch(runner, payload)).toMatchObject({
            ok: false,
            code: 'unavailable',
        })
        runner.setEnrolled(true)
        expect(await launch(runner, payload)).toMatchObject({
            ok: true,
            instance: {
                ...target(payload),
                state: 'running',
                availability: 'starting',
            },
        })
        expect(engine.specs[0].createArguments).toEqual(expect.arrayContaining([
            '--read-only',
            '--cap-drop',
            'ALL',
            '--security-opt',
            'no-new-privileges',
            `LIXPI_SANDBOX_INSTANCE_ID=${target(payload).instanceId}`,
            'type=bind,source=/projects/app,target=/workspace/resources/app,bind-recursive=disabled,bind-propagation=rprivate,readonly',
        ]))
        expect(engine.specs[0].createArguments).not.toContain('--privileged')
        expect(engine.specs[0].createArguments.join(' ')).not.toContain('docker.sock')

        expect(await runner.nativeCandidates()).toMatchObject([{
            target: target(payload),
            harness: 'custom',
            customAdapter: {
                version: 1,
                command: ['/adapter'],
            },
        }])
        const binding = {
            customProtocolVersion: 1 as const,
            supportedOperations: ['prompt'],
            nativeResumeHandle: 'thread-a',
        }
        expect(await runner.control({
            kind: 'bind',
            target: target(payload),
            binding,
        })).toMatchObject({ ok: false })
        runner.setNativeBinding(target(payload), binding)
        const bound = await runner.control({
            kind: 'bind',
            target: target(payload),
            binding,
        })
        expect(bound).toMatchObject({
            ok: true,
            instance: {
                availability: 'ready',
                binding,
            },
        })
        expect(JSON.stringify(bound)).not.toContain('/projects/app')
        expect(() => runner.setNativeBinding(target(payload), {
            ...binding,
            supportedOperations: ['prompt', 'steer'],
        })).toThrow()

        const wrong = {
            ...target(payload),
            organizationId: 'org-b',
        }
        expect(await runner.control({
            kind: 'stop',
            target: wrong,
        })).toMatchObject({
            ok: false,
            code: 'instance-unknown',
        })
        expect(engine.removals).toHaveLength(0)
        expect(await runner.control({
            kind: 'interrupt',
            target: target(payload),
        })).toMatchObject({ ok: true })
        expect(engine.interrupts).toHaveLength(1)
    })

    it('does not advertise or execute custom profiles without an explicit protocol adapter', async () => {
        const {
            runner,
            engine,
        } = await setup({ profiles: [{
            ...config.profiles[0],
            customAdapter: undefined,
        }] })
        expect(runner.inventory().profiles).toEqual([])
        expect(await launch(runner)).toMatchObject({
            ok: false,
            code: 'profile-not-allowed-on-runner',
        })
        expect(engine.specs).toHaveLength(0)
    })

    it('rejects customer profiles on hosted workers and other customers on customer workers', async () => {
        const hostedProfile = {
            ...config.profiles[0],
            fileResources: undefined,
        }
        await expect(setup({
            location: 'lixpi-hosted',
            grantRoots: [],
            profiles: [hostedProfile],
        })).rejects.toThrow('Custom adapters require a customer runner.')

        const hosted = await setup({
            location: 'lixpi-hosted',
            grantRoots: [],
            profiles: config.profiles.map(({
                fileResources: _files,
                customAdapter: _adapter,
                ...profile
            }) => profile),
        })
        expect(hosted.runner.inventory().profiles).toEqual([])
        expect(await launch(hosted.runner)).toMatchObject({
            ok: false,
            code: 'profile-not-allowed-on-runner',
        })
        expect(hosted.engine.specs).toHaveLength(0)

        const local = await setup()
        expect(await launch(local.runner, request({ customerId: 'customer-b' }))).toMatchObject({
            ok: false,
            code: 'tenant-mismatch',
        })
        expect(local.engine.specs).toHaveLength(0)
    })

    it('requires a current catalog selection and never advertises or returns its local source', async () => {
        const {
            runner,
            engine,
        } = await setup()

        expect(runner.inventory().profiles[0].fileResources?.[0]).toEqual({
            resourceId: 'app',
            revision: 'v1',
            label: 'app',
            accessModes: ['read-only', 'read-write'],
        })

        expect(await launch(runner, request({ grants: [{
            ...fileSelection('app'),
            revision: 'old',
        }] }))).toMatchObject({
            ok: false,
            code: 'grant-invalid',
        })
        expect(await launch(runner, request({ grants: [fileSelection('missing')] }))).toMatchObject({
            ok: false,
            code: 'grant-invalid',
        })
        expect(engine.specs).toHaveLength(0)

        const reply = await launch(runner, request({ grants: [fileSelection('app')] }))
        expect(reply.ok).toBe(true)
        expect(JSON.stringify(reply)).not.toContain('/projects/app')
        expect(engine.specs[0].createArguments.some(argument => argument.includes('target=/workspace/resources/app') && argument.endsWith('readonly'))).toBe(true)
    })


    it('restricts host paths to approved roots, forbids unstable sources and limits child grants', async () => {
        const {
            runner,
            engine,
        } = await setup()

        for (const resourceId of ['outside', 'link', 'private', 'unstable', 'root']) {
            const result = await launch(runner, request({ grants: [fileSelection(resourceId)] }))
            expect(result.ok).toBe(false)
        }

        expect(engine.specs).toHaveLength(0)

        const parent = request({
            grants: [fileSelection('app')],
        })
        expect(await launch(runner, parent)).toMatchObject({ ok: true })
        const binding = {
            customProtocolVersion: 1 as const,
            supportedOperations: ['prompt'],
            nativeResumeHandle: 'parent-thread',
        }
        runner.setNativeBinding(target(parent), binding)
        expect(await runner.control({
            kind: 'bind',
            target: target(parent),
            binding,
        })).toMatchObject({ ok: true })

        const child = request({
            launchRequestId: 'launch-b',
            participantId: 'participant-b',
            parentInstanceId: target(parent).instanceId,
            grants: [fileSelection('sub', 'read-write')],
        })
        expect(await launch(runner, child)).toMatchObject({
            ok: false,
            code: 'grant-exceeds-parent',
        })
        const narrower = {
            ...child,
            grants: [fileSelection('sub')],
        }
        expect(await launch(runner, narrower)).toMatchObject({ ok: true })
    })

    it('shares writable directory grants through separate mediated mounts during suspension and stop', async () => {
        const {
            runner,
            engine,
        } = await setup()
        const first = request({
            grants: [fileSelection('app', 'read-write')],
        })
        const second = request({
            launchRequestId: 'launch-b',
            participantId: 'participant-b',
            grants: [fileSelection('sub', 'read-write')],
        })
        const results = await Promise.all([launch(runner, first), launch(runner, second)])
        expect(results).toMatchObject([{ ok: true }, { ok: true }])
        expect(engine.specs).toHaveLength(2)

        for (const spec of engine.specs) {
            expect(spec.createArguments.join(' ')).not.toContain('/projects/app')
            const files = spec.volumes.find(volume => volume.options?.type === '9p')
            expect(files?.options?.device).toContain('/runner/fs/')
            expect(spec.createArguments).toContain(`type=volume,source=${files?.name},target=/workspace/resources,volume-nocopy`)
        }

        engine.failedPause = true
        expect(await runner.control({
            kind: 'suspend-writes',
            target: target(first),
        })).toMatchObject({ ok: false })
        engine.failedPause = false
        expect(await runner.control({
            kind: 'suspend-writes',
            target: target(first),
        })).toMatchObject({
            ok: true,
            instance: {
                state: 'paused',
                availability: 'suspended',
            },
        })
        expect(await launch(runner, second)).toMatchObject({ ok: true })
        engine.failedRemoval = true
        expect(await runner.control({
            kind: 'stop',
            target: target(first),
        })).toMatchObject({ ok: false })
        expect(await launch(runner, second)).toMatchObject({ ok: true })

        engine.failedRemoval = false
        expect(await runner.control({
            kind: 'stop',
            target: target(first),
        })).toMatchObject({
            ok: true,
            instance: {
                state: 'missing',
                availability: 'stopped',
            },
        })
        expect(await launch(runner, second)).toMatchObject({ ok: true })
    })

    it('recovers lost create and start replies by stable request ID across runner restart', async () => {
        const {
            runner,
            engine,
            createRunner,
        } = await setup()
        engine.loseCreateReply = true
        expect(await launch(runner)).toMatchObject({ ok: false })
        const restarted = await createRunner()

        engine.loseStartReply = true
        expect(await launch(restarted)).toMatchObject({ ok: false })
        const recovered = await createRunner()
        expect(await launch(recovered)).toMatchObject({
            ok: true,
            instance: {
                availability: 'starting',
                instanceId: target(request()).instanceId,
            },
        })
        expect(await launch(recovered, request({ sessionGeneration: 2 }))).toMatchObject({
            ok: false,
            code: 'launch-request-conflict',
        })
        expect(engine.specs).toHaveLength(1)
        expect(engine.starts).toHaveLength(1)
        expect(engine.specs[0].name).toBe(sandboxContainerName(target(request()).instanceId))
        expect(engine.containers.get(engine.specs[0].name)?.labels[SANDBOX_LABELS.runnerId]).toBe(config.runnerId)
    })

    it('removes expired execution on maintenance and prevents an old launch from restarting it', async () => {
        const {
            runner,
            engine,
            setTime,
            createRunner,
        } = await setup({ capacity: 1 })
        const payload = request()
        expect(await launch(runner, payload)).toMatchObject({ ok: true })
        expect(runner.inventory()).toMatchObject({
            activeInstances: 1,
            freeSlots: 0,
        })
        expect(await launch(runner, request({ launchRequestId: 'launch-b' }))).toMatchObject({
            ok: false,
            code: 'capacity-exhausted',
        })
        expect(await runner.control({
            kind: 'renew',
            target: target(payload),
            leaseExpiresAt: 7000,
        })).toMatchObject({
            ok: true,
            instance: { leaseExpiresAt: 7000 },
        })

        runner.drain()
        expect(runner.inventory()).toMatchObject({
            accepting: false,
            activeInstances: 1,
            drained: false,
        })
        setTime(7001)
        await runner.maintain()
        expect(runner.inventory()).toMatchObject({
            accepting: false,
            activeInstances: 0,
            drained: true,
        })
        expect(engine.containers.size).toBe(0)

        const restarted = await createRunner()
        expect(await launch(restarted, payload, 9000)).toMatchObject({
            ok: true,
            instance: { availability: 'stopped' },
        })
        expect(await restarted.control({
            kind: 'renew',
            target: target(payload),
            leaseExpiresAt: 9000,
        })).toMatchObject({ ok: false })
        expect(engine.starts).toHaveLength(1)
    })
})
