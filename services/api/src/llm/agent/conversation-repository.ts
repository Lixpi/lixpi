import { createHash } from 'node:crypto'
import {
    AGENT_DISPATCH_SHARDS,
    CONVERSATION_DEFAULT_PARTICIPANT_ID,
    CONVERSATION_INITIAL_SESSION_GENERATION,
    getDynamoDbTableStageName,
    type AccountWorkContext,
    type AgentFileGrantSelection,
    type AgentOrchestrationAuthMode,
    type ConversationBuiltInEnvironment,
    type ConversationDelegation,
    type ConversationNativeWorkerFunding,
    type ConversationRun,
    type ConversationParticipant,
    type ConversationParticipantHarness,
    type ConversationSessionIntent,
    type ConversationSessionLifecycle,
    type ConversationSessionRecovery,
    type ConversationSettings,
    type ConversationTurn,
} from '@lixpi/constants'
import {
    type default as DynamoDBService,
    type TransactOperation,
} from '@lixpi/dynamodb-service'
import {
    type LocalGraphProcess,
} from './conversation-local-graph-process.ts'

export const NATIVE_WORKER_ASSET_PREFIX = 'agent-worker-'

export type NativeSessionWorker = {
    builtInEnvironment?: ConversationBuiltInEnvironment
    funding?: ConversationNativeWorkerFunding
    conversationAssetId: string
    sessionGeneration: number
    participantId: string
    intentSeq: number
    attemptId?: string
    sourceTurnId?: string
}

// How a saved lead starts in a new conversation. Only the launch selection is
// kept; a participant, binding or environment from the source conversation is
// never reused.
export type WorkspaceAgentLeadTemplate = {
    harness: ConversationParticipantHarness
    displayName: string
    runnerId?: string
    profileId?: string
    expectedAuthMode?: AgentOrchestrationAuthMode
    fileGrants?: AgentFileGrantSelection[]
}

export type ConversationInheritedLead = {
    participantId: string
    commandId: string
    template: WorkspaceAgentLeadTemplate
    // Set when the launch request itself was refused.
    failedReason?: string
}

export type ConversationPendingLeadChange = ConversationInheritedLead & {
    expectedLeadRevision: number
    sessionGeneration: number
}

export const pendingConversationLead = (meta: ConversationMeta): ConversationInheritedLead | undefined => meta.pendingLeadChange ?? meta.inheritedLead

export type ConversationMeta = {
    protocolVersion: 1
    organizationId: string
    workspaceId: string
    conversationAssetId: string
    ownerUserId: string
    ownerAccount?: AccountWorkContext
    creationHash: string
    title: string
    activated: boolean
    revision: number
    settings: ConversationSettings
    settingsRevision: number
    queueRevision: number
    queuePaused: boolean
    commandSeq: number
    eventSeq: number
    projectedCommandSeq: number
    documentRevision: number
    epoch: number
    leaseOwner?: string
    leaseExpiresAt?: number
    run?: ConversationRun
    // Set on a conversation a parent workspace's agent started.
    delegatedBy?: ConversationDelegation
    checkpointNamespace: string
    nativeSessionWorker?: NativeSessionWorker
    graphInvocation?: {
        nonce: string
        executionNonce?: string
        workerScope?: string
        localProcess?: LocalGraphProcess
        turnId: string
        taskId: string
        attemptId: string
        ownerId: string
        epoch: number
        terminationRequestedAt?: number
    }
    // Multi-participant session state. Conversations written before sessions
    // existed omit these; read them through conversationSessionState().
    sessionGeneration?: number
    leadParticipantId?: string
    nativeUserLead?: {
        participantId: string
        sessionGeneration: number
        leadRevision: number
    }
    sessionModelProfileId?: string
    workspaceAgentRevision?: number
    workspaceLeadUnavailableReason?: string
    // The lead inherited at creation until it is promoted or the owner
    // chooses another lead.
    inheritedLead?: ConversationInheritedLead
    pendingLeadChange?: ConversationPendingLeadChange
    leadRevision?: number
    sessionCommandSeq?: number
    sessionReportSeq?: number
    sessionIntentSeq?: number
    sessionClosedAt?: number
    sessionStoppedAt?: number
    sessionClearRequestedAt?: number
    sessionClearedAt?: number
    sessionBlankDocumentVersion?: number
    sessionRecovery?: ConversationSessionRecovery
    nativeParticipantRevoked?: boolean
    sessionTerminatingRoots?: string[]
    createdAt: number
    updatedAt: number
    expiresAt?: number
}

export type ConversationSessionState = {
    sessionGeneration: number
    leadParticipantId: string
    leadRevision: number
    sessionCommandSeq: number
    sessionReportSeq: number
    sessionIntentSeq: number
}

export const conversationSessionState = (meta: ConversationMeta): ConversationSessionState => ({
    sessionGeneration: meta.sessionGeneration ?? CONVERSATION_INITIAL_SESSION_GENERATION,
    leadParticipantId: meta.leadParticipantId ?? CONVERSATION_DEFAULT_PARTICIPANT_ID,
    leadRevision: meta.leadRevision ?? 0,
    sessionCommandSeq: meta.sessionCommandSeq ?? 0,
    sessionReportSeq: meta.sessionReportSeq ?? 0,
    sessionIntentSeq: meta.sessionIntentSeq ?? 0,
})

export const conversationSessionLifecycle = (meta: ConversationMeta): ConversationSessionLifecycle => {
    if (meta.sessionClearedAt !== undefined)
        return 'cleared'

    if (meta.sessionClearRequestedAt !== undefined)
        return 'clearing'

    if (meta.sessionClosedAt !== undefined)
        return meta.sessionStoppedAt === undefined ? 'closing' : 'closed'

    return 'active'
}

export const isConversationGenerationOpen = (
    meta: ConversationMeta,
    generation: number,
): boolean => meta.sessionClosedAt === undefined && conversationSessionState(meta).sessionGeneration === generation

export const isConversationParticipantTreeOpen = async (
    repository: ConversationRepository,
    pk: string,
    meta: ConversationMeta,
    participantId: string,
): Promise<boolean> => {
    const roots = meta.sessionTerminatingRoots

    if (!roots?.length)
        return true

    const visited = new Set<string>()
    let id: string | undefined = participantId

    while (id) {
        if (
            roots.includes(id)
            || visited.has(id)
        )
            return false

        visited.add(id)
        const participant: ConversationParticipant | undefined = await repository.read<ConversationParticipant>(
            pk,
            conversationSessionKeys.participant(id),
        )
        id = participant?.spawnedBy?.participantId
    }

    return true
}

export const nativeWorkerSession = async (
    repository: ConversationRepository,
    organizationId: string,
    worker: NativeSessionWorker,
): Promise<{
    pk: string
    meta: ConversationMeta
} | undefined> => {
    const pk = conversationPartition(organizationId, worker.conversationAssetId)
    const [meta, participant] = await Promise.all([
        repository.read<ConversationMeta>(pk, 'META'),
        repository.read<ConversationParticipant>(
            pk,
            conversationSessionKeys.participant(worker.participantId),
        ),
    ])

    if (
        !meta
        || !isConversationGenerationOpen(meta, worker.sessionGeneration)
        || participant?.state !== 'available'
        || participant.harness !== 'lixpi'
        || participant.sessionGeneration !== worker.sessionGeneration
        || !(await isConversationParticipantTreeOpen(
            repository,
            pk,
            meta,
            worker.participantId,
        ))
    )
        return undefined

    return {
        pk,
        meta,
    }
}

const departedParticipantStates = new Set([
    'terminated',
    'terminating',
])

// A participant has left for good once it is terminating, terminated or
// gone from the current session. The built-in agent never leaves.
export const isConversationParticipantDeparted = async (
    repository: ConversationRepository,
    pk: string,
    meta: ConversationMeta,
    participantId: string,
): Promise<boolean> => {
    if (participantId === CONVERSATION_DEFAULT_PARTICIPANT_ID)
        return false

    const participant = await repository.read<ConversationParticipant>(
        pk,
        conversationSessionKeys.participant(participantId),
    )

    return !participant
        || departedParticipantStates.has(participant.state)
        || participant.sessionGeneration !== conversationSessionState(meta).sessionGeneration
}

export const readConversationProjectionClear = async (
    organizationId: string,
    conversationAssetId: string,
): Promise<{ blankVersion?: number } | undefined> => {
    const meta = await new ConversationRepository().read<ConversationMeta>(
        conversationPartition(organizationId, conversationAssetId),
        'META',
    )

    return meta?.sessionClearRequestedAt === undefined ? undefined : { blankVersion: meta.sessionBlankDocumentVersion }
}

export type ConversationStoredTurn = ConversationTurn & {
    workspaceAdmissionHold?: string
    workspaceRequestedParticipantId?: string
    // The authenticated human submit admitted this exact native recipient.
    nativeWorkerUserAdmission?: {
        participantId: string
        sessionGeneration: number
    }
}

export type ConversationStoredSessionIntent = ConversationSessionIntent & { account?: AccountWorkContext }

export type ConversationDispatch = {
    jobId: string
    // A session intent job delivers one intent to its participant instead of
    // running the built-in agent.
    purpose?: 'projection' | 'session-intent' | 'session-recovery' | 'attempt-expiry' | 'canvas-document-publication' | 'workspace-agent-configuration'
    projectionRevision?: number
    sessionGeneration?: number
    participantId?: string
    taskId?: string
    attemptId?: string
    runnerId?: string
    runnerInstanceId?: string
    intentSeq?: number
    deliveryRevision?: number
    organizationId: string
    workspaceId: string
    conversationAssetId: string
    userId: string
    turnId: string
    dueAt: number
    account?: AccountWorkContext
}

export type ConversationDispatchResult = 'done' | 'defer' | { retryAt: number }

export const retryFreshConversationDispatch = (
    dueAt: number,
    now: number,
    windowMs = 500,
): ConversationDispatchResult => (now - dueAt < windowMs ? { retryAt: now + 100 } : 'defer')

type ConversationDatabase = Pick<DynamoDBService, 'getItem' | 'queryItems' | 'transactWrite'>

export const conversationPartition = (
    organizationId: string,
    conversationAssetId: string,
): string => `ORG#${encodeURIComponent(organizationId)}#CONVERSATION#${conversationAssetId}`

export const conversationWorkspacePartition = (
    organizationId: string,
    workspaceId: string,
): string => `ORG#${encodeURIComponent(organizationId)}#WORKSPACE#${workspaceId}`

export const conversationSequenceKey = (sequence: number): string => {
    if (
        !Number.isSafeInteger(sequence)
        || sequence < 0
    )
        throw new Error('INVALID_CONVERSATION_SEQUENCE')

    return String(sequence).padStart(16, '0')
}

// Sort keys for session records inside the conversation partition. Ordered
// records use a padded sequence so a page cursor is the last sort key read.
export const conversationSessionKeys = {
    participant: (participantId: string): string => `PARTICIPANT#${participantId}`,
    command: (sequence: number): string => `SESSION_COMMAND#${conversationSequenceKey(sequence)}`,
    receipt: (actorKey: string, commandId: string): string =>
        `SESSION_RECEIPT#${createHash('sha256').update(actorKey).digest('hex').slice(0, 32)}#${commandId}`,
    task: (taskId: string): string => `TASK#${taskId}`,
    tierReviewClaimExclusion: (
        generation: number,
        taskId: string,
        reviewerId: string,
    ): string =>
        `TIER_REVIEW_CLAIM_EXCLUSION#${createHash('sha256').update(
            JSON.stringify([generation, taskId, reviewerId]),
        ).digest('hex')}`,
    attempt: (taskId: string, attemptId: string): string => `ATTEMPT#${taskId}#${attemptId}`,
    report: (sequence: number): string => `REPORT#${conversationSequenceKey(sequence)}`,
    peerMessage: (messageId: string): string => `PEER_MESSAGE#${messageId}`,
    peerAnswer: (questionId: string): string => `PEER_ANSWER#${questionId}`,
    peerFailures: (participantId: string): string => `PEER_FAILURE#${participantId}#`,
    reportFailures: (participantId: string): string => `REPORT_FAILURE#${participantId}#`,
    // One row per report a wake covers, ordered by report sequence, so a
    // pickup reads its references in pages instead of from one growing row.
    reportPickups: (wakeIntentSeq: number): string => `REPORT_PICKUP#${conversationSequenceKey(wakeIntentSeq)}#`,
    reportPickup: (wakeIntentSeq: number, reportSeq: number): string =>
        `REPORT_PICKUP#${conversationSequenceKey(wakeIntentSeq)}#${conversationSequenceKey(reportSeq)}`,
    effect: (effectKey: string): string => `EFFECT#${createHash('sha256').update(effectKey).digest('hex')}`,
    intent: (sequence: number): string => `SESSION_INTENT#${conversationSequenceKey(sequence)}`,
    execution: (participantId: string): string => `EXECUTION#${participantId}`,
    takeover: (participantId: string): string => `TAKEOVER_LAUNCH#${participantId}`,
}

export const conversationPeerMessageId = (
    generation: number,
    participantId: string,
    commandId: string,
): string =>
    `peer-${createHash('sha256')
        .update(
            JSON.stringify([generation, participantId, commandId]),
        )
        .digest('hex')
        .slice(0, 32)}`

export const fundedNativeWorkerTasks = (runId: string): string => `NATIVE_WORKER_FUNDED_TASK#${runId}#`

export const nativeWorkerFundingCurrent = (
    meta: ConversationMeta,
    funding: NonNullable<NativeSessionWorker['funding']>,
): boolean => {
    const run = meta.run

    return run?.runId === funding.runId
        && run.turnId === funding.turnId
        && (run.budgetAllocationId ?? run.runId) === funding.budgetAllocationId
        && run.continuationEpoch === funding.continuationEpoch
        && ['running', 'waiting-tools'].includes(run.state)
}

export const nativeWorkerRuns = (worker: Pick<NativeSessionWorker, 'sessionGeneration' | 'participantId'>): string =>
    `NATIVE_WORKER_RUN#${worker.sessionGeneration}#${worker.participantId}#`

export const conversationDuePartition = (conversationAssetId: string): string =>
    `DISPATCH#${createHash('sha256').update(conversationAssetId).digest().readUInt32BE(0) % AGENT_DISPATCH_SHARDS}`

export const conversationDueKey = (job: ConversationDispatch): string => `${conversationSequenceKey(job.dueAt)}#${job.jobId}`

export class ConversationRepository {
    readonly tableName: string

    constructor(
        private readonly database: ConversationDatabase = dynamoDBService,
        tableName = getDynamoDbTableStageName(
            'AGENT_CONVERSATIONS',
            process.env.ORG_NAME!,
            process.env.STAGE!,
        ),
    ) {
        this.tableName = tableName
    }

    async read<T>(
        pk: string,
        sk: string,
    ): Promise<T | undefined> {
        const row = await this.database.getItem({
            tableName: this.tableName,
            key: {
                pk,
                sk,
            },
            consistentRead: true,
            origin: 'Conversation.read',
        })

        return row as T | undefined
    }

    async query<T>(
        pk: string,
        prefix: string,
        options: {
            after?: string
            limit?: number
            descending?: boolean
        } = {},
    ): Promise<{
        items: T[]
        cursor?: string
    }> {
        const result = await this.database.queryItems({
            tableName: this.tableName,
            keyConditions: { pk },
            ...(prefix ? { sortKeyCondition: {
                key: 'sk',
                operator: 'begins_with',
                value: prefix,
            } } : {}),
            ...(options.after ? { exclusiveStartKey: {
                pk,
                sk: options.after,
            } } : {}),
            limit: options.limit ?? 100,
            scanIndexForward: !options.descending,
            consistentRead: true,
            origin: 'Conversation.query',
        })

        return {
            items: (result?.items ?? []) as T[],
            ...(result?.lastEvaluatedKey?.sk ? { cursor: String(result.lastEvaluatedKey.sk) } : {}),
        }
    }

    put(
        pk: string,
        sk: string,
        data: object,
        expectedRevision?: number,
    ): TransactOperation {
        return {
            type: 'put',
            tableName: this.tableName,
            item: {
                ...data,
                pk,
                sk,
            },
            conditionExpression: expectedRevision === undefined ? 'attribute_not_exists(#pk)' : '#revision = :revision',
            expressionAttributeNames: expectedRevision === undefined ? { '#pk': 'pk' } : { '#revision': 'revision' },
            ...(expectedRevision === undefined ? {} : { expressionAttributeValues: { ':revision': expectedRevision } }),
        }
    }

    replace(
        pk: string,
        sk: string,
        data: object,
    ): TransactOperation {
        return {
            type: 'put',
            tableName: this.tableName,
            item: {
                ...data,
                pk,
                sk,
            },
        }
    }

    remove(
        pk: string,
        sk: string,
    ): TransactOperation {
        return {
            type: 'delete',
            tableName: this.tableName,
            key: {
                pk,
                sk,
            },
        }
    }

    revisionFence(
        pk: string,
        revision: number,
    ): TransactOperation {
        return {
            type: 'check',
            tableName: this.tableName,
            key: {
                pk,
                sk: 'META',
            },
            conditionExpression: '#sharedRevision = :sharedRevision',
            expressionAttributeNames: { '#sharedRevision': 'revision' },
            expressionAttributeValues: { ':sharedRevision': revision },
        }
    }

    ownerFence(
        meta: ConversationMeta,
        now: number,
        projection = false,
    ): TransactOperation {
        if (!meta.leaseOwner)
            throw new Error('CONVERSATION_OWNER_REQUIRED')

        return {
            type: 'check',
            tableName: this.tableName,
            key: {
                pk: conversationPartition(meta.organizationId, meta.conversationAssetId),
                sk: 'META',
            },
            conditionExpression: `#epoch = :epoch AND #owner = :owner AND #expires > :now AND (attribute_not_exists(#session) OR #session = :generation) AND attribute_not_exists(#closed)${projection ? '' : ' AND attribute_not_exists(#revoked)'}`,
            expressionAttributeNames: {
                '#epoch': 'epoch',
                '#owner': 'leaseOwner',
                '#expires': 'leaseExpiresAt',
                '#session': 'sessionGeneration',
                '#closed': 'sessionClosedAt',
                ...(projection ? {} : { '#revoked': 'nativeParticipantRevoked' }),
            },
            expressionAttributeValues: {
                ':epoch': meta.epoch,
                ':owner': meta.leaseOwner,
                ':now': now,
                ':generation': conversationSessionState(meta).sessionGeneration,
            },
        }
    }

    async commit(operations: TransactOperation[]): Promise<void> {
        await this.database.transactWrite({
            operations,
            logConditionalCheckFailures: false,
            origin: 'Conversation.commit',
        })
    }
}
