import {
    type ConversationContextMode,
    type ConversationMidRunPolicy,
} from './agent-conversation.ts'
import {
    type AgentModelConfigurations,
} from './agent-model-configuration.ts'
import {
    type ConversationNativeDelegation,
    type ConversationParticipantHarness,
} from './agent-session.ts'

export type AccountAgentPreferences = {
    contextMode: ConversationContextMode
    midRunPolicy: ConversationMidRunPolicy
}

export type AgentOrchestrationPlacement = 'customer' | 'lixpi-hosted'
export type AgentOrchestrationAuthMode = 'customer-sign-in' | 'customer-api-key' | 'lixpi-metered'

export type AgentFileGrantAccess = 'read-only' | 'read-write'

export type AgentFileResource = {
    resourceId: string
    revision: string
    label: string
    accessModes: AgentFileGrantAccess[]
}

export type AgentFileGrantSelection = Pick<AgentFileResource, 'resourceId' | 'revision'> & {
    access: AgentFileGrantAccess
}

const fileResourceToken = (value: unknown): value is string => typeof value === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/u.test(value)

const fileGrantAccess = (value: unknown): value is AgentFileGrantAccess => value === 'read-only' || value === 'read-write'

export const isAgentFileResource = (value: unknown): value is AgentFileResource => {
    if (
        !value
        || typeof value !== 'object'
        || Array.isArray(value)
    )
        return false

    const resource = value as Partial<AgentFileResource>

    return (
        fileResourceToken(resource.resourceId)
            && fileResourceToken(resource.revision)
            && typeof resource.label === 'string'
            && resource.label.trim().length > 0
            && resource.label.length <= 100
            && !/[/\\\p{Cc}]/u.test(resource.label)
            && Array.isArray(resource.accessModes)
            && resource.accessModes.length > 0
            && resource.accessModes.length <= 2
            && new Set(resource.accessModes).size === resource.accessModes.length
            && resource.accessModes.every(fileGrantAccess)
    )
}

const isAgentFileGrantSelection = (value: unknown): value is AgentFileGrantSelection => {
    if (
        !value
        || typeof value !== 'object'
        || Array.isArray(value)
    )
        return false

    const grant = value as Partial<AgentFileGrantSelection>

    return Object.keys(grant).length === 3
        && fileResourceToken(grant.resourceId)
        && fileResourceToken(grant.revision)
        && fileGrantAccess(grant.access)
}

export const isAgentFileGrantSelectionList = (value: unknown): value is AgentFileGrantSelection[] => Array.isArray(value)
    && value.length <= 32
    && value.every(isAgentFileGrantSelection)
    && new Set(
        value.map(grant => grant.resourceId),
    ).size === value.length

export const allowsAgentFileGrant = (
    resource: AgentFileResource,
    grant: AgentFileGrantSelection,
): boolean => resource.resourceId === grant.resourceId
    && resource.revision === grant.revision
    && resource.accessModes.includes(grant.access)

export type AgentRunnerBillingAttribution = {
    source: 'customer'
    authMode: Exclude<AgentOrchestrationAuthMode, 'lixpi-metered'>
    billingPrincipalId: string
}

export const isCustomerRunnerBillingAttribution = (billing: AgentRunnerBillingAttribution | undefined): billing is AgentRunnerBillingAttribution =>
    billing?.source === 'customer'
        && (billing.authMode === 'customer-api-key' || billing.authMode === 'customer-sign-in')
        && typeof billing.billingPrincipalId === 'string'
        && /^[a-f0-9]{64}$/.test(billing.billingPrincipalId)

export const supportsAgentRunnerAuthMode = (
    harness: string,
    mode: AgentOrchestrationAuthMode,
    claudeCustomerSignIn = false,
): boolean => mode === 'customer-api-key'
    || (mode === 'customer-sign-in' && (harness !== 'claude-code' || claudeCustomerSignIn))

export type AgentOrchestrationRecovery = {
    graceMs: number
} & (
    | { onLeadLoss: 'pause' }
    | {
        onLeadLoss: 'takeover'
        eligibleHarnesses?: ConversationParticipantHarness[]
        eligibleTierIds?: string[]
    }
)

export type AgentAttemptHeartbeat = {
    intervalMs: number
    missedThreshold: number
}

export const DEFAULT_AGENT_ATTEMPT_HEARTBEAT: AgentAttemptHeartbeat = {
    intervalMs: 10_000,
    missedThreshold: 3,
}

export type AgentOrchestrationDefaults = {
    clarificationRecipient?: 'assigner' | 'lead'
    placement?: AgentOrchestrationPlacement
    authMode?: AgentOrchestrationAuthMode
    recovery?: AgentOrchestrationRecovery
    attemptHeartbeat?: AgentAttemptHeartbeat
}

export type AgentOrchestrationSessionScope = {
    organizationId: string
    workspaceId: string
    conversationAssetId: string
    sessionGeneration: number
}

export type AgentOrchestrationProfileScope = {
    kind: 'profile'
    runnerId: string
    profileId: string
}

export type AgentOrchestrationParticipantScope = AgentOrchestrationSessionScope & {
    kind: 'participant'
    participantId: string
}

export type AgentOrchestrationOverride = {
    scope: AgentOrchestrationProfileScope | AgentOrchestrationParticipantScope
    preferences: AgentOrchestrationDefaults
}

export type AgentHelperLaunchGrant = AgentOrchestrationSessionScope & {
    grantId: string
    purpose: 'delegate' | 'takeover'
    parentParticipantId: string
    runnerId: string
    profileId: string
    maxLaunches: number
}

export type AgentHelperLaunchProfile = Omit<AgentOrchestrationProfileScope, 'kind'>

// Applies to helpers that agents launch in a session the person started. The
// lead and every helper share one count per session generation. An absent
// limit is unlimited; an empty profile list lets agents launch nothing beyond
// the session-scoped grants above.
export type AgentHelperLaunchPolicy = {
    authorizedProfiles: AgentHelperLaunchProfile[]
    maxLaunches?: number
    maxDepth?: number
}

export type AccountAgentOrchestrationContent = {
    defaults: AgentOrchestrationDefaults
    overrides: AgentOrchestrationOverride[]
    launchGrants: AgentHelperLaunchGrant[]
    helperLaunch?: AgentHelperLaunchPolicy
    // Profiles saved before model profiles became separate records. The API
    // imports them into the account's profile records on first use, then
    // removes this copy. Clients never write it.
    modelConfigurations?: AgentModelConfigurations
}

export type AccountAgentOrchestration = AccountAgentOrchestrationContent & {
    revision: number
}

export type AccountPreferences = {
    appearance?: string
    agent?: AccountAgentPreferences
    orchestration?: AccountAgentOrchestration
}

export type AccountPreferencesUpdate = Omit<AccountPreferences, 'orchestration'> & {
    orchestration?: AccountAgentOrchestrationContent & { baseRevision: number }
}

export type AgentOrchestrationOptions = {
    enrollmentAvailable: boolean
    profiles: Array<Omit<AgentOrchestrationProfileScope, 'kind'> & {
        location: AgentOrchestrationPlacement
        fileResources?: AgentFileResource[]
    }>
    tiers: Array<{
        id: string
        label: string
    }>
}

export type AgentHarnessInventoryEntry = {
    harness: Extract<ConversationParticipantHarness, 'claude-code' | 'codex'>
    connection: 'connected' | 'disconnected' | 'unavailable'
    runnerAvailability: 'available' | 'busy' | 'offline' | 'unavailable'
    nativeDelegation?: Pick<ConversationNativeDelegation, 'control' | 'observation'>
}

export type AgentOrchestrationResolutionScope = Partial<AgentOrchestrationSessionScope & {
    participantId: string
    runnerId: string
    profileId: string
}>

export const sameAgentOrchestrationSession = (
    first: AgentOrchestrationSessionScope,
    second: Partial<AgentOrchestrationSessionScope>,
): boolean =>
    first.organizationId === second.organizationId
        && first.workspaceId === second.workspaceId
        && first.conversationAssetId === second.conversationAssetId
        && first.sessionGeneration === second.sessionGeneration

export const authorizesAgentHelperProfile = (
    policy: AgentHelperLaunchPolicy | undefined,
    profile: Partial<AgentHelperLaunchProfile>,
): boolean =>
    policy?.authorizedProfiles.some(candidate => candidate.runnerId === profile.runnerId && candidate.profileId === profile.profileId) ?? false

// The lead or a participant with no recorded spawner is level 0, so a helper
// it launches is level 1.
export const exceedsAgentHelperDepth = (
    policy: AgentHelperLaunchPolicy | undefined,
    level: number,
): boolean => policy?.maxDepth !== undefined && level > policy.maxDepth

export const exhaustsAgentHelperLaunches = (
    policy: AgentHelperLaunchPolicy | undefined,
    launched: number,
): boolean => policy?.maxLaunches !== undefined && launched >= policy.maxLaunches

export const resolveAccountAgentOrchestration = (
    settings: AccountAgentOrchestration | undefined,
    target: AgentOrchestrationResolutionScope,
): AgentOrchestrationDefaults => {
    const profile = settings?.overrides.find(
        ({ scope }) =>
            scope.kind === 'profile'
            && scope.runnerId === target.runnerId
            && scope.profileId === target.profileId,
    )
    const participant = settings?.overrides.find(
        ({ scope }) =>
            scope.kind === 'participant'
            && scope.participantId === target.participantId
            && sameAgentOrchestrationSession(scope, target),
    )

    return {
        ...settings?.defaults,
        ...profile?.preferences,
        ...participant?.preferences,
    }
}
