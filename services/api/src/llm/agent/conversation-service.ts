import {
    readConnectedLeadChoices,
    readConversationLaunchChoices,
} from '../../services/account-orchestration-options.ts'
import { logAgentTurnTiming } from '@lixpi/agent-runtime/turn-timing'
import {
    readConversationResourceClaims,
    runnerSignInAllows,
    type BoundRunnerParticipant,
} from '../../services/agent-runner-bindings.ts'
import { AccountRequestContext } from '../../services/account-request-context.ts'
import {
    RunnerAccountIdentity,
    type VerifiedRunnerAccount,
} from '../../services/runner-account-identity.ts'
import {
    defaultWorkspaceAgentSettings,
    readWorkspaceAgentConfiguration,
    workspaceAgentAdmissionFence,
    type WorkspaceAgentConfigurationRecord,
} from './workspace-agent-configuration.ts'
import { randomUUID } from 'node:crypto'
import { err } from '@lixpi/debug-tools'
import {
    CONVERSATION_DEFAULT_PARTICIPANT_ID,
    CONVERSATION_RESPONSE_MAX_BYTES,
    conversationModelPreferencesEqual,
    activeAgentModelProfile,
    type AccountAgentPreferences,
    type AgentOperation,
    type AgentOrchestrationParticipantScope,
    type ConversationActivityPage,
    type ConversationActivityReadRequest,
    type ConversationActivityReadResult,
    type ConversationDeliveryFailureNotice,
    type ConversationParticipantsPage,
    type ConversationPeerMessage,
    type ConversationReportsPage,
    type ConversationSessionAcknowledgement,
    type ConversationSessionCommandRequest,
    type ConversationSessionReadRequest,
    type ConversationSessionStatus,
    type ConversationTask,
    type ConversationParticipant,
    type AccountWorkContext,
    type ConversationAcknowledgement,
    type ConversationChildTrace,
    type ConversationCommandBase,
    type ConversationCreateRequest,
    type ConversationEvent,
    type ConversationGetRequest,
    type ConversationListRequest,
    type ConversationMessage,
    type ConversationOperationSummary,
    type ConversationMessagesPage,
    type ConversationMessagesRequest,
    type ConversationQueueRequest,
    type ConversationReference,
    type ConversationReplay,
    type ConversationReplayRequest,
    type ConversationSettingsRequest,
    type ConversationSnapshot,
    type ConversationSourceSnapshot,
    type ConversationStopRequest,
    type ConversationSubmitRequest,
    type ConversationTurn,
    type ConversationHumanAction,
    type ConversationHumanActionResult,
    type ConversationHumanActionAnswer,
    type ConversationDelegation,
    type ConversationTurnDelegation,
} from '@lixpi/constants'
import {
    isTransactionConditionalCheckFailure,
    type TransactOperation,
} from '@lixpi/dynamodb-service'
import {
    conversationMessageText,
    conversationPayloadHash,
    conversationRunForViewer,
    conversationEventForViewer,
    resolveConversationSettings,
} from './conversation-protocol.ts'
import {
    NATIVE_WORKER_ASSET_PREFIX,
    conversationDueKey,
    conversationDuePartition,
    conversationPartition,
    conversationSequenceKey,
    conversationSessionKeys,
    conversationSessionLifecycle,
    conversationSessionState,
    conversationWorkspacePartition,
    pendingConversationLead,
    type ConversationRepository,
    type ConversationDispatch,
    type ConversationMeta,
    type WorkspaceAgentLeadTemplate,
    type ConversationStoredTurn,
    type NativeSessionWorker,
} from './conversation-repository.ts'
import { delegatedAuthorLabel } from './agent-delegation.ts'
import { mergeConversationTransactionOperations } from './conversation-transaction-operations.ts'
import {
    type ConversationModelProfileReader,
} from './conversation-model-routing.ts'
import {
    ConversationSessionService,
    isConversationSessionRejection,
} from './conversation-session.ts'
import {
    ConversationLeadInheritance,
    planConnectedLeadChange,
} from './conversation-lead-inheritance.ts'

export type ConversationAccess = {
    userId: string
    organizationId: string
    workspaceId: string
    fences: TransactOperation[]
    account?: AccountWorkContext
    runnerIdentity?: VerifiedRunnerAccount
}

export type ConversationServicePorts = {
    workspaceLeadTemplate?: (
        scope: Pick<ConversationMeta, 'organizationId' | 'workspaceId' | 'conversationAssetId'> & { sessionGeneration: number },
        userId: string,
        record: WorkspaceAgentConfigurationRecord,
    ) => Promise<WorkspaceAgentLeadTemplate | undefined>
    connectedLeadChoices?: typeof readConnectedLeadChoices
    modelProfileExists?: (
        userId: string,
        profileId: string,
    ) => Promise<boolean>
    modelProfile?: ConversationModelProfileReader
    listModelProfiles?: (
        userId: string,
        cursor?: string,
        limit?: number,
    ) => Promise<{
        profiles: {
            id: string
            name: string
        }[]
        catalogRevision?: number
        cursor?: string
    }>
    clarificationRecipient?: (
        meta: ConversationMeta,
        participantId: string,
    ) => Promise<'assigner' | 'lead' | undefined>
    // Migrates legacy conversations; resolves true once a full pass over the
    // workspace has finished with nothing left pending.
    migrate?: (access: ConversationAccess) => Promise<boolean | void>
    title?: (meta: ConversationMeta) => Promise<string | undefined>
    fileLocks?: (
        pk: string,
        generation: number,
    ) => Promise<Pick<ConversationSessionStatus, 'fileLocks' | 'hasMoreFileLocks' | 'unavailableFileLockRunnerIds'>>
    retainReferences?: (
        access: ConversationAccess,
        conversationAssetId: string,
        turn: ConversationTurn,
    ) => Promise<TransactOperation[]>
    authorize: (
        workspaceId: string,
        userId: string,
        write: boolean,
    ) => Promise<ConversationAccess>
    getAgentPreferences?: (userId: string) => Promise<AccountAgentPreferences | undefined>
    verifyHumanAction?: (
        action: ConversationHumanAction,
        result: ConversationHumanActionResult,
        access: ConversationAccess,
    ) => Promise<ConversationHumanActionAnswer | undefined>
    resolveReferences: (
        access: ConversationAccess,
        references: ConversationReference[],
    ) => Promise<ConversationSourceSnapshot[]>
    activate: (
        meta: ConversationMeta,
        operations: TransactOperation[],
    ) => Promise<void>
    publish: (event: ConversationEvent) => Promise<void>
    dispatchScheduled: (dueAt: number) => void
    now: () => number
    createId: () => string
}

type AcceptedDispatch = Extract<ConversationAcknowledgement, { status: 'accepted' | 'duplicate' }>

// A session task delegated to the built-in agent. Its operations record the
// attempt and mark the delivery done in the transaction that accepts the turn.
export type ConversationSessionTaskSubmission = {
    taskId: string
    attemptId: string
    authorLabel: string
}

type ConversationSessionSubmission = {
    expectedRouting?: {
        organizationId: string
        metaRevision: number
    }
    generation: number
    operations: (acknowledgement: AcceptedDispatch) => TransactOperation[]
}

type PreparedConversationDelegation = {
    delegation: ConversationTurnDelegation
    operations: (acknowledgement: AcceptedDispatch) => TransactOperation[]
}

type AcceptedClient = {
    userId: string
    payloadHash: string
    acknowledgement: ConversationAcknowledgement
}

const terminal = new Set([
    'stopped',
    'completed',
    'failed',
])

// Workspaces whose legacy conversations completed a full migration pass in
// this process, and the migration running for each workspace. A listing
// waits for migration only until the first full pass; after that it lists at
// once and keeps migrating in the background, so a legacy conversation added
// later, such as by an import, appears on a following listing.
const MIGRATED_WORKSPACES_LIMIT = 10_000
const migratedWorkspaces = new Set<string>()
const runningMigrations = new Map<string, Promise<void>>()

const runMigration = (
    key: string,
    migrate: () => Promise<boolean | void>,
): Promise<void> => {
    let running = runningMigrations.get(key)

    if (!running) {
        running = (async () => {
            try {
                if (await migrate() !== true)
                    return

                migratedWorkspaces.delete(key)
                migratedWorkspaces.add(key)

                if (migratedWorkspaces.size > MIGRATED_WORKSPACES_LIMIT)
                    migratedWorkspaces.delete(migratedWorkspaces.values().next().value!)
            } finally {
                runningMigrations.delete(key)
            }
        })()
        runningMigrations.set(key, running)
    }

    return running
}

export class ConversationService {
    readonly sessions: ConversationSessionService
    private readonly leadInheritance: ConversationLeadInheritance

    constructor(
        readonly repository: ConversationRepository,
        private readonly ports: ConversationServicePorts,
    ) {
        this.leadInheritance = new ConversationLeadInheritance(
            repository,
            {
                command: async (
                    request,
                    actor,
                    inheritedCommandId,
                ) => await this.sessions.inheritedLeadCommand(
                    request,
                    actor,
                    inheritedCommandId,
                ),
                now: () => this.ports.now(),
            },
        )
        this.sessions = new ConversationSessionService(
            repository,
            {
                clarificationRecipient: this.ports.clarificationRecipient,
                connectedLeadChoices: this.ports.connectedLeadChoices ?? readConnectedLeadChoices,
                modelProfileExists: this.ports.modelProfileExists,
                modelProfile: this.ports.modelProfile,
                load: async (
                    request,
                    userId,
                    write,
                ) => {
                    const {
                        meta,
                        pk,
                        access,
                    } = await this.load(
                        request,
                        userId,
                        write,
                        'command' in request ? 'session-control' : 'normal',
                    )

                    return {
                        meta,
                        pk,
                        fences: access.fences,
                        ...(access.account ? { account: access.account } : {}),
                    }
                },
                publish: async event => await this.ports.publish(event),
                dispatchScheduled: dueAt => this.ports.dispatchScheduled(dueAt),
                now: () => this.ports.now(),
            },
        )
    }

    async session(
        request: ConversationSessionCommandRequest,
        userId: string,
    ): Promise<ConversationSessionAcknowledgement> {
        if (['promote', 'make-connected-lead', 'select-model-configuration'].includes(request.command.kind))
            return {
                status: 'rejected',
                commandId: request.commandId,
                error: {
                    code: 'CONVERSATION_SETTING_OWNED_BY_WORKSPACE',
                    message: 'Change the workspace agent configuration on the Agents canvas.',
                    recoverable: true,
                },
            }

        const result = await this.sessions.command(
            request,
            {
                kind: 'user',
                userId,
            },
        )

        return result
    }

    async authorizeParticipantPreference(
        scope: AgentOrchestrationParticipantScope,
        userId: string,
        write: boolean,
    ): Promise<boolean> {
        try {
            const {
                meta,
                access,
                pk,
            } = await this.load(
                {
                    protocolVersion: 1,
                    workspaceId: scope.workspaceId,
                    conversationAssetId: scope.conversationAssetId,
                },
                userId,
                write,
            )

            if (
                access.organizationId !== scope.organizationId
                || meta.organizationId !== scope.organizationId
                || conversationSessionState(meta).sessionGeneration !== scope.sessionGeneration
                || meta.sessionClosedAt !== undefined
            )
                return false

            return !isConversationSessionRejection(await this.sessions.resolveRecipient(
                pk,
                meta,
                scope.participantId,
                userId,
                access.account,
            ))
        } catch (error) {
            if (
                error instanceof Error
                && ['CONVERSATION_NOT_FOUND', 'CONVERSATION_WORKSPACE_ACCESS_DENIED', 'CONVERSATION_RESERVATION_EXPIRED'].includes(error.message)
            )
                return false

            throw error
        }
    }

    async participants(
        request: ConversationSessionReadRequest,
        userId: string,
    ): Promise<ConversationParticipantsPage> {
        return await this.sessions.participants(request, userId)
    }

    private async modelConfigurationStatus(meta: ConversationMeta): Promise<ConversationSessionStatus['modelConfiguration']> {
        if (!this.ports.modelProfile)
            return undefined

        const active = (await this.ports.modelProfile(meta)) ?? activeAgentModelProfile()

        return {
            profiles: [{
                id: active.id,
                name: active.name,
            }],
            activeProfileId: active.id,
            canSelect: false,
        }
    }

    async sessionStatus(
        request: ConversationSessionReadRequest,
        userId: string,
    ): Promise<ConversationSessionStatus> {
        let {
            meta,
            pk,
        } = await this.load(
            request,
            userId,
            false,
            'session-status',
        )

        if (
            pendingConversationLead(meta)
            && meta.ownerUserId === userId
        ) {
            await this.advanceInheritedLead(request, userId)

                ({
                    meta,
                    pk,
                } = await this.load(
                    request,
                    userId,
                    false,
                    'session-status',
                ))
        }

        const session = conversationSessionState(meta)
        const lifecycle = conversationSessionLifecycle(meta)
        const pendingLead = lifecycle === 'active'
            ? await this.leadInheritance.describe(pk, meta)
            : undefined
        const fileLocks = lifecycle === 'clearing'
            || lifecycle === 'cleared'
            ? undefined
            : await this.ports.fileLocks?.(pk, session.sessionGeneration)
        const resourceClaims = lifecycle === 'clearing'
            || lifecycle === 'cleared'
            ? {}
            : await readConversationResourceClaims(
                this.repository,
                meta,
                this.ports.now(),
            )
        const effects = lifecycle === 'clearing'
            || lifecycle === 'cleared'
            ? undefined
            : await this.repository.query<NonNullable<ConversationSessionStatus['effects']>[number]>(
                pk,
                `TOOL_EFFECT#${session.sessionGeneration}#`,
                {limit:50},
            )
        const launchChoices = lifecycle === "active" ? await readConversationLaunchChoices(
            {
                ...request,
                organizationId:meta.organizationId,
                sessionGeneration:session.sessionGeneration,
            },
            userId,
        ).catch(() => undefined) : []
        const modelConfiguration = lifecycle === 'active'
            ? await this.modelConfigurationStatus(meta)
            : undefined
        const outstandingTasks: ConversationSessionStatus['outstandingTasks'] = []
        let cursor: string | undefined
        let inspected = 0

        if (
            lifecycle !== 'clearing'
            && lifecycle !== 'cleared'
        ) {
            do {
                const page = await this.repository.query<ConversationTask>(
                    pk,
                    'TASK#',
                    {
                        after: cursor,
                        limit: 50,
                    },
                )
                inspected += page.items.length

                for (const task of page.items) {
                    if (
                        task.sessionGeneration !== session.sessionGeneration
                        || !['accepted', 'awaiting-review', 'running', 'outcome-unknown'].includes(task.state)
                    )
                        continue

                    outstandingTasks.push({
                        taskId: task.taskId,
                        state: task.state,
                        assigneeParticipantId: task.assigneeParticipantId,
                        delegatorParticipantId: task.delegatorParticipantId,
                        ...(task.currentAttemptId ? { currentAttemptId: task.currentAttemptId } : {}),
                    })
                }

                cursor = page.cursor
            } while (
                cursor
                && outstandingTasks.length <= 50
                && inspected < 250
            )
        }

        return {
            lifecycle,
            workspaceLead: (await readWorkspaceAgentConfiguration(this.repository, meta))?.applied.settings.lead
                ?? defaultWorkspaceAgentSettings.lead,
            sessionGeneration: session.sessionGeneration,
            leadParticipantId: lifecycle === 'clearing'
                || lifecycle === 'cleared'
                ? CONVERSATION_DEFAULT_PARTICIPANT_ID
                : session.leadParticipantId,
            leadRevision: session.leadRevision,
            ...(lifecycle === 'active'
                && meta.sessionRecovery
                ? { recovery: meta.sessionRecovery }
                : {}),
            ...(modelConfiguration && { modelConfiguration }),
            ...(pendingLead && (meta.pendingLeadChange
                ? { pendingLeadChange: pendingLead }
                : { inheritedLead: pendingLead })),
            outstandingTasks: outstandingTasks.slice(0, 50),
            ...(effects?.items.length ? {
                effects:effects.items.map(
                    ({
                        participantId,
                        taskId,
                        attemptId,
                        toolName,
                        state,
                        resources,
                        updatedAt,
                    }) =>
                        ({
                            participantId,
                            taskId,
                            attemptId,
                            toolName,
                            state,
                            resources,
                            updatedAt,
                        }),
                ),
                hasMoreEffects:!!effects.cursor,
            } : {}),
            ...(launchChoices?.length ? {launchChoices} : {}),
            ...(launchChoices === undefined ? {launchChoicesUnavailable:true} : {}),
            ...resourceClaims,
            ...fileLocks,
            hasMoreTasks: outstandingTasks.length > 50 || cursor !== undefined,
        }
    }

    async activity(
        request: ConversationSessionReadRequest & { view?: never },
        userId: string,
    ): Promise<ConversationActivityPage>

    async activity(
        request: ConversationActivityReadRequest,
        userId: string,
    ): Promise<ConversationActivityReadResult>

    async activity(
        request: ConversationActivityReadRequest,
        userId: string,
    ): Promise<ConversationActivityReadResult> {
        return await this.sessions.activity(request, userId)
    }

    async reports(
        request: ConversationSessionReadRequest,
        userId: string,
    ): Promise<ConversationReportsPage> {
        return await this.sessions.reports(request, userId)
    }

    private async migrateForListing(access: ConversationAccess): Promise<void> {
        const migrate = this.ports.migrate

        if (!migrate)
            return

        const key = `${access.organizationId}#${access.workspaceId}`
        const running = runMigration(key, async () => await migrate(access))

        if (!migratedWorkspaces.has(key)) {
            await running

            return
        }

        void (async () => {
            try {
                await running
            } catch (error) {
                err('Background conversation migration failed', error)
            }
        })()
    }

    // `delegatedBy` is set only by the API's own delegation, never from a
    // client request; it links the conversation to the parent turn.
    async create(
        request: ConversationCreateRequest,
        userId: string,
        options: {
            delegatedBy?: ConversationDelegation
            nativeSessionWorker?: NativeSessionWorker
        } = {},
    ): Promise<ConversationSnapshot> {
        if (
            request.inheritFromConversationAssetId !== undefined
            || request.modelProfileId !== undefined
        )
            throw new Error('CONVERSATION_SETTING_OWNED_BY_WORKSPACE')

        const access = await this.ports.authorize(
            request.workspaceId,
            userId,
            true,
        )
        const assetPrefix = options.nativeSessionWorker ? NATIVE_WORKER_ASSET_PREFIX : 'agent-'
        const conversationAssetId = `${assetPrefix}${conversationPayloadHash({
            organizationId: access.organizationId,
            userId,
            workspaceId: request.workspaceId,
            clientConversationId: request.clientConversationId,
        }).slice(0, 32)}`
        const pk = conversationPartition(access.organizationId, conversationAssetId)
        const creationHash = conversationPayloadHash(
            options.nativeSessionWorker
                ? [request.clientConversationId, options.nativeSessionWorker]
                : request,
        )
        const now = this.ports.now()
        const existing = await this.repository.read<ConversationMeta>(pk, 'META')
        const meta: ConversationMeta = {
            protocolVersion: 1,
            organizationId: access.organizationId,
            workspaceId: request.workspaceId,
            conversationAssetId,
            ownerUserId: userId,
            ...(access.account ? { ownerAccount: access.account } : {}),
            creationHash,
            title: 'New conversation',
            activated: false,
            revision: 1,
            settings: resolveConversationSettings(request.settings),
            settingsRevision: 1,
            queueRevision: 1,
            queuePaused: false,
            commandSeq: 0,
            eventSeq: 0,
            projectedCommandSeq: 0,
            documentRevision: 0,
            epoch: 0,
            checkpointNamespace: 'context-1',
            ...(options.delegatedBy ? { delegatedBy: options.delegatedBy } : {}),
            ...(options.nativeSessionWorker && {
                nativeSessionWorker: options.nativeSessionWorker,
                sessionGeneration: options.nativeSessionWorker.sessionGeneration,
            }),
            createdAt: now,
            updatedAt: now,
            expiresAt: Math.floor(now / 1000) + 86400,
        }

        if (!existing) {
            try {
                await this.repository.commit([
                    ...access.fences,
                    this.repository.put(
                        pk,
                        'META',
                        meta,
                    ),
                    ...(!options.nativeSessionWorker ? [this.repository.replace(
                        conversationWorkspacePartition(access.organizationId, request.workspaceId),
                        `CONVERSATION#${conversationAssetId}`,
                        {
                            conversationAssetId,
                            expiresAt: meta.expiresAt,
                        },
                    )] : []),
                ])
            } catch (error) {
                if (!isTransactionConditionalCheckFailure(error))
                    throw error
            }
        }

        const saved = await this.repository.read<ConversationMeta>(pk, 'META')

        if (saved?.sessionClearRequestedAt !== undefined)
            throw new Error('CONVERSATION_NOT_FOUND')

        if (
            !saved
            || saved.creationHash !== creationHash
        )
            throw new Error('CONVERSATION_IDEMPOTENCY_CONFLICT')

        const snapshot = await this.snapshot(saved, userId)

        if (!saved.delegatedBy)
            snapshot.settings = {
                ...snapshot.settings,
                ...await this.ports.getAgentPreferences?.(userId),
            }

        return snapshot
    }

    async list(
        request: ConversationListRequest,
        userId: string,
    ): Promise<{
        conversations: ConversationSnapshot[]
        cursor?: string
    }> {
        const access = await this.ports.authorize(
            request.workspaceId,
            userId,
            false,
        )
        await this.migrateForListing(access)
        const page = await this.repository.query<{ conversationAssetId: string }>(
            conversationWorkspacePartition(access.organizationId, request.workspaceId),
            'CONVERSATION#',
            {
                limit: request.limit ?? 30,
                ...(request.cursor ? { after: `CONVERSATION#${request.cursor}` } : {}),
            },
        )
        const agentPreferences = await this.ports.getAgentPreferences?.(userId)
        const conversations: ConversationSnapshot[] = []
        let bytes = 1024
        let cursor: string | undefined

        for (const entry of page.items) {
            const meta = await this.repository.read<ConversationMeta>(
                conversationPartition(access.organizationId, entry.conversationAssetId),
                'META',
            )

            if (
                meta?.activated
                && meta.workspaceId === request.workspaceId
                && meta.sessionClearRequestedAt === undefined
            ) {
                const snapshot = await this.snapshot(
                    meta,
                    userId,
                    false,
                )

                if (!meta.delegatedBy)
                    snapshot.settings = {
                        ...snapshot.settings,
                        ...agentPreferences,
                    }

                const size = Buffer.byteLength(
                    JSON.stringify(snapshot),
                ) + 1

                if (bytes + size > CONVERSATION_RESPONSE_MAX_BYTES) {
                    if (!conversations.length)
                        throw new Error('CONVERSATION_RECORD_TOO_LARGE')

                    return {
                        conversations,
                        cursor,
                    }
                }

                conversations.push(snapshot)
                bytes += size
            }

            cursor = entry.conversationAssetId
        }

        return {
            conversations,
            ...(page.cursor ? { cursor: page.cursor.slice('CONVERSATION#'.length) } : {}),
        }
    }

    async get(
        request: ConversationGetRequest,
        userId: string,
    ): Promise<ConversationSnapshot> {
        const {
            meta,
            pk,
        } = await this.load(
            request,
            userId,
            false,
        )
        const trace = request.includeChildTraces ? await this.childTracePage(
            meta,
            userId,
            request.childTraceCursor,
        ) : undefined
        const reservedBytes = trace ? Buffer.byteLength(
            JSON.stringify(trace),
        ) : 0
        const snapshot = await this.snapshot(
            meta,
            userId,
            request.childTraceCursor === undefined,
            0,
            reservedBytes,
        )

        if (trace) {
            await this.load(
                request,
                userId,
                false,
            )
            snapshot.childTraces = trace.childTraces

            if (trace.childTraceCursor)
                snapshot.childTraceCursor = trace.childTraceCursor
        }

        if (!meta.delegatedBy)
            snapshot.settings = {
                ...snapshot.settings,
                ...await this.ports.getAgentPreferences?.(userId),
            }

        if (request.clientMessageId) {
            const receipt = await this.repository.read<AcceptedClient>(pk, `CLIENT#${request.clientMessageId}`)

            if (receipt?.userId === userId)
                snapshot.acknowledgement = receipt.acknowledgement
        }

        return snapshot
    }

    async messages(
        request: ConversationMessagesRequest,
        userId: string,
    ): Promise<ConversationMessagesPage> {
        const { meta } = await this.load(
            request,
            userId,
            false,
        )

        return await this.messagePage(
            meta,
            request.cursor,
            request.limit,
        )
    }

    async submitUser(
        request: ConversationSubmitRequest,
        userId: string,
    ): Promise<ConversationAcknowledgement> {
        if (!request.interruptId)
            await this.prepareWorkspaceLead(request, userId)

        return await this.submit(
            request,
            userId,
            { userSubmission: true },
        )
    }

    // `delegation` is set only by the API's own delegation. It travels with
    // the turn and limits what the turn may do.
    async submit(
        request: ConversationSubmitRequest,
        userId: string,
        options: {
            delegation?: ConversationTurnDelegation
            prepareDelegation?: () => Promise<PreparedConversationDelegation>
            sessionTask?: ConversationSessionTaskSubmission
            nativeSessionWorker?: true
            sessionDelivery?: ConversationSessionSubmission
            sessionReportPickup?: ConversationTurn['sessionReportPickup']
            sessionPeerMessage?: Omit<ConversationPeerMessage, 'text'> & { deliveryIntentSeq?: number }
            sessionDeliveryFailure?: NonNullable<ConversationTurn['sessionDeliveryFailure']> & { failure: ConversationDeliveryFailureNotice }
            userSubmission?: true
        } = {},
    ): Promise<ConversationAcknowledgement> {
        const startedAt = performance.now()
        const payloadHash = conversationPayloadHash(request)

        for (let attempt = 0; attempt < 5; attempt++) {
            const {
                meta,
                access,
                pk,
            } = await this.load(
                request,
                userId,
                true,
                options.nativeSessionWorker ? 'native-worker' : 'normal',
            )
            const clientKey = options.sessionDelivery
                ? `SESSION_CLIENT#${request.clientMessageId}`
                : `CLIENT#${request.clientMessageId}`
            const existing = await this.repository.read<AcceptedClient>(pk, clientKey)

            if (existing) {
                if (
                    existing.payloadHash !== payloadHash
                    || existing.userId !== userId
                )
                    return this.reject(
                        request,
                        'CONVERSATION_IDEMPOTENCY_CONFLICT',
                        'This message ID was already used for different content.',
                    )

                return {
                    ...existing.acknowledgement,
                    status: 'duplicate',
                } as ConversationAcknowledgement
            }

            if (
                options.sessionDelivery?.expectedRouting
                && (options.sessionDelivery.expectedRouting.metaRevision !== meta.revision || options.sessionDelivery.expectedRouting.organizationId !== access.organizationId)
            )
                return this.reject(
                    request,
                    'CONVERSATION_BUSY',
                    'The session changed while preparing this delivery. Retry.',
                )

            if (
                options.sessionDelivery
                && conversationSessionState(meta).sessionGeneration !== options.sessionDelivery.generation
            )
                return this.reject(
                    request,
                    'STALE_CONVERSATION_SESSION',
                    'This delivery belongs to a prior session.',
                )

            if (
                !options.sessionDelivery
                && meta.settingsRevision !== request.settingsRevision
            )
                return {
                    status: 'rejected',
                    clientMessageId: request.clientMessageId,
                    error: {
                        code: 'STALE_CONVERSATION_SETTINGS',
                        message: 'Conversation settings changed. Review them before sending again.',
                        recoverable: true,
                        currentRevision: meta.settingsRevision,
                    },
                }

            const guardedSubmission = options.userSubmission && !request.interruptId
            const workspace = guardedSubmission ? await readWorkspaceAgentConfiguration(this.repository, meta) : undefined
            const workspaceHold = workspace?.admissionFence
                ?? (workspace
                    && pendingConversationLead(meta)
                    ? `lead-${workspace.appliedRevision}`
                    : undefined)

            if (
                guardedSubmission
                && workspace
                && !workspaceHold
                && meta.workspaceAgentRevision !== workspace.appliedRevision
            ) {
                await this.prepareWorkspaceLead(request, userId)

                continue
            }

            if (
                guardedSubmission
                && !workspaceHold
                && meta.workspaceLeadUnavailableReason
            )
                return this.reject(
                    request,
                    'CONVERSATION_WORKSPACE_LEAD_UNAVAILABLE',
                    meta.workspaceLeadUnavailableReason,
                )

            if (
                guardedSubmission
                && !workspace?.admissionFence
                && (meta.inheritedLead || meta.pendingLeadChange)
            ) {
                const lead = await this.leadInheritance.describe(pk, meta)

                if (lead?.state === 'failed')
                    return this.reject(
                        request,
                        'CONVERSATION_INHERITED_LEAD_FAILED',
                        'The lead agent saved for this workspace could not start.',
                    )
            }

            // Answers and delegated turns continue the built-in agent's run,
            // so they always go to it whoever leads the session.
            const internalAddress = options.sessionReportPickup
                || options.sessionPeerMessage
                || options.sessionDeliveryFailure
            const continuesNativeRun = Boolean(
                request.interruptId || options.delegation || options.prepareDelegation || (options.sessionDelivery && !internalAddress),
            )

            if (
                continuesNativeRun
                && request.recipientParticipantId
                && request.recipientParticipantId !== CONVERSATION_DEFAULT_PARTICIPANT_ID
            )
                return this.reject(
                    request,
                    'CONVERSATION_RECIPIENT_UNAVAILABLE',
                    'This reply belongs to the built-in agent and cannot go to another participant.',
                )

            const recipient = workspaceHold ? {
                recipientParticipantId: CONVERSATION_DEFAULT_PARTICIPANT_ID,
                leadRevision: conversationSessionState(meta).leadRevision,
            } : await this.sessions.resolveRecipient(
                pk,
                meta,
                continuesNativeRun ? CONVERSATION_DEFAULT_PARTICIPANT_ID : request.recipientParticipantId,
                userId,
                access.account,
            )

            if (isConversationSessionRejection(recipient))
                return this.reject(
                    request,
                    recipient.code,
                    recipient.message,
                )

            // Only the built-in agent runs from the conversation queue. A
            // message for another participant waits as a delivery intent.
            const nativeRecipient = recipient.recipientParticipantId === CONVERSATION_DEFAULT_PARTICIPANT_ID
            const session = conversationSessionState(meta)
            const ownerPromotion = meta.nativeUserLead
            const userAdmission = !nativeRecipient
                && options.userSubmission
                && (
                request.recipientParticipantId === recipient.recipientParticipantId
                || (ownerPromotion?.participantId === recipient.recipientParticipantId
                    && ownerPromotion.sessionGeneration === session.sessionGeneration
                    && ownerPromotion.leadRevision === recipient.leadRevision)
            )
            const queued = await this.repository.query(
                pk,
                'QUEUED#',
                { limit: 33 },
            )

            if (
                nativeRecipient
                && queued.items.length >= 32
                && !request.interruptId
            )
                return this.reject(
                    request,
                    'CONVERSATION_QUEUE_FULL',
                    'The conversation already has 32 queued messages. Wait for a turn to finish or remove a queued message.',
                )

            const prepared = await options.prepareDelegation?.()
            const delegation = prepared?.delegation ?? options.delegation
            const agentPreferences = delegation ? undefined : await this.ports.getAgentPreferences?.(userId)
            const settings = {
                ...meta.settings,
                ...agentPreferences,
            }
            const midRunPolicy = workspaceHold
                || delegation
                || options.sessionTask
                || options.sessionReportPickup
                || options.sessionPeerMessage
                || options.sessionDeliveryFailure
                ? 'queue'
                : request.interruptId
                    ? 'steer'
                    : agentPreferences?.midRunPolicy ?? request.midRunPolicy ?? settings.midRunPolicy
            const sources = await this.ports.resolveReferences(access, request.references)
            const now = this.ports.now()
            const turnId = this.ports.createId()
            const commandSeq = meta.commandSeq + 1
            const eventSeq = meta.eventSeq + 1
            const activeRun = nativeRecipient
                && meta.run
                && !terminal.has(meta.run.state)
            const activeTurn = activeRun ? await this.repository.read<ConversationTurn>(pk, `TURN#${meta.run!.turnId}`) : undefined

            if (
                activeTurn
                && activeTurn.userId !== userId
                && midRunPolicy === 'steer'
            )
                return this.reject(
                    request,
                    'CONVERSATION_ACTIVE_AUTHOR_CONFLICT',
                    'Another collaborator owns the active turn. Wait for it to finish or change your running conversation preference in Settings.',
                )

            if (
                request.interruptId
                && (request.interruptId !== meta.run?.interruptId || meta.run?.state !== 'waiting-input')
            )
                return this.reject(
                    request,
                    'STALE_CONVERSATION_INTERRUPT',
                    'This question has already been answered or is no longer active.',
                )

            if (
                request.interruptId
                && (await this.repository.read(pk, `INTERRUPT_ANSWER#${request.interruptId}`))
            )
                return this.reject(
                    request,
                    'CONVERSATION_INTERRUPT_ALREADY_ANSWERED',
                    'An answer to this question has already been accepted.',
                )

            const humanAction = request.interruptId ? meta.run?.humanAction : undefined
            const humanActionAnswer = humanAction
                && humanAction.userId === userId
                && request.humanActionResult
                && !delegation
                ? await this.ports.verifyHumanAction?.(
                    humanAction,
                    request.humanActionResult,
                    access,
                )
                : undefined

            if (
                (humanAction && !humanActionAnswer)
                || (!humanAction && request.humanActionResult)
            )
                return this.reject(
                    request,
                    'CONVERSATION_HUMAN_ACTION_INCOMPLETE',
                    'Complete the requested action before continuing.',
                )

            const turn: ConversationStoredTurn = {
                turnId,
                ...(request.canvasId ? { canvasId: request.canvasId } : {}),
                ...(request.documentId ? { documentId: request.documentId } : {}),
                clientMessageId: request.clientMessageId,
                commandSeq,
                userId,
                fragment: request.fragment,
                references: sources,
                settings,
                settingsRevision: meta.settingsRevision,
                midRunPolicy,
                ...(agentPreferences ? { contextModeSource: 'account' as const } : {}),
                state: 'queued',
                createdAt: now,
                ...(workspaceHold && {
                    workspaceAdmissionHold: workspaceHold,
                    ...(request.recipientParticipantId && { workspaceRequestedParticipantId: request.recipientParticipantId }),
                }),
                ...(request.interruptId ? { interruptId: request.interruptId } : {}),
                ...(humanActionAnswer ? { humanActionAnswer } : {}),
                ...(delegation ? { delegation } : {}),
                ...(options.sessionTask
                    ? { sessionTask: {
                        taskId: options.sessionTask.taskId,
                        attemptId: options.sessionTask.attemptId,
                    } }
                    : {}),
                ...(options.sessionReportPickup ? { sessionReportPickup: options.sessionReportPickup } : {}),
                ...(options.sessionPeerMessage ? { sessionPeerMessage: {
                    messageId: options.sessionPeerMessage.messageId,
                    senderParticipantId: options.sessionPeerMessage.senderParticipantId,
                    ...(options.sessionPeerMessage.deliveryIntentSeq === undefined ? {} : { deliveryIntentSeq: options.sessionPeerMessage.deliveryIntentSeq }),
                } } : {}),
                ...(options.sessionDeliveryFailure ? { sessionDeliveryFailure: {
                    wakeIntentSeq: options.sessionDeliveryFailure.wakeIntentSeq,
                    ...(options.sessionDeliveryFailure.inheritedFromParticipantId ? { inheritedFromParticipantId: options.sessionDeliveryFailure.inheritedFromParticipantId } : {}),
                } } : {}),
                recipientParticipantId: recipient.recipientParticipantId,
                leadRevision: recipient.leadRevision,
                ...(userAdmission ? { nativeWorkerUserAdmission: {
                    participantId: recipient.recipientParticipantId,
                    sessionGeneration: session.sessionGeneration,
                } } : {}),
            }
            const next: ConversationMeta = {
                ...meta,
                activated: true,
                ...(meta.ownerUserId === userId
                    && access.account
                    ? { ownerAccount: access.account }
                    : {}),
                title: meta.activated ? meta.title : conversationMessageText(request.fragment).trim().slice(0, 80) || 'Conversation',
                commandSeq,
                eventSeq: eventSeq + Number(
                    Boolean(internalAddress),
                ),
                queueRevision: meta.queueRevision + 1,
                revision: meta.revision + 1,
                updatedAt: now,
            }
            delete next.expiresAt

            if (
                activeRun
                && turn.midRunPolicy === 'stop-first'
            ) {
                next.run = {
                    ...meta.run!,
                    state: 'stopping',
                    continuationEpoch: meta.run!.continuationEpoch + 1,
                    updatedAt: now,
                }
                next.queuePaused = false
            }

            const acknowledgement: AcceptedDispatch = {
                status: 'accepted',
                clientMessageId: request.clientMessageId,
                turnId,
                commandSeq,
                eventSeq,
                documentRevision: meta.documentRevision,
                projectionPending: true,
                recipientParticipantId: recipient.recipientParticipantId,
            }
            const delivery = nativeRecipient
                ? undefined
                : this.sessions.deliveryIntent(
                    meta,
                    {
                        commandId: request.clientMessageId,
                        participantId: recipient.recipientParticipantId,
                        turnId,
                        userId,
                        account: access.account,
                        now,
                    },
                )

            if (delivery)
                next.sessionIntentSeq = delivery.sessionIntentSeq

            const event: ConversationEvent = {
                ...this.eventBase(next, now),
                eventSeq,
                turnId,
                type: 'message.accepted',
                payload: acknowledgement,
            }
            let sessionEvent: ConversationEvent | undefined

            if (options.sessionReportPickup)
                sessionEvent = {
                    ...this.eventBase(next, now),
                    turnId,
                    runId: null,
                    type: 'session.report.pickup',
                    payload: {
                        ...options.sessionReportPickup,
                        participantId: recipient.recipientParticipantId,
                    },
                }
            else if (options.sessionPeerMessage)
                sessionEvent = {
                    ...this.eventBase(next, now),
                    turnId,
                    runId: null,
                    type: 'session.peer-message.changed',
                    payload: {
                        ...options.sessionPeerMessage,
                        state: 'delivered',
                        turnId,
                        updatedAt: now,
                    },
                }
            else if (options.sessionDeliveryFailure)
                sessionEvent = {
                    ...this.eventBase(next, now),
                    turnId,
                    runId: null,
                    type: 'session.delivery-failure.pickup',
                    payload: {
                        ...options.sessionDeliveryFailure,
                        participantId: recipient.recipientParticipantId,
                    },
                }

            const dispatch: ConversationDispatch = {
                jobId: turnId,
                organizationId: access.organizationId,
                workspaceId: request.workspaceId,
                conversationAssetId: request.conversationAssetId,
                userId,
                turnId,
                dueAt: now,
                ...(!nativeRecipient ? { purpose: 'projection' as const } : {}),
                ...(access.account ? { account: access.account } : {}),
            }
            const heldProjection: ConversationDispatch | undefined = workspaceHold ? {
                ...dispatch,
                jobId: `project-held-${turnId}`,
                purpose: 'projection',
            } : undefined
            const operations = [
                ...access.fences,
                ...(guardedSubmission ? [workspaceAgentAdmissionFence(
                    this.repository,
                    meta,
                    workspace,
                )] : []),
                ...(prepared?.operations(acknowledgement) ?? []),
                ...(options.sessionDelivery?.operations(acknowledgement) ?? []),
                ...(request.interruptId ? [this.repository.put(
                    pk,
                    `INTERRUPT_ANSWER#${request.interruptId}`,
                    {
                        turnId,
                        clientMessageId: request.clientMessageId,
                        userId,
                    },
                )] : []),
                ...await this.ports.retainReferences?.(
                    access,
                    meta.conversationAssetId,
                    turn,
                ) ?? [],
                this.repository.put(
                    pk,
                    'META',
                    next,
                    meta.revision,
                ),
                this.repository.put(
                    pk,
                    clientKey,
                    {
                        userId,
                        payloadHash,
                        acknowledgement,
                    },
                ),
                this.repository.put(
                    pk,
                    `COMMAND#${conversationSequenceKey(commandSeq)}`,
                    turn,
                ),
                this.repository.put(
                    pk,
                    `TURN#${turnId}`,
                    turn,
                ),
                ...(nativeRecipient
                    ? [this.repository.put(
                        pk,
                        `QUEUED#${conversationSequenceKey(commandSeq)}`,
                        {
                            turnId,
                            commandSeq,
                            ...(workspaceHold && { workspaceAdmissionHold: workspaceHold }),
                        },
                    )]
                    : []),
                this.repository.put(
                    pk,
                    `MESSAGE#${conversationSequenceKey(commandSeq)}-0-user`,
                    {
                        messageId: `${conversationSequenceKey(commandSeq)}-0-user`,
                        turnId,
                        role: 'user',
                        text: conversationMessageText(request.fragment),
                        clientMessageId: request.clientMessageId,
                        ...(delegation ? { authorLabel: delegatedAuthorLabel(delegation.parentWorkspaceName) } : {}),
                        ...(options.sessionTask ? { authorLabel: options.sessionTask.authorLabel } : {}),
                        ...(options.sessionReportPickup ? { authorLabel: 'Session reports' } : {}),
                        ...(options.sessionPeerMessage ? { authorLabel: `Peer message from ${options.sessionPeerMessage.senderParticipantId}` } : {}),
                        ...(options.sessionDeliveryFailure ? { authorLabel: 'Session delivery failure' } : {}),
                        complete: true,
                        createdAt: now,
                    },
                ),
                this.repository.put(
                    pk,
                    `EVENT#${conversationSequenceKey(eventSeq)}`,
                    event,
                ),
                ...(sessionEvent ? [this.repository.put(
                    pk,
                    `EVENT#${conversationSequenceKey(sessionEvent.eventSeq)}`,
                    sessionEvent,
                )] : []),
                ...delivery?.operations ?? [],
                ...(heldProjection ? [
                    this.repository.put(
                        pk,
                        `DISPATCH#${heldProjection.jobId}`,
                        heldProjection,
                    ),
                    this.repository.put(
                        conversationDuePartition(meta.conversationAssetId),
                        conversationDueKey(heldProjection),
                        heldProjection,
                    ),
                ] : []),
                this.repository.put(
                    pk,
                    `DISPATCH#${dispatch.jobId}`,
                    dispatch,
                ),
                this.repository.put(
                    conversationDuePartition(meta.conversationAssetId),
                    conversationDueKey(dispatch),
                    dispatch,
                ),
                ...(!meta.nativeSessionWorker ? [this.repository.replace(
                    conversationWorkspacePartition(access.organizationId, request.workspaceId),
                    `CONVERSATION#${meta.conversationAssetId}`,
                    { conversationAssetId: meta.conversationAssetId },
                )] : []),
            ]

            try {
                const admission = prepared ? mergeConversationTransactionOperations(operations) : operations

                if (
                    meta.activated
                    || meta.nativeSessionWorker
                )
                    await this.repository.commit(admission)
                else
                    await this.ports.activate(next, admission)
            } catch (error) {
                if (!isTransactionConditionalCheckFailure(error))
                    throw error

                // The worker's operations retain the parent revision. Rebuild
                // the delivery from a fresh parent read before trying again.
                if (
                    options.nativeSessionWorker
                    && options.sessionDelivery
                )
                    break

                continue
            }

            logAgentTurnTiming(
                'accepted',
                { turnId },
                performance.now() - startedAt,
            )
            this.ports.dispatchScheduled(dispatch.dueAt)

            if (!meta.nativeSessionWorker) {
                await this.ports.publish(event)

                if (sessionEvent)
                    await this.ports.publish(sessionEvent)
            }

            return acknowledgement
        }

        return this.reject(
            request,
            'CONVERSATION_BUSY',
            'Another message changed this conversation. Retry this message.',
        )
    }

    async settings(
        request: ConversationSettingsRequest,
        userId: string,
    ): Promise<ConversationSnapshot> {
        const {
            meta,
            access,
            pk,
        } = await this.load(
            request,
            userId,
            true,
        )

        if (request.expectedRevision !== meta.settingsRevision)
            throw new Error('STALE_CONVERSATION_SETTINGS')

        const settings = {
            ...meta.settings,
            ...request.patch,
        }

        if (
            settings.contextMode === meta.settings.contextMode
            && settings.midRunPolicy === meta.settings.midRunPolicy
            && conversationModelPreferencesEqual(settings.models, meta.settings.models)
        )
            return await this.snapshot(meta, userId)

        const now = this.ports.now()
        const next = {
            ...meta,
            settings,
            settingsRevision: meta.settingsRevision + 1,
            revision: meta.revision + 1,
            eventSeq: meta.eventSeq + 1,
            updatedAt: now,
        }
        const event: ConversationEvent = {
            ...this.eventBase(next, now),
            type: 'settings.changed',
            payload: {
                settings: next.settings,
                revision: next.settingsRevision,
            },
        }
        const descriptions: string[] = []

        if (next.settings.contextMode !== meta.settings.contextMode)
            descriptions.push(`Context: ${next.settings.contextMode[0].toUpperCase()}${next.settings.contextMode.slice(1)}`)

        if (next.settings.midRunPolicy !== meta.settings.midRunPolicy)
            descriptions.push(`During a run: ${{
                steer: 'Steer',
                'stop-first': 'Stop first',
                queue: 'Queue',
            }[next.settings.midRunPolicy]}`)

        if (!conversationModelPreferencesEqual(next.settings.models, meta.settings.models))
            descriptions.push('Model preferences updated')

        const messageId = `${conversationSequenceKey(meta.commandSeq)}-2-settings-${conversationSequenceKey(next.settingsRevision)}`
        const configuration: ConversationMessage = {
            messageId,
            turnId: `settings-${next.settingsRevision}`,
            role: 'configuration',
            text: `${descriptions.join('. ')  }.`,
            complete: true,
            createdAt: now,
        }
        const previousProjection = await this.repository.read<ConversationDispatch>(pk, 'DISPATCH#configuration')
        const dispatch: ConversationDispatch = {
            jobId: 'configuration',
            purpose: 'projection',
            projectionRevision: next.settingsRevision,
            organizationId: access.organizationId,
            workspaceId: request.workspaceId,
            conversationAssetId: meta.conversationAssetId,
            userId,
            turnId: configuration.turnId,
            dueAt: previousProjection?.dueAt ?? now,
            ...(access.account ? { account: access.account } : {}),
        }
        await this.repository.commit([
            ...access.fences,
            this.repository.put(
                pk,
                'META',
                next,
                meta.revision,
            ),
            this.repository.put(
                pk,
                `EVENT#${conversationSequenceKey(event.eventSeq)}`,
                event,
            ),
            ...(descriptions.length ? [this.repository.put(
                pk,
                `MESSAGE#${messageId}`,
                configuration,
            )] : []),
            ...(descriptions.length
                && meta.activated
                ? [
                    this.repository.replace(
                        pk,
                        `DISPATCH#${dispatch.jobId}`,
                        dispatch,
                    ),
                    this.repository.replace(
                        conversationDuePartition(meta.conversationAssetId),
                        conversationDueKey(dispatch),
                        dispatch,
                    ),
                ]
                : []),
        ])

        if (
            descriptions.length
            && meta.activated
        )
            this.ports.dispatchScheduled(dispatch.dueAt)

        await this.ports.publish(event)

        return await this.snapshot(next, userId)
    }

    async stop(
        request: ConversationStopRequest,
        userId: string,
        options: {
            pauseQueue?: boolean
            sessionGeneration?: number
            workspaceFence?: TransactOperation
        } = {},
    ): Promise<ConversationSnapshot> {
        return await this.commandMutation(
            request,
            userId,
            meta => {
                if (
                    meta.run?.runId !== request.runId
                    || (options.sessionGeneration !== undefined && conversationSessionState(meta).sessionGeneration !== options.sessionGeneration)
                )
                    throw new Error('STALE_CONVERSATION_RUN')

                return {
                    ...meta,
                    queuePaused: options.pauseQueue === false ? meta.queuePaused : true,
                    queueRevision: meta.queueRevision + 1,
                    run: {
                        ...meta.run,
                        state: terminal.has(meta.run.state) ? meta.run.state : 'stopping',
                        continuationEpoch: meta.run.continuationEpoch + 1,
                        updatedAt: this.ports.now(),
                    },
                }
            },
            options.workspaceFence ? [options.workspaceFence] : [],
            0,
            options.sessionGeneration === undefined ? undefined : `SESSION_CONTROL#${request.clientCommandId}`,
        )
    }

    // Stops every unfinished turn in a workspace that is being deleted. The
    // workspace is already marked as deleting, so the access check a user's
    // stop goes through refuses it, and agent writes are already fenced out.
    // This stop pauses each queue and moves each running turn to stopping,
    // the same state change a user's stop makes. Running it again is safe.
    async stopWorkspace(
        organizationId: string,
        workspaceId: string,
    ): Promise<number> {
        let stopped = 0
        let after: string | undefined

        do {
            const page = await this.repository.query<{ conversationAssetId: string }>(
                conversationWorkspacePartition(organizationId, workspaceId),
                'CONVERSATION#',
                {
                    limit: 100,
                    ...(after ? { after } : {}),
                },
            )

            for (const entry of page.items) {
                if (await this.stopConversationBySystem(organizationId, entry.conversationAssetId))
                    stopped += 1
            }

            after = page.cursor
        } while (after)

        return stopped
    }

    // Pauses a conversation's queue and moves its running turn to stopping
    // without a user's access check. The API uses it when the workspace is
    // being deleted and when the run that delegated to it stops.
    async stopConversationBySystem(
        organizationId: string,
        conversationAssetId: string,
        attempt = 0,
    ): Promise<boolean> {
        const pk = conversationPartition(organizationId, conversationAssetId)
        const meta = await this.repository.read<ConversationMeta>(pk, 'META')

        if (
            !meta
            || (meta.queuePaused && (!meta.run || terminal.has(meta.run.state) || meta.run.state === 'stopping'))
        )
            return false

        const now = this.ports.now()
        const next: ConversationMeta = {
            ...meta,
            queuePaused: true,
            queueRevision: meta.queueRevision + 1,
            ...(meta.run
                ? {
                    run: {
                        ...meta.run,
                        state: terminal.has(meta.run.state) ? meta.run.state : 'stopping',
                        continuationEpoch: meta.run.continuationEpoch + 1,
                        updatedAt: now,
                    },
                }
                : {}),
            revision: meta.revision + 1,
            eventSeq: meta.eventSeq + 1,
            updatedAt: now,
        }
        const event: ConversationEvent = {
            ...this.eventBase(next, now),
            type: 'queue.state',
            payload: {
                revision: next.queueRevision,
                paused: true,
                turnIds: [],
            },
        }

        try {
            await this.repository.commit([
                this.repository.put(
                    pk,
                    'META',
                    next,
                    meta.revision,
                ),
                this.repository.put(
                    pk,
                    `EVENT#${conversationSequenceKey(next.eventSeq)}`,
                    event,
                ),
            ])
        } catch (error) {
            if (
                isTransactionConditionalCheckFailure(error)
                && attempt < 4
            )
                return await this.stopConversationBySystem(
                    organizationId,
                    conversationAssetId,
                    attempt + 1,
                )

            throw error
        }

        return true
    }

    async queue(
        request: ConversationQueueRequest,
        userId: string,
        workspaceFence?: TransactOperation,
    ): Promise<ConversationSnapshot> {
        const changes: TransactOperation[] = []

        return await this.commandMutation(
            request,
            userId,
            async (
                meta,
                pk,
                access,
            ) => {
                changes.length = 0

                if (workspaceFence)
                    changes.push(workspaceFence)

                if (request.expectedRevision !== meta.queueRevision)
                    throw new Error('STALE_CONVERSATION_QUEUE')

                if (request.action === 'cancel-message') {
                    for (const turnId of request.turnIds) {
                        const turn = await this.repository.read<ConversationTurn>(pk, `TURN#${turnId}`)

                        if (
                            !turn
                            || turn.state !== 'queued'
                            || meta.run?.turnId === turnId
                        )
                            throw new Error('CONVERSATION_TURN_NOT_QUEUED')

                        if (turn.interruptId)
                            throw new Error('CONVERSATION_INTERRUPT_ANSWER_ALREADY_ACCEPTED')

                        changes.push(
                            this.repository.replace(
                                pk,
                                `TURN#${turnId}`,
                                {
                                    ...turn,
                                    state: 'stopped',
                                },
                            ),
                        )
                        changes.push(
                            this.repository.remove(pk, `QUEUED#${conversationSequenceKey(turn.commandSeq)}`),
                        )
                    }
                }

                if (request.action === 'resume') {
                    let after: string | undefined

                    do {
                        const page = await this.repository.query<ConversationDispatch>(
                            pk,
                            'DISPATCH#',
                            { after },
                        )

                        for (const dispatch of page.items) {
                            if (dispatch.userId !== userId)
                                continue

                            changes.push(
                                this.repository.replace(
                                    pk,
                                    `DISPATCH#${dispatch.jobId}`,
                                    {
                                        ...dispatch,
                                        account: access.account,
                                    },
                                ),
                            )
                        }

                        after = page.cursor
                    } while (after)

                    if (changes.length > 80)
                        throw new Error('CONVERSATION_QUEUE_TOO_LARGE')

                    if (meta.run?.state === 'needs-reauthentication') {
                        const turn = await this.repository.read<ConversationTurn>(pk, `TURN#${meta.run.turnId}`)

                        if (turn?.userId !== userId)
                            throw new Error('CONVERSATION_REAUTHENTICATION_OWNER_REQUIRED')
                    }
                }

                return {
                    ...meta,
                    queueRevision: meta.queueRevision + 1,
                    queuePaused: request.action === 'resume' ? false : meta.queuePaused,
                    ...(request.action === 'resume'
                        && meta.run?.state === 'needs-reauthentication'
                        ? { run: {
                            ...meta.run,
                            state: 'running' as const,
                        } }
                        : {}),
                }
            },
            changes,
        )
    }

    async replay(
        request: ConversationReplayRequest,
        userId: string,
    ): Promise<ConversationReplay> {
        const {
            meta,
            pk,
        } = await this.load(
            request,
            userId,
            false,
        )

        if (request.afterEventSeq > meta.eventSeq)
            return {
                events: [],
                eventSeq: meta.eventSeq,
                hasMore: false,
                snapshotRequired: true,
            }

        const result = await this.repository.query<ConversationEvent>(
            pk,
            'EVENT#',
            {
                after: `EVENT#${conversationSequenceKey(request.afterEventSeq)}`,
                limit: request.limit ?? 100,
            },
        )
        const events: ConversationEvent[] = []
        let bytes = 1024
        let expected = request.afterEventSeq + 1
        let gap = false

        for (const row of result.items) {
            if (row.eventSeq > meta.eventSeq)
                break

            if (row.eventSeq !== expected) {
                gap = true

                break
            }

            const event = { ...conversationEventForViewer(row, userId) } as ConversationEvent & {
                pk?: string
                sk?: string
            }
            delete event.pk
            delete event.sk
            const size = Buffer.byteLength(
                JSON.stringify(event),
            ) + 1

            if (bytes + size > CONVERSATION_RESPONSE_MAX_BYTES) {
                if (!events.length)
                    gap = true

                break
            }

            bytes += size
            events.push(event)
            expected++
        }

        gap ||= !events.length && request.afterEventSeq < meta.eventSeq

        return {
            events: gap ? [] : events,
            eventSeq: meta.eventSeq,
            hasMore: !gap && (events.at(-1)?.eventSeq ?? request.afterEventSeq) < meta.eventSeq,
            snapshotRequired: gap,
        }
    }

    private async commandMutation(
        request: ConversationStopRequest | ConversationQueueRequest,
        userId: string,
        change: (
            meta: ConversationMeta,
            pk: string,
            access: ConversationAccess,
        ) => ConversationMeta | Promise<ConversationMeta>,
        extra: TransactOperation[] = [],
        attempt = 0,
        receiptKey = `CONTROL#${request.clientCommandId}`,
    ): Promise<ConversationSnapshot> {
        const {
            meta,
            access,
            pk,
        } = await this.load(
            request,
            userId,
            true,
        )
        const hash = conversationPayloadHash(request)
        const receipt = await this.repository.read<{ hash: string }>(pk, receiptKey)

        if (receipt) {
            if (receipt.hash !== hash)
                throw new Error('CONVERSATION_IDEMPOTENCY_CONFLICT')

            return await this.snapshot(meta, userId)
        }

        const next = await change(
            meta,
            pk,
            access,
        )
        next.revision = meta.revision + 1
        next.eventSeq = meta.eventSeq + 1
        next.updatedAt = this.ports.now()
        const event: ConversationEvent = {
            ...this.eventBase(next, next.updatedAt),
            type: 'queue.state',
            payload: {
                revision: next.queueRevision,
                paused: next.queuePaused,
                turnIds: [],
            },
        }

        try {
            await this.repository.commit([
                ...access.fences,
                this.repository.put(
                    pk,
                    'META',
                    next,
                    meta.revision,
                ),
                this.repository.put(
                    pk,
                    receiptKey,
                    { hash },
                ),
                this.repository.put(
                    pk,
                    `EVENT#${conversationSequenceKey(next.eventSeq)}`,
                    event,
                ),
                ...extra,
            ])
        } catch (error) {
            if (
                isTransactionConditionalCheckFailure(error)
                && attempt < 4
            )
                return await this.commandMutation(
                    request,
                    userId,
                    change,
                    extra,
                    attempt + 1,
                    receiptKey,
                )

            throw error
        }

        await this.ports.publish(event)

        return await this.snapshot(next, userId)
    }

    private async prepareWorkspaceLead(
        address: ConversationCommandBase,
        userId: string,
    ): Promise<void> {
        const { meta } = await this.load(
            address,
            userId,
            true,
        )
        const record = await readWorkspaceAgentConfiguration(this.repository, meta)

        if (
            !record
            || record.admissionFence
            || meta.delegatedBy
            || meta.nativeSessionWorker
        )
            return

        const apply = async () => {
            const owner = meta.ownerUserId
            const current = await this.load(
                address,
                owner,
                true,
            )

            if (
                current.meta.workspaceAgentRevision !== record.appliedRevision
                || current.meta.workspaceLeadUnavailableReason
            )
                await this.bindWorkspaceLead(current, record)

            await this.advanceInheritedLead(address, owner)
        }

        if (userId === meta.ownerUserId)
            await apply()
        else if (
            meta.ownerAccount
            || process.env.ACCOUNT_ADMISSION_ENABLED !== 'true'
        )
            await AccountRequestContext.resumeWork(
                meta.ownerAccount,
                async () => {
                    if (RunnerAccountIdentity.current(meta.ownerUserId))
                        await apply()
                },
                meta.ownerUserId,
            )
    }

    private async bindWorkspaceLead(
        loaded: {
            meta: ConversationMeta
            pk: string
            access: ConversationAccess
        },
        record: WorkspaceAgentConfigurationRecord,
    ): Promise<void> {
        const {
            meta,
            pk,
            access,
        } = loaded
        const session = conversationSessionState(meta)
        const { lead } = record.applied.settings
        const next: ConversationMeta = {
            ...meta,
            workspaceAgentRevision: record.appliedRevision,
            workspaceLeadUnavailableReason: undefined,
            revision: meta.revision + 1,
            updatedAt: this.ports.now(),
        }

        if (lead.harnessId === 'lixpi') {
            next.inheritedLead = undefined
            next.pendingLeadChange = undefined
            next.nativeUserLead = undefined
            next.leadParticipantId = CONVERSATION_DEFAULT_PARTICIPANT_ID
            next.leadRevision = session.leadRevision + Number(session.leadParticipantId !== CONVERSATION_DEFAULT_PARTICIPANT_ID)
        } else {
            const choice = await this.ports.workspaceLeadTemplate?.(
                {
                    organizationId: meta.organizationId,
                    workspaceId: meta.workspaceId,
                    conversationAssetId: meta.conversationAssetId,
                    sessionGeneration: session.sessionGeneration,
                },
                meta.ownerUserId,
                record,
            )

            if (!choice)
                next.workspaceLeadUnavailableReason = 'The workspace lead has no eligible profile for this chat owner.'
            else {
                const active = await this.repository.read<BoundRunnerParticipant>(
                    pk,
                    `PARTICIPANT_BINDING#${session.sessionGeneration}#${session.leadParticipantId}`,
                )
                const alreadyBound = active?.runnerId === choice.runnerId
                    && active?.profileId === choice.profileId
                    && active?.harness === choice.harness
                    && active.userId === meta.ownerUserId
                    && active.leaseExpiresAt > this.ports.now()
                    && runnerSignInAllows(
                        active,
                        meta.ownerUserId,
                        access.account,
                    )

                if (!alreadyBound) {
                    next.inheritedLead = undefined
                    next.pendingLeadChange = planConnectedLeadChange(
                        meta,
                        `workspace-${record.appliedRevision}`,
                        choice,
                        await this.reusableWorkspaceLead(
                            pk,
                            meta,
                            choice,
                            access,
                        ),
                    )
                }
            }
        }

        try {
            await this.repository.commit([
                ...access.fences,
                workspaceAgentAdmissionFence(
                    this.repository,
                    meta,
                    record,
                ),
                this.repository.put(
                    pk,
                    'META',
                    next,
                    meta.revision,
                ),
            ])
        } catch (error) {
            if (!isTransactionConditionalCheckFailure(error))
                throw error
        }
    }

    private async reusableWorkspaceLead(
        pk: string,
        meta: ConversationMeta,
        choice: WorkspaceAgentLeadTemplate,
        access: ConversationAccess,
    ): Promise<string | undefined> {
        const generation = conversationSessionState(meta).sessionGeneration
        const prefix = `PARTICIPANT_BINDING#${generation}#lead-`
        let after: string | undefined
        let matching: string | undefined

        do {
            const page = await this.repository.query<BoundRunnerParticipant>(
                pk,
                prefix,
                { after },
            )

            for (const binding of page.items) {
                if (
                    binding.harness !== choice.harness
                    || binding.runnerId !== choice.runnerId
                    || binding.profileId !== choice.profileId
                    || binding.userId !== meta.ownerUserId
                    || binding.leaseExpiresAt <= this.ports.now()
                    || !runnerSignInAllows(
                        binding,
                        meta.ownerUserId,
                        access.account,
                    )
                )
                    continue

                const participant = await this.repository.read<ConversationParticipant>(
                    pk,
                    conversationSessionKeys.participant(binding.participantId),
                )

                if (
                    participant?.state !== 'available'
                    || participant.sessionGeneration !== generation
                )
                    continue

                if (matching)
                    return undefined

                matching = participant.participantId
            }

            after = page.cursor
        } while (after)

        return matching
    }

    async releaseWorkspaceTurn(job: ConversationDispatch): Promise<'ready' | 'defer' | 'delivered'> {
        const address = {
            protocolVersion: 1 as const,
            workspaceId: job.workspaceId,
            conversationAssetId: job.conversationAssetId,
        }
        const initial = await this.load(
            address,
            job.userId,
            true,
        )
        const turn = await this.repository.read<ConversationStoredTurn>(initial.pk, `TURN#${job.turnId}`)

        if (
            !turn?.workspaceAdmissionHold
            || turn.state !== 'queued'
        )
            return 'ready'

        let workspace = await readWorkspaceAgentConfiguration(this.repository, initial.meta)

        if (workspace?.admissionFence)
            return 'defer'

        await this.prepareWorkspaceLead(address, job.userId)
        const {
            meta,
            pk,
            access,
        } = await this.load(
            address,
            job.userId,
            true,
        )
        workspace = await readWorkspaceAgentConfiguration(this.repository, meta)

        if (
            workspace?.admissionFence
            || (workspace && meta.workspaceAgentRevision !== workspace.appliedRevision)
            || pendingConversationLead(meta)
            || meta.workspaceLeadUnavailableReason
        )
            return 'defer'

        const current = await this.repository.read<ConversationStoredTurn>(pk, `TURN#${job.turnId}`)

        if (
            !current?.workspaceAdmissionHold
            || current.state !== 'queued'
        )
            return 'ready'

        const recipient = await this.sessions.resolveRecipient(
            pk,
            meta,
            current.workspaceRequestedParticipantId,
            job.userId,
            access.account,
        )

        if (isConversationSessionRejection(recipient))
            return 'defer'

        const updated = {
            ...current,
            recipientParticipantId: recipient.recipientParticipantId,
            leadRevision: recipient.leadRevision,
            workspaceAdmissionHold: undefined,
            workspaceRequestedParticipantId: undefined,
        }
        const nativeRecipient = recipient.recipientParticipantId === CONVERSATION_DEFAULT_PARTICIPANT_ID
        const now = this.ports.now()
        const delivery = nativeRecipient ? undefined : this.sessions.deliveryIntent(
            meta,
            {
                commandId: current.clientMessageId,
                participantId: recipient.recipientParticipantId,
                turnId: current.turnId,
                userId: job.userId,
                account: access.account,
                now,
            },
        )
        const queueKey = `QUEUED#${conversationSequenceKey(current.commandSeq)}`

        try {
            await this.repository.commit([
                ...access.fences,
                workspaceAgentAdmissionFence(
                    this.repository,
                    meta,
                    workspace,
                ),
                this.repository.put(
                    pk,
                    'META',
                    {
                        ...meta,
                        revision: meta.revision + 1,
                        ...(delivery && { sessionIntentSeq: delivery.sessionIntentSeq }),
                        updatedAt: now,
                    },
                    meta.revision,
                ),
                this.repository.replace(
                    pk,
                    `TURN#${current.turnId}`,
                    updated,
                ),
                this.repository.replace(
                    pk,
                    `COMMAND#${conversationSequenceKey(current.commandSeq)}`,
                    updated,
                ),
                nativeRecipient ? this.repository.replace(
                    pk,
                    queueKey,
                    {
                        turnId: current.turnId,
                        commandSeq: current.commandSeq,
                    },
                ) : this.repository.remove(pk, queueKey),
                ...(delivery?.operations ?? []),
            ])
        } catch (error) {
            if (isTransactionConditionalCheckFailure(error))
                return 'defer'

            throw error
        }

        if (delivery)
            this.ports.dispatchScheduled(now)

        return nativeRecipient ? 'ready' : 'delivered'
    }

    // Takes the inherited lead's next launch or promotion step for its owner.
    // A failure leaves the durable state unchanged, so the next status read or
    // message retries the same step.
    private async advanceInheritedLead(
        address: Pick<ConversationCommandBase, 'workspaceId' | 'conversationAssetId'>,
        userId: string,
    ): Promise<void> {
        let loaded: {
            meta: ConversationMeta
            pk: string
        }

        try {
            loaded = await this.load(
                {
                    protocolVersion: 1,
                    workspaceId: address.workspaceId,
                    conversationAssetId: address.conversationAssetId,
                },
                userId,
                true,
                'session-control',
            )
        } catch {
            // The caller's own request reports access and lookup failures.
            return
        }

        const {
            meta,
            pk,
        } = loaded

        try {
            await this.leadInheritance.advance(
                address,
                pk,
                meta,
                userId,
            )
        } catch (error) {
            err('Inherited conversation lead could not advance', error)
        }
    }

    private async load(
        request: ConversationCommandBase,
        userId: string,
        write: boolean,
        visibility: 'normal' | 'session-control' | 'session-status' | 'native-worker' = 'normal',
    ): Promise<{
        meta: ConversationMeta
        access: ConversationAccess
        pk: string
    }> {
        const access = await this.ports.authorize(
            request.workspaceId,
            userId,
            write,
        )
        const pk = conversationPartition(access.organizationId, request.conversationAssetId)
        const meta = await this.repository.read<ConversationMeta>(pk, 'META')

        if (
            !meta
            || meta.workspaceId !== request.workspaceId
            || Boolean(meta.nativeSessionWorker) !== (visibility === 'native-worker')
            || (!meta.activated && meta.ownerUserId !== userId)
        )
            throw new Error('CONVERSATION_NOT_FOUND')

        if (
            visibility === 'normal'
            && meta.sessionClearRequestedAt !== undefined
        )
            throw new Error('CONVERSATION_NOT_FOUND')

        if (
            visibility === 'normal'
            && write
            && meta.sessionClosedAt !== undefined
        )
            throw new Error('CONVERSATION_SESSION_CLOSED')

        if (
            meta.expiresAt
            && meta.expiresAt <= Math.floor(this.ports.now() / 1000)
        )
            throw new Error('CONVERSATION_RESERVATION_EXPIRED')

        return {
            meta,
            access,
            pk,
        }
    }

    private async snapshot(
        meta: ConversationMeta,
        userId: string,
        includeMessages = true,
        attempt = 0,
        reservedBytes = 0,
    ): Promise<ConversationSnapshot> {
        const pk = conversationPartition(meta.organizationId, meta.conversationAssetId)
        const queued = await this.repository.query<{
            turnId: string
            commandSeq: number
        }>(
            pk,
            'QUEUED#',
            { limit: 100 },
        )
        const turns = await Promise.all(
            queued.items.filter(entry => entry.commandSeq <= meta.commandSeq).map(
                entry => this.repository.read<ConversationTurn>(pk, `TURN#${entry.turnId}`),
            ),
        )
        const snapshot: ConversationSnapshot = {
            protocolVersion: 1,
            workspaceId: meta.workspaceId,
            conversationAssetId: meta.conversationAssetId,
            title: await this.ports.title?.(meta) ?? meta.title,
            settings: meta.settings,
            settingsRevision: meta.settingsRevision,
            queueRevision: meta.queueRevision,
            queuePaused: meta.queuePaused,
            queuedTurns: turns.filter((turn): turn is ConversationTurn => turn?.state === 'queued').sort(
                (left, right) => left.commandSeq - right.commandSeq,
            ).map(
                ({
                    turnId,
                    clientMessageId,
                    commandSeq,
                    state,
                    createdAt,
                    interruptId,
                }) => ({
                    turnId,
                    clientMessageId,
                    commandSeq,
                    state,
                    createdAt,
                    ...(interruptId ? { interruptId } : {}),
                }),
            ),
            ...(meta.run ? { run: conversationRunForViewer(meta.run, userId) } : {}),
            messages: [],
            documentRevision: meta.documentRevision,
            eventSeq: meta.eventSeq,
            ...(meta.delegatedBy ? { delegatedBy: meta.delegatedBy } : {}),
            createdAt: meta.createdAt,
            updatedAt: meta.updatedAt,
        }

        if (includeMessages) {
            const page = await this.messagePage(
                meta,
                undefined,
                50,
                CONVERSATION_RESPONSE_MAX_BYTES - Buffer.byteLength(
                    JSON.stringify(snapshot),
                ) - 2048 - reservedBytes,
            )
            snapshot.messages = page.messages
            snapshot.operations = page.operations

            if (page.cursor)
                snapshot.messageCursor = page.cursor
        }

        const latest = await this.repository.read<ConversationMeta>(pk, 'META')

        if (!latest)
            throw new Error('CONVERSATION_NOT_FOUND')

        if (latest.revision !== meta.revision) {
            if (attempt >= 4)
                throw new Error('CONVERSATION_SNAPSHOT_BUSY')

            return await this.snapshot(
                latest,
                userId,
                includeMessages,
                attempt + 1,
                reservedBytes,
            )
        }

        return snapshot
    }

    private async childTracePage(
        meta: ConversationMeta,
        userId: string,
        cursor?: string,
    ): Promise<{
        childTraces: ConversationChildTrace[]
        childTraceCursor?: string
    }> {
        let after: string | undefined

        if (cursor) {
            try {
                const [workspaceId, conversationAssetId, key] = JSON.parse(
                    Buffer.from(cursor, 'base64url').toString('utf8'),
                )

                if (
                    workspaceId !== meta.workspaceId
                    || conversationAssetId !== meta.conversationAssetId
                    || typeof key !== 'string'
                    || !/^OPERATION#[A-Za-z0-9_:-]{1,384}$/u.test(key)
                )
                    throw new Error('INVALID_CONVERSATION_CURSOR')

                after = key
            } catch {
                throw new Error('INVALID_CONVERSATION_CURSOR')
            }
        }

        const page = await this.repository.query<AgentOperation>(
            conversationPartition(meta.organizationId, meta.conversationAssetId),
            'OPERATION#',
            {
                after,
                limit: 32,
            },
        )
        const childTraces: ConversationChildTrace[] = []
        const checked = new Map<string, boolean>()

        for (const {
            operationId,
            childWorkspaceId,
            childConversationAssetId,
        } of page.items) {
            if (
                !childWorkspaceId
                || !childConversationAssetId
            )
                continue

            const key = JSON.stringify([childWorkspaceId, childConversationAssetId])
            let visible = checked.get(key)

            if (visible === undefined) {
                try {
                    const child = await this.load(
                        {
                            protocolVersion: 1,
                            workspaceId: childWorkspaceId,
                            conversationAssetId: childConversationAssetId,
                        },
                        userId,
                        false,
                    )
                    visible = child.meta.organizationId === meta.organizationId
                } catch {
                    visible = false
                }

                checked.set(key, visible)
            }

            if (visible)
                childTraces.push({
                    operationId,
                    childWorkspaceId,
                    childConversationAssetId,
                })
        }

        return {
            childTraces,
            ...(page.cursor ? { childTraceCursor: Buffer.from(
                JSON.stringify([meta.workspaceId, meta.conversationAssetId, page.cursor]),
            ).toString('base64url') } : {}),
        }
    }

    private async messagePage(
        meta: ConversationMeta,
        cursor?: string,
        limit = 50,
        maxBytes = CONVERSATION_RESPONSE_MAX_BYTES - 2048,
    ): Promise<ConversationMessagesPage> {
        let before: string | undefined

        if (cursor) {
            try {
                const decoded = JSON.parse(
                    Buffer.from(cursor, 'base64url').toString('utf8'),
                )

                if (
                    decoded.version !== 1
                    || decoded.workspaceId !== meta.workspaceId
                    || decoded.conversationAssetId !== meta.conversationAssetId
                    || typeof decoded.before !== 'string'
                    || !/^MESSAGE#[A-Za-z0-9_-]{1,256}$/u.test(decoded.before)
                )
                    throw new Error('INVALID_CONVERSATION_CURSOR')

                before = decoded.before
            } catch {
                throw new Error('INVALID_CONVERSATION_CURSOR')
            }
        }

        const page = await this.repository.query<ConversationMessage & { sk: string }>(
            conversationPartition(meta.organizationId, meta.conversationAssetId),
            'MESSAGE#',
            {
                descending: true,
                limit,
                ...(before ? { after: before } : {}),
            },
        )
        const messages: ConversationMessage[] = []
        const operations: ConversationOperationSummary[] = []
        let bytes = 0
        let lastKey: string | undefined
        let more = Boolean(page.cursor)

        for (const row of page.items) {
            const message: ConversationMessage = {
                messageId: row.messageId,
                turnId: row.turnId,
                role: row.role,
                ...(row.failure ? { failure: row.failure } : {}),
                text: row.text,
                complete: row.complete,
                createdAt: row.createdAt,
                orderKey: row.sk.slice('MESSAGE#'.length),
                ...(row.clientMessageId ? { clientMessageId: row.clientMessageId } : {}),
                ...(row.authorLabel ? { authorLabel: row.authorLabel } : {}),
                ...(row.responseMetadata ? { responseMetadata: row.responseMetadata } : {}),
                ...(row.participantId ? { participantId: row.participantId } : {}),
            }
            const messageOperations = message.role === 'assistant' ? await this.messageOperations(meta, message.messageId) : []
            const size = Buffer.byteLength(
                JSON.stringify(message),
            ) + Buffer.byteLength(
                JSON.stringify(messageOperations),
            ) + 2

            if (bytes + size > maxBytes) {
                if (!messages.length)
                    throw new Error('CONVERSATION_RECORD_TOO_LARGE')

                more = true

                break
            }

            messages.push(message)
            operations.push(...messageOperations)
            lastKey = row.sk
            bytes += size
        }

        return {
            messages: messages.reverse(),
            operations,
            ...(more
                && lastKey
                ? { cursor: Buffer.from(
                    JSON.stringify({
                        version: 1,
                        workspaceId: meta.workspaceId,
                        conversationAssetId: meta.conversationAssetId,
                        before: lastKey,
                    }),
                ).toString('base64url') }
                : {}),
        }
    }

    private async messageOperations(
        meta: ConversationMeta,
        messageId: string,
    ): Promise<ConversationOperationSummary[]> {
        const result: ConversationOperationSummary[] = []
        let after: string | undefined

        do {
            const page = await this.repository.query<ConversationOperationSummary>(
                conversationPartition(meta.organizationId, meta.conversationAssetId),
                `PUBLIC_OPERATION#${messageId}#`,
                {
                    after,
                    limit: 100,
                },
            )

            for (const row of page.items) {
                const {
                    operationId,
                    turnId,
                    responseMessageId,
                    operationKey,
                    executionId,
                    stepId,
                    stepLabel,
                    state,
                    outputAssetIds,
                    error,
                    createdAt,
                    updatedAt,
                } = row
                result.push({
                    operationId,
                    turnId,
                    responseMessageId,
                    operationKey,
                    ...(executionId ? { executionId } : {}),
                    ...(stepId ? { stepId } : {}),
                    ...(stepLabel ? { stepLabel } : {}),
                    state,
                    outputAssetIds,
                    ...(error ? { error } : {}),
                    createdAt,
                    updatedAt,
                })
            }

            after = page.cursor

            if (
                result.length > 256
                || Buffer.byteLength(
                    JSON.stringify(result),
                ) > CONVERSATION_RESPONSE_MAX_BYTES / 2
            )
                throw new Error('CONVERSATION_OPERATION_HISTORY_TOO_LARGE')
        } while (after)

        return result
    }

    private eventBase(
        meta: ConversationMeta,
        now: number,
    ) {
        return {
            protocolVersion: 1 as const,
            workspaceId: meta.workspaceId,
            conversationAssetId: meta.conversationAssetId,
            turnId: meta.run?.turnId ?? null,
            runId: meta.run?.runId ?? null,
            epoch: meta.epoch,
            eventSeq: meta.eventSeq,
            createdAt: now,
        }
    }

    private reject(
        request: ConversationSubmitRequest,
        code: string,
        message: string,
    ): ConversationAcknowledgement {
        return {
            status: 'rejected',
            clientMessageId: request.clientMessageId,
            error: {
                code,
                message,
                recoverable: true,
            },
        }
    }
}

export const conversationServiceClock = {
    now: Date.now,
    createId: randomUUID,
}
