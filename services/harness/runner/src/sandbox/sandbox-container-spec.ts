import { CODEX_EXEC_PORT } from 'lixpi-codex/account-session'
import { codexTranscriptVolume } from '../native/codex-account-process.ts'
import { createHash } from 'node:crypto'
import {
    AGENT_PRIVATE_SANDBOX_NO_BILLING,
    CONVERSATION_DEFAULT_PARTICIPANT_ID,
    isAgentFileGrantSelectionList,
    isAgentFileResource,
} from '@lixpi/constants'
import {
    CLAUDE_ACCOUNT_PATH,
    CLAUDE_DOCKER_VOLUME,
    CLAUDE_HOME_PATH,
    CLAUDE_SANDBOX_SOURCE,
    CLAUDE_SCOPE,
    claudeSettingsMount,
    type ClaudeSettingsProfile,
} from '../native/claude-settings-profile.ts'
import { SANDBOX_MCP_DIRECTORY } from '../native/sandbox-mcp-relay.ts'
import {
    SANDBOX_PROVIDER_KEY_PATH,
    type SandboxCredential,
} from '../native/sandbox-credential-files.ts'
import { normalizeAbsolutePath } from './sandbox-grants.ts'
import {
    SandboxLaunchError,
    type SandboxContainerState,
    type SandboxGrant,
    type SandboxLaunchRequest,
    type SandboxProfile,
    type SandboxRunnerConfig,
} from './sandbox-types.ts'

export const SANDBOX_SCRATCH_PATH = '/scratch'
export const SANDBOX_HOME_PATH = '/home/agent'

export const SANDBOX_LABELS = {
    marker: 'lixpi.sandbox',
    instanceId: 'lixpi.sandbox.instance-id',
    launchRequestId: 'lixpi.sandbox.launch-request-id',
    customerId: 'lixpi.sandbox.customer-id',
    conversationId: 'lixpi.sandbox.conversation-id',
    sessionGeneration: 'lixpi.sandbox.session-generation',
    participantId: 'lixpi.sandbox.participant-id',
    profileId: 'lixpi.sandbox.profile-id',
    harness: 'lixpi.sandbox.harness',
    runnerId: 'lixpi.sandbox.runner-id',
    specHash: 'lixpi.sandbox.spec-hash',
    privateOperation: 'lixpi.sandbox.private-operation',
} as const

// States in which a container can still run code and therefore still holds
// its writable grants. A removing container is counted until it is gone.
export const SANDBOX_LIVE_STATES: ReadonlySet<SandboxContainerState> = new Set([
    'created',
    'running',
    'paused',
    'restarting',
    'removing',
])

const SUPPORTED_HARNESSES = new Set([
    'lixpi',
    'claude-code',
    'codex',
    'custom',
])

const SUPPORTED_AUTH_MODES = new Set([
    'customer-sign-in',
    'customer-api-key',
    'lixpi-metered',
])
const IDENTIFIER_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:@-]{0,127}$/
const DIGEST_PINNED_IMAGE = /^[^\s@]+@sha256:[a-f0-9]{64}$/
const ENVIRONMENT_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/
const NETWORK_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/
const SANDBOX_USER = /^([0-9]+):([0-9]+)$/

// Variables that could hand a sandbox cloud credentials, the EC2 instance or
// ECS task role, or a container engine endpoint.
const FORBIDDEN_ENVIRONMENT = /^(AWS_|AMAZON_|ECS_|EC2_|IMDS|DOCKER_|CONTAINERD_|BUILDKIT_|CONTAINER_HOST$|OPENAI_API_KEY$|GOOGLE_API_KEY$|ANTHROPIC_API_KEY$|ANTHROPIC_AUTH_TOKEN$|CLAUDE_CODE_OAUTH_TOKEN$|ARK_API_KEY$|BYTEPLUS_ARK_API_KEY$|NATS_)/i

// Set by the runner for every sandbox. Profiles cannot replace them.
const RESERVED_ENVIRONMENT = /^(HOME$|LIXPI_SANDBOX_)/

const FORBIDDEN_NETWORKS = new Set([
    'host',
    'bridge',
    'default',
    'none',
])

export type SandboxVolume = {
    name: string
    labels: Record<string, string>
    options?: {
        type: 'tmpfs' | '9p'
        device: string
        o: string
    }
}

export type SandboxContainerSpec = {
    sandboxUser: string
    name: string
    volumes: SandboxVolume[]
    createArguments: string[]
    sharedNative?: import('../native/shared-native-environments.ts').SharedNativeLaunch
}

export type BuildSandboxContainerSpecInput = {
    config: SandboxRunnerConfig
    profile: SandboxProfile
    request: SandboxLaunchRequest
    grants: readonly SandboxGrant[]
    credential?: SandboxCredential
    claudeProfile?: ClaudeSettingsProfile
    mcpRelayDirectory?: string
    workspaceSocket?: string
}

const invalidRequest = (message: string): SandboxLaunchError => new SandboxLaunchError('invalid-request', message)

const invalidConfig = (message: string): SandboxLaunchError => new SandboxLaunchError('invalid-runner-config', message)

const sha256 = (input: string): string => createHash('sha256').update(input).digest('hex')

// Sort object keys and keep array order, so equal requests hash equally
// regardless of how their fields were serialized.
export const canonicalHash = (input: unknown): string => {
    const canonical = (value: unknown): unknown => {
        if (Array.isArray(value))
            return value.map(canonical)

        if (
            value
            && typeof value === 'object'
        )
            return Object.fromEntries(
                Object.keys(value)
                    .toSorted().map(key => [key, canonical((value as Record<string, unknown>)[key])]),
            )

        return value
    }

    return sha256(
        JSON.stringify(
            canonical(input),
        ),
    )
}

// The instance ID depends only on the customer and the launch request ID, so
// every retry addresses the same container and volumes.
export const sandboxInstanceId = (
    customerId: string,
    launchRequestId: string,
): string => `sbx-${sha256(
    JSON.stringify([customerId, launchRequestId]),
).slice(0, 32)}`

export const sandboxContainerName = (instanceId: string): string => `lixpi-${instanceId}`

export const sandboxVolumeNames = (instanceId: string): {
    scratch: string
    home: string
} => ({
    scratch: `lixpi-${instanceId}-scratch`,
    home: `lixpi-${instanceId}-home`,
})

// Defaults are filled in so a request that spells out the default read-only
// access is the same request as one that omits it.
export const sandboxSpecHash = (request: SandboxLaunchRequest): string =>
    canonicalHash({
        launchRequestId: request.launchRequestId,
        customerId: request.customerId,
        organizationId: request.organizationId,
        workspaceId: request.workspaceId,
        conversationId: request.conversationId,
        sessionGeneration: request.sessionGeneration,
        participantId: request.participantId,
        profileId: request.profileId,
        authMode: request.authMode,
        billingPrincipalId: request.billingPrincipalId,
        ...(request.profileScope !== undefined && { profileScope: request.profileScope }),
        parentInstanceId: request.parentInstanceId ?? null,
        ...(request.privateTools === true && { privateTools: true }),
        ...(request.nativeSubagents === true && { nativeSubagents: true }),
        grants: request.grants.toSorted((first, second) => first.resourceId.localeCompare(second.resourceId)),
    })

const assertIdentifier = (
    value: unknown,
    label: string,
): void => {
    if (
        typeof value !== 'string'
        || !IDENTIFIER_PATTERN.test(value)
    )
        throw invalidRequest(`${label} is not a valid identifier.`)
}

const assertEnvironmentName = (
    name: string,
    fail: (message: string) => SandboxLaunchError,
): void => {
    if (!ENVIRONMENT_NAME.test(name))
        throw fail('An environment variable name is invalid.')

    if (FORBIDDEN_ENVIRONMENT.test(name))
        throw fail('Cloud credentials and container engine settings cannot be passed to an agent.')

    if (RESERVED_ENVIRONMENT.test(name))
        throw fail('An environment variable name is reserved by the runner.')
}

const isStringRecord = (value: unknown): value is Record<string, string> => !!value
    && typeof value === 'object'
    && !Array.isArray(value)
    && Object.values(value).every(entry => typeof entry === 'string')

export const validateSandboxLaunchRequest = (request: SandboxLaunchRequest): void => {
    if (
        !request
        || typeof request !== 'object'
    )
        throw invalidRequest('The launch request is missing.')

    assertIdentifier(request.launchRequestId, 'Launch request ID')
    assertIdentifier(request.customerId, 'Customer ID')
    assertIdentifier(request.conversationId, 'Conversation ID')
    assertIdentifier(request.participantId, 'Participant ID')
    assertIdentifier(request.profileId, 'Profile ID')
    assertIdentifier(request.billingPrincipalId, 'Billing principal ID')

    if (
        request.profileScope !== undefined
        && (typeof request.profileScope !== 'string' || !CLAUDE_SCOPE.test(request.profileScope) || request.authMode !== 'customer-sign-in')
    )
        throw invalidRequest('The Claude settings account scope is invalid.')

    if (!SUPPORTED_AUTH_MODES.has(request.authMode))
        throw invalidRequest('Select an explicit provider authentication mode.')

    assertIdentifier(request.organizationId, 'Organization ID')
    assertIdentifier(request.workspaceId, 'Workspace ID')

    if (request.parentInstanceId !== undefined)
        assertIdentifier(request.parentInstanceId, 'Parent instance ID')

    if (
        !Number.isSafeInteger(request.sessionGeneration)
        || request.sessionGeneration < 1
    )
        throw invalidRequest('Session generation must be a positive integer.')

    if (!isAgentFileGrantSelectionList(request.grants))
        throw invalidRequest('File grants must be explicit resource selections.')

    if (
        (request.privateTools !== undefined && typeof request.privateTools !== 'boolean')
        || (request.privateTools === true && (request.grants.length > 0 || request.parentInstanceId !== undefined || request.participantId !== CONVERSATION_DEFAULT_PARTICIPANT_ID || request.billingPrincipalId !== AGENT_PRIVATE_SANDBOX_NO_BILLING))
    )
        throw invalidRequest('Private tool sandboxes cannot use filesystem grants or a parent instance.')

    if (
        (request.nativeSubagents !== undefined && typeof request.nativeSubagents !== 'boolean')
        || (request.nativeSubagents === true && request.privateTools === true)
    )
        throw invalidRequest('Native subagents must be an explicit choice for a native participant.')

    if ('environment' in request)
        throw invalidRequest('A launch request cannot set sandbox environment variables.')
}

const validateProfiles = (profiles: readonly SandboxProfile[]): void => {
    const profileIds = new Set<string>()

    for (const profile of profiles) {
        if (
            typeof profile.profileId !== 'string'
            || !IDENTIFIER_PATTERN.test(profile.profileId)
            || profileIds.has(profile.profileId)
        )
            throw invalidConfig('Every profile needs a unique valid ID.')

        profileIds.add(profile.profileId)

        const resources = profile.fileResources

        if (resources !== undefined) {
            if (
                !Array.isArray(resources)
                || resources.length > 32
                || !resources.every(isAgentFileResource)
                || new Set(
                    resources.map(resource => resource.resourceId),
                ).size !== resources.length
            )
                throw invalidConfig('Profile file resources must have unique valid IDs, revisions, labels and access modes.')

            for (const resource of resources)
                normalizeAbsolutePath(resource.hostPath, 'Profile resource path')
        }

        if (
            profile.mcpRelay !== undefined
            && typeof profile.mcpRelay !== 'boolean'
        )
            throw invalidConfig('The profile MCP relay setting must be boolean.')

        if (
            profile.authModes !== undefined
            && (!Array.isArray(profile.authModes) || profile.authModes.some(mode => !SUPPORTED_AUTH_MODES.has(mode)))
        )
            throw invalidConfig('Profile authentication modes are invalid.')

        if (!SUPPORTED_HARNESSES.has(profile.harness))
            throw invalidConfig('Profile harness is unknown.')

        if (
            profile.isolation !== undefined
            && profile.isolation !== 'shared'
            && profile.isolation !== 'dedicated'
        )
            throw invalidConfig('Profile isolation must be shared or dedicated.')

        if (
            profile.isolation === 'shared'
            && (profile.owner !== 'customer' || (profile.harness !== 'claude-code' && profile.harness !== 'codex') || !profile.authModes?.includes('customer-sign-in'))
        )
            throw invalidConfig('Shared environments require a customer subscription profile.')

        if (!DIGEST_PINNED_IMAGE.test(profile.image))
            throw invalidConfig('Profile images must be pinned by sha256 digest.')

        if (
            !Array.isArray(profile.command)
            || profile.command.some(part => typeof part !== 'string')
        )
            throw invalidConfig('A profile command must be a list of strings.')

        if (
            profile.owner !== 'lixpi'
            && profile.owner !== 'customer'
        )
            throw invalidConfig('A profile owner must be lixpi or customer.')

        if (!isStringRecord(profile.environment))
            throw invalidConfig('Profile environment values must be strings.')

        if (
            (profile.privateTools !== undefined && typeof profile.privateTools !== 'boolean')
            || (profile.privateTools === true &&
                (profile.owner !== 'lixpi' || profile.harness !== 'lixpi' || profile.command.length !== 0 || Object.keys(profile.environment).length !== 0 || profile.mcpRelay === true || (profile.fileResources?.length ?? 0) > 0 || profile.authModes?.length !== 1 || profile.authModes[0] !== 'lixpi-metered'))
        )
            throw invalidConfig('Private tool profiles require a Lixpi image without commands, credentials, relay, environment or host files.')

        if (profile.customAdapter !== undefined) {
            const adapter = profile.customAdapter

            if (
                profile.harness !== 'custom'
                || profile.owner !== 'customer'
                || adapter?.version !== 1
                || !Array.isArray(adapter.command)
                || !adapter.command.length
                || adapter.command.length > 32
                || !adapter.command.every(part => typeof part === 'string' && part.length <= 1024 && !part.includes('\0'))
                || !adapter.command[0].startsWith('/')
            )
                throw invalidConfig('A custom harness needs a customer-owned versioned adapter with an absolute executable path.')
        }

        for (const name of Object.keys(profile.environment))
            assertEnvironmentName(name, invalidConfig)
    }
}

export const validateSandboxRunnerConfig = (config: SandboxRunnerConfig): void => {
    if (
        typeof config.runnerId !== 'string'
        || !IDENTIFIER_PATTERN.test(config.runnerId)
    )
        throw invalidConfig('Runner ID is not a valid identifier.')

    if (
        config.location !== 'customer'
        && config.location !== 'lixpi-hosted'
    )
        throw invalidConfig('Runner location must be customer or lixpi-hosted.')

    if (
        typeof config.network !== 'string'
        || !NETWORK_NAME.test(config.network)
        || FORBIDDEN_NETWORKS.has(config.network)
    )
        throw invalidConfig('Sandboxes need a dedicated Docker network. The host network and default bridge are not allowed.')

    const user = SANDBOX_USER.exec(config.sandboxUser ?? '')

    if (
        !user
        || Number(user[1]) === 0
        || Number(user[2]) === 0
    )
        throw invalidConfig('The sandbox user must be a numeric uid:gid other than root.')

    if (
        !Number.isSafeInteger(config.capacity)
        || config.capacity < 1
    )
        throw invalidConfig('Runner capacity must be a positive integer.')

    if (
        !Number.isSafeInteger(config.maxLeaseMs)
        || config.maxLeaseMs < 1
        || config.maxLeaseMs > 300000
    )
        throw invalidConfig('The maximum lease must be between one millisecond and five minutes.')

    if (
        !Array.isArray(config.allowedCustomerIds)
        || config.allowedCustomerIds.some(customerId => typeof customerId !== 'string' || !IDENTIFIER_PATTERN.test(customerId))
    )
        throw invalidConfig('Allowed customer IDs must be valid identifiers.')

    if (
        config.location === 'customer'
        && config.allowedCustomerIds.length !== 1
    )
        throw invalidConfig('Customer runners must be enrolled to one customer.')

    if (!Array.isArray(config.grantRoots))
        throw invalidConfig('Grant roots must be a list.')

    if (
        config.location === 'lixpi-hosted'
        && (config.grantRoots.length > 0 || config.profiles.some(profile => profile.fileResources?.length))
    )
        throw invalidConfig('Hosted runners cannot expose host bind grants.')

    for (const root of config.grantRoots) {
        if (normalizeAbsolutePath(root, 'Grant root') === '/')
            throw invalidConfig('The filesystem root cannot be a grant root.')
    }

    for (const path of config.protectedPaths)
        normalizeAbsolutePath(path, 'Protected path')

    const {
        memoryBytes,
        cpus,
        pids,
        tmpBytes,
    } = config.limits

    if (
        !Number.isSafeInteger(memoryBytes)
        || !Number.isSafeInteger(pids)
        || !Number.isSafeInteger(tmpBytes)
        || !(cpus > 0)
        || memoryBytes < 1
        || pids < 1
        || tmpBytes < 1
    )
        throw invalidConfig('Sandbox limits must be positive.')

    if (
        !Number.isSafeInteger(config.stopTimeoutSeconds)
        || config.stopTimeoutSeconds < 0
    )
        throw invalidConfig('The stop timeout must be a non-negative whole number of seconds.')

    const settings = config.claudeSettings

    if (
        settings !== undefined
        && (config.location !== 'customer' ||
            !settings ||
            typeof settings.accountScope !== 'string' ||
            !CLAUDE_SCOPE.test(settings.accountScope) ||
            typeof settings.image !== 'string' ||
            !DIGEST_PINNED_IMAGE.test(settings.image) ||
            typeof settings.profilesVolume !== 'string' ||
            !CLAUDE_DOCKER_VOLUME.test(settings.profilesVolume) ||
            typeof settings.controlVolume !== 'string' ||
            !CLAUDE_DOCKER_VOLUME.test(settings.controlVolume) ||
            settings.profilesVolume === settings.controlVolume)
    )
        throw invalidConfig('Claude Settings requires a customer runner, a pinned coding sandbox image and separate local volumes.')

    if (
        config.codexSettings
        && (config.location !== 'customer' ||
            !CLAUDE_SCOPE.test(config.codexSettings.accountScope) ||
            !DIGEST_PINNED_IMAGE.test(config.codexSettings.image) ||
            !config.profiles.some(
                profile =>
                    profile.image === config.codexSettings!.image && profile.harness === 'codex' && profile.owner === 'customer' && profile.authModes?.includes('customer-sign-in'),
            ))
    )
        throw invalidConfig('Codex Settings requires a customer-owned Codex subscription profile pinned to the configured workload image.')

    validateProfiles(config.profiles)

    if (
        config.location !== 'customer'
        && config.profiles.some(profile => profile.customAdapter)
    )
        throw invalidConfig('Custom adapters require a customer runner.')

    if (
        config.location !== 'lixpi-hosted'
        && config.profiles.some(profile => profile.privateTools)
    )
        throw invalidConfig('Private tool profiles require a dedicated Lixpi-hosted runner.')
}

const buildEnvironment = (
    profile: SandboxProfile,
    instanceId: string,
): string[] => {
    const environment: Record<string, string> = {
        ...profile.environment,
        HOME: SANDBOX_HOME_PATH,
        LIXPI_SANDBOX_INSTANCE_ID: instanceId,
        LIXPI_SANDBOX_SCRATCH: SANDBOX_SCRATCH_PATH,
    }

    return Object.entries(environment)
        .toSorted(([first], [second]) => first.localeCompare(second)).flatMap(([name, value]) => ['--env', `${name}=${value}`])
}

const volumeMount = (
    name: string,
    target: string,
): string => `type=volume,source=${name},target=${target}`

export const buildSandboxContainerSpec = ({
    config,
    profile,
    request,
    grants,
    credential,
    claudeProfile,
    mcpRelayDirectory,
    workspaceSocket,
}: BuildSandboxContainerSpecInput): SandboxContainerSpec & { labels: Record<string, string> } => {
    const instanceId = sandboxInstanceId(request.customerId, request.launchRequestId)
    const name = sandboxContainerName(instanceId)
    const volumeNames = sandboxVolumeNames(instanceId)
    const sandboxUser = claudeProfile ? `${claudeProfile.uid}:${claudeProfile.uid}` : config.sandboxUser
    const [uid, gid] = sandboxUser.split(':')
    const labels: Record<string, string> = {
        [SANDBOX_LABELS.marker]: 'true',
        [SANDBOX_LABELS.instanceId]: instanceId,
        [SANDBOX_LABELS.launchRequestId]: request.launchRequestId,
        [SANDBOX_LABELS.customerId]: request.customerId,
        [SANDBOX_LABELS.conversationId]: request.conversationId,
        [SANDBOX_LABELS.sessionGeneration]: String(request.sessionGeneration),
        [SANDBOX_LABELS.participantId]: request.participantId,
        [SANDBOX_LABELS.profileId]: profile.profileId,
        [SANDBOX_LABELS.harness]: profile.harness,
        [SANDBOX_LABELS.runnerId]: config.runnerId,
        [SANDBOX_LABELS.specHash]: sandboxSpecHash(request),
    }

    if (
        grants.some(grant => grant.access === 'read-write')
        && !workspaceSocket
    )
        throw new SandboxLaunchError('grant-invalid', 'Writable file grants require the runner filesystem service.')

    const codexSubscription = profile.harness === 'codex'
        && request.authMode === 'customer-sign-in'
        && !!request.profileScope
    const filesystemVolume = `lixpi-${instanceId}-files`

    return {
        name,
        labels,
        sandboxUser,
        volumes: [... (profile.privateTools ? [volumeNames.scratch] : Object.values(volumeNames)).map(
            volumeName => ({
                name: volumeName,
                ...(profile.privateTools && { options: {
                    type: 'tmpfs' as const,
                    device: 'tmpfs' as const,
                    o: `size=${config.limits.tmpBytes},nosuid,nodev,noexec,mode=0700,uid=${uid},gid=${gid}`,
                } }),
                labels: {
                    [SANDBOX_LABELS.marker]: 'true',
                    [SANDBOX_LABELS.runnerId]: config.runnerId,
                    [SANDBOX_LABELS.instanceId]: instanceId,
                },
            }),
        ), ...(codexSubscription ? [{
            name:codexTranscriptVolume(instanceId),
            labels:{
                [SANDBOX_LABELS.marker]:'true',
                [SANDBOX_LABELS.runnerId]:config.runnerId,
                [SANDBOX_LABELS.instanceId]:instanceId,
            },
        }] : []), ...(workspaceSocket ? [{
            name: filesystemVolume,
            labels: {
                [SANDBOX_LABELS.marker]: 'true',
                [SANDBOX_LABELS.runnerId]: config.runnerId,
                [SANDBOX_LABELS.instanceId]: instanceId,
            },
            options: {
                type: '9p' as const,
                device: workspaceSocket,
                o: 'trans=unix,version=9p2000.L,cache=none,directio,access=any,msize=131072,nodev,nosuid',
            },
        }] : [])],
        createArguments: [
            '--name', name,
            '--init',
            '--pull', 'never',
            '--user', sandboxUser,
            '--workdir', (
                profile.privateTools
                || claudeProfile
            )
                ? SANDBOX_SCRATCH_PATH
                : '/workspace',
            '--network', profile.privateTools ? 'none' : config.network,
            '--cgroupns', 'private',
            '--ipc', 'private',
            '--security-opt', 'no-new-privileges',
            '--cap-drop', 'ALL',
            '--read-only',
            '--restart', 'no',
            '--memory', String(config.limits.memoryBytes),
            '--memory-swap', String(config.limits.memoryBytes),
            '--cpus', String(config.limits.cpus),
            '--pids-limit', String(config.limits.pids),
            '--stop-timeout', String(config.stopTimeoutSeconds),
            '--tmpfs', `/tmp:rw,nosuid,nodev,noexec,size=${config.limits.tmpBytes},mode=1777`,
            ...(claudeProfile ? ['--log-driver', 'none'] : [
                '--log-driver', 'local',
                '--log-opt', 'max-size=10m',
                '--log-opt', 'max-file=2',
            ]),
            '--mount', volumeMount(volumeNames.scratch, SANDBOX_SCRATCH_PATH) + (profile.privateTools ? ',volume-nocopy' : ''),
            ...(!profile.privateTools ? ['--mount', volumeMount(volumeNames.home, claudeProfile ? CLAUDE_HOME_PATH : SANDBOX_HOME_PATH)] : []),
            ...(claudeProfile ? ['--mount', claudeSettingsMount(claudeProfile)] : []),
            ...(credential ? ['--mount', `type=bind,source=${credential.source},target=${SANDBOX_PROVIDER_KEY_PATH},bind-recursive=disabled,readonly`] : []),
            ...(mcpRelayDirectory ? ['--mount', `type=bind,source=${mcpRelayDirectory},target=${SANDBOX_MCP_DIRECTORY},bind-recursive=disabled,readonly`] : []),
            ...(workspaceSocket
                ? ['--mount', `${volumeMount(filesystemVolume, '/workspace/resources')},volume-nocopy`]
                : grants.flatMap(
                    grant => [
                        '--mount',
                        [
                            'type=bind',
                            `source=${grant.hostPath}`,
                            `target=${grant.containerPath}`,
                            'bind-recursive=disabled',
                            'bind-propagation=rprivate',
                            'readonly',
                        ].join(','),
                    ],
                )),
            ...Object.entries(labels).flatMap(([key, value]) => ['--label', `${key}=${value}`]),
            ...(codexSubscription
                ? [
                    '--env', 'HOME=/home/agent', '--no-healthcheck', '--entrypoint', '/usr/local/bin/codex', profile.image,
                    'exec-server', '--listen', `ws://127.0.0.1:${CODEX_EXEC_PORT}`,
                ]
                : claudeProfile
                    ? [
                        '--env', `HOME=${CLAUDE_HOME_PATH}`,
                        '--env', `CLAUDE_CONFIG_DIR=${CLAUDE_ACCOUNT_PATH}`,
                        '--env', `LIXPI_SANDBOX_INSTANCE_ID=${instanceId}`,
                        '--env', `LIXPI_SANDBOX_SCRATCH=${SANDBOX_SCRATCH_PATH}`,
                        '--no-healthcheck',
                        '--entrypoint', '/usr/local/bin/node',
                        profile.image,
                        `${CLAUDE_SANDBOX_SOURCE}/hold-participant-profile.ts`,
                    ]
                    : [
                        ...buildEnvironment(profile, instanceId),
                        ...(profile.privateTools ? ['--no-healthcheck', '--entrypoint', '/bin/sleep'] : []),
                        profile.image,
                        ...(profile.privateTools ? ['infinity'] : profile.command),
                    ]),
        ],
    }
}
