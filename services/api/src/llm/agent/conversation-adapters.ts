import {
    hasModelProfile,
    listModelProfiles,
} from '../../services/account-model-profiles.ts'
import { verifyCanvasHumanAction } from '../../capability-system/canvas-handoff-adapter.ts'
import { conversationEventForViewer } from './conversation-protocol.ts'

import {
    getDynamoDbTableStageName,
    getNatsUserSubjectToken,
    resolveAccountAgentOrchestration,
    NATS_SUBJECTS,
    type ConversationEvent,
    type ConversationReference,
    type ConversationSourceSnapshot,
} from '@lixpi/constants'
import { warn } from '@lixpi/debug-tools'
import NATS_Service from '@lixpi/nats-service'
import { PROSEMIRROR_SCHEMA_VERSION } from '@lixpi/prosemirror'
import { canEditWorkspace } from '../../services/workspace-navigation/access.ts'
import Workspace from '../../models/workspace.ts'
import User from '../../models/user.ts'
import AssetModel, {
    publishAssetEvent,
    getAssetRecord,
} from '../../models/asset.ts'
import BlobModel, { buildBlobReferenceBatchOperations } from '../../models/blob.ts'
import { AccountRequestContext } from '../../services/account-request-context.ts'
import { RunnerAccountIdentity } from '../../services/runner-account-identity.ts'
import {
    workspaceAccessResolver,
    workspaceTreeRepository,
} from '../../services/workspace-tree.ts'
import { ConversationDispatcher } from './conversation-dispatcher.ts'
import { ConversationFileLocks } from './conversation-file-locks.ts'
import {
    resolveWorkspaceAgentLeadTemplate,
    resolveWorkspaceAgentModelProfile,
} from './workspace-agent-configuration-adapters.ts'
import { ConversationMigration } from './conversation-migration.ts'
import {
    NATIVE_WORKER_ASSET_PREFIX,
    conversationPartition,
    conversationSessionState,
    type ConversationMeta,
    type ConversationRepository,
} from './conversation-repository.ts'
import {
    type BoundRunnerParticipant,
} from '../../services/agent-runner-bindings.ts'
import {
    ConversationService,
    conversationServiceClock,
    type ConversationAccess,
    type ConversationServicePorts,
} from './conversation-service.ts'

const tableName = (key: string): string => getDynamoDbTableStageName(
    key,
    process.env.ORG_NAME!,
    process.env.STAGE!,
)

export const conversationEventSubject = (
    userId: string,
    workspaceId: string,
    conversationAssetId: string,
): string => `${NATS_SUBJECTS.CONVERSATION_SUBJECTS.STATUS}.${getNatsUserSubjectToken(userId)}.${workspaceId}.${conversationAssetId}`

export class ConversationAdapters {
    readonly fileLocks: ConversationFileLocks

    constructor(private readonly repository: ConversationRepository) {
        this.fileLocks = new ConversationFileLocks(
            repository,
            undefined,
            this.publish,
        )
    }

    service(): ConversationService {
        const ports: ConversationServicePorts = {
            ...conversationServiceClock,
            migrate: async access => (await new ConversationMigration(this.repository).migrateWorkspace(access)).complete,
            title: async meta => {
                if (
                    !meta.activated
                    || meta.nativeSessionWorker
                )
                    return undefined

                const asset = await getAssetRecord(meta.conversationAssetId)

                return asset?.organizationId === meta.organizationId
                    && asset.originWorkspaceId === meta.workspaceId
                    ? asset.title
                    : undefined
            },
            authorize: this.authorize,
            clarificationRecipient: this.clarificationRecipient,
            fileLocks: (pk, generation) => this.fileLocks.list(pk, generation),
            verifyHumanAction: verifyCanvasHumanAction,
            modelProfileExists: hasModelProfile,
            listModelProfiles: async (
                userId,
                cursor,
                limit,
            ) => {
                const page = await listModelProfiles(
                    userId,
                    {
                        cursor,
                        limit,
                    },
                )

                return {
                    profiles: page.profiles.map(
                        ({ profile }) => ({
                            id: profile.id,
                            name: profile.name,
                        }),
                    ),
                    catalogRevision: page.catalogRevision,
                    cursor: page.cursor,
                }
            },
            modelProfile: this.modelProfile,
            workspaceLeadTemplate: resolveWorkspaceAgentLeadTemplate,
            getAgentPreferences: async userId => {
                const user = await User.get(userId)

                if (!user)
                    throw new Error('CURRENT_USER_UNAVAILABLE')

                return user.preferences?.agent
            },
            resolveReferences: this.resolveReferences,
            retainReferences: async (
                access,
                conversationAssetId,
                turn,
            ) => {
                const additions = []
                const fences = new Map()

                for (const [index, source] of turn.references.entries()) {
                    if (!source.blobHash)
                        throw new Error('CONVERSATION_SOURCE_UNAVAILABLE')

                    const blob = await BlobModel.get({
                        organizationId: access.organizationId,
                        blobHash: source.blobHash,
                    })

                    if (!blob)
                        throw new Error('CONVERSATION_SOURCE_UNAVAILABLE')

                    additions.push({
                        blob,
                        reference: {
                            blobKey: blob.blobKey,
                            blobHash: blob.blobHash,
                            organizationId: access.organizationId,
                            referenceKey: `asset#${conversationAssetId}#turn#${turn.turnId}#source#${index}`,
                            ownerType: 'asset' as const,
                            ownerId: conversationAssetId,
                            createdAt: Date.now(),
                        },
                    })
                    fences.set(
                        source.assetId,
                        {
                            type: 'check' as const,
                            tableName: tableName('ASSETS'),
                            key: { assetId: source.assetId },
                            conditionExpression: '#revision = :revision AND #organization = :organization',
                            expressionAttributeNames: {
                                '#revision': 'revision',
                                '#organization': 'organizationId',
                            },
                            expressionAttributeValues: {
                                ':revision': source.revision,
                                ':organization': access.organizationId,
                            },
                        },
                    )
                }

                return [...fences.values(), ...buildBlobReferenceBatchOperations({ additions }).operations]
            },
            activate: async (meta, operations) => {
                const bytes = Buffer.from(
                    JSON.stringify({
                        type: 'doc',
                        content: [{
                            type: 'aiChatThread',
                            attrs: { threadId: meta.conversationAssetId },
                            content: [],
                        }],
                    }),
                )
                const blob = await BlobModel.store({
                    organizationId: meta.organizationId,
                    bytes,
                    mimeType: 'application/json',
                    description: 'Conversation document',
                })
                const prepared = await AssetModel.prepareCreate({
                    assetId: meta.conversationAssetId,
                    organizationId: meta.organizationId,
                    title: meta.title,
                    scope: 'workspace',
                    scopeOwnerId: meta.workspaceId,
                    originWorkspaceId: meta.workspaceId,
                    ownerUserId: meta.ownerUserId,
                    conversationRuntime: 'deep-agents',
                    documents: {
                        conversation: {
                            role: 'conversation',
                            blobHash: blob.blobHash,
                            version: 0,
                            schemaVersion: PROSEMIRROR_SCHEMA_VERSION,
                            byteSize: bytes.byteLength,
                            updatedAt: meta.updatedAt,
                        },
                    },
                    workspaceReference: {
                        workspaceId: meta.workspaceId,
                        nodeIds: [],
                        surfaceIds: [`conversation:${meta.conversationAssetId}`],
                    },
                })
                // Acceptance already fences this workspace's organization,
                // the grant it was authorized by, its ancestors and its
                // deletion state in the same transaction.
                await this.repository.commit([
                    ...prepared.operations.filter(operation => operation.tableName !== tableName('WORKSPACES')),
                    ...operations,
                ])

                if (!meta.nativeSessionWorker)
                    publishAssetEvent(NATS_SUBJECTS.ASSET_SUBJECTS.EVENTS.CREATED, prepared.asset)
            },
            publish: this.publish,
            dispatchScheduled: dueAt => ConversationDispatcher.scheduled(dueAt),
        }

        return new ConversationService(this.repository, ports)
    }

    readonly modelProfile = async (meta: ConversationMeta) => await resolveWorkspaceAgentModelProfile(this.repository, meta)

    private readonly clarificationRecipient = async (
        meta: ConversationMeta,
        participantId: string,
    ) => {
        const {
            organizationId,
            workspaceId,
            conversationAssetId,
        } = meta
        const { sessionGeneration } = conversationSessionState(meta)
        const pk = conversationPartition(organizationId, conversationAssetId)
        const [owner, binding] = await Promise.all([
            User.get(meta.ownerUserId),
            this.repository.read<BoundRunnerParticipant>(pk, `PARTICIPANT_BINDING#${sessionGeneration}#${participantId}`),
        ])

        return resolveAccountAgentOrchestration(
            owner?.preferences?.orchestration,
            {
                organizationId,
                workspaceId,
                conversationAssetId,
                sessionGeneration,
                participantId,
                ...(binding ? {
                    runnerId: binding.runnerId,
                    profileId: binding.profileId,
                } : {}),
            },
        ).clarificationRecipient
    }

    readonly authorize = async (
        workspaceId: string,
        userId: string,
        write: boolean,
    ): Promise<ConversationAccess> => {
        const workspace = await Workspace.getWorkspace({
            workspaceId,
            userId,
        })

        if (
            'error' in workspace
            || workspace.deletingAt
        )
            throw new Error('CONVERSATION_WORKSPACE_ACCESS_DENIED')

        if (
            write
            && !canEditWorkspace(workspace.accessLevel)
        )
            throw new Error('CONVERSATION_WORKSPACE_ACCESS_DENIED')

        AccountRequestContext.assertActive()
        const account = AccountRequestContext.workContext()
        const runnerIdentity = RunnerAccountIdentity.current(userId)

        return {
            userId,
            organizationId: workspace.organizationId,
            workspaceId,
            ...(account ? { account } : {}),
            ...(runnerIdentity ? { runnerIdentity } : {}),
            // A revoked or changed grant, a move or a deletion of this
            // workspace or an ancestor fences out later agent writes.
            fences: workspaceTreeRepository().accessFenceOperations({
                userId,
                workspaceId,
                organizationId: workspace.organizationId,
                grant: workspace.accessGrant,
            }),
        }
    }

    readonly resolveReferences = async (
        access: ConversationAccess,
        references: ConversationReference[],
    ): Promise<ConversationSourceSnapshot[]> => {
        const sources: ConversationSourceSnapshot[] = []

        for (const reference of references) {
            const asset = await AssetModel.get({
                assetId: reference.assetId,
                requester: {
                    userId: access.userId,
                    workspaceIds: [access.workspaceId],
                    editableWorkspaceIds: [],
                    organizationIds: [access.organizationId],
                },
            })

            if (
                'error' in asset
                || asset.organizationId !== access.organizationId
                || asset.states.lifecycle === 'deleting'
            )
                throw new Error('CONVERSATION_SOURCE_UNAVAILABLE')

            if (
                reference.revision !== undefined
                && reference.revision !== asset.revision
            )
                throw new Error('CONVERSATION_SOURCE_CONFLICT')

            const pointer = reference.role === 'media'
                ? Object.values(asset.media?.renditions ?? {}).find(rendition => rendition?.name === (reference.renditionId ?? 'original'))
                : asset.documents[reference.role === 'artifact' ? 'capabilityArtifact' : reference.role]

            if (
                !pointer?.blobHash
                || ('status' in pointer && pointer.status !== 'ready')
            )
                throw new Error('CONVERSATION_SOURCE_UNAVAILABLE')

            sources.push({
                ...reference,
                revision: asset.revision,
                blobHash: pointer.blobHash,
                ...('version' in pointer ? { documentVersion: pointer.version } : {}),
                acquiredBy: 'explicit',
                relationshipPath: [reference.assetId],
            })
        }

        return sources
    }

    readonly publish = async (event: ConversationEvent): Promise<void> => {
        if (event.conversationAssetId.startsWith(NATIVE_WORKER_ASSET_PREFIX))
            return

        try {
            const workspace = await workspaceTreeRepository().getWorkspaceMeta(event.workspaceId)

            if (
                !workspace
                || workspace.deletingAt
            )
                return

            // Everyone with a grant on this workspace or an ancestor can open
            // its conversations, so each of them receives the event.
            for (const userId of await workspaceAccessResolver().listUsersWithAccess(workspace))
                NATS_Service.getInstance()?.publish(
                    conversationEventSubject(
                        userId,
                        event.workspaceId,
                        event.conversationAssetId,
                    ),
                    conversationEventForViewer(event, userId),
                )
        } catch (error) {
            // The durable event remains available for replay after a disconnect.
            warn('Conversation event delivery deferred to replay', error)
        }
    }
}
