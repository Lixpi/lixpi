import {
    type AgentOrchestrationAuthMode,
    type AgentFileGrantAccess,
    type AgentFileGrantSelection,
    type AgentFileResource,
    type ConversationParticipantHarness,
} from '@lixpi/constants'
import {
    type LocalAgentModelConfig,
} from '../inference/local-model-routes.ts'

// A sandbox sees host files only through grants the user selected. Every
// grant is read-only unless the user explicitly allowed writes.
export type SandboxAccess = AgentFileGrantAccess

export type SandboxFileResource = AgentFileResource & { hostPath: string }

export type SandboxGrantRequest = {
    hostPath: string
    containerPath: string
    access?: SandboxAccess
}

// A grant after the trusted runner resolved its host path. Only the runner
// performs this resolution, so a sandbox can never name a path it reaches.
export type SandboxGrant = {
    hostPath: string
    containerPath: string
    access: SandboxAccess
}

// A customer runner runs on infrastructure the customer controls. Lixpi
// hosted runners refuse customer-defined launch profiles.
export type SandboxRunnerLocation = 'customer' | 'lixpi-hosted'

export type SandboxProfileOwner = 'lixpi' | 'customer'

export type SandboxProfile = {
    profileId: string
    harness: ConversationParticipantHarness
    owner: SandboxProfileOwner
    // Pinned by digest so an idempotent relaunch cannot pick up a new image.
    image: string
    isolation?: 'shared' | 'dedicated'
    command: readonly string[]
    environment: Readonly<Record<string, string>>
    authModes?: readonly AgentOrchestrationAuthMode[]
    privateTools?: boolean
    customAdapter?: {
        version: 1
        command: readonly string[]
    }
    mcpRelay?: boolean
    fileResources?: readonly SandboxFileResource[]
}

export type SandboxLimits = {
    memoryBytes: number
    cpus: number
    pids: number
    tmpBytes: number
}

export type ClaudeSettingsConfig = {
    accountScope: string
    image: string
    profilesVolume: string
    controlVolume: string
}

export type SandboxRunnerConfig = {
    runnerId: string
    location: SandboxRunnerLocation
    // A dedicated user-defined Docker network. The host network and the
    // default bridge are rejected.
    network: string
    capacity: number
    maxLeaseMs: number
    allowedCustomerIds: readonly string[]
    credentialRoot?: string
    claudeSettings?: ClaudeSettingsConfig
    codexSettings?: {
        accountScope: string
        image: string
    }
    localModels?: readonly LocalAgentModelConfig[]
    // Numeric uid:gid. Root is rejected.
    sandboxUser: string
    // Every grant must resolve inside one of these host directories.
    grantRoots: readonly string[]
    // Paths no grant may equal, contain or sit inside, in addition to the
    // built-in engine sockets and system directories.
    protectedPaths: readonly string[]
    profiles: readonly SandboxProfile[]
    limits: SandboxLimits
    stopTimeoutSeconds: number
}

export type SandboxLaunchRequest = {
    // Stable for retries. A repeated request returns the same instance.
    launchRequestId: string
    customerId: string
    organizationId: string
    workspaceId: string
    conversationId: string
    sessionGeneration: number
    participantId: string
    profileId: string
    authMode: AgentOrchestrationAuthMode
    profileScope?: string
    billingPrincipalId: string
    grants: readonly AgentFileGrantSelection[]
    privateTools?: boolean
    // The workspace's permission for this harness to start its own
    // subagents. Absent means off.
    nativeSubagents?: boolean
    // A child may only receive a subset of this sandbox's grants.
    parentInstanceId?: string
}

export type SandboxContainerState =
    | 'created'
    | 'running'
    | 'paused'
    | 'restarting'
    | 'removing'
    | 'exited'
    | 'dead'

export type SandboxInstance = {
    instanceId: string
    launchRequestId: string
    customerId: string
    organizationId: string
    workspaceId: string
    conversationId: string
    sessionGeneration: number
    participantId: string
    profileId: string
    authMode: AgentOrchestrationAuthMode
    billingPrincipalId: string
    harness: ConversationParticipantHarness
    parentInstanceId?: string
    state: SandboxContainerState
    grants: SandboxGrant[]
}

export type SandboxLaunchResult = {
    status: 'created' | 'existing'
    instance: SandboxInstance
}

export type SandboxFailureCode =
    | 'invalid-request'
    | 'invalid-runner-config'
    | 'unknown-profile'
    | 'profile-not-allowed-on-runner'
    | 'grant-invalid'
    | 'grant-missing'
    | 'grant-outside-roots'
    | 'grant-protected-path'
    | 'grant-overlap'
    | 'grant-exceeds-parent'
    | 'parent-unavailable'
    | 'write-conflict'
    | 'launch-request-conflict'
    | 'native-busy'
    | 'native-control-unverified'
    | 'restart-stale'
    | 'launch-cancelled'
    | 'launch-expired'
    | 'tenant-mismatch'
    | 'unavailable'
    | 'capacity-exhausted'
    | 'lease-invalid'
    | 'instance-unknown'
    | 'auth-mode-unavailable'
    | 'claude-sign-in-required'
    | 'codex-sign-in-required'
    | 'engine-failure'

// Messages describe the condition only. They never echo identities, host
// paths or engine output, which the runner keeps in its own logs.
export class SandboxLaunchError extends Error {
    readonly code: SandboxFailureCode

    constructor(
        code: SandboxFailureCode,
        message: string,
    ) {
        super(message)
        this.name = 'SandboxLaunchError'
        this.code = code
    }
}
