import {
    type ConversationNativeDelegation,
} from './agent-session.ts'

export type WorkspaceNativeHarness = 'codex' | 'claude-code'

export type WorkspaceAgentLead = {
    harnessId: 'lixpi' | WorkspaceNativeHarness | 'custom'
    profileId?: string
    runnerId?: string
}

export type WorkspaceAgentModelRouting =
    | { kind: 'account-default' }
    | {
        kind: 'saved-profile'
        profileId: string
    }

export type WorkspaceAgentSettings = {
    compositionApprovalMode?: 'ask' | 'review' | 'full'
    lead: WorkspaceAgentLead
    modelRouting: WorkspaceAgentModelRouting
    nativeSubagents: Record<WorkspaceNativeHarness, boolean>
}

export type WorkspaceAgentLeadOption = {
    lead: WorkspaceAgentLead
    label: string
    available: boolean
    unavailableReason?: string
}

export type WorkspaceAgentConfigurationObstacle = {
    id: string
    conversationId?: string
    kind: string
    label: string
    canInterrupt: boolean
}

export type WorkspaceAgentConfigurationPending = {
    changeId: string
    baseRevision: number
    settings: WorkspaceAgentSettings
    phase: 'decision-required' | 'draining' | 'interrupting' | 'applying'
    requestedAt: string
    obstacles: WorkspaceAgentConfigurationObstacle[]
    hasMoreObstacles: boolean
    obstacleDigest: string
    canCancel: boolean
    blockedReason?: 'WORKSPACE_AGENT_CONFIGURATION_AUTHORIZATION_EXPIRED'
}

export type WorkspaceAgentConfigurationState = {
    protocolVersion: 1
    workspaceId: string
    revision: number
    applied: {
        settings: WorkspaceAgentSettings
        appliedAt: string
    }
    pending?: WorkspaceAgentConfigurationPending
    canEdit: boolean
    canManageCompositionPolicy?: boolean
    leadOptions: WorkspaceAgentLeadOption[]
    effectiveModelProfile?: {
        id: string
        name: string
    }
    accountDefaultModelProfileId?: string
    accountDefaultModelProfileBelongsToViewer: boolean
    effectiveModelProfileBelongsToViewer: boolean
    nativeSubagentStatus: Record<WorkspaceNativeHarness, ConversationNativeDelegation>
    modelProfileOptions: Array<{
        id: string
        name: string
    }>
}

export type WorkspaceAgentConfigurationReadRequest = {
    workspaceId: string
}

export type WorkspaceAgentConfigurationUpdateRequest = WorkspaceAgentConfigurationReadRequest & {
    expectedRevision: number
    settings: WorkspaceAgentSettings
    selectModelRouting?: true
}

export type WorkspaceAgentConfigurationCancelRequest = WorkspaceAgentConfigurationReadRequest & {
    expectedRevision: number
    changeId: string
}

export type WorkspaceAgentConfigurationDecideRequest = WorkspaceAgentConfigurationCancelRequest & {
    obstacleDigest: string
    decision: 'finish-current-work' | 'interrupt-and-restart'
}

export type WorkspaceAgentConfigurationResult = {
    status: 'applied' | 'decision-required' | 'scheduled' | 'interrupting' | 'unchanged' | 'rejected'
    state: WorkspaceAgentConfigurationState
    reason?: string
}
