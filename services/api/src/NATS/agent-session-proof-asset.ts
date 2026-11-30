import { expect } from 'vitest'
import {
    getDynamoDbTableStageName,
    NATS_SUBJECTS,
} from '@lixpi/constants'
import type NatsService from '@lixpi/nats-service'
import { PROSEMIRROR_SCHEMA_VERSION } from '@lixpi/prosemirror'
import AssetModel, {
    buildAssetWorkspaceReferenceKey,
    getAssetRecord,
} from '../models/asset.ts'
import BlobModel from '../models/blob.ts'
import { AssetProseMirrorStepTransport } from '../prosemirror/asset-prosemirror-step-transport.ts'
import AssetDocumentService from '../services/asset-document-service.ts'
import {
    ASSET_MAINTENANCE_CONSUMER_NAME,
    ASSET_MAINTENANCE_STREAM_NAME,
} from '../services/asset-maintenance-queue.ts'
import { getContentAddressedBlob } from '../services/blob-storage.ts'
import {
    type ConversationServicePorts,
} from '../llm/agent/conversation-service.ts'
import {
    type ConversationRepository,
} from '../llm/agent/conversation-repository.ts'

export const proofTable = (name: string): string => getDynamoDbTableStageName(
    name,
    'proof',
    'local',
)

const oldText = 'Synthetic prior projection'

const projectionDocument = (
    assetId: string,
    content: object[],
) => ({
    type: 'doc',
    content: [{
        type: 'aiChatThread',
        attrs: { threadId: assetId },
        content,
    }],
})

export const activateProofAsset = (repository: ConversationRepository): ConversationServicePorts['activate'] =>
async (meta, operations) => {
    const bytes = Buffer.from(
        JSON.stringify(
            projectionDocument(
                meta.conversationAssetId,
                [{
                    type: 'aiUserMessage',
                    content: [{
                        type: 'paragraph',
                        content: [{
                            type: 'text',
                            text: oldText,
                        }],
                    }],
                }],
            ),
        ),
    )
    const blob = await BlobModel.store({
        organizationId: meta.organizationId,
        bytes,
        mimeType: 'application/json',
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
                version: 1,
                schemaVersion: PROSEMIRROR_SCHEMA_VERSION,
                byteSize: bytes.byteLength,
                updatedAt: meta.updatedAt,
            },
        },
        workspaceReference: {
            workspaceId: meta.workspaceId,
            nodeIds: ['proof-canvas-node'],
        },
    })
    await repository.commit([...prepared.operations, ...operations])
}

export const observeProofAsset = async (
    nats: NatsService,
    organizationId: string,
    assetId: string,
    workspaceId: string,
) => {
    const asset = await getAssetRecord(assetId)

    if (!asset?.documents.conversation)
        throw new Error('Proof conversation Asset was not created')

    const pointer = asset.documents.conversation
    const coordinate = {
        organizationId,
        assetId,
        role: 'conversation' as const,
    }
    const steps = new AssetProseMirrorStepTransport(nats)
    await steps.publishAiStep({
        ...coordinate,
        clientId: 'proof',
        msgId: `proof-step-${assetId}`,
        version: 2,
        subjectSeq: 1,
        expectedLastStreamSequence: 0,
        step: {
            stepType: 'replace',
            from: 1,
            to: 1,
        },
    })
    expect((await steps.getCurrentSubjectState(coordinate)).subjectSeq).toBe(1)
    expect((await AssetDocumentService.loadSnapshot(asset, 'conversation'))?.doc).toEqual(
        projectionDocument(
            assetId,
            [{
                type: 'aiUserMessage',
                content: [{
                    type: 'paragraph',
                    content: [{
                        type: 'text',
                        text: oldText,
                    }],
                }],
            }],
        ),
    )
    const refs = await dynamoDBService.getItem({
        tableName: proofTable('ASSET_REFERENCES'),
        key: {
            assetId,
            referenceKey: buildAssetWorkspaceReferenceKey(workspaceId),
        },
        consistentRead: true,
    })
    expect(refs).toMatchObject({ nodeIds: ['proof-canvas-node'] })

    return {
        assertHidden: async () => expect(await AssetDocumentService.loadSnapshot(asset, 'conversation')).toBeNull(),
        assertCleared: async () => {
            const current = await getAssetRecord(assetId)

            if (!current?.documents.conversation)
                throw new Error('Cleared conversation Asset or snapshot is missing')

            const snapshot = await AssetDocumentService.loadSnapshot(current, 'conversation')
            expect(snapshot?.doc).toEqual(
                projectionDocument(assetId, []),
            )
            expect(snapshot?.blobHash).not.toBe(pointer.blobHash)
            expect(await steps.getCurrentSubjectState(coordinate)).toEqual({
                subjectSeq: 0,
                streamSequence: 0,
                documentVersion: 0,
            })
            expect(
                await dynamoDBService.getItem({
                    tableName: proofTable('ASSET_REFERENCES'),
                    key: {
                        assetId,
                        referenceKey: buildAssetWorkspaceReferenceKey(workspaceId),
                    },
                    consistentRead: true,
                }),
            ).toEqual(refs)

            const deleted: string[] = []
            await nats.processJetStreamMessages<{
                organizationId: string
                blobHash: string
            }>(
                ASSET_MAINTENANCE_STREAM_NAME,
                ASSET_MAINTENANCE_CONSUMER_NAME,
                async message => {
                    expect(message.subject).toBe(NATS_SUBJECTS.ASSET_MAINTENANCE_SUBJECTS.DELETE_BLOB)
                    expect(message.data).toEqual({
                        organizationId,
                        blobHash: pointer.blobHash,
                    })
                    expect(await BlobModel.deleteZeroReferenceBlob(message.data)).toBe(true)
                    deleted.push(message.data.blobHash)
                },
                {
                    maxMessages: 1,
                    expiresMs: 1000,
                },
            )
            expect(deleted).toEqual([pointer.blobHash])
            await expect(
                getContentAddressedBlob({
                    organizationId,
                    blobHash: pointer.blobHash,
                }),
            )
                .rejects.toThrow('BLOB_NOT_FOUND')
        },
    }
}
