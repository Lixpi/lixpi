import {
    type AgentTierBand,
    type ConversationDeliveryFailureNotice,
    type ConversationFileLock,
    type ConversationNativeAgentSummary,
    type ConversationParticipant,
    type ConversationParticipantHarness,
    type ConversationPeerMessage,
    type ConversationReportDeliveryFailure,
    type ConversationSessionCommandKind,
    type ConversationSessionLifecycle,
    type ConversationSessionRecovery,
    type ConversationTaskAttempt,
    type ConversationTaskReport,
} from './agent-session.ts'
import {
    type AiInteractionMediaGenerationRequest,
    type AiModel,
} from './types.ts'

export const AGENT_CONVERSATION_PROTOCOL_VERSION = 1
export const AGENT_DISPATCH_SHARDS = 16
export const AGENT_OWNER_LEASE_MS = 30_000
export const AGENT_OWNER_RENEWAL_MS = 10_000
export const AGENT_DISPATCH_RETRY_MS = 1_000
export const CONVERSATION_RESPONSE_MAX_BYTES = 768_000

export type ConversationContextMode = 'explicit' | 'discovery' | 'mixed'
export type ConversationMidRunPolicy = 'steer' | 'stop-first' | 'queue'
export type ConversationRunState =
    | 'queued'
    | 'running'
    | 'waiting-tools'
    | 'waiting-input'
    | 'stopping'
    | 'stopped'
    | 'completed'
    | 'failed'
    | 'needs-reauthentication'

export type AgentOperationState =
    | 'prepared'
    | 'authorized'
    | 'submitted'
    | 'running'
    | 'succeeded'
    | 'failed'
    | 'cancelled'
    | 'outcome-unknown'

// Preferences describe a possible future action. They are never an execution grant.
export type ConversationModelPreferences = Pick<AiInteractionMediaGenerationRequest,
    | 'reasoningModelIds'
    | 'imageModelIds'
    | 'videoModelIds'
    | 'reasoningOptions'
    | 'imageOptions'
    | 'videoOptions'>

const orderedPreferenceValue = (
    _key: string,
    value: unknown,
): unknown => {
    if (
        !value
        || typeof value !== 'object'
        || Array.isArray(value)
    )
        return value

    return Object.fromEntries(
        Object.entries(value).sort(([left], [right]) => left.localeCompare(right)),
    )
}

// Object order may change across transport and storage. Model and row order
// remain significant, so arrays retain their original ordering.
export const conversationModelPreferencesEqual = (
    left: ConversationModelPreferences,
    right: ConversationModelPreferences,
): boolean => JSON.stringify(left, orderedPreferenceValue) === JSON.stringify(right, orderedPreferenceValue)

export type ConversationSettings = {
    contextMode: ConversationContextMode
    midRunPolicy: ConversationMidRunPolicy
    models: ConversationModelPreferences
}

export const createConversationSettings = (): ConversationSettings => ({
    contextMode: 'explicit',
    midRunPolicy: 'steer',
    models: {
        reasoningModelIds: [],
        imageModelIds: [],
        videoModelIds: [],
    },
})

export type ConversationJson = null | boolean | number | string | ConversationJson[] | { [key: string]: ConversationJson }
export type ConversationMessageNode = {
    type: string
    text?: string
    attrs?: Record<string, ConversationJson>
    content?: ConversationMessageNode[]
    marks?: Array<{
        type: string
        attrs?: Record<string, ConversationJson>
    }>
}

export type ConversationReference = {
    assetId: string
    role: 'content' | 'conversation' | 'provenance' | 'media' | 'artifact'
    revision?: number
    renditionId?: string
}

export type ConversationSourceSnapshot = ConversationReference & {
    revision: number
    blobHash?: string
    documentVersion?: number
    acquiredBy: 'explicit' | 'discovery' | 'conversation-output'
    relationshipPath: string[]
}

export type ConversationCommandBase = {
    protocolVersion: 1
    workspaceId: string
    conversationAssetId: string
}

export type ConversationCreateRequest = Omit<ConversationCommandBase, 'conversationAssetId'> & {
    clientConversationId: string
    inheritFromConversationAssetId?: string
    modelProfileId?: string
    settings?: Partial<ConversationSettings>
}

export type ConversationListRequest = Pick<ConversationCommandBase, 'protocolVersion' | 'workspaceId'> & {
    cursor?: string
    limit?: number
}

export type ConversationGetRequest = ConversationCommandBase & {
    clientMessageId?: string
    includeChildTraces?: boolean
    childTraceCursor?: string
}

export type ConversationMessagesRequest = ConversationCommandBase & {
    cursor?: string
    limit?: number
}

export type ConversationHumanAction = {
    userId: string
    issuedAt: number
} & (
    | {
        kind: 'file'
        assetId: string
    }
    | {
        kind: 'download'
        assetId: string
        title: string
        rendition: 'original' | 'canonical' | 'preview'
    }
    | {
        kind: 'workspace-export'
        workspaceId: string
    }
    | {
        kind: 'attestation'
        assetId: string
        assetRevision: number
        title: string
        classification: 'self' | 'authorized-real-person'
    }
    | {
        kind: 'provider-verification'
        assetId: string
        generationRequestId: string
        generationRun: number
        requestRevision: number
    }
)

export type ConversationHumanActionResult = { assetId?: string }

export type ConversationFileUploadCoordinate = {
    conversationAssetId: string
    interruptId: string
}

export type ConversationHumanActionAnswer =
    | {
        kind: Exclude<ConversationHumanAction['kind'], 'workspace-export'>
        assetId: string
    }
    | {
        kind: 'workspace-export'
        workspaceId: string
    }

export type ConversationSubmitRequest = ConversationCommandBase & {
    canvasId?: string
    documentId?: string
    clientMessageId: string
    fragment: ConversationMessageNode
    references: ConversationReference[]
    settingsRevision: number
    midRunPolicy?: ConversationMidRunPolicy
    interruptId?: string
    humanActionResult?: ConversationHumanActionResult
    // Omitted for the session lead at acceptance time.
    recipientParticipantId?: string
}

export type ConversationSettingsRequest = ConversationCommandBase & {
    expectedRevision: number
    patch: Partial<ConversationSettings>
}

export type ConversationStopRequest = ConversationCommandBase & {
    runId: string
    clientCommandId: string
}

export type ConversationQueueRequest = ConversationCommandBase & {
    expectedRevision: number
    clientCommandId: string
    action: 'cancel-message' | 'resume'
    turnIds: string[]
}

export type ConversationReplayRequest = ConversationCommandBase & {
    afterEventSeq: number
    limit?: number
}

export type ConversationFailure = {
    code: string
    message: string
    recoverable: boolean
    currentRevision?: number
    changedObjectIds?: string[]
}

export type ConversationAcknowledgement = {
    status: 'accepted' | 'duplicate'
    clientMessageId: string
    turnId: string
    commandSeq: number
    eventSeq: number
    documentRevision: number
    projectionPending: boolean
    recipientParticipantId?: string
} | {
    status: 'rejected'
    clientMessageId: string
    error: ConversationFailure
}

export type ConversationTurn = {
    canvasId?: string
    documentId?: string
    turnId: string
    clientMessageId: string
    commandSeq: number
    userId: string
    fragment: ConversationMessageNode
    references: ConversationSourceSnapshot[]
    settings: ConversationSettings
    settingsRevision: number
    midRunPolicy: ConversationMidRunPolicy
    contextModeSource?: 'account'
    state: ConversationRunState
    createdAt: number
    interruptId?: string
    humanActionAnswer?: ConversationHumanActionAnswer
    // Set on a turn another workspace's agent submitted.
    delegation?: ConversationTurnDelegation
    // The participant this message was accepted for and the lead revision
    // that resolved it. Turns stored before sessions existed omit both and
    // belong to the default Lixpi participant.
    recipientParticipantId?: string
    leadRevision?: number
    // Set when this turn runs a session task delegated to the built-in agent.
    // Finishing the turn finishes that attempt and notifies the delegator.
    sessionTask?: {
        taskId: string
        attemptId: string
    }
    // A pickup names its wake. The wake's report references are separate
    // rows read page by page, so the turn stays the same size however many
    // reports it covers. `reportSeqs` appears only on pickups stored before
    // the references moved to their own rows. `referenceWakeIntentSeq` names
    // the earlier wake whose references the session lead inherited when that
    // wake's participant left the session.
    sessionReportPickup?: {
        wakeIntentSeq: number
        referenceWakeIntentSeq?: number
        reportSeqs?: number[]
    }
    sessionRecoveryAttempt?: {
        attemptId: string
        predecessorAttemptId: string
        recoveryOrigin: 'heartbeat-recovery' | 'provider-quota'
        recoveryTierBand?: AgentTierBand
    }
    sessionPeerMessage?: Pick<ConversationPeerMessage, 'messageId' | 'senderParticipantId'> & { deliveryIntentSeq?: number }
    // Set on a turn that tells a participant about a failed delivery. It
    // names the failure wake, which holds the notice. A failure wake never
    // starts another wake when it fails itself.
    sessionDeliveryFailure?: {
        wakeIntentSeq: number
        inheritedFromParticipantId?: string
    }
}

// The limits and authority a delegated turn runs under. The caller's
// remaining allowance caps every budget kind, a read delegation gets no
// action scope, and an act delegation is narrowed to the caller's families.
export type ConversationTurnDelegation = {
    access: WorkspaceDelegationAccess
    parentWorkspaceId: string
    parentWorkspaceName: string
    parentConversationAssetId: string
    parentTurnId: string
    operationId: string
    allowedOperationFamilies: string[]
    budgetLimits: Pick<AgentTurnBudget, 'maxModelCalls' | 'maxToolCalls' | 'maxSpecialistCalls' | 'maxDelegationCalls'>
    liveBudgetAccounting?: true
}

export type AgentTurnBudget = {
    modelCalls: number
    toolCalls: number
    specialistCalls: number
    delegationCalls: number
    maxModelCalls: number
    maxToolCalls: number
    maxSpecialistCalls: number
    maxDelegationCalls: number
}

export type WorkspaceDelegationAccess = 'read' | 'act'

// Links a conversation that a parent workspace's agent started in a child
// workspace back to the parent turn and operation that started it.
export type ConversationDelegation = {
    workspaceId: string
    workspaceName: string
    conversationAssetId: string
    turnId: string
    operationId: string
}

export type ConversationRun = {
    runId: string
    continuedFromRunId?: string
    budgetAllocationId?: string
    budgetBlockedOn?: 'modelCalls' | 'toolCalls' | 'specialistCalls' | 'delegationCalls'
    externalDelegationsPending?: number
    continuedFromBudgetAllocationId?: string
    turnId: string
    state: ConversationRunState
    epoch: number
    instructionRevision: number
    continuationEpoch: number
    budget: AgentTurnBudget
    operationIds: string[]
    interruptId?: string
    humanAction?: ConversationHumanAction
    error?: ConversationFailure
    updatedAt: number
}

export type AgentOperation = {
    operationId: string
    conversationAssetId: string
    turnId: string
    runId: string
    responseMessageId: string
    operationKey: string
    executionId?: string
    stepId?: string
    stepLabel?: string
    inputHash: string
    sources: ConversationSourceSnapshot[]
    state: AgentOperationState
    epoch: number
    continuationEpoch: number
    modelId?: string
    inferenceProvider?: 'aws-bedrock'
    authorizationId?: string
    providerRequestId?: string
    providerJobId?: string
    outputAssetIds: Record<string, string>
    childWorkspaceId?: string
    childConversationAssetId?: string
    childRunId?: string
    delegationAccess?: WorkspaceDelegationAccess
    error?: ConversationFailure
    createdAt: number
    updatedAt: number
}

// What produced one assistant reply, recorded when the reply was executed.
// Every field except the harness is present only when the execution path
// knew it, so a reader never sees a guessed provider, model or effort. Model
// titles and the icon come from the catalog row the reply ran on.
export type ConversationResponseMetadata = {
    harness: ConversationParticipantHarness
    provider?: string
    modelId?: string
    modelTitle?: string
    modelShortTitle?: string
    iconName?: string
    reasoningEffort?: string
    reasoningMode?: string
    reasoningVerbosity?: string
}

export type ConversationResponseMetadataFacts = Partial<Omit<ConversationResponseMetadata, 'harness'>>

const CONVERSATION_RESPONSE_METADATA_FIELDS = [
    'provider',
    'modelId',
    'modelTitle',
    'modelShortTitle',
    'iconName',
    'reasoningEffort',
    'reasoningMode',
    'reasoningVerbosity',
] as const satisfies ReadonlyArray<keyof ConversationResponseMetadataFacts>

const CONVERSATION_RESPONSE_METADATA_VALUE_MAX_LENGTH = 256

// Drops blank or oversized values and writes the fields in one order, so the
// same facts always serialize identically and re-projection finds no change.
export const conversationResponseMetadata = (
    harness: ConversationParticipantHarness,
    facts: ConversationResponseMetadataFacts = {},
): ConversationResponseMetadata =>
    Object.fromEntries([
        ['harness', harness],
        ...CONVERSATION_RESPONSE_METADATA_FIELDS.flatMap(key => {
            const raw = facts[key]
            const value = typeof raw === 'string' ? raw.trim() : ''

            return value
                && value.length <= CONVERSATION_RESPONSE_METADATA_VALUE_MAX_LENGTH
                ? [[key, value]]
                : []
        }),
    ]) as ConversationResponseMetadata

// The display facts the model catalog records for the model a reply ran on.
// The colored icon variant is preferred; the catalog falls back to iconName.
export const conversationResponseCatalogModel = (model: Pick<AiModel, 'provider' | 'modelVersion' | 'title' | 'shortTitle' | 'iconName' | 'colorIconName'>): ConversationResponseMetadataFacts => ({
    provider: model.provider,
    modelId: model.modelVersion,
    modelTitle: model.title,
    modelShortTitle: model.shortTitle,
    iconName: model.colorIconName ?? model.iconName,
})

export type ConversationMessage = {
    messageId: string
    turnId: string
    role: 'user' | 'assistant' | 'configuration'
    failure?: ConversationFailure
    text: string
    clientMessageId?: string
    // Labels an agent-authored message in the transcript.
    authorLabel?: string
    participantId?: string
    nativeResponseAttemptId?: string
    responseMetadata?: ConversationResponseMetadata
    complete: boolean
    createdAt: number
    orderKey?: string
}

export type ConversationMessagesPage = {
    messages: ConversationMessage[]
    operations?: ConversationOperationSummary[]
    cursor?: string
}

export type ConversationOperationSummary = Pick<AgentOperation, 'operationId' | 'turnId' | 'responseMessageId' | 'operationKey' | 'executionId' | 'stepId' | 'stepLabel' | 'state' | 'outputAssetIds' | 'error' | 'createdAt' | 'updatedAt'>

export type ConversationChildTrace = {
    operationId: string
    childWorkspaceId: string
    childConversationAssetId: string
}

export type ConversationSnapshot = ConversationCommandBase & {
    title: string
    settings: ConversationSettings
    settingsRevision: number
    queueRevision: number
    queuePaused: boolean
    queuedTurns: Array<Pick<ConversationTurn, 'turnId' | 'clientMessageId' | 'commandSeq' | 'state' | 'createdAt' | 'interruptId'>>
    run?: ConversationRun
    messages: ConversationMessage[]
    operations?: ConversationOperationSummary[]
    childTraces?: ConversationChildTrace[]
    childTraceCursor?: string
    messageCursor?: string
    documentRevision: number
    eventSeq: number
    delegatedBy?: ConversationDelegation
    createdAt: number
    updatedAt: number
    acknowledgement?: ConversationAcknowledgement
}

export type ConversationEventPayloads = {
    'message.accepted': ConversationAcknowledgement
    'message.delta': {
        messageId: string
        offset: number
        text: string
    }
    'message.completed': ConversationMessage
    'run.state': ConversationRun
    'queue.state': {
        revision: number
        paused: boolean
        turnIds: string[]
    }
    'operation.status': ConversationOperationSummary
    'output.committed': {
        operationId: string
        outputSlot: string
        assetId: string
    }
    'settings.changed': {
        settings: ConversationSettings
        revision: number
    }
    error: ConversationFailure
    'session.command.accepted': {
        commandId: string
        kind: ConversationSessionCommandKind
        sessionCommandSeq: number
        sessionGeneration: number
    }
    'session.lead.changed': {
        leadParticipantId: string
        leadRevision: number
        sessionGeneration: number
    }
    'session.lifecycle.changed': {
        state: ConversationSessionLifecycle
        sessionGeneration: number
    }
    'session.model-configuration.changed': {
        profileId?: string
        sessionGeneration: number
    }
    'session.recovery.changed': {
        recovery: ConversationSessionRecovery | null
        sessionGeneration: number
    }
    'session.participant.changed': ConversationParticipant
    'native.child.changed': ConversationNativeAgentSummary
    'session.attempt.changed': Pick<ConversationTaskAttempt, 'taskId' | 'attemptId' | 'participantId' | 'state' | 'turnId' | 'terminationReason' | 'terminationRequestedAt' | 'terminationConfirmedAt' | 'predecessorAttemptId' | 'recoveryOrigin' | 'nativeTurnEndedAt' | 'providerQuotaRetryAt'>
    'session.report.completed': Pick<ConversationTaskReport, 'reportSeq' | 'taskId' | 'attemptId' | 'reporterParticipantId' | 'delegatorParticipantId'>
    // `recipientParticipantId` is the session lead that receives the report
    // because its delegator has left the session.
    'session.task.parallel-assignment': {
        taskId: string
        requestedParticipantId: string
        assigneeParticipantId: string
    }
    'session.workflow.inputs-ready': {
        taskId: string
        reports?: {
            taskId: string
            reportSeq: number
        }[]
        reportSeqs?: number[]
    }
    'session.report.delivered': ConversationEventPayloads['session.report.completed'] & {
        wakeIntentSeq: number
        recipientParticipantId?: string
    }
    'session.report.pickup': NonNullable<ConversationTurn['sessionReportPickup']> & { participantId: string }
    'session.report.delivery-failed': ConversationReportDeliveryFailure
    'session.report.pickup-failed': ConversationReportDeliveryFailure
    'session.delivery.processing-failed': ConversationDeliveryFailureNotice & {
        assignerParticipantId: string
        sessionGeneration: number
    }
    'session.delivery-failure.pickup': NonNullable<ConversationTurn['sessionDeliveryFailure']> & {
        participantId: string
        failure: ConversationDeliveryFailureNotice
    }
    'session.file-lock.changed': ConversationFileLock & {
        transition: 'requested' | 'acquired' | 'released'
        attemptId?: string
    }
    'session.peer-message.changed': Omit<ConversationPeerMessage, 'text'>
    'session.task.correction': {
        taskId: string
        participantId: string
        commandId: string
        predecessorAttemptId?: string
        requestedByParticipantId?: string
        state: 'accepted' | 'interrupt-requested' | 'continuation-queued'
    }
    'session.delegation.changed': {
        invocationId: string
        participantId: string
        attemptId?: string
        destination: 'workspace' | 'expert' | 'session'
        destinationId: string
        state: 'assigned' | 'pending' | 'completed' | 'failed'
        operationId?: string
        taskId?: string
    }
    'session.delivery.routed': {
        sessionGeneration: number
        intentSeq: number
        participantId?: string
        attemptId?: string
        transport: 'synadia' | 'native'
        reason?: string
    }
}

export type ConversationEvent = {
    [Kind in keyof ConversationEventPayloads]: ConversationCommandBase & {
        type: Kind
        payload: ConversationEventPayloads[Kind]
        turnId: string | null
        runId: string | null
        epoch: number
        eventSeq: number
        createdAt: number
    }
}[keyof ConversationEventPayloads]

export type ConversationReplay = {
    events: ConversationEvent[]
    eventSeq: number
    hasMore: boolean
    snapshotRequired: boolean
}

export type AgentToolResult<T> = {
    status: 'completed'
    data: T
    sources: ConversationSourceSnapshot[]
} | {
    status: 'pending'
    operationId: string
} | {
    status: 'error'
    error: ConversationFailure
}
