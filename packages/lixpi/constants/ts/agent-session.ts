import {
    type AgentRunnerBillingAttribution,
    type AgentOrchestrationAuthMode,
    type AgentFileGrantSelection,
    type AgentFileResource,
} from './account-preferences.ts'
import {
    type ConversationCommandBase,
    type ConversationFailure,
    type ConversationSourceSnapshot,
    type ConversationResponseMetadata,
    type ConversationTurn,
} from './agent-conversation.ts'
import {
    type AgentPrivateSandboxOperation,
} from './agent-private-sandbox.ts'

// Every conversation starts with the built-in Lixpi agent as its lead. A
// conversation stored before sessions existed reads as this generation and
// lead until its first session write records them explicitly.
export const CONVERSATION_DEFAULT_PARTICIPANT_ID = 'lixpi'
export const CONVERSATION_INITIAL_SESSION_GENERATION = 1
export const CONVERSATION_SESSION_PAGE_LIMIT = 100

export const isAgentRunnerId = (value: unknown): value is string => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:@-]{0,127}$/u.test(value)

export const conversationGraphScope = (runnerId: string): string => {
    if (!isAgentRunnerId(runnerId))
        throw new Error('CONVERSATION_GRAPH_RUNNER_ID_INVALID')

    const token = [...new TextEncoder().encode(runnerId)].map(byte => byte.toString(16).padStart(2, '0')).join('')

    return `conversation.internal.graph.${token}`
}

export const CONVERSATION_GRAPH_EXIT_STREAM = 'CONVERSATION_GRAPH_EXITS'
export const CONVERSATION_GRAPH_EXIT_SUBJECT = 'conversation.internal.graph.*.*.exit'

export type ConversationParticipantHarness = 'lixpi' | 'claude-code' | 'codex' | 'custom'

export type ConversationNativeDelegationMode = 'managed-only' | 'native-allowed'

export type ConversationNativeDelegation = {
    control: 'supported' | 'unsupported' | 'unknown'
    observation: 'supported' | 'unsupported' | 'unknown'
    effectiveMode?: ConversationNativeDelegationMode
}

// `requested` means the session accepted a launch request that no runner has
// bound yet. Availability changes never remove a participant from history.
export type ConversationParticipantState =
    | 'requested'
    | 'available'
    | 'disconnected'
    | 'terminating'
    | 'terminated'

// The participant and command that asked for this participant to exist. It is
// kept apart from task delegation because a participant created by one agent
// can receive work delegated by another.
export type ConversationParticipantSpawn = {
    launchIntentSeq?: number
    participantId: string
    commandId: string
    taskId?: string
}

// The run whose allocation pays for a Lixpi worker. `conversationAssetId`
// names the private backing conversation of a built-in parent when that run
// lives there. Funding stored without it belongs to the session's own run.
export type ConversationNativeWorkerFunding = {
    conversationAssetId?: string
    userId: string
    turnId: string
    runId: string
    budgetAllocationId: string
    continuationEpoch: number
}

export const BUILT_IN_AGENT_ENVIRONMENT_PROFILES = {
    shared: 'lixpi-shared',
    dedicated: 'lixpi-dedicated',
} as const

export type AgentEnvironmentIsolation = keyof typeof BUILT_IN_AGENT_ENVIRONMENT_PROFILES

export type ConversationBuiltInEnvironment = {
    runnerId: string
    profileId: string
    isolation: AgentEnvironmentIsolation
    participantKey: string
}

export type ConversationParticipant = {
    launchReason?: string
    participantId: string
    harness: ConversationParticipantHarness
    displayName: string
    state: ConversationParticipantState
    sessionGeneration: number
    spawnedBy?: ConversationParticipantSpawn
    nativeWorkerFunding?: ConversationNativeWorkerFunding
    builtInEnvironment?: ConversationBuiltInEnvironment
    nativeDelegation?: ConversationNativeDelegation
    supportedOperations?: string[]
    execution?: {
        activeAttemptId?: string
        activeTaskId?: string
    }
    createdAt: number
    updatedAt: number
}

export type ConversationSessionActor =
    | {
        kind: 'user'
        userId: string
    }
    | {
        kind: 'participant'
        participantId: string
        userId: string
        ownerId?: string
    }

export type ConversationSessionCommandPayloads = {
    'peer-message': {
        participantId?: string
        messageType: 'message' | 'question' | 'answer' | 'acknowledgement'
        text: string
        replyTo?: string
        nativeQuestion?: boolean
    }
    'select-model-configuration': { profileId?: string } & (
        | {
            // The composer can select the profile of a reserved conversation.
            onlyBeforeFirstMessage: true
            saveAsWorkspaceDefault?: never
        }
        | {
            onlyBeforeFirstMessage?: never
            saveAsWorkspaceDefault?: true
        }
    )
    promote: {
        participantId: string
        expectedLeadRevision: number
        saveAsWorkspaceDefault?: true
    }
    'make-connected-lead': {
        harness: 'codex' | 'claude-code'
        expectedLeadRevision: number
    }
    steer: {
        participantId: string
        taskId?: string
        instruction: string
    }
    'request-child': {
        parentParticipantId: string
        childParticipantId: string
        harness: ConversationParticipantHarness
        displayName: string
        // An agent names both to request one profile the person authorized,
        // or neither to let Lixpi choose among the authorized profiles.
        runnerId?: string
        profileId?: string
        taskId?: string
        fileGrants?: AgentFileGrantSelection[]
        expectedAuthMode?: AgentOrchestrationAuthMode
        // The task's inclusive band. The helper's verified model must fall
        // inside it before the helper binds. Absent means no tier constraint.
        tierBand?: AgentTierBand
    }
    'claim-task': { taskId: string }
    'request-tier-review': {
        taskId: string
        evaluatorId?: string
        reason: string
    }
    'resolve-tier-review': {
        taskId: string
        reviewCommandId: string
        tierBand: AgentTierBand
        reason: string
    }
    delegate: {
        originalQuestion?: string
        independent?: boolean
        requiredReportTaskIds?: string[]
        evaluatorId?: string
        tierBand?: AgentTierBand
        classificationReason?: string
        delegatorParticipantId: string
        assigneeParticipantId: string
        taskId: string
        parentTaskId?: string
        instruction: string
    }
    interrupt: {
        participantId: string
        taskId?: string
    }
    // The ownership epoch is the one granted when the attempt was accepted.
    complete: {
        taskId: string
        attemptId: string
        ownershipEpoch: number
        summary: string
    }
    disconnect: {
        participantId: string
    }
    // A reconnect may name the attempt it resumes, given with its task.
    reconnect: {
        participantId: string
        taskId?: string
        attemptId?: string
    }
    terminate: {
        participantId?: string
    }
    clear: Record<never, never>
    // Offers a failed or outcome-unknown task to its assignee again under a
    // new attempt. Nothing is replayed without this command.
    retry: {
        taskId: string
    }
}

export type ConversationSessionCommandKind = keyof ConversationSessionCommandPayloads

// Runners send these after step 3 binds a runner principal. A browser user
// cannot send them because a person cannot vouch for a runner's state.
export const CONVERSATION_PARTICIPANT_ONLY_COMMANDS: readonly ConversationSessionCommandKind[] = [
    'claim-task',
    'resolve-tier-review',
    'complete',
    'disconnect',
    'reconnect',
    'peer-message',
]

export const CONVERSATION_USER_ONLY_COMMANDS: readonly ConversationSessionCommandKind[] = [
    'promote',
    'make-connected-lead',
    'terminate',
    'clear',
]

export type ConversationSessionCommand = {
    [Kind in ConversationSessionCommandKind]: {
        kind: Kind
    } & ConversationSessionCommandPayloads[Kind]
}[ConversationSessionCommandKind]

export type ConversationSessionCommandRequest = ConversationCommandBase & {
    commandId: string
    sessionGeneration: number
    command: ConversationSessionCommand
}

// Acceptance only means the command is durable and admissible. Its effect,
// such as a delivered steer or a stopped process, is reported by later events.
export type ConversationSessionAcknowledgement = {
    status: 'accepted' | 'duplicate'
    commandId: string
    kind: ConversationSessionCommandKind
    sessionCommandSeq: number
    sessionGeneration: number
    leadParticipantId: string
    leadRevision: number
    eventSeq: number
} | {
    status: 'rejected'
    commandId: string
    error: ConversationFailure
}

export type ConversationSessionCommandRecord = {
    commandId: string
    sessionCommandSeq: number
    sessionGeneration: number
    actor: ConversationSessionActor
    systemOrigin?: 'heartbeat-recovery' | 'provider-quota'
    command: ConversationSessionCommand
    leadParticipantId: string
    leadRevision: number
    acceptedAt: number
}

export type ConversationTaskState =
    | 'awaiting-review'
    | 'accepted'
    | 'running'
    | 'completed'
    | 'failed'
    | 'cancelled'
    | 'outcome-unknown'

export type ConversationTask = {
    nativeWorkerFunding?: ConversationNativeWorkerFunding
    originalQuestion?: string
    requiredReportTaskIds?: string[]
    correction?: {
        commandId: string
        instruction: string
        predecessorAttemptId?: string
        requestedByParticipantId?: string
        acceptedAt: number
    }
    eligibleFromIntentSeq?: number
    claimedByParticipantId?: string
    tierReview?: {
        evaluatorId?: string
        requestedBy: string
        commandId: string
        reason: string
        priorState: 'accepted' | 'failed'
        predecessorAttemptId?: string
    }
    minTierId?: string
    maxTierId?: string
    complexityRange?: AgentTierBand['complexityRange']
    allowedComplexityRange?: AgentTierBand['allowedComplexityRange']
    classificationReason?: string
    sourceTurnId?: string
    assignmentIntentSeq?: number
    providerQuotaDeferrals?: number
    taskId: string
    sessionGeneration: number
    assigneeParticipantId: string
    delegatorParticipantId: string
    parentTaskId?: string
    commandId: string
    instruction: string
    state: ConversationTaskState
    currentAttemptId?: string
    reportSeq?: number
    createdAt: number
    updatedAt: number
}

export type ConversationAttemptState =
    | 'accepted'
    | 'running'
    | 'completed'
    | 'failed'
    | 'abandoned'
    | 'outcome-unknown'
    | 'termination-requested'
    | 'unexpectedly-terminated'

// One accepted delivery to a participant. `taskId` is the delegated task, or
// `turn-<turnId>` for an addressed message, so a replacement attempt keeps
// the same work identity. The attempt ID is derived from the intent, so a
// redelivered intent finds the attempt it already created.
export type ConversationTaskAttempt = {
    // Captured from the admitted runner binding before execution starts.
    responseMetadata?: ConversationResponseMetadata
    taskId: string
    attemptId: string
    participantId: string
    sessionGeneration: number
    state: ConversationAttemptState
    intentSeq?: number
    turnId?: string
    ownershipEpoch?: number
    ownerId?: string
    nativeThreadId?: string
    nativeReceiptVersion?: 1
    nativeStartGrantedAt?: number
    nativeTurnId?: string
    // A clean native finish can still report activity for children the
    // verified adapter registered before this attempt ended.
    nativeObservationSealedAt?: number
    lateResultHash?: string
    terminationRequestedAt?: number
    terminationConfirmedAt?: number
    terminationReason?: 'heartbeat-expired'
    leadAtTermination?: true
    predecessorAttemptId?: string
    recoveryOrigin?: 'heartbeat-recovery' | 'task-correction' | 'provider-quota'
    recoveryTierBand?: AgentTierBand
    nativeTurnEndedAt?: number
    providerQuotaRetryAt?: number
    providerQuotaResetsAt?: number
    modelClass?: string
    modelComplexity?: AgentTierBand['complexityRange']
    runnerProfile?: {
        runnerId: string
        profileId: string
    }
    fileGrants?: AgentFileGrantSelection[]
    taskInstruction?: string
    provisionalSummary?: string
    responseHash?: string
    runnerBilling?: AgentRunnerBillingAttribution
    createdAt: number
    updatedAt: number
}

// The execution owner for one participant. Only the holder of the current
// epoch, owner and attempt may renew the lease or write on its behalf.
export type ConversationParticipantExecution = {
    participantId: string
    sessionGeneration: number
    ownershipEpoch: number
    revision: number
    ownerId?: string
    activeAttemptId?: string
    activeTaskId?: string
    leaseExpiresAt?: number
    heartbeatIntervalMs?: number
    heartbeatMissedThreshold?: number
    // A disconnected owner is suspended until this deadline. Null preserves
    // its attempt until the same instance reconnects or the session closes.
    recoveryUntil?: number | null
    nativeThreadId?: string
    updatedAt: number
}

// Everything a writer must present to act for an attempt.
export type ConversationAttemptIdentity = {
    participantId: string
    attemptId: string
    sessionGeneration: number
    ownershipEpoch: number
    ownerId: string
}

export type ConversationAttemptGrant = ConversationAttemptIdentity & {
    taskId: string
    turnId?: string
    intentSeq: number
    leaseExpiresAt: number
    heartbeatIntervalMs?: number
    nativeThreadId?: string
    // True when this acceptance was already recorded, such as after a lost reply.
    duplicate: boolean
}

// What a participant runner receives. It names the work and the attempt to
// accept; the runner reads the command or report it needs on demand.
export type ConversationParticipantDelivery = {
    protocolVersion: 1
    workspaceId: string
    conversationAssetId: string
    participantId: string
    sessionGeneration: number
    intentSeq: number
    kind: ConversationSessionIntentKind
    commandId: string
    attemptId: string
    taskId?: string
    turnId?: string
    reportSeq?: number
}

export type ConversationParticipantBindingScope = {
    organizationId: string
    workspaceId: string
    conversationAssetId: string
    sessionGeneration: number
    participantId: string
}

export type ConversationParticipantBinding = ConversationParticipantBindingScope & {
    runnerId: string
    instanceId: string
    nativeDelegation?: ConversationNativeDelegation
}

export type ConversationApprovalOperationDetails = Extract<
    AgentPrivateSandboxOperation,
    { kind: 'write' | 'script' }
> | {
    kind: 'composition-change'
    summary: string
    proposal: string
}

export type ConversationPendingApproval = {
    approvalId: string
    participantId: string
    attemptId: string
    kind: 'command-execution' | 'file-change' | 'composition-change'
    preview: string
    operationDetails?: ConversationApprovalOperationDetails
    expiresAt: number
}

export type ConversationApprovalDecision = 'allow' | 'deny'

const approvalCommands = new Set([
    'pwd',
    'ls',
    'ls -l',
    'ls -la',
    'git status',
    'git status --short',
    'git diff --stat',
    'git diff --check',
])

export const isConversationApprovalPreview = (
    kind: unknown,
    preview: unknown,
): preview is string => {
    if (
        typeof preview !== 'string'
        || preview.length === 0
        || preview.length > 512
    )
        return false

    if (kind === 'command-execution')
        return approvalCommands.has(preview)

    const paths = preview.split('\n')

    return kind === 'file-change'
        && paths.length <= 8
        && new Set(paths).size === paths.length
        && paths.every(path => /^\/(?:workspace|scratch)\/(?:[A-Za-z0-9_][A-Za-z0-9_.-]{0,63}\/)*[A-Za-z0-9_][A-Za-z0-9_.-]{0,63}$/u.test(path))
}

export type ConversationApprovalRequest = ConversationCommandBase & { sessionGeneration: number } & (
    | { kind: 'list' }
    | {
        kind: 'respond'
        approvalId: string
        decision: ConversationApprovalDecision
    }
)

export type ConversationApprovalResponse =
    | {
        status: 'ok'
        approvals: ConversationPendingApproval[]
    }
    | { status: 'accepted' }
    | {
        status: 'rejected'
        error: ConversationFailure
    }

type ExecutionRequestBase = ConversationCommandBase & {
    participantId: string
    sessionGeneration: number
    intentSeq: number
}

export type ConversationParticipantPeerCommand = Extract<ConversationSessionCommand, { kind: 'request-child' | 'delegate' | 'steer' | 'interrupt' | 'retry' | 'peer-message' | 'request-tier-review' | 'resolve-tier-review' | 'claim-task' }>

export type ConversationNativeResultEvidence =
    | { kind: 'not-started' }
    | {
        kind: 'completed'
        nativeThreadId: string
        nativeTurnId: string
        text?: string
    }

export const CONVERSATION_NATIVE_REPLY_MAX_BYTES = 32_000
export const CONVERSATION_MCP_IMAGE_CHUNK_METHOD = 'lixpi/tool_image_chunk'
export const CONVERSATION_MCP_IMAGE_CHUNK_BYTES = 256 * 1024
export const CONVERSATION_MCP_IMAGE_MAX_BYTES = 4 * 1024 * 1024
export const CONVERSATION_MCP_IMAGE_RESULT_MAX_BYTES = Math.ceil(CONVERSATION_MCP_IMAGE_MAX_BYTES / 3) * 4 + 64 * 1024

export type ConversationMcpImageAttachment = {
    attachmentId: string
    byteLength: number
    sha256: string
}
export const CONVERSATION_NATIVE_AGENT_OBSERVATION_BATCH_LIMIT = 8
export const CONVERSATION_NATIVE_AGENT_OBSERVATION_MAX_BYTES = 128_000

export const isConversationNativeAgentObservationId = (value: unknown): value is string =>
    typeof value === 'string' && /^na-[a-f0-9]{64}$/u.test(value)

export type ConversationNativeAgentState = 'running' | 'waiting' | 'completed' | 'failed' | 'stopped' | 'unknown'
export type ConversationNativeAgentCoverage = 'reported' | 'partial' | 'unavailable'

type ConversationNativeAgentDetail =
    | {
        kind: 'message'
        role: 'delegated-instruction' | 'assistant'
        text: string
        truncated?: true
    }
    | {
        kind: 'tool'
        name: string
        state?: ConversationNativeAgentState
        summary?: string
        truncated?: true
    }

export type ConversationNativeAgentObservation = {
    sourceEventId: string
    nativeChildId: string
    sequence: number
    historical?: true
} & (
    | ConversationNativeAgentDetail
    | {
        kind: 'state'
        lineage: 'spawn' | 'verified-parent'
        // Null identifies the verified native root. Omission means the
        // immediate parent is unknown even though descent was verified.
        parentNativeChildId?: string | null
        state: ConversationNativeAgentState
        label?: string
        coverage: ConversationNativeAgentCoverage
    }
)

export type ConversationNativeAgentSummary = {
    origin: 'harness-native'
    observationId: string
    sessionGeneration: number
    parentParticipantId: string
    parentAttemptId: string
    harness: ConversationParticipantHarness
    parentage: 'root' | 'linked' | 'unknown'
    parentObservationId?: string
    state: ConversationNativeAgentState
    label?: string
    coverage: ConversationNativeAgentCoverage
    // Session event sequence of the latest committed observation for this child.
    revision: number
    updatedAt: number
}

export type ConversationNativeAgentActivity = {
    observationId: string
    activityId: string
    parentAttemptId: string
    historical?: true
    createdAt: number
} & (
    | ConversationNativeAgentDetail
    | {
        kind: 'state'
        state: ConversationNativeAgentState
        coverage: ConversationNativeAgentCoverage
    }
)

export type ConversationParticipantExecutionRequest = ExecutionRequestBase & (
    | {
        kind: 'question-open'
        ownershipEpoch: number
        questionId: string
        question: string
    }
    | {
        kind: 'question-take'
        ownershipEpoch: number
        questionId: string
    }
    | {
        kind: 'approval-open'
        ownershipEpoch: number
        approvalId: string
        approvalKind: ConversationPendingApproval['kind']
        preview: string
    }
    | {
        kind: 'approval-take' | 'approval-cancel'
        ownershipEpoch: number
        approvalId: string
    }
    | {
        kind: 'mcp'
        ownershipEpoch: number
        request: unknown
    }
    | { kind: 'read' | 'acknowledge' | 'lookup' }
    | {
        kind: 'peer-command'
        ownershipEpoch: number
        commandId: string
        command: ConversationParticipantPeerCommand
    }
    | {
        kind: 'accept'
        nativeThreadId?: string
        nativeReceiptVersion?: 1
    }
    | {
        kind: 'renew'
        ownershipEpoch: number
        nativeThreadId?: string
        nativeStart?: true
        nativeTurnId?: string
    }
    | {
        kind: 'late-result'
        ownershipEpoch: number
        evidence: ConversationNativeResultEvidence
    }
    | {
        kind: 'text'
        ownershipEpoch: number
        nativeTurnId: string
        byteOffset: number
        delta: string
    }
    | {
        kind: 'native-agent-observations'
        // For background work, first register the child while the parent
        // attempt owns its turn, then keep that original receipt for updates.
        ownershipEpoch: number
        nativeTurnId: string
        observations: ConversationNativeAgentObservation[]
    }
    | {
        kind: 'finish'
        ownershipEpoch: number
        outcome: 'completed' | 'failed'
        assistantText?: string
        providerQuota?: ConversationNativeQuotaExhaustion
    }
    | {
        kind: 'complete'
        ownershipEpoch: number
        commandId: string
        summary: string
    }
)

export type ConversationNativeQuotaExhaustion = {
    nativeTurnId: string
    resetsAt?: number
}

export type ConversationParticipantDeliveryReference = Pick<ConversationSourceSnapshot, 'assetId' | 'role' | 'revision'> & { referenceId: number }

export type ConversationArtifactTargets = Pick<ConversationTurn, 'canvasId' | 'documentId'>

export type ConversationParticipantDeliveryContent =
    | {
        kind: 'deliver-message'
        instruction: string
        references: ConversationParticipantDeliveryReference[]
        artifactTargets?: ConversationArtifactTargets
    }
    | {
        kind: 'deliver-task' | 'steer'
        instruction: string
        artifactTargets?: ConversationArtifactTargets
    }
    | {
        kind: 'interrupt'
        correction?: true
    }
    | {
        kind: 'notify-delegator'
        attemptId: string
        taskId: string
        reportSeq?: number
    }

export type ConversationTaskReport = {
    reportSeq: number
    taskId: string
    attemptId: string
    reporterParticipantId: string
    delegatorParticipantId: string
    commandId: string
    summary: string
    createdAt: number
}

export type ConversationPeerMessage = ConversationSessionCommandPayloads['peer-message'] & {
    participantId: string
    messageId: string
    senderParticipantId: string
    sessionGeneration: number
    taskId?: string
    attemptId?: string
    sourceTurnId?: string
    assignerParticipantId?: string
    nativeAnswer?: boolean
    approvalNotification?: string
    turnId?: string
    state: 'accepted' | 'delivered' | 'failed'
    reason?: string
    createdAt: number
    updatedAt: number
}

// A failed arrival names its one report. A failed pickup names its wake, whose
// references are read page by page; `reportSeqs` then holds only references
// stored on a wake written before they moved to their own rows.
export type ConversationReportDeliveryFailure = {
    participantId: string
    reportSeqs: number[]
    intentSeq: number
    wakeIntentSeq?: number
    taskId?: string
    attemptId?: string
    turnId?: string
    reason: string
}

// What a failure wake tells the participant that can act on a failed
// delivery: which delivery failed, who it was for and why. It names records
// by reference and never carries the undelivered content, so the woken
// participant reads them only through its own session tools and permissions.
// `recipientParticipantId` is the participant the failed delivery was for.
export type ConversationDeliveryFailureNotice = {
    delivery: 'peer-message' | 'report-arrival' | 'report-pickup' | 'peer-processing' | 'report-processing'
    failedIntentSeq?: number
    recipientParticipantId: string
    reason: string
    peerMessageId?: string
    senderParticipantId?: string
    reportSeqs?: number[]
    wakeIntentSeq?: number
    taskId?: string
    attemptId?: string
    turnId?: string
}

// A durable record that an external effect happened, keyed by the identity
// the effect was performed under so a redelivery can find it before acting.
export type ConversationEffectReceipt = {
    effectKey: string
    taskId: string
    attemptId: string
    participantId: string
    state: 'applied' | 'outcome-unknown'
    createdAt: number
}

export type ConversationSessionIntentKind =
    | 'deliver-message'
    | 'steer'
    | 'launch-child'
    | 'deliver-task'
    | 'interrupt'
    | 'notify-delegator'
    | 'wake-delegator'
    | 'wake-delivery-failure'
    | 'deliver-peer-message'
    | 'terminate'
    | 'clear'

// Work the session must hand to a runner. The admitting transaction writes it
// with the command so a crash cannot accept a command and lose its delivery.
export type ConversationSessionIntent = {
    launchTierBand?: AgentTierBand
    parallelLaunch?: Extract<ConversationSessionCommand, { kind: 'request-child' }>
    intentSeq: number
    kind: ConversationSessionIntentKind
    commandId: string
    sessionGeneration: number
    participantId?: string
    taskId?: string
    attemptId?: string
    predecessorAttemptId?: string
    recoveryOrigin?: 'heartbeat-recovery' | 'task-correction' | 'provider-quota'
    recoveryTierBand?: AgentTierBand
    recoveryLaunch?: {
        taskId: string
        attemptId: string
        turnId?: string
    }
    notBefore?: number
    correction?: true
    reportSeq?: number
    // Report references held on a wake written before each reference became
    // its own row. A current wake keeps none, so it never grows.
    reportSeqs?: number[]
    // Set on a wake the session lead took over after the participant it was
    // for left the session. A report wake's references stay under
    // `referenceWakeIntentSeq`.
    inheritedFromParticipantId?: string
    referenceWakeIntentSeq?: number
    // Set on a failure wake. It names the failed delivery and its reason.
    deliveryFailure?: ConversationDeliveryFailureNotice
    peerMessageId?: string
    turnId?: string
    // The person whose authority admitted the command. Delivery rechecks it.
    actorUserId?: string
    sessionCommandSeq?: number
    takeoverLaunch?: {
        grantId: string
        leadRevision: number
        eligibleTierIds?: string[]
    }
    deliveryRevision?: number
    state: ConversationSessionIntentState
    reason?: string
    createdAt: number
    updatedAt?: number
}

// `pending` is committed and waiting for the outbox. `offered` was handed to
// the runner and waits for its acceptance. `waiting` had no route to the
// participant and is offered again when it reconnects. `cancelled` failed a
// delivery-time check and is never offered again.
export type ConversationSessionIntentState =
    | 'pending'
    | 'offered'
    | 'waiting'
    | 'delivered'
    | 'cancelled'

export type ConversationSessionReadRequest = ConversationCommandBase & {
    cursor?: string
    limit?: number
}

export type ConversationSessionLifecycle = 'active' | 'closing' | 'closed' | 'clearing' | 'cleared'

export type ConversationSessionRecovery = {
    participantId: string
    state: 'grace' | 'paused' | 'waiting-for-candidate' | 'launching'
    missingAt: number
    dueAt?: number
    reason?: string
}

export type ConversationSessionEffect = {
    participantId: string
    taskId: string
    attemptId: string
    toolName: string
    state: 'applied' | 'failed' | 'outcome-unknown'
    resources: string[]
    updatedAt: number
}

export type ConversationLaunchChoice = {
    isolation?: AgentEnvironmentIsolation
    runnerId: string
    profileId: string
    harness: ConversationParticipantHarness
    fileResources?: AgentFileResource[]
    location: "customer" | "lixpi-hosted"
    authMode: "lixpi-metered" | "customer-sign-in" | "customer-api-key"
}

export type ConversationSessionResourceClaim = AgentFileGrantSelection & {
    kind: 'host-file'
    runnerId: string
    participantId: string
    state: 'held' | 'outcome-unknown' | 'releasing'
}

export type ConversationFileLock = {
    fileLockId: string
    claimId: string
    runnerId: string
    participantId: string
    resourceId: string
    path: string
    requestId: string
    state: 'held' | 'waiting' | 'released'
    requestedAt?: number
    acquiredAt?: number
    releasedAt?: number
}

export type ConversationFileLocksPage = {
    fileLocks: ConversationFileLock[]
    hasMoreFileLocks?: boolean
    unavailableFileLockRunnerIds?: string[]
}

// The lead a new conversation inherited from its owner's workspace default
// while it is still starting or after it could not start. Messages wait until
// the lead is promoted or a person chooses another lead.
export type ConversationInheritedLeadStatus = {
    state: 'pending' | 'failed'
    participantId: string
    displayName: string
    harness: ConversationParticipantHarness
    reason?: string
}

export type ConversationSessionStatus = {
    workspaceLead?: import('./workspace-agent-configuration.ts').WorkspaceAgentLead
    inheritedLead?: ConversationInheritedLeadStatus
    pendingLeadChange?: ConversationInheritedLeadStatus
    modelConfiguration?: {
        profiles: Array<{
            id: string
            name: string
        }>
        activeProfileId: string
        catalogRevision?: number
        cursor?: string
        selectedProfileId?: string
        canSelect: boolean
    }
    resourceClaims?: ConversationSessionResourceClaim[]
    hasMoreResourceClaims?: boolean
    fileLocks?: ConversationFileLock[]
    hasMoreFileLocks?: boolean
    unavailableFileLockRunnerIds?: string[]
    launchChoicesUnavailable?: boolean
    launchChoices?: ConversationLaunchChoice[]
    effects?: ConversationSessionEffect[]
    hasMoreEffects?: boolean
    lifecycle: ConversationSessionLifecycle
    sessionGeneration: number
    leadParticipantId: string
    leadRevision: number
    recovery?: ConversationSessionRecovery
    outstandingTasks: Array<Pick<ConversationTask, 'taskId' | 'state' | 'assigneeParticipantId' | 'delegatorParticipantId' | 'currentAttemptId'>>
    hasMoreTasks: boolean
}

export type ConversationParticipantsPage = {
    sessionGeneration: number
    leadParticipantId: string
    leadRevision: number
    participants: ConversationParticipant[]
    cursor?: string
}

export type ConversationActivityPage = {
    commands: ConversationSessionCommandRecord[]
    cursor?: string
}

export type ConversationNativeAgentTreeReadRequest = ConversationSessionReadRequest & {
    view: 'native-agents'
    sessionGeneration: number
}

export type ConversationNativeAgentActivityReadRequest = ConversationSessionReadRequest & {
    view: 'native-agent-activity'
    sessionGeneration: number
    observationId: string
}

export type ConversationActivityReadRequest =
    | (ConversationSessionReadRequest & { view?: never })
    | ConversationNativeAgentTreeReadRequest
    | ConversationNativeAgentActivityReadRequest

export type ConversationNativeAgentTreePage = {
    view: 'native-agents'
    sessionGeneration: number
    items: ConversationNativeAgentSummary[]
    cursor?: string
}

export type ConversationNativeAgentActivityPage = {
    view: 'native-agent-activity'
    sessionGeneration: number
    observationId: string
    items: ConversationNativeAgentActivity[]
    cursor?: string
}

export type ConversationActivityReadResult =
    | ConversationActivityPage
    | ConversationNativeAgentTreePage
    | ConversationNativeAgentActivityPage

export type ConversationReportsPage = {
    reports: ConversationTaskReport[]
    cursor?: string
}

// Exact native model IDs are grouped by the work a replacement lead can take on.
// Harness aliases are resolved by the adapter before lookup.
export const AGENT_CAPABILITY_TIERS = [
    {
        id: 'luna',
        label: 'Luna',
        models: ['gpt-5.6-luna', 'gpt-6-luna'],
    },
    {
        id: 'terra',
        label: 'Terra',
        models: ['gpt-5.6-terra', 'gpt-6.1-terra', 'claude-sonnet-5'],
    },
    {
        id: 'sol',
        label: 'Sol',
        models: ['gpt-5.6-sol', 'gpt-6-sol', 'gpt-6.1-sol', 'gpt-6.2-sol', 'claude-opus-5', 'claude-opus-5-5'],
    },
    {
        id: 'astra',
        label: 'Astra',
        models: ['gpt-6-astra', 'gpt-6.2-astra'],
    },
] as const

export const agentCapabilityTierForModel = (actualModelId: string): string | undefined => AGENT_CAPABILITY_TIERS.find(
    tier => tier.models.some(model => model === actualModelId),
)?.id

export type AgentTierBand = {
    minTierId: string
    maxTierId: string
    complexity?: number
    complexityRange?: {
        min: number
        max: number
    }
    allowedComplexityRange?: {
        min: number
        max: number
    }
}

export const isAgentTierInBand = (
    verifiedTierId: string | undefined,
    band: AgentTierBand,
): boolean => {
    const lower = AGENT_CAPABILITY_TIERS.findIndex(tier => tier.id === band.minTierId)
    const upper = AGENT_CAPABILITY_TIERS.findIndex(tier => tier.id === band.maxTierId)
    const actual = AGENT_CAPABILITY_TIERS.findIndex(tier => tier.id === verifiedTierId)

    return lower >= 0 && lower <= actual && actual <= upper
}

export const isAgentTierBand = (value: unknown): value is AgentTierBand => {
    if (
        !value
        || typeof value !== 'object'
        || !('minTierId' in value)
        || !('maxTierId' in value)
    )
        return false

    const {
        minTierId,
        maxTierId,
    } = value

    return (
        typeof minTierId === 'string' && typeof maxTierId === 'string' && isAgentTierInBand(
            minTierId,
            {
                minTierId,
                maxTierId,
            },
        )
    )
}

export type AgentRunnerTerminalMode = 'login' | 'session'

export type AgentRunnerTerminalTarget = {
    requestId: string
    customerId: string
    profileScope: string
}

export type ClaudeAccountStatusRequest = AgentRunnerTerminalTarget & { kind: 'claude-account' }
export type ClaudeAccountStatus = 'signed-in' | 'signed-out'
export type ClaudeAccountStatusReply =
    | (AgentRunnerTerminalTarget & {
        ok: true
        state: ClaudeAccountStatus
    })
    | {
        ok: false
        code: 'unavailable'
    }

export type AgentRunnerTerminalControlRequest = AgentRunnerTerminalTarget & (
    | {
        kind: 'terminal-start'
        mode: AgentRunnerTerminalMode
        launchExpiresAt: number
    }
    | { kind: 'terminal-status' }
    | {
        kind: 'terminal-cancel'
        launchExpiresAt: number
    }
)

export type AgentRunnerTerminalControlReply =
    | (AgentRunnerTerminalTarget & {
        ok: true
        terminalId: string
        state: 'starting' | 'ready' | 'stopped'
    })
    | {
        ok: false
        code: 'busy' | 'unavailable' | 'invalid'
    }
