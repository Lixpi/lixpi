import {
    execFile,
    type ExecFileException,
} from 'node:child_process'
import {
    codexAccountVolume,
    codexAccountRuntime,
    codexAccountArguments,
    startCodexAccountProcess,
} from '../native/codex-account-process.ts'
import { CodexAccountStorageFull } from 'lixpi-codex/account-session'
import {
    AGENT_PRIVATE_SANDBOX_EXECUTION_MS,
    AGENT_PRIVATE_SANDBOX_OUTPUT_BYTES,
    type CodexAccountActor,
    type AgentPrivateSandboxOperation,
    type AgentPrivateSandboxResult,
} from '@lixpi/constants'
import {
    type NativeJsonLines,
} from '@lixpi/agent-runtime/native-harness'
import {
    type SharedNativeEnvironments,
    type SharedNativeHarness,
    type SharedNativeLocator,
    type SharedNativeWorkload,
} from '../native/shared-native-environments.ts'
import { hostname } from 'node:os'
import {
    join,
    relative,
} from 'node:path'
import { promisify } from 'node:util'
import {
    CLAUDE_HOME_PATH,
    CLAUDE_SANDBOX_SOURCE,
    CLAUDE_SCOPE,
    CLAUDE_TERMINAL_SOCKET_DIRECTORY,
    claudeSettingsMount,
    type ClaudeSettingsProfile,
} from '../native/claude-settings-profile.ts'
import { privateToolCommand } from './private-tool-command.ts'
import {
    SANDBOX_LABELS,
    SANDBOX_LIVE_STATES,
    type SandboxContainerSpec,
} from './sandbox-container-spec.ts'
import {
    SandboxLaunchError,
    type ClaudeSettingsConfig,
    type SandboxContainerState,
    type SandboxRunnerConfig,
} from './sandbox-types.ts'

export type SandboxEngineContainer = {
    id: string
    state: SandboxContainerState
    labels: Record<string, string>
    exitCode?: number
    sharedNative?: SharedNativeWorkload
}

type EngineVolume = {
    Driver: string
    Labels: Record<string, string> | null
    Options: Record<string, string> | null
}

type EngineMount = {
    Source: string
    Destination: string
    Name?: string
}
type SharedDockerService = {
    Id: string
    State: { Running: boolean }
    Image: string
    Mounts: EngineMount[]
}
type GraphEnvironmentContainer = SharedDockerService & {
    Config: { Labels: Record<string, string> | null }
}
type GraphEnvironmentLaunch = {
    runnerId: string
    key: string
    image: string
    engineDirectory: string
    limits: SandboxRunnerConfig['limits']
    capacity: number
}

type PrivateToolInput = {
    runnerId: string
    instanceId: string
    operationId: string
    expiresAt: number
    image: string
    sandboxUser: string
    limits: SandboxRunnerConfig['limits']
    volume: SandboxContainerSpec['volumes'][number]
    operation: AgentPrivateSandboxOperation
}

const ownedPrivateTool = (
    container: SandboxEngineContainer,
    runnerId: string,
    instanceId: string,
): boolean => container.labels[SANDBOX_LABELS.runnerId] === runnerId
    && container.labels[SANDBOX_LABELS.instanceId] === instanceId
    && /^[a-f0-9]{64}$/.test(container.labels[SANDBOX_LABELS.privateOperation] ?? '')

export type DirectTerminalSpec = {
    name: string
    id: string
    mode: 'login' | 'session'
    config: SandboxRunnerConfig
    settings: ClaudeSettingsConfig
    profile: ClaudeSettingsProfile
    labels: Record<string, string>
}

export type SandboxEngine = {
    supportsSharedNative?: (
        harness: SharedNativeHarness,
        image: string,
        profilesVolume?: string,
    ) => Promise<boolean>
    renewSharedNative?: (
        id: string,
        expiresAt: number,
    ) => Promise<void>
    openCodexAccount?: (
        config: SandboxRunnerConfig,
        actor: CodexAccountActor,
        forLogin:boolean,
    ) => Promise<NativeJsonLines>
    quiesceNative?: (
        id: string,
        runnerId: string,
        instanceId: string,
        timeoutSeconds: number,
    ) => Promise<void>
    removeCompanions?: (
        runnerId: string,
        instanceId: string,
    ) => Promise<void>
    list: () => Promise<SandboxEngineContainer[]>
    inspect: (
        name: string,
        locator?: Partial<SharedNativeLocator>,
    ) => Promise<SandboxEngineContainer | null>
    create: (
        spec: SandboxContainerSpec,
        image: string,
    ) => Promise<void>
    prepareVolumeOwners: (spec: SandboxContainerSpec) => Promise<void>
    start: (id: string) => Promise<void>
    pause: (id: string) => Promise<void>
    interrupt: (id: string) => Promise<void>
    remove: (id: string) => Promise<void>
    removeVolumes: (spec: SandboxContainerSpec['volumes']) => Promise<void>
    claudeProfile?: (
        settings: ClaudeSettingsConfig,
        operation: 'allocate' | 'existing',
    ) => Promise<ClaudeSettingsProfile>
    probeClaudeProfile?: (
        settings: ClaudeSettingsConfig,
        profile: ClaudeSettingsProfile,
        limits: SandboxRunnerConfig['limits'],
    ) => Promise<void>
    stopDirectTerminal?: (
        id: string,
        timeoutSeconds: number,
    ) => Promise<void>
    createDirectTerminal?: (spec: DirectTerminalSpec) => Promise<void>
    privateTool?: (input: PrivateToolInput) => Promise<AgentPrivateSandboxResult>
    removePrivateTools?: (
        runnerId: string,
        instanceId: string,
    ) => Promise<void>
}

const run = promisify(execFile)

const CLAUDE_SIGN_IN_REQUIRED_EXIT = 42
const CLAUDE_SIGN_IN_REQUIRED_OUTPUT = 'claude-sign-in-required'

const engineFailure = () => new SandboxLaunchError('engine-failure', 'The container engine could not confirm the operation.')

export class DockerSandboxEngine implements SandboxEngine {
    private readonly sharedByName = new Map<string, SharedNativeLocator>()

    constructor(
        private readonly socketPath: string,
        private readonly initializerImage: string,
        private readonly shared?: SharedNativeEnvironments,
    ) {}

    private execute = async (
        arguments_: string[],
        checkClaudeSignIn = false,
    ): Promise<string> => {
        try {
            const result = await run(
                '/usr/bin/docker',
                ['--host', `unix://${this.socketPath}`, ...arguments_],
                {
                    env: { PATH: '/usr/bin:/bin' },
                    timeout: 10000,
                    maxBuffer: 1024 * 1024,
                },
            )

            return result.stdout.trim()
        } catch (error) {
            const failure = error as ExecFileException & { stdout?: string }

            if (
                checkClaudeSignIn
                && failure.code === CLAUDE_SIGN_IN_REQUIRED_EXIT
                && typeof failure.stdout === 'string'
                && failure.stdout.trim() === CLAUDE_SIGN_IN_REQUIRED_OUTPUT
            )
                throw new SandboxLaunchError('claude-sign-in-required', 'Connect Claude Code in Settings before launching a participant.')

            throw engineFailure()
        }
    }

    workspaceFilesystemRuntime = async (directory: string): Promise<{
        image: string
        engineDirectory: string
    }> => {
        const self = hostname()

        if (!/^[a-f0-9]{12,64}$/u.test(self))
            throw engineFailure()

        const raw = await this.execute(['container', 'inspect', '--format', '{{.Image}} {{json .Mounts}}', self])
        const separator = raw.indexOf(' ')
        const image = raw.slice(0, separator)

        if (!/^sha256:[a-f0-9]{64}$/u.test(image))
            throw engineFailure()

        const mounts: Array<{
            Source: string
            Destination: string
            RW: boolean
        }> = JSON.parse(
            raw.slice(separator + 1),
        )
        const mount = mounts.filter(m => m.RW && (directory === m.Destination || directory.startsWith(`${m.Destination}/`))).sort(
            (a, b) => b.Destination.length - a.Destination.length,
        )[0]

        if (!mount)
            throw engineFailure()

        return {
            image,
            engineDirectory: join(
                mount.Source,
                relative(mount.Destination, directory),
            ),
        }
    }

    graphEnvironmentImage = async (image: string): Promise<string> => {
        const id = await this.execute(['image', 'inspect', '--format', '{{.Id}}', image])

        if (!/^sha256:[a-f0-9]{64}$/u.test(id))
            throw engineFailure()

        return id
    }

    private graphEnvironmentContainers = async (
        runnerId: string,
        key: string,
    ): Promise<GraphEnvironmentContainer[]> => {
        const found = await this.findIds(`label=io.lixpi.graph-environment.runner=${runnerId}`)

        return (await Promise.all(
            found.map(async id => JSON.parse(await this.execute(['container', 'inspect', '--format', '{{json .}}', id])) as GraphEnvironmentContainer),
        )).filter(container => container.Config.Labels?.['io.lixpi.graph-environment.key'] === key)
    }

    launchGraphEnvironment = async (spec: GraphEnvironmentLaunch): Promise<void> => {
        const mount = '/run/lixpi-agent-environment'

        if (
            !spec.engineDirectory.startsWith('/')
            || spec.engineDirectory.includes(',')
        )
            throw engineFailure()

        for (const container of await this.graphEnvironmentContainers(spec.runnerId, spec.key)) {
            if (
                container.State.Running
                && container.Image === spec.image
                && container.Mounts.some(item => item.Source === spec.engineDirectory && item.Destination === mount)
            )
                return

            await this.execute(['container', 'rm', '--force', container.Id])
        }

        const dedicatedEnvironment = spec.key === 'shared' ? [] : [
            '--env', `LIXPI_AGENT_ENVIRONMENT_PARTICIPANT_KEY=${spec.key}`,
            '--env', `LIXPI_AGENT_ENVIRONMENT_LEASE_FILE=${mount}/lease`,
        ]
        await this.execute([
            'container', 'run', '--detach', '--init', '--pull', 'never',
            '--network', 'none', '--read-only', '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges:true',
            '--user', '10001:0', '--memory', String(spec.limits.memoryBytes), '--memory-swap', String(spec.limits.memoryBytes),
            '--cpus', String(spec.limits.cpus), '--pids-limit', String(spec.limits.pids),
            '--tmpfs', `/tmp:rw,nosuid,nodev,noexec,size=${spec.limits.tmpBytes}`,
            '--label', `io.lixpi.graph-environment.runner=${spec.runnerId}`, '--label', `io.lixpi.graph-environment.key=${spec.key}`,
            '--mount', `type=bind,source=${spec.engineDirectory},target=${mount}`,
            '--env', `LIXPI_AGENT_ENVIRONMENT_SOCKET=${mount}/control/agent.sock`,
            '--env', `LIXPI_AGENT_ENVIRONMENT_CAPACITY=${spec.capacity}`, ...dedicatedEnvironment,
            ...(process.env.AGENT_TURN_TIMING_DEBUG === 'true' ? ['--env', 'AGENT_TURN_TIMING_DEBUG=true'] : []),
            spec.image,
        ])
    }

    removeGraphEnvironment = async (
        runnerId: string,
        key: string,
    ): Promise<void> => {
        for (const container of await this.graphEnvironmentContainers(runnerId, key))
            await this.execute(['container', 'rm', '--force', container.Id])
    }

    private findIds = async (filter: string): Promise<string[]> => {
        const result = await this.execute([
            'container', 'ls', '--all', '--quiet', '--no-trunc', '--filter', filter,
        ])

        return result ? result.split('\n') : []
    }

    private inspectId = async (id: string): Promise<SandboxEngineContainer> => {
        const output = await this.execute([
            'container', 'inspect', '--format', '{{json .}}', id,
        ])
        const container = JSON.parse(output)
        const state = container.State.Paused ? 'paused' : container.State.Status

        return {
            id,
            state,
            labels: container.Config.Labels ?? {},
            exitCode: container.State.ExitCode,
        }
    }

    private sharedEntry = (
        harness: SharedNativeHarness,
        workload: SharedNativeWorkload,
    ): SandboxEngineContainer => {
        this.sharedByName.set(
            workload.name,
            {
                harness,
                id: workload.id,
                host: workload.host,
            },
        )

        return {
            id: workload.id,
            state: workload.state,
            labels: workload.labels,
            sharedNative: workload,
        }
    }

    private async sharedDockerServices(harness: SharedNativeHarness): Promise<SharedDockerService[]> {
        const directory = this.shared?.directory

        if (!directory)
            return []

        const service = harness === 'claude-code' ? 'lixpi-claude-code' : 'lixpi-codex'
        const [ids, self] = await Promise.all([
            this.findIds(`label=com.docker.compose.service=${service}`),
            this.execute(['container', 'inspect', '--format', '{{json .Mounts}}', hostname()]),
        ])
        const controlMount = (JSON.parse(self) as EngineMount[]).find(mount => mount.Destination === directory)

        if (!controlMount)
            return []

        const candidates = await Promise.all(
            ids.map(async id => JSON.parse(await this.execute(['container', 'inspect', '--format', '{{json .}}', id])) as SharedDockerService),
        )

        return candidates.filter(
            container => container.State.Running
                && container.Mounts.some(mount => mount.Destination === directory && mount.Source === controlMount.Source),
        )
    }

    supportsSharedNative = async (
        harness: SharedNativeHarness,
        image: string,
        profilesVolume?: string,
    ): Promise<boolean> => {
        const status = await this.shared?.status(harness)

        if (
            !status
            || !/^[a-f0-9]{12,64}$/u.test(status.host)
        )
            return false

        const [candidates, pinned] = await Promise.all([
            this.sharedDockerServices(harness),
            this.execute(['image', 'inspect', '--format', '{{.Id}}', image]),
        ])
        const matching = candidates.filter(
            container => container.Id.startsWith(status.host)
                && container.Image === pinned
                && (harness !== 'claude-code' || container.Mounts.some(
                    mount => mount.Name === profilesVolume
                        && mount.Destination === '/var/lib/lixpi-shared-claude-profiles',
                )),
        )

        return matching.length === 1
    }

    list = async (): Promise<SandboxEngineContainer[]> => {
        const ids = await this.findIds(`label=${SANDBOX_LABELS.marker}=true`)
        const containers = await Promise.all(
            ids.map(id => this.inspectId(id)),
        )

        if (this.shared) {
            for (const harness of this.shared.harnesses) {
                const workloads = await this.shared.list(harness)
                containers.push(...(workloads ?? []).map(workload => this.sharedEntry(harness, workload)))
            }
        }

        return containers
    }

    inspect = async (
        name: string,
        locator?: Partial<SharedNativeLocator>,
    ): Promise<SandboxEngineContainer | null> => {
        if (this.shared) {
            const shared = locator?.id
                && locator.host
                && locator.harness
                ? locator as SharedNativeLocator
                : this.sharedByName.get(name)

            if (shared) {
                if (
                    !/^[a-f0-9]{12,64}$/u.test(shared.host)
                    || !/^[a-f0-9]{64}$/u.test(shared.id)
                )
                    throw engineFailure()

                const status = await this.shared.status(shared.harness)

                if (status?.host !== shared.host) {
                    const previous = await this.findIds(`id=${shared.host}`)

                    if (
                        previous[0]
                        && SANDBOX_LIVE_STATES.has((await this.inspectId(previous[0])).state)
                    )
                        throw engineFailure()
                } else {
                    const workload = await this.shared.inspect(shared.harness, shared.id)

                    if (
                        workload?.host === shared.host
                        && workload.name === name
                    )
                        return this.sharedEntry(shared.harness, workload)

                    if (workload)
                        throw engineFailure()

                    if ((await this.shared.status(shared.harness))?.host !== shared.host)
                        throw engineFailure()
                }

                this.sharedByName.delete(name)

                return null
            }

            if (locator?.harness) {
                const workloads = await this.shared.list(locator.harness)

                if (
                    !workloads
                    && (await this.sharedDockerServices(locator.harness)).length
                )
                    throw engineFailure()

                const workload = workloads?.find(candidate => candidate.name === name)

                return workload ? this.sharedEntry(locator.harness, workload) : null
            }
        }

        const ids = await this.findIds(`name=^/${name}$`)

        if (ids.length > 1)
            throw engineFailure()

        if (ids[0])
            return this.inspectId(ids[0])

        if (
            this.shared
            && name.startsWith('lixpi-sbx-')
        ) {
            for (const harness of this.shared.harnesses) {
                const workloads = await this.shared.list(harness)
                const workload = workloads?.find(candidate => candidate.name === name)

                if (workload)
                    return this.sharedEntry(harness, workload)
            }
        }

        return null
    }

    private inspectVolume = async (name: string): Promise<EngineVolume | null> => {
        const result = await this.execute([
            'volume', 'ls', '--quiet', '--filter', `name=^${name}$`,
        ])

        if (!result)
            return null

        if (result !== name)
            throw engineFailure()

        const raw = await this.execute([
            'volume', 'inspect', '--format', '{{json .}}', name,
        ])

        return JSON.parse(raw) as EngineVolume
    }

    private verifyVolume = (
        volume: SandboxContainerSpec['volumes'][number],
        record: EngineVolume,
    ): void => {
        const options = volume.options

        if (
            Object.entries(volume.labels).some(([key, value]) => record.Labels?.[key] !== value)
            || (options && (record.Driver !== 'local' || Object.keys(record.Options ?? {}).length !== Object.keys(options).length || Object.entries(options).some(
                ([key, value]) => record.Options?.[key] !== value,
            )))
        )
            throw engineFailure()
    }

    create = async (
        spec: SandboxContainerSpec,
        image: string,
    ): Promise<void> => {
        if (
            spec.sharedNative
            && !(await this.supportsSharedNative(
                spec.sharedNative.harness,
                image,
                spec.sharedNative.profilesVolume,
            ))
        )
            throw engineFailure()

        const imageVolumes = await this.execute([
            'image', 'inspect', '--format', '{{json .Config.Volumes}}', image,
        ])

        if (Object.keys(JSON.parse(imageVolumes) ?? {}).length > 0)
            throw engineFailure()

        for (const volume of spec.volumes) {
            if (!(await this.inspectVolume(volume.name)))
                await this.execute([
                    'volume', 'create',
                    ...Object.entries(volume.options ?? {}).flatMap(([key, value]) => ['--opt', `${key}=${value}`]),
                    ...Object.entries(volume.labels).flatMap(([key, value]) => ['--label', `${key}=${value}`]),
                    volume.name,
                ])

            const labels = await this.inspectVolume(volume.name)

            if (!labels)
                throw engineFailure()

            this.verifyVolume(volume, labels)
        }

        if (spec.sharedNative) {
            if (!this.shared)
                throw engineFailure()

            this.sharedEntry(spec.sharedNative.harness, await this.shared.create(spec.sharedNative))
        } else
            await this.execute(['container', 'create', ...spec.createArguments])
    }

    prepareVolumeOwners = async (spec: SandboxContainerSpec): Promise<void> => {
        for (const volume of spec.volumes) {
            const labels = await this.inspectVolume(volume.name)

            if (!labels)
                throw engineFailure()

            this.verifyVolume(volume, labels)
        }

        const ownedVolumes = spec.volumes.filter(volume => volume.options?.type !== '9p')

        if (!ownedVolumes.length)
            return

        const image = await this.execute(['image', 'inspect', '--format', '{{.Id}}', this.initializerImage])

        if (!/^sha256:[a-f0-9]{64}$/u.test(image))
            throw engineFailure()

        const paths = ownedVolumes.map((_, index) => `/private-volume-${index}`)
        await this.execute(["run","--rm","--pull","never","--network","none","--read-only","--user","0:0","--cap-drop","ALL","--cap-add","CHOWN","--security-opt","no-new-privileges","--pids-limit","8","--memory","32m",
            ...ownedVolumes.flatMap((volume, index) => ["--mount",`type=volume,source=${volume.name},target=${paths[index]},volume-nocopy`]),
            "--entrypoint","/bin/chown",image,spec.sandboxUser,...paths])
    }

    openCodexAccount = async (
        config: SandboxRunnerConfig,
        actor: CodexAccountActor,
        forLogin:boolean,
    ): Promise<NativeJsonLines> => {
        const runtime = codexAccountRuntime(config, actor)
        const imageVolumes = await this.execute(['image', 'inspect', '--format', '{{json .Config.Volumes}}', runtime.image])

        if (Object.keys(JSON.parse(imageVolumes) ?? {}).length > 0)
            throw engineFailure()

        const volume = codexAccountVolume(config.runnerId, actor)
        const existing = await this.inspectVolume(volume.name)

        if (!existing)
            await this.execute(
                ['volume', 'create', ...Object.entries(volume.labels).flatMap(([key, value]) => ['--label', `${key}=${value}`]), volume.name],
            )

        const record = await this.inspectVolume(volume.name)

        if (
            !record
            || record.Driver !== 'local'
            || Object.keys(record.Options ?? {}).length
        )
            throw engineFailure()

        this.verifyVolume(volume, record)
        await this.prepareVolumeOwners({
            sandboxUser:config.sandboxUser,
            name:volume.name,
            volumes:[volume],
            createArguments:[],
        })

        if (forLogin) {
            // statfs reports blocks and inodes available to the native CLI user,
            // excluding the filesystem's root reserve. No account contents are read.
            const capacity = await this.execute(['run','--rm','--pull','never','--network','none','--read-only','--no-healthcheck','--cap-drop','ALL','--security-opt','no-new-privileges','--user',runtime.sandboxUser,'--pids-limit','32','--memory','64m','--log-driver','none',
                '--mount',`type=volume,source=${volume.name},target=/account,volume-nocopy,readonly`,'--entrypoint','/usr/local/bin/node',runtime.image,'-e',
                "const fs=require('node:fs').statfsSync('/account',{bigint:true});process.stdout.write(fs.bavail===0n || (fs.files>0n && fs.ffree===0n) ? 'full':'available')"])

            if (capacity === 'full')
                throw new CodexAccountStorageFull()

            if (capacity !== 'available')
                throw engineFailure()
        }

        return startCodexAccountProcess(
            this.socketPath,
            codexAccountArguments(runtime, config.network),
        )
    }

    removeCompanions = async (
        runnerId: string,
        instanceId: string,
    ) => {
        for (const container of await this.list()) {
            if (
                container.labels[SANDBOX_LABELS.runnerId] === runnerId
                && container.labels[SANDBOX_LABELS.instanceId] === instanceId
                && (container.labels['lixpi.sandbox.codex-account'] === 'true' || container.labels['lixpi.sandbox.file-worker'] === 'true')
            )
                await this.remove(container.id)
        }
    }

    private requireLocalNamedVolume = async (name: string): Promise<void> => {
        const volume = await this.inspectVolume(name)

        if (
            !volume
            || volume.Driver !== 'local'
            || Object.keys(volume.Options ?? {}).length
        )
            throw engineFailure()
    }

    claudeProfile = async (
        settings: ClaudeSettingsConfig,
        operation: 'allocate' | 'existing',
    ): Promise<ClaudeSettingsProfile> => {
        await this.requireLocalNamedVolume(settings.profilesVolume)
        const output = await this.execute(
            [
                'run', '--rm', '--pull', 'never', '--network', 'none', '--read-only',
                '--user', '0:0', '--ipc', 'private', '--cgroupns', 'private',
                '--cap-drop', 'ALL', ...(operation === 'allocate' ? ['--cap-add', 'CHOWN'] : []),
                '--security-opt', 'no-new-privileges', '--no-healthcheck',
                '--log-driver', 'none', '--memory', '128m', '--pids-limit', '32',
                '--mount', `type=volume,source=${settings.profilesVolume},target=/var/lib/lixpi-interactive,volume-nocopy${operation === 'existing' ? ',readonly' : ''}`,
                '--entrypoint', '/usr/local/bin/node', settings.image,
                `${CLAUDE_SANDBOX_SOURCE}/resolve-runner-profile.ts`, operation, settings.accountScope,
            ],
            operation === 'existing',
        )
        const allocation: {
            uid?: unknown
            profile?: unknown
        } = JSON.parse(output)

        if (
            typeof allocation.uid !== 'number'
            || !Number.isSafeInteger(allocation.uid)
            || allocation.uid < 100_000
            || allocation.uid > 2_147_483_647
            || typeof allocation.profile !== 'string'
            || !CLAUDE_SCOPE.test(allocation.profile)
        )
            throw engineFailure()

        return {
            uid: allocation.uid,
            profile: allocation.profile,
            volume: settings.profilesVolume,
        }
    }

    probeClaudeProfile = async (
        settings: ClaudeSettingsConfig,
        profile: ClaudeSettingsProfile,
        limits: SandboxRunnerConfig['limits'],
    ): Promise<void> => {
        await this.execute(
            [
                'run', '--rm', '--pull', 'never', '--network', 'none', '--read-only',
                '--user', `${profile.uid}:${profile.uid}`, '--ipc', 'private', '--cgroupns', 'private',
                '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges', '--no-healthcheck',
                '--log-driver', 'none', '--memory', String(limits.memoryBytes), '--pids-limit', String(limits.pids),
                '--tmpfs', `${CLAUDE_HOME_PATH}:rw,nosuid,nodev,noexec,size=${limits.tmpBytes},uid=${profile.uid},gid=${profile.uid},mode=0700`,
                '--tmpfs', `/tmp:rw,nosuid,nodev,noexec,size=${limits.tmpBytes},mode=1777`,
                '--mount', claudeSettingsMount(profile),
                '--entrypoint', '/usr/local/bin/node', settings.image,
                `${CLAUDE_SANDBOX_SOURCE}/probe-participant-profile.ts`,
            ],
            true,
        )
    }

    createDirectTerminal = async ({
        name,
        id,
        mode,
        config,
        settings,
        profile,
        labels,
    }: DirectTerminalSpec): Promise<void> => {
        await this.requireLocalNamedVolume(settings.controlVolume)
        await this.requireLocalNamedVolume(profile.volume)
        const { limits } = config
        await this.create(
            {
                name,
                sandboxUser: '0:0',
                volumes: [],
                createArguments: [
                    '--name', name, '--init', '--pull', 'never', '--user', '0:0',
                    '--network', config.network, '--ipc', 'private', '--cgroupns', 'private',
                    '--read-only', '--restart', 'no', '--cap-drop', 'ALL',
                    '--cap-add', 'CHOWN', '--cap-add', 'SETUID', '--cap-add', 'SETGID',
                    '--security-opt', 'no-new-privileges', '--no-healthcheck', '--log-driver', 'none',
                    '--memory', String(limits.memoryBytes), '--memory-swap', String(limits.memoryBytes),
                    '--cpus', String(limits.cpus), '--pids-limit', String(limits.pids),
                    '--stop-timeout', String(config.stopTimeoutSeconds),
                    '--tmpfs', `/tmp:rw,nosuid,nodev,size=${limits.tmpBytes},mode=1777`,
                    '--tmpfs', `${CLAUDE_HOME_PATH}:rw,nosuid,nodev,size=${limits.tmpBytes},mode=0700`,
                    '--tmpfs', `/workspace:rw,nosuid,nodev,size=${limits.tmpBytes},mode=0700`,
                    '--mount', claudeSettingsMount(profile),
                    '--mount', `type=volume,source=${settings.controlVolume},target=${CLAUDE_TERMINAL_SOCKET_DIRECTORY},volume-nocopy`,
                    '--env', `LIXPI_RUNNER_TERMINAL_ID=${id}`,
                    '--env', `LIXPI_RUNNER_TERMINAL_UID=${profile.uid}`,
                    '--env', `LIXPI_RUNNER_TERMINAL_MODE=${mode}`,
                    ...Object.entries(labels).flatMap(([key, value]) => ['--label', `${key}=${value}`]),
                    '--entrypoint', '/usr/local/bin/node', settings.image,
                    `${CLAUDE_SANDBOX_SOURCE}/index.ts`,
                ],
            },
            settings.image,
        )
    }

    privateTool = async (input: PrivateToolInput): Promise<AgentPrivateSandboxResult> => {
        const command = privateToolCommand(input.operation)
        const name = `lixpi-${input.instanceId}-tool-${input.operationId}`
        const labels = {
            ...input.volume.labels,
            [SANDBOX_LABELS.privateOperation]: input.operationId,
        }
        const volumeLabels = await this.inspectVolume(input.volume.name)

        if (
            !volumeLabels
            || (await this.inspect(name))
        )
            throw engineFailure()

        this.verifyVolume(input.volume, volumeLabels)
        const script = input.operation.kind === 'script'
        const writable = input.operation.kind === 'write'
        const [uid, gid] = input.sandboxUser.split(':')
        const { limits } = input

        try {
            await this.execute([
                'container', 'create', '--name', name, '--interactive', '--init', '--pull', 'never',
                '--network', 'none', '--user', input.sandboxUser, '--workdir', '/scratch',
                '--ipc', 'private', '--cgroupns', 'private', '--read-only', '--restart', 'no',
                '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges', '--no-healthcheck', '--log-driver', 'none',
                '--memory', String(limits.memoryBytes), '--memory-swap', String(limits.memoryBytes),
                '--cpus', String(limits.cpus), '--pids-limit', String(limits.pids),
                '--tmpfs', `/tmp:rw,nosuid,nodev,noexec,size=${limits.tmpBytes},mode=1777`,
                ...(script ? ['--tmpfs', `/scratch:rw,nosuid,nodev,noexec,size=${limits.tmpBytes},mode=0700,uid=${uid},gid=${gid}`] : []),
                '--mount', `type=volume,source=${input.volume.name},target=${script ? '/files' : '/scratch'},volume-nocopy${writable ? '' : ',readonly'}`,
                ...Object.entries(labels).flatMap(([key, value]) => ['--label', `${key}=${value}`]),
                '--env', 'HOME=/scratch', '--entrypoint', '/bin/sh', input.image, ...command.command,
            ])
            const container = await this.inspect(name)
            const timeout = Math.min(AGENT_PRIVATE_SANDBOX_EXECUTION_MS, input.expiresAt - Date.now())

            if (
                !container
                || !ownedPrivateTool(
                    container,
                    input.runnerId,
                    input.instanceId,
                )
                || container.labels[SANDBOX_LABELS.privateOperation] !== input.operationId
                || container.state !== 'created'
                || timeout <= 0
            )
                throw engineFailure()

            return await this.attachPrivateTool(
                container.id,
                timeout,
                command.input,
            )
        } finally {
            const container = await this.inspect(name)

            if (container) {
                if (
                    !ownedPrivateTool(
                        container,
                        input.runnerId,
                        input.instanceId,
                    )
                    || container.labels[SANDBOX_LABELS.privateOperation] !== input.operationId
                )
                    throw engineFailure()

                await this.remove(container.id)
            }

            if (await this.inspect(name))
                throw engineFailure()
        }
    }

    private attachPrivateTool = async (
        id: string,
        timeout: number,
        input?: Buffer,
    ): Promise<AgentPrivateSandboxResult> => {
        const {
            error,
            text,
        } = await new Promise<{
            error: ExecFileException | null
            text: string
        }>(resolve => {
            const process = execFile(
                '/usr/bin/docker',
                [
                    '--host', `unix://${this.socketPath}`, 'container', 'start', '--attach', '--interactive', id,
                ],
                {
                    env: { PATH: '/usr/bin:/bin' },
                    timeout,
                    killSignal: 'SIGKILL',
                    maxBuffer: AGENT_PRIVATE_SANDBOX_OUTPUT_BYTES,
                },
                (
                    error,
                    stdout,
                    stderr,
                ) => resolve({
                    error,
                    text: stdout + stderr,
                }),
            )
            process.stdin?.on('error', () => undefined)
            process.stdin?.end(input)
        })
        const container = await this.inspectId(id)

        if (
            container.state !== 'exited'
            || container.exitCode === undefined
            || (error && (error.killed || typeof error.code !== 'number' || error.code !== container.exitCode))
            || Buffer.byteLength(text) > AGENT_PRIVATE_SANDBOX_OUTPUT_BYTES
        )
            throw engineFailure()

        return {
            text,
            exitCode: container.exitCode,
        }
    }

    removePrivateTools = async (
        runnerId: string,
        instanceId: string,
    ): Promise<void> => {
        const filter = `label=${SANDBOX_LABELS.instanceId}=${instanceId}`
        const find = async () => (await Promise.all(
            (await this.findIds(filter)).map(id => this.inspectId(id)),
        )).filter(
            container => ownedPrivateTool(
                container,
                runnerId,
                instanceId,
            ),
        )

        for (const container of await find())
            await this.remove(container.id)

        if ((await find()).length > 0)
            throw engineFailure()
    }

    private async controlNative(
        id: string,
        kind: 'start' | 'pause' | 'interrupt' | 'quiesce' | 'remove' | 'renew',
        expiresAt?: number,
    ): Promise<boolean> {
        for (const [name, shared] of this.sharedByName) {
            if (shared.id !== id)
                continue

            await this.shared!.control(
                shared.harness,
                id,
                kind,
                expiresAt,
            )

            if (kind === 'remove')
                this.sharedByName.delete(name)

            return true
        }

        return false
    }

    start = async (id: string): Promise<void> => {
        if (!(await this.controlNative(id, 'start')))
            await this.execute(['container', 'start', id])
    }

    pause = async (id: string): Promise<void> => {
        if (!(await this.controlNative(id, 'pause')))
            await this.execute(['container', 'pause', id])
    }

    renewSharedNative = async (
        id: string,
        expiresAt: number,
    ): Promise<void> => {
        if (!(await this.controlNative(
            id,
            'renew',
            expiresAt,
        )))
            throw engineFailure()
    }

    stopDirectTerminal = async (
        id: string,
        timeoutSeconds: number,
    ): Promise<void> => void (await this.execute(['container', 'stop', '--time', String(timeoutSeconds), id]))

    quiesceNative = async (
        id: string,
        runnerId: string,
        instanceId: string,
        timeoutSeconds: number,
    ): Promise<void> => {
        const label = `label=${SANDBOX_LABELS.instanceId}=${instanceId}`
        const accountCompanions = async () =>
            (await Promise.all(
                (await this.findIds(label)).map(candidate => this.inspectId(candidate)),
            )).filter(
                candidate =>
                    candidate.labels[SANDBOX_LABELS.runnerId] === runnerId
                    && candidate.labels[SANDBOX_LABELS.instanceId] === instanceId
                    && candidate.labels['lixpi.sandbox.codex-account'] === 'true',
            )

        for (const companion of await accountCompanions())
            await this.remove(companion.id)

        if ((await accountCompanions()).length)
            throw engineFailure()

        if (await this.controlNative(id, 'quiesce'))
            return

        const current = await this.inspectId(id)

        if (
            current.labels[SANDBOX_LABELS.runnerId] !== runnerId
            || current.labels[SANDBOX_LABELS.instanceId] !== instanceId
        )
            throw engineFailure()

        if (
            current.state === 'running'
            || current.state === 'paused'
        )
            await this.stopDirectTerminal(id, timeoutSeconds)

        const stopped = await this.inspectId(id)

        if (
            stopped.state !== 'exited'
            && stopped.state !== 'created'
        )
            throw engineFailure()
    }

    interrupt = async (id: string): Promise<void> => {
        if (!(await this.controlNative(id, 'interrupt')))
            await this.execute(['container', 'kill', '--signal', 'INT', id])
    }

    remove = async (id: string): Promise<void> => {
        if (!(await this.controlNative(id, 'remove')))
            await this.execute(['container', 'rm', '--force', id])
    }

    removeVolumes = async (volumes: SandboxContainerSpec['volumes']): Promise<void> => {
        for (const volume of volumes) {
            const labels = await this.inspectVolume(volume.name)

            if (!labels)
                continue

            this.verifyVolume(volume, labels)
            await this.execute(['volume', 'rm', volume.name])
        }
    }
}
