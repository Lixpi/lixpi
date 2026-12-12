import { err as debugError } from '@lixpi/debug-tools'
import {
    MEDIA_POLICY,
    type AssetMediaKind,
} from '@lixpi/constants'

import AssetModel from '../models/asset.ts'
import BlobModel from '../models/blob.ts'
import { detectFileType } from './file-type-detection.ts'
import AssetRenditionService from './asset-rendition-service.ts'
import { enqueueRenditionRetry } from './asset-maintenance-queue.ts'
import { AccountRequestContext } from './account-request-context.ts'

export class AssetFileRejectedError extends Error {
    constructor(public readonly reason: string) {
        super(reason)
        this.name = 'AssetFileRejectedError'
    }
}

export type AssetIngestResult = {
    assetId: string
    status: 'processing'
    kind: AssetMediaKind
    originalUrl: string
}

export const inspectAssetFile = async (
    buffer: Buffer,
    originalName: string,
) => {
    const detection = await detectFileType(buffer, originalName)

    if (detection.rejected)
        throw new AssetFileRejectedError(detection.reason)

    if (!MEDIA_POLICY[detection.mimeType])
        throw new AssetFileRejectedError('Unsupported file type')

    return detection
}

export const ingestAssetFile = async ({
    organizationId,
    workspaceId,
    ownerUserId,
    buffer,
    originalName,
    expectedKind,
    assetId,
    withAssetWrite,
    persistAsset = input => AssetModel.create(input),
}: {
    organizationId: string
    workspaceId: string
    ownerUserId: string
    buffer: Buffer
    originalName: string
    expectedKind?: AssetMediaKind
    assetId?: string
    withAssetWrite?: <T>(write: () => Promise<T>) => Promise<T>
    persistAsset?: (input: Parameters<typeof AssetModel.create>[0]) => ReturnType<typeof AssetModel.create>
}): Promise<AssetIngestResult> => {
    const detection = await inspectAssetFile(buffer, originalName)

    if (
        expectedKind
        && detection.kind !== expectedKind
    )
        throw new AssetFileRejectedError(`Expected a ${expectedKind} file`)

    const blob = await BlobModel.store({
        organizationId,
        bytes: buffer,
        mimeType: detection.mimeType,
        description: originalName,
    })
    const now = Date.now()
    const createAsset = () =>
        persistAsset({
            ...(assetId ? { assetId } : {}),
            organizationId,
            title: originalName,
            scope: 'workspace',
            scopeOwnerId: workspaceId,
            originWorkspaceId: workspaceId,
            ownerUserId,
            documents: {},
            media: {
                kind: detection.kind,
                originalName,
                sourceMimeType: detection.mimeType,
                modelSafe: detection.modelSafe,
                renditions: {
                    original: {
                        name: 'original',
                        status: 'ready',
                        blobHash: blob.blobHash,
                        mimeType: blob.mimeType,
                        byteSize: blob.byteSize,
                        updatedAt: now,
                    },
                },
            },
            states: {
                lifecycle: 'creating',
                media: 'processing',
                conversation: 'none',
                provenance: 'none',
            },
        })
    const asset = withAssetWrite ? await withAssetWrite(createAsset) : await createAsset()
    AccountRequestContext.startDetached(
        async () => {
            try {
                await AssetRenditionService.process({ assetId: asset.assetId })
            } catch (error) {
                debugError(
                    'Asset rendition processing failed:',
                    {
                        assetId: asset.assetId,
                        error,
                    },
                )
                await enqueueRenditionRetry({
                    organizationId,
                    assetId: asset.assetId,
                    retryAttempt: 1,
                })
            }
        },
        error => debugError('Asset rendition request cancelled:', error),
    )

    return {
        assetId: asset.assetId,
        status: 'processing',
        kind: detection.kind,
        originalUrl: `/api/assets/${asset.assetId}/renditions/original`,
    }
}
