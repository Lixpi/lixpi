import NATS_Service from '@lixpi/nats-service'
import {
    getAssetStepSubject,
    getOrganizationAssetStepStreamName,
} from '@lixpi/prosemirror'
import AssetModel, { getAssetRecord } from '../../models/asset.ts'
import AssetDocumentService from '../../services/asset-document-service.ts'
import { closeAssetDocumentEventRelays } from '../../services/asset-document-event-relay.ts'
import {
    ConversationRepository,
    conversationPartition,
    conversationSessionState,
    type ConversationMeta,
} from './conversation-repository.ts'

export const blankConversationProjection = async (meta: ConversationMeta): Promise<number | undefined> => {
    const repository = new ConversationRepository()
    const partition = conversationPartition(meta.organizationId, meta.conversationAssetId)
    const marker = `PROJECTION_CLEAR#${conversationSessionState(meta).sessionGeneration}`
    const asset = await getAssetRecord(meta.conversationAssetId)

    if (!asset)
        return undefined

    if (
        asset.organizationId !== meta.organizationId
        || asset.originWorkspaceId !== meta.workspaceId
    )
        throw new Error('CONVERSATION_TENANT_MISMATCH')

    const coordinate = {
        organizationId: meta.organizationId,
        assetId: meta.conversationAssetId,
        role: 'conversation' as const,
    }
    closeAssetDocumentEventRelays(coordinate)
    const prior = await repository.read<{ version: number }>(partition, marker)
    const version = prior?.version ?? (asset.documents.conversation?.version ?? 0) + 1

    if (!prior)
        await AssetDocumentService.replaceSystemSnapshot({
            asset,
            role: 'conversation',
            title: 'Conversation',
            version,
            doc: {
                type: 'doc',
                content: [{
                    type: 'aiChatThread',
                    attrs: { threadId: asset.assetId },
                    content: [],
                }],
            },
            commitWith: async operations => {
                await repository.commit([
                    ...operations,
                    repository.put(
                        partition,
                        marker,
                        { version },
                    ),
                ])
            },
        })

    const nats = NATS_Service.getInstance()

    if (!nats)
        throw new Error('NATS service unavailable')

    const stream = getOrganizationAssetStepStreamName(meta.organizationId)

    if (await nats.getJetStreamStreamInfoOrNull(stream))
        await nats.purgeJetStreamSubject(
            stream,
            getAssetStepSubject(coordinate),
        )

    for (const surfacePrefix of [`document#${asset.assetId}#conversation#`, `conversation#${asset.assetId}#media#`])
        await AssetModel.removeSurfaceReferencesByPrefixSystem({
            organizationId: meta.organizationId,
            surfacePrefix,
        })

    return version
}
