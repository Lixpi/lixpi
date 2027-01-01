import { err as debugError } from '@lixpi/debug-tools'
import * as process from 'node:process'
import { v4 as uuid } from 'uuid'

import NATS_Service from '@lixpi/nats-service'
import {
    ACCESS_LEVEL,
    ASSET_EDIT_LEASE_DURATION_MS,
    DEFAULT_ASSET_SUBJECT_IDENTITY,
    DEPICTION_MEDIA,
    getDynamoDbTableStageName,
    NATS_SUBJECTS,
    SUBJECT_IDENTITY_CLASSIFICATIONS,
    isAssetDocumentRole,
    type Asset,
    type AssetAccessList,
    type AssetDocumentRole,
    type AssetMeta,
    type AssetPrimaryCategory,
    type AssetReference,
    type AssetRequesterContext,
    type AssetSearchRecord,
    type AssetScope,
    type BlobRecord,
    type BlobReference,
} from '@lixpi/constants'
import {
    isTransactionConditionalCheckFailure,
    type TransactOperation,
} from '@lixpi/dynamodb-service'
import { PROSEMIRROR_SCHEMA_VERSION } from '@lixpi/prosemirror'

import BlobModel, { buildBlobReferenceBatchOperations } from './blob.ts'
import { ensureOrganizationAssetStorage } from '../services/blob-storage.ts'
import { workspaceArtifactKey } from '../services/workspace-navigation/table-keys.ts'
import {
    canvasReferenceNodeId,
    currentCanvasId,
    scopedCanvasItem,
    workspaceCanvasParentFence,
} from '../services/workspace-canvas-scope.ts'
import { enqueueAssetDeletion } from '../services/asset-maintenance-queue.ts'

const {
    ORG_NAME,
    STAGE,
} = process.env

const assetsTableName = (): string => getDynamoDbTableStageName(
    'ASSETS',
    ORG_NAME,
    STAGE,
)
const assetsMetaTableName = (): string => getDynamoDbTableStageName(
    'ASSETS_META',
    ORG_NAME,
    STAGE,
)
const assetsSearchTableName = (): string => getDynamoDbTableStageName(
    'ASSETS_SEARCH',
    ORG_NAME,
    STAGE,
)
const assetsAccessListTableName = (): string => getDynamoDbTableStageName(
    'ASSETS_ACCESS_LIST',
    ORG_NAME,
    STAGE,
)
const assetReferencesTableName = (): string => getDynamoDbTableStageName(
    'ASSET_REFERENCES',
    ORG_NAME,
    STAGE,
)
// Title changes atomically delete one old search row and write Meta + Search
// rows per scope. Keeping the structural scope cap at 32 leaves room for the
// authoritative Asset update inside DynamoDB's 100-operation transaction cap.
const MAX_ASSET_PROJECTION_SCOPES = 32

export const publishAssetEvent = (
    subject: string,
    asset: Asset,
): void => {
    try {
        NATS_Service.getInstance()?.publish(
            subject,
            {
                organizationId: asset.organizationId,
                assetId: asset.assetId,
                revision: asset.revision,
            },
        )
    } catch (error) {
        debugError(
            'Asset event publication failed:',
            {
                subject,
                assetId: asset.assetId,
                error,
            },
        )
    }
}

export const buildAssetScopeAndOwnerKey = (
    scope: AssetScope,
    scopeOwnerId: string,
): string => `${scope}#${scopeOwnerId}`

export const buildAssetPrincipalScopeKey = (principalId: string): string => `principal#${principalId}`

export const buildAssetCatalogReferenceKey = (
    scope: AssetScope,
    scopeOwnerId: string,
): string => `catalog#${scope}#${scopeOwnerId}`

export const buildAssetWorkspaceReferenceKey = (workspaceId: string): string => `workspace#${workspaceId}`

const derivePrimaryCategory = (asset: Asset): AssetPrimaryCategory => {
    if (asset.media)
        return asset.media.kind

    if (asset.artifact)
        return 'capabilityArtifact'

    if (asset.documents.conversation)
        return 'conversation'

    return 'document'
}

export const normalizeAssetTitle = (title: string): string => title.normalize('NFKC').trim().replace(/\s+/g, ' ').toLocaleLowerCase('en-US')

export const buildAssetSearchKey = (
    primaryCategory: Exclude<AssetPrimaryCategory, 'conversation'>,
    normalizedTitle: string,
    assetId: string,
    artifactTypeId?: string,
): string =>
    primaryCategory === 'capabilityArtifact'
        ? `capabilityArtifact#${artifactTypeId ?? ''}#${normalizedTitle}#${assetId}`
        : `${primaryCategory}#${normalizedTitle}#${assetId}`

const isValidDescriptor = (descriptor: unknown): descriptor is NonNullable<Asset['descriptor']> => {
    if (
        !descriptor
        || typeof descriptor !== 'object'
    )
        return false

    const candidate = descriptor as NonNullable<Asset['descriptor']>

    return (
        ['analyzing', 'ready', 'failed'].includes(candidate.status)
            && typeof candidate.summary === 'string'
            && Array.isArray(candidate.entityTags)
            && candidate.entityTags.every(tag => typeof tag === 'string')
            && Array.isArray(candidate.styleTags)
            && candidate.styleTags.every(tag => typeof tag === 'string')
            && candidate.source === 'analysis'
            && typeof candidate.version === 'string'
            && Boolean(candidate.version)
            && Number.isSafeInteger(candidate.updatedAt)
    )
}

export const buildAssetMeta = (
    asset: Asset,
    scopeAndOwner?: string,
): AssetMeta => {
    const thumbnail = asset.media?.renditions.thumbnail
    const representativeFrame = asset.media?.kind === 'video'
        ? asset.media.renditions.representativeFrame
        : undefined
    const pickerThumbnail = thumbnail?.status === 'ready'
        && thumbnail.blobHash
        ? thumbnail
        : representativeFrame
    const preview = asset.media?.renditions.preview
    const original = asset.media?.renditions.original
    const canonical = asset.media?.renditions.canonical
    const preferredMedia = canonical?.status === 'ready' ? canonical : original

    return {
        scopeAndOwner: scopeAndOwner ?? buildAssetScopeAndOwnerKey(asset.scope, asset.scopeOwnerId),
        scope: asset.scope,
        scopeOwnerId: asset.scopeOwnerId,
        assetId: asset.assetId,
        organizationId: asset.organizationId,
        title: asset.title,
        primaryCategory: derivePrimaryCategory(asset),
        ownerUserId: asset.ownerUserId,
        originWorkspaceId: asset.originWorkspaceId,
        lifecycleStatus: asset.states.lifecycle,
        mediaStatus: asset.states.media,
        ...(pickerThumbnail?.status === 'ready'
            && pickerThumbnail.blobHash
            ? { thumbnailBlobHash: pickerThumbnail.blobHash }
            : {}),
        ...(preview?.status === 'ready'
            && preview.blobHash
            ? { previewBlobHash: preview.blobHash }
            : {}),
        ...(preferredMedia?.status === 'ready'
            && preferredMedia.mimeType
            ? { mimeType: preferredMedia.mimeType }
            : {}),
        ...(preferredMedia?.status === 'ready'
            && typeof preferredMedia.byteSize === 'number'
            ? { byteSize: preferredMedia.byteSize }
            : {}),
        ...(typeof asset.media?.width === 'number' ? { width: asset.media.width } : {}),
        ...(typeof asset.media?.height === 'number' ? { height: asset.media.height } : {}),
        ...(typeof asset.media?.durationSeconds === 'number' ? { durationSeconds: asset.media.durationSeconds } : {}),
        ...(typeof asset.media?.aspectRatio === 'number' ? { aspectRatio: asset.media.aspectRatio } : {}),
        ...(asset.descriptor?.summary ? { descriptorSummary: asset.descriptor.summary } : {}),
        depictionMedium: asset.depictionMedium,
        subjectIdentityClassification: asset.subjectIdentity.classification,
        ...(asset.descriptor?.entityTags ? { entityTags: asset.descriptor.entityTags } : {}),
        ...(asset.descriptor?.styleTags ? { styleTags: asset.descriptor.styleTags } : {}),
        ...(asset.artifact
            ? {
                artifactTypeId: asset.artifact.artifactTypeId,
                artifactSchemaVersion: asset.artifact.schemaVersion,
            }
            : {}),
        createdAt: asset.createdAt,
        updatedAt: asset.updatedAt,
    }
}

export const buildAssetSearchRecord = (
    asset: Asset,
    scopeAndOwner?: string,
): AssetSearchRecord | null => {
    const meta = buildAssetMeta(asset, scopeAndOwner)

    if (meta.primaryCategory === 'conversation')
        return null

    const normalizedTitle = normalizeAssetTitle(meta.title)

    return {
        ...meta,
        primaryCategory: meta.primaryCategory,
        searchKey: buildAssetSearchKey(
            meta.primaryCategory,
            normalizedTitle,
            meta.assetId,
            meta.artifactTypeId,
        ),
        normalizedTitle,
    }
}

const buildAssetSearchDelete = (
    asset: Asset,
    scopeAndOwner: string,
): TransactOperation[] => {
    const record = buildAssetSearchRecord(asset, scopeAndOwner)

    return record
        ? [{
            type: 'delete',
            tableName: assetsSearchTableName(),
            key: {
                scopeAndOwner,
                searchKey: record.searchKey,
            },
        }]
        : []
}

export const getAssetRecord = async (
    assetId: string,
    origin = 'Asset.getRecord',
): Promise<Asset | undefined> => {
    const asset = (await dynamoDBService.getItem({
        tableName: assetsTableName(),
        key: { assetId },
        consistentRead: true,
        origin,
    })) as Asset | undefined

    if (asset)
        assertAssetComponents(asset)

    return asset
}

const getAccess = async (
    assetId: string,
    principalId: string,
): Promise<AssetAccessList | undefined> =>
    (await dynamoDBService.getItem({
        tableName: assetsAccessListTableName(),
        key: {
            assetId,
            principalId,
        },
        consistentRead: true,
        origin: 'Asset.getAccess',
    })) as AssetAccessList | undefined

const listAccess = async (assetId: string): Promise<AssetAccessList[]> => {
    const result = await dynamoDBService.queryItems({
        tableName: assetsAccessListTableName(),
        keyConditions: { assetId },
        limit: 100,
        fetchAllItems: true,
        consistentRead: true,
        origin: 'Asset.listAccess',
    })

    return (result?.items ?? []) as AssetAccessList[]
}

const listReferences = async (assetId: string): Promise<AssetReference[]> => {
    const result = await dynamoDBService.queryItems({
        tableName: assetReferencesTableName(),
        keyConditions: { assetId },
        limit: 100,
        fetchAllItems: true,
        consistentRead: true,
        origin: 'Asset.listReferences',
    })

    return (result?.items ?? []) as AssetReference[]
}

const getReference = async (
    assetId: string,
    referenceKey: string,
): Promise<AssetReference | undefined> =>
    (await dynamoDBService.getItem({
        tableName: assetReferencesTableName(),
        key: {
            assetId,
            referenceKey,
        },
        consistentRead: true,
        origin: 'Asset.getReference',
    })) as AssetReference | undefined

const canReadBaseScope = (
    asset: Asset,
    requester: AssetRequesterContext,
): boolean => {
    if (asset.ownerUserId === requester.userId)
        return true

    if (asset.scope === 'workspace')
        return requester.workspaceIds.includes(asset.scopeOwnerId)

    if (asset.scope === 'user')
        return asset.scopeOwnerId === requester.userId

    return requester.organizationIds.includes(asset.scopeOwnerId)
}

const getAuthorizedAsset = async ({
    assetId,
    requester,
    includeDeleting = false,
    origin,
}: {
    assetId: string
    requester: AssetRequesterContext
    includeDeleting?: boolean
    origin?: string
}): Promise<Asset | { error: string }> => {
    const asset = await getAssetRecord(assetId, origin)

    if (
        !asset
        || (!includeDeleting && asset.states.lifecycle === 'deleting')
    )
        return { error: 'NOT_FOUND' }

    if (!requester.organizationIds.includes(asset.organizationId))
        return { error: 'PERMISSION_DENIED' }

    if (canReadBaseScope(asset, requester))
        return asset

    const workspaceReferences = await Promise.all(
        requester.workspaceIds.map(
            async workspaceId => await getReference(
                assetId,
                buildAssetWorkspaceReferenceKey(workspaceId),
            ),
        ),
    )

    if (workspaceReferences.some(Boolean))
        return asset

    const access = await getAccess(assetId, requester.userId)

    if (!access)
        return { error: 'PERMISSION_DENIED' }

    return asset
}

const canEditAsset = async ({
    asset,
    requester,
    workspaceId,
}: {
    asset: Asset
    requester: AssetRequesterContext
    workspaceId: string
}): Promise<boolean> => {
    if (!requester.editableWorkspaceIds.includes(workspaceId))
        return false

    if (asset.scope === 'workspace')
        return asset.scopeOwnerId === workspaceId && requester.editableWorkspaceIds.includes(asset.scopeOwnerId)

    if (asset.scope === 'user') {
        if (asset.scopeOwnerId === requester.userId)
            return true

        const access = await getAccess(asset.assetId, requester.userId)

        return access?.accessLevel === ACCESS_LEVEL.EDITOR || access?.accessLevel === ACCESS_LEVEL.OWNER
    }

    if (asset.ownerUserId === requester.userId)
        return true

    const access = await getAccess(asset.assetId, requester.userId)

    return access?.accessLevel === ACCESS_LEVEL.EDITOR || access?.accessLevel === ACCESS_LEVEL.OWNER
}

export const canEditAssetMetadata = async (
    asset: Asset,
    requester: AssetRequesterContext,
): Promise<boolean> => {
    const access = await getAccess(asset.assetId, requester.userId)

    if (asset.scope === 'workspace')
        return requester.editableWorkspaceIds.includes(asset.scopeOwnerId)

    if (
        asset.scope === 'user'
        && asset.scopeOwnerId === requester.userId
    )
        return true

    if (asset.ownerUserId === requester.userId)
        return true

    return access?.accessLevel === ACCESS_LEVEL.EDITOR || access?.accessLevel === ACCESS_LEVEL.OWNER
}

const buildAssetBlobReferences = async (asset: Asset): Promise<TransactOperation[]> => {
    const pointers: Array<{
        blobHash: string
        referenceKey: string
    }> = []

    for (const role of Object.keys(asset.documents) as AssetDocumentRole[]) {
        const pointer = asset.documents[role]

        if (!pointer)
            continue

        pointers.push({
            blobHash: pointer.blobHash,
            referenceKey: `asset#${asset.assetId}#document#${role}`,
        })
    }

    for (const [name, rendition] of Object.entries(asset.media?.renditions ?? {})) {
        if (
            rendition?.status !== 'ready'
            || !rendition.blobHash
        )
            continue

        pointers.push({
            blobHash: rendition.blobHash,
            referenceKey: `asset#${asset.assetId}#rendition#${name}`,
        })
    }

    for (const component of asset.composition?.components ?? []) {
        pointers.push({
            blobHash: component.blobHash,
            referenceKey: `asset#${asset.assetId}#composition#${component.componentId}`,
        })
    }

    if (pointers.length > 40)
        throw new Error('ASSET_BLOB_REFERENCE_LIMIT_EXCEEDED')

    const additions: Array<{
        blob: BlobRecord
        reference: BlobReference
    }> = []

    for (const pointer of pointers) {
        const blob = await BlobModel.get({
            organizationId: asset.organizationId,
            blobHash: pointer.blobHash,
        })

        if (!blob)
            throw new Error(`BLOB_NOT_FOUND:${pointer.blobHash}`)

        const reference: BlobReference = {
            blobKey: blob.blobKey,
            blobHash: blob.blobHash,
            organizationId: blob.organizationId,
            referenceKey: pointer.referenceKey,
            ownerType: 'asset',
            ownerId: asset.assetId,
            createdAt: asset.createdAt,
        }
        additions.push({
            blob,
            reference,
        })
    }

    return buildBlobReferenceBatchOperations({
        additions,
        now: asset.createdAt,
    }).operations
}

type AssetListCursor = {
    partitions: Record<string, Record<string, unknown>>
}

const decodeCursor = (cursor?: string): AssetListCursor => {
    if (!cursor)
        return { partitions: {} }

    try {
        return JSON.parse(
            Buffer.from(cursor, 'base64url').toString('utf8'),
        ) as AssetListCursor
    } catch {
        throw new Error('INVALID_CURSOR')
    }
}

const encodeCursor = (cursor: AssetListCursor): string => Buffer.from(
    JSON.stringify(cursor),
    'utf8',
).toString('base64url')

type AssetSearchCursor = AssetListCursor & {
    query: string
    categories: Array<Exclude<AssetPrimaryCategory, 'conversation'>>
    buffered?: Array<Pick<AssetSearchRecord, 'scopeAndOwner' | 'searchKey'>>
    completed?: string[]
}

const decodeSearchCursor = (
    cursor: string | undefined,
    query: string,
    categories: Array<Exclude<AssetPrimaryCategory, 'conversation'>>,
    allowedCursorKeys: Map<string, {
        scopeAndOwner: string
        searchPrefix: string
    }>,
): AssetSearchCursor => {
    if (!cursor)
        return {
            partitions: {},
            query,
            categories,
        }

    try {
        const parsed = JSON.parse(
            Buffer.from(cursor, 'base64url').toString('utf8'),
        ) as AssetSearchCursor

        if (
            !parsed
            || typeof parsed !== 'object'
            || !parsed.partitions
            || typeof parsed.partitions !== 'object'
            || Array.isArray(parsed.partitions)
            || parsed.query !== query
            || JSON.stringify(parsed.categories) !== JSON.stringify(categories)
        )
            throw new Error('INVALID_ASSET_SEARCH_CURSOR')

        for (const [cursorKey, lastKey] of Object.entries(parsed.partitions)) {
            const expected = allowedCursorKeys.get(cursorKey)

            if (
                !expected
                || !lastKey
                || typeof lastKey !== 'object'
                || Array.isArray(lastKey)
                || lastKey.scopeAndOwner !== expected.scopeAndOwner
                || typeof lastKey.searchKey !== 'string'
                || !lastKey.searchKey.startsWith(expected.searchPrefix)
            )
                throw new Error('INVALID_ASSET_SEARCH_CURSOR')
        }

        if (
            parsed.completed
            && (!Array.isArray(parsed.completed) || parsed.completed.some(
                cursorKey => typeof cursorKey !== 'string' || !allowedCursorKeys.has(cursorKey),
            ))
        )
            throw new Error('INVALID_ASSET_SEARCH_CURSOR')

        if (
            parsed.buffered
            && (!Array.isArray(parsed.buffered) ||
                parsed.buffered.length > 2000 ||
                parsed.buffered.some(key => {
                    if (
                        !key
                        || typeof key !== 'object'
                        || Array.isArray(key)
                        || typeof key.scopeAndOwner !== 'string'
                        || typeof key.searchKey !== 'string'
                    )
                        return true

                    return ![...allowedCursorKeys.values()].some(
                        expected => key.scopeAndOwner === expected.scopeAndOwner && key.searchKey.startsWith(expected.searchPrefix),
                    )
                }))
        )
            throw new Error('INVALID_ASSET_SEARCH_CURSOR')

        return parsed
    } catch {
        throw new Error('INVALID_ASSET_SEARCH_CURSOR')
    }
}

type AssetCanvasNode = {
    nodeId: string
    assetId?: string
    type?: string
    mediaGenerationPhase?: string
    generationProgress?: {
        generationRequestId?: string
        mediaRunId?: string
    }
    generatedBy?: {
        generationRequestId?: string
        mediaRunId?: string
    }
}

type AssetWorkspaceMutation = {
    expectedCanvasStateUpdatedAt: number
    canvasStateUpdatedAt: number
    adoptUnboundGeneratedMediaReservation?: {
        generationRequestId: string
        mediaRunId?: string
    }
    canvasState: {
        viewport: unknown
        nodes: AssetCanvasNode[]
        edges: unknown[]
        [key: string]: unknown
    }
}

const getAssetMembership = (nodes: AssetCanvasNode[]): Map<string, Set<string>> => {
    const membership = new Map<string, Set<string>>()

    for (const node of nodes) {
        if (!node.assetId)
            continue

        const nodeIds = membership.get(node.assetId) ?? new Set<string>()
        nodeIds.add(node.nodeId)
        membership.set(node.assetId, nodeIds)
    }

    return membership
}

const assertSingleAssetMembershipMutation = ({
    beforeNodes,
    afterNodes,
    assetId,
    nodeId,
    operation,
    allowExistingTargetMembership,
    adoptUnboundGeneratedMediaReservation,
}: {
    beforeNodes: AssetCanvasNode[]
    afterNodes: AssetCanvasNode[]
    assetId: string
    nodeId: string
    operation: 'attach' | 'detach'
    allowExistingTargetMembership: boolean
    adoptUnboundGeneratedMediaReservation?: {
        generationRequestId: string
        mediaRunId?: string
    }
}): void => {
    const before = getAssetMembership(beforeNodes)
    const after = getAssetMembership(afterNodes)
    const assetIds = new Set([
        ...before.keys(),
        ...after.keys(),
    ])
    let foundExpectedMutation = false

    for (const currentAssetId of assetIds) {
        const beforeNodeIds = before.get(currentAssetId) ?? new Set<string>()
        const afterNodeIds = after.get(currentAssetId) ?? new Set<string>()
        const added = [...afterNodeIds].filter(currentNodeId => !beforeNodeIds.has(currentNodeId))
        const removed = [...beforeNodeIds].filter(currentNodeId => !afterNodeIds.has(currentNodeId))
        const isExpected = currentAssetId === assetId
            && (operation === 'attach'
                ? added.length === 1 && added[0] === nodeId && removed.length === 0
                : removed.length === 1 && removed[0] === nodeId && added.length === 0)

        if (isExpected)
            foundExpectedMutation = true

        if (
            (added.length > 0 || removed.length > 0)
            && !isExpected
        )
            throw new Error('CANVAS_ASSET_MEMBERSHIP_MUTATION_REJECTED')
    }

    if (foundExpectedMutation)
        return

    const beforeTargetMembership = before.get(assetId)?.has(nodeId) ?? false
    const afterTargetMembership = after.get(assetId)?.has(nodeId) ?? false

    if (
        operation === 'attach'
        && allowExistingTargetMembership
        && beforeTargetMembership
        && afterTargetMembership
    )
        return

    const beforeNode = beforeNodes.find(node => node.nodeId === nodeId)
    const afterNode = afterNodes.find(node => node.nodeId === nodeId)
    const expectedGenerationRequestId = adoptUnboundGeneratedMediaReservation?.generationRequestId
    const expectedMediaRunId = adoptUnboundGeneratedMediaReservation?.mediaRunId
    const isReservationAdoption = operation === 'attach'
        && Boolean(expectedGenerationRequestId)
        && beforeTargetMembership
        && afterTargetMembership
        && (beforeNode?.type === 'image' || beforeNode?.type === 'video')
        && afterNode?.type === beforeNode.type
        && beforeNode.assetId === assetId
        && afterNode.assetId === assetId
        && beforeNode.mediaGenerationPhase === 'pending-before-first-frame'
        && beforeNode.generationProgress?.generationRequestId === expectedGenerationRequestId
        && afterNode.generationProgress?.generationRequestId === expectedGenerationRequestId
        && !beforeNode.generatedBy
        && afterNode.generatedBy?.generationRequestId === expectedGenerationRequestId
        && (!expectedMediaRunId
            || (beforeNode.generationProgress?.mediaRunId === expectedMediaRunId
                && afterNode.generationProgress?.mediaRunId === expectedMediaRunId
                && afterNode.generatedBy?.mediaRunId === expectedMediaRunId))

    if (isReservationAdoption)
        return

    throw new Error('CANVAS_ASSET_MEMBERSHIP_MUTATION_REJECTED')
}

const getAssetProjectionScopeKeys = async (
    asset: Asset,
    options: {
        includeBaseScope?: boolean
        excludePrincipalIds?: string[]
    } = {},
): Promise<string[]> => {
    const accessRows = await listAccess(asset.assetId)
    const excludedPrincipalIds = new Set(options.excludePrincipalIds ?? [])
    const scopeKeys = [
        ...(options.includeBaseScope
            ?? Boolean(
                await getReference(
                    asset.assetId,
                    buildAssetCatalogReferenceKey(asset.scope, asset.scopeOwnerId),
                ),
            )
            ? [buildAssetScopeAndOwnerKey(asset.scope, asset.scopeOwnerId)]
            : []),
        ...accessRows.filter(row => row.principalId !== asset.ownerUserId && !excludedPrincipalIds.has(row.principalId)).map(
            row => buildAssetPrincipalScopeKey(row.principalId),
        ),
    ]
    const uniqueScopeKeys = [...new Set(scopeKeys)]

    if (uniqueScopeKeys.length > MAX_ASSET_PROJECTION_SCOPES)
        throw new Error('ASSET_PROJECTION_LIMIT_EXCEEDED')

    return uniqueScopeKeys
}

export const buildAssetProjectionOperations = async (
    asset: Asset,
    options: {
        includeBaseScope?: boolean
        excludePrincipalIds?: string[]
    } = {},
): Promise<TransactOperation[]> => {
    const uniqueScopeKeys = await getAssetProjectionScopeKeys(asset, options)

    return uniqueScopeKeys.flatMap((scopeAndOwner): TransactOperation[] => {
        const searchRecord = buildAssetSearchRecord(asset, scopeAndOwner)

        return [
            {
                type: 'put',
                tableName: assetsMetaTableName(),
                item: buildAssetMeta(asset, scopeAndOwner),
            },
            ...(searchRecord
                ? [{
                    type: 'put' as const,
                    tableName: assetsSearchTableName(),
                    item: searchRecord,
                }]
                : []),
        ]
    })
}

const buildChangedAssetSearchKeyDeletes = async (
    previous: Asset,
    next: Asset,
    options: { includeBaseScope?: boolean } = {},
): Promise<TransactOperation[]> => {
    const previousRecord = buildAssetSearchRecord(previous)
    const nextRecord = buildAssetSearchRecord(next)

    if (
        !previousRecord
        || previousRecord.searchKey === nextRecord?.searchKey
    )
        return []

    const scopeKeys = await getAssetProjectionScopeKeys(previous, options)

    return scopeKeys.map(
        scopeAndOwner => ({
            type: 'delete',
            tableName: assetsSearchTableName(),
            key: {
                scopeAndOwner,
                searchKey: previousRecord.searchKey,
            },
        }),
    )
}

type AssetMutationWorkspace = {
    organizationId?: string
    canvasState?: AssetWorkspaceMutation['canvasState']
    canvasStateUpdatedAt?: number
    updatedAt?: number
    deletingAt?: number
}

const readAssetMutationWorkspace = async (
    workspaceId: string,
    operation: 'attach' | 'detach' | 'replace',
): Promise<AssetMutationWorkspace | undefined> =>
    (await dynamoDBService.getItem({
        ...scopedCanvasItem(workspaceId),
        consistentRead: true,
        origin: `Asset.${operation}.getWorkspace`,
    })) as AssetMutationWorkspace | undefined

const assertAssetMutationWorkspace = (
    workspace: AssetMutationWorkspace | undefined,
    expectedCanvasStateUpdatedAt: number,
): AssetMutationWorkspace => {
    if (!workspace)
        throw new Error('WORKSPACE_NOT_FOUND')

    if (workspace.deletingAt)
        throw new Error('WORKSPACE_DELETING')

    if (
        typeof workspace.canvasStateUpdatedAt !== 'number'
        || workspace.canvasStateUpdatedAt !== expectedCanvasStateUpdatedAt
    )
        throw new Error('STALE_CANVAS_STATE')

    return workspace
}

export const getWorkspaceMutationOperations = async ({
    workspaceId,
    mutation,
    assetId,
    nodeId,
    operation,
    allowExistingTargetMembership = false,
    organizationId,
}: {
    workspaceId: string
    mutation: AssetWorkspaceMutation
    assetId: string
    nodeId: string
    operation: 'attach' | 'detach'
    allowExistingTargetMembership?: boolean
    // Fences the workspace's organization in the same update, so a caller
    // that also prepares an Asset can drop that Asset's separate workspace touch.
    organizationId?: string
}): Promise<TransactOperation[]> => {
    const workspace = assertAssetMutationWorkspace(await readAssetMutationWorkspace(workspaceId, operation), mutation.expectedCanvasStateUpdatedAt)

    if (
        organizationId !== undefined
        && workspace.organizationId !== organizationId
    )
        throw new Error('ORGANIZATION_BOUNDARY_VIOLATION')

    if (
        !Number.isSafeInteger(mutation.canvasStateUpdatedAt)
        || mutation.canvasStateUpdatedAt <= mutation.expectedCanvasStateUpdatedAt
    )
        throw new Error('STALE_CANVAS_STATE')

    assertSingleAssetMembershipMutation({
        beforeNodes: workspace.canvasState?.nodes ?? [],
        afterNodes: mutation.canvasState.nodes,
        assetId,
        nodeId,
        operation,
        allowExistingTargetMembership,
        adoptUnboundGeneratedMediaReservation: mutation.adoptUnboundGeneratedMediaReservation,
    })

    for (const node of mutation.canvasState.nodes as Array<AssetCanvasNode & Record<string, unknown>>) {
        for (const field of ['fileId', 'posterFileId', 'frameFileId', 'src', 'posterSrc', 'referenceId', 'aiChatThreadId']) {
            if (field in node)
                throw new Error(`LEGACY_CANVAS_STORAGE_FIELD_REJECTED:${field}`)
        }
    }

    return buildAssetWorkspaceWrite(
        workspaceId,
        mutation,
        workspace.organizationId,
    )
}

// A transaction may touch each item once. Asset preparation guards its origin
// workspace with a no-op update, so creating an Asset and changing that
// workspace's canvas replaces the touch with an organization-fenced mutation.
export const composeAssetCreateWithWorkspaceMutation = async ({
    createOperations,
    organizationId,
    ...workspaceMutation
}: Parameters<typeof getWorkspaceMutationOperations>[0] & {
    createOperations: TransactOperation[]
    organizationId: string
}): Promise<TransactOperation[]> => {
    const workspacesTable = getDynamoDbTableStageName(
        'WORKSPACES',
        ORG_NAME,
        STAGE,
    )

    const isWorkspaceTouch = (operation: TransactOperation): boolean => operation.type === 'update'
        && operation.tableName === workspacesTable
        && operation.key.workspaceId === workspaceMutation.workspaceId

    return [
        ...createOperations.filter(operation => !isWorkspaceTouch(operation)),
        ...await getWorkspaceMutationOperations({
            ...workspaceMutation,
            organizationId,
        }),
    ]
}

const buildAssetWorkspaceWrite = (
    workspaceId: string,
    mutation: AssetWorkspaceMutation,
    organizationId?: string,
): TransactOperation[] => [
    {
        type: 'update',
        ...scopedCanvasItem(workspaceId),
        updates: {
            canvasState: mutation.canvasState,
            canvasStateUpdatedAt: mutation.canvasStateUpdatedAt,
            updatedAt: mutation.canvasStateUpdatedAt,
        },
        conditionExpression: `#canvasStateUpdatedAt = :expectedCanvasStateUpdatedAt AND attribute_not_exists(#deletingAt)${organizationId === undefined ? '' : ' AND #organizationId = :organizationId'}`,
        expressionAttributeNames: {
            '#canvasStateUpdatedAt': 'canvasStateUpdatedAt',
            '#deletingAt': 'deletingAt',
            ...(organizationId === undefined ? {} : { '#organizationId': 'organizationId' }),
        },
        expressionAttributeValues: {
            ':expectedCanvasStateUpdatedAt': mutation.expectedCanvasStateUpdatedAt,
            ...(organizationId === undefined ? {} : { ':organizationId': organizationId }),
        },
    },
    {
        type: 'update',
        tableName: getDynamoDbTableStageName(
            'WORKSPACES_META',
            ORG_NAME,
            STAGE,
        ),
        key: { workspaceId },
        updates: { updatedAt: mutation.canvasStateUpdatedAt },
        conditionExpression: 'attribute_exists(#workspaceId) AND attribute_not_exists(#deletingAt)',
        expressionAttributeNames: {
            '#workspaceId': 'workspaceId',
            '#deletingAt': 'deletingAt',
        },
    },
    workspaceCanvasParentFence(workspaceId, organizationId),
]

const buildCanvasPlacementReferenceOperation = (
    previous: AssetReference | undefined,
    next: AssetReference,
): TransactOperation => {
    const {
        assetId,
        referenceKey,
    } = next

    if (
        !next.nodeIds?.length
        && !next.surfaceIds?.length
    )
        return {
            type: 'delete',
            tableName: assetReferencesTableName(),
            key: {
                assetId,
                referenceKey,
            },
            conditionExpression: '#updatedAt = :expectedUpdatedAt',
            expressionAttributeNames: { '#updatedAt': 'updatedAt' },
            expressionAttributeValues: { ':expectedUpdatedAt': previous?.updatedAt },
        }

    return {
        type: 'put',
        tableName: assetReferencesTableName(),
        item: next,
        conditionExpression: previous ? '#updatedAt = :expectedUpdatedAt' : 'attribute_not_exists(#referenceKey)',
        expressionAttributeNames: previous ? { '#updatedAt': 'updatedAt' } : { '#referenceKey': 'referenceKey' },
        ...(previous ? { expressionAttributeValues: { ':expectedUpdatedAt': previous.updatedAt } } : {}),
    }
}

const buildCanvasPlacementAssetOperations = async (
    previous: Asset,
    next: Asset,
): Promise<TransactOperation[]> => [
    {
        type: 'update',
        tableName: assetsTableName(),
        key: { assetId: next.assetId },
        updates: {
            referenceCount: next.referenceCount,
            states: next.states,
            revision: next.revision,
            updatedAt: next.updatedAt,
        },
        conditionExpression: '#revision = :expectedRevision AND #referenceCount = :expectedReferenceCount',
        expressionAttributeNames: {
            '#revision': 'revision',
            '#referenceCount': 'referenceCount',
        },
        expressionAttributeValues: {
            ':expectedRevision': previous.revision,
            ':expectedReferenceCount': previous.referenceCount,
        },
    },
    ...await buildAssetProjectionOperations(next),
]

type CreateAssetInput =
    & Pick<
        Asset,
        | 'organizationId'
        | 'title'
        | 'scope'
        | 'scopeOwnerId'
        | 'originWorkspaceId'
        | 'ownerUserId'
    >
    & Partial<
        Pick<
            Asset,
            | 'assetId'
            | 'documents'
            | 'conversationRuntime'
            | 'artifactRevisionState'
            | 'media'
            | 'composition'
            | 'artifact'
            | 'lineage'
            | 'generatedOutputReview'
            | 'descriptor'
            | 'depictionMedium'
            | 'subjectIdentity'
            | 'states'
            | 'importedFromAssetId'
        >
    >
    & {
        workspaceReference?: Pick<AssetReference, 'workspaceId' | 'nodeIds' | 'surfaceIds'>
    }

export const assertAssetComponents = (asset: Asset): void => {
    if (!DEPICTION_MEDIA.includes(asset.depictionMedium))
        throw new Error('INVALID_ASSET_DEPICTION_MEDIUM')

    if (
        !asset.subjectIdentity
        || !SUBJECT_IDENTITY_CLASSIFICATIONS.includes(asset.subjectIdentity.classification)
        || !['user-attestation', 'automatic-lineage', 'inherited-lineage'].includes(asset.subjectIdentity.source)
        || !Array.isArray(asset.subjectIdentity.providerVerifications)
    )
        throw new Error('INVALID_ASSET_SUBJECT_IDENTITY')

    for (const verification of asset.subjectIdentity.providerVerifications) {
        if (
            !verification.providerAccountScope
            || !verification.subjectHandle
            || !['provider-hosted-session', 'provider-direct-upload'].includes(verification.strategy)
            || !['valid', 'expired', 'revoked'].includes(verification.status)
            || !['not-allowed', 'same-provider-account', 'documented-lineage'].includes(verification.derivativeReuse)
            || !verification.policyProfileVersion
            || !Number.isSafeInteger(verification.verifiedAt)
        )
            throw new Error('INVALID_ASSET_PROVIDER_IDENTITY_VERIFICATION')
    }

    if (
        !asset.media
        && !asset.composition
        && !asset.artifact
        && !asset.lineage
        && Object.keys(asset.documents).length === 0
    )
        throw new Error('ASSET_COMPONENT_REQUIRED')

    for (const [role, pointer] of Object.entries(asset.documents)) {
        if (
            !isAssetDocumentRole(role)
            || !pointer
            || pointer.role !== role
            || !/^[a-f0-9]{64}$/.test(pointer.blobHash)
        )
            throw new Error(`INVALID_ASSET_DOCUMENT_POINTER:${role}`)

        if (
            !Number.isSafeInteger(pointer.version)
            || pointer.version < 0
            || !Number.isSafeInteger(pointer.byteSize)
            || pointer.byteSize < 0
            || !pointer.schemaVersion
        )
            throw new Error(`INVALID_ASSET_DOCUMENT_POINTER:${role}`)

        if (
            role === 'provenance'
            && !Number.isSafeInteger(pointer.sealedAt)
        )
            throw new Error('UNSEALED_ASSET_PROVENANCE')
    }

    const hasConversation = Boolean(asset.documents.conversation)

    if (hasConversation === (asset.states.conversation === 'none'))
        throw new Error('INVALID_ASSET_CONVERSATION_STATE')

    if (
        asset.documents.provenance
        && !['sealed', 'failed', 'cancelled'].includes(asset.states.provenance)
    )
        throw new Error('INVALID_ASSET_PROVENANCE_STATE')

    if (
        !asset.documents.provenance
        && asset.states.provenance !== 'none'
        && !asset.lineage
    )
        throw new Error('INVALID_ASSET_PROVENANCE_STATE')

    const hasArtifactDocument = Boolean(asset.documents.capabilityArtifact)

    if (Boolean(asset.artifact) !== hasArtifactDocument)
        throw new Error('INVALID_ASSET_ARTIFACT_COMPONENTS')

    if (asset.artifact) {
        if (
            !asset.artifact.artifactTypeId.trim()
            || !asset.artifact.schemaVersion.trim()
        )
            throw new Error('INVALID_ASSET_ARTIFACT')

        if (asset.documents.capabilityArtifact?.schemaVersion !== asset.artifact.schemaVersion)
            throw new Error('INVALID_ASSET_ARTIFACT_SCHEMA_VERSION')

        if (
            asset.media
            || asset.states.media !== 'none'
        )
            throw new Error('INVALID_ASSET_ARTIFACT_MEDIA_STATE')
    }

    if (asset.media) {
        if (!['image', 'video', 'audio', 'document'].includes(asset.media.kind))
            throw new Error('INVALID_ASSET_MEDIA_KIND')

        if (asset.states.media === 'none')
            throw new Error('INVALID_ASSET_MEDIA_STATE')

        const original = asset.media.renditions.original

        if (
            original?.status !== 'ready'
            || !original.blobHash
        )
            throw new Error('ASSET_ORIGINAL_RENDITION_REQUIRED')

        for (const [name, rendition] of Object.entries(asset.media.renditions)) {
            if (
                !['original', 'canonical', 'preview', 'thumbnail', 'poster', 'representativeFrame'].includes(name)
                || !rendition
                || rendition.name !== name
            )
                throw new Error(`INVALID_ASSET_RENDITION:${name}`)

            if (
                rendition.status === 'ready'
                && (!rendition.blobHash || !rendition.mimeType || !Number.isSafeInteger(rendition.byteSize))
            )
                throw new Error(`INVALID_ASSET_RENDITION:${name}`)
        }
    } else if (
        !asset.lineage
        && asset.states.media !== 'none'
    )
        throw new Error('INVALID_ASSET_MEDIA_STATE')

    if (asset.lineage) {
        if (!Array.isArray(asset.lineage.sourceAssetIds))
            throw new Error('INVALID_ASSET_LINEAGE')

        const lineageIds = [
            asset.lineage.sourceConversationAssetId,
            asset.lineage.parentAssetId,
            ...asset.lineage.sourceAssetIds,
        ]

        if (lineageIds.some(lineageId => lineageId === asset.assetId))
            throw new Error('SELF_REFERENTIAL_ASSET_LINEAGE')
    }

    if (asset.composition) {
        if (
            asset.composition.schemaVersion !== 'asset-media-composition-v1'
            || !asset.composition.kind.trim()
            || !asset.composition.capabilityId.trim()
            || !Array.isArray(asset.composition.sourceAssetIds)
            || !Array.isArray(asset.composition.components)
            || asset.composition.components.length === 0
            || asset.composition.components.length > 32
        )
            throw new Error('INVALID_ASSET_MEDIA_COMPOSITION')

        const componentIds = new Set<string>()

        for (const component of asset.composition.components) {
            if (
                !/^[a-z0-9]+(?:-[a-z0-9]+)*$/u.test(component.componentId)
                || componentIds.has(component.componentId)
                || !component.role.trim()
                || !component.title.trim()
                || !/^[a-f0-9]{64}$/u.test(component.blobHash)
                || component.mimeType !== 'image/png'
                || !Number.isSafeInteger(component.byteSize)
                || component.byteSize <= 0
            )
                throw new Error('INVALID_ASSET_MEDIA_COMPOSITION_COMPONENT')

            componentIds.add(component.componentId)
        }

        if (!asset.lineage)
            throw new Error('ASSET_MEDIA_COMPOSITION_REQUIRES_LINEAGE')
    }

    if (
        asset.generatedOutputReview
        && !asset.lineage
    )
        throw new Error('GENERATED_OUTPUT_REVIEW_REQUIRES_LINEAGE')

    if (
        asset.descriptor
        && !isValidDescriptor(asset.descriptor)
    )
        throw new Error('INVALID_ASSET_DESCRIPTOR')
}

type WorkspaceDocumentRemoval = {
    workspaceId: string
    assetId: string
    requester: AssetRequesterContext
}

const isEditableDocument = (asset: Asset): boolean => Boolean(
    asset.documents.content && !asset.media && !asset.artifact && !asset.documents.conversation,
)

const publicWorkspaceReference = (
    workspaceId: string,
    reference: AssetReference,
): AssetReference => {
    const canvasId = currentCanvasId(workspaceId)
    const prefix = `${canvasId}#`

    return {
        ...reference,
        nodeIds: canvasId ? reference.nodeIds?.filter(id => id.startsWith(prefix)).map(id => id.slice(prefix.length)) : [],
    }
}

const detachWorkspaceReference = async (
    {
        assetId,
        workspaceId,
        requester,
        nodeId,
        surfaceId,
        workspaceMutation,
    }: {
        assetId: string
        workspaceId: string
        requester: AssetRequesterContext
        nodeId?: string
        surfaceId?: string
        workspaceMutation?: AssetWorkspaceMutation
    },
    deletingCanvas = false,
): Promise<{
    success: true
    deleting: boolean
} | { error: string }> => {
    if (
        !nodeId
        && !surfaceId
    )
        return { error: 'PLACEMENT_REQUIRED' }

    if (
        nodeId
        && !workspaceMutation
        && !deletingCanvas
    )
        return { error: 'CANVAS_MUTATION_REQUIRED' }

    const authorized = await getAuthorizedAsset({
        assetId,
        requester,
    })

    if ('error' in authorized)
        return authorized

    if (!requester.editableWorkspaceIds.includes(workspaceId))
        return { error: 'PERMISSION_DENIED' }

    const referenceKey = buildAssetWorkspaceReferenceKey(workspaceId)
    const existing = await getReference(assetId, referenceKey)

    if (!existing)
        return {
            success: true,
            deleting: false,
        }

    const placementId = nodeId ? canvasReferenceNodeId(workspaceId, nodeId) : undefined
    const nextNodeIds = (existing.nodeIds ?? []).filter(currentNodeId => currentNodeId !== placementId)
    const removedSurface = deletingCanvas
        && !nextNodeIds.length
        && isEditableDocument(authorized)
        ? `document#${assetId}`
        : surfaceId
    const nextSurfaceIds = (existing.surfaceIds ?? []).filter(currentSurfaceId => currentSurfaceId !== removedSurface)

    if (
        nextNodeIds.length === (existing.nodeIds ?? []).length
        && nextSurfaceIds.length === (existing.surfaceIds ?? []).length
    )
        return {
            success: true,
            deleting: false,
        }

    const removesReference = nextNodeIds.length === 0 && nextSurfaceIds.length === 0
    const nextReferenceCount = authorized.referenceCount - (removesReference ? 1 : 0)

    if (nextReferenceCount < 0)
        return { error: 'REFERENCE_COUNT_CORRUPT' }

    const deleting = nextReferenceCount === 0
    const now = workspaceMutation?.canvasStateUpdatedAt ?? Date.now()
    const nextAsset: Asset = {
        ...authorized,
        states: deleting
            ? {
                ...authorized.states,
                lifecycle: 'deleting',
            }
            : authorized.states,
        referenceCount: nextReferenceCount,
        revision: authorized.revision + 1,
        updatedAt: now,
    }
    const workspaceOperations = nodeId
        && workspaceMutation
        ? await getWorkspaceMutationOperations({
            workspaceId,
            mutation: workspaceMutation,
            assetId,
            nodeId,
            operation: 'detach',
        })
        : []
    const referenceOperation: TransactOperation = removesReference
        ? {
            type: 'delete',
            tableName: assetReferencesTableName(),
            key: {
                assetId,
                referenceKey,
            },
            conditionExpression: '#updatedAt = :expectedUpdatedAt',
            expressionAttributeNames: { '#updatedAt': 'updatedAt' },
            expressionAttributeValues: { ':expectedUpdatedAt': existing.updatedAt },
        }
        : {
            type: 'put',
            tableName: assetReferencesTableName(),
            item: {
                ...existing,
                nodeIds: nextNodeIds,
                surfaceIds: nextSurfaceIds,
                updatedAt: now,
            },
            conditionExpression: '#updatedAt = :expectedUpdatedAt',
            expressionAttributeNames: { '#updatedAt': 'updatedAt' },
            expressionAttributeValues: { ':expectedUpdatedAt': existing.updatedAt },
        }

    await dynamoDBService.transactWrite({
        operations: [
            ...(deletingCanvas ? [
                workspaceCanvasParentFence(workspaceId, authorized.organizationId),
                {
                    type: 'check' as const,
                    ...scopedCanvasItem(workspaceId),
                    conditionExpression: 'attribute_exists(#deletingAt) AND #organizationId = :organizationId',
                    expressionAttributeNames: {
                        '#deletingAt': 'deletingAt',
                        '#organizationId': 'organizationId',
                    },
                    expressionAttributeValues: { ':organizationId': authorized.organizationId },
                },
            ] : []),
            ...workspaceOperations,
            referenceOperation,
            {
                type: 'update',
                tableName: assetsTableName(),
                key: { assetId },
                updates: {
                    states: nextAsset.states,
                    referenceCount: nextReferenceCount,
                    revision: nextAsset.revision,
                    updatedAt: now,
                },
                conditionExpression: '#revision = :expectedRevision AND #referenceCount = :expectedReferenceCount',
                expressionAttributeNames: {
                    '#revision': 'revision',
                    '#referenceCount': 'referenceCount',
                },
                expressionAttributeValues: {
                    ':expectedRevision': authorized.revision,
                    ':expectedReferenceCount': authorized.referenceCount,
                },
            },
            ...await buildAssetProjectionOperations(nextAsset),
        ],
        origin: 'Asset.detachWorkspaceReference',
    })
    publishAssetEvent(NATS_SUBJECTS.ASSET_SUBJECTS.EVENTS.UPDATED, nextAsset)

    if (deleting) {
        await enqueueAssetDeletion({
            organizationId: authorized.organizationId,
            assetId,
        })
    }

    return {
        success: true,
        deleting,
    }
}

const detachCatalogReference = async (
    {
        assetId,
        requester,
        expectedRevision,
    }: {
        assetId: string
        requester: AssetRequesterContext
        expectedRevision?: number
    },
    documentWorkspaceId?: string,
): Promise<{
    success: true
    deleting: boolean
} | { error: string }> => {
    const authorized = await getAuthorizedAsset({
        assetId,
        requester,
    })

    if ('error' in authorized)
        return authorized

    if (documentWorkspaceId !== undefined) {
        if (
            !requester.editableWorkspaceIds.includes(documentWorkspaceId)
            || authorized.scope !== 'workspace'
            || authorized.scopeOwnerId !== documentWorkspaceId
            || !isEditableDocument(authorized)
        )
            return { error: 'PERMISSION_DENIED' }

        const placements = await getReference(
            assetId,
            buildAssetWorkspaceReferenceKey(documentWorkspaceId),
        )

        if (placements?.nodeIds?.length)
            return {
                success: true,
                deleting: false,
            }
    } else if (authorized.ownerUserId !== requester.userId)
        return { error: 'PERMISSION_DENIED' }

    if (
        expectedRevision !== undefined
        && expectedRevision !== authorized.revision
    )
        return { error: 'REVISION_CONFLICT' }

    const referenceKey = buildAssetCatalogReferenceKey(authorized.scope, authorized.scopeOwnerId)
    const reference = await getReference(assetId, referenceKey)

    if (!reference)
        return {
            success: true,
            deleting: authorized.referenceCount === 0,
        }

    const nextReferenceCount = authorized.referenceCount - 1

    if (nextReferenceCount < 0)
        return { error: 'REFERENCE_COUNT_CORRUPT' }

    const deleting = nextReferenceCount === 0
    const now = Date.now()
    const nextAsset: Asset = {
        ...authorized,
        states: deleting ? {
            ...authorized.states,
            lifecycle: 'deleting',
        } : authorized.states,
        referenceCount: nextReferenceCount,
        revision: authorized.revision + 1,
        updatedAt: now,
    }
    await dynamoDBService.transactWrite({
        operations: [
            ...(documentWorkspaceId ? [workspaceCanvasParentFence(documentWorkspaceId, authorized.organizationId)] : []),
            {
                type: 'delete',
                tableName: assetReferencesTableName(),
                key: {
                    assetId,
                    referenceKey,
                },
                conditionExpression: '#updatedAt = :expectedUpdatedAt',
                expressionAttributeNames: { '#updatedAt': 'updatedAt' },
                expressionAttributeValues: { ':expectedUpdatedAt': reference.updatedAt },
            },
            {
                type: 'update',
                tableName: assetsTableName(),
                key: { assetId },
                updates: {
                    states: nextAsset.states,
                    referenceCount: nextReferenceCount,
                    revision: nextAsset.revision,
                    updatedAt: now,
                },
                conditionExpression: '#revision = :expectedRevision AND #referenceCount = :expectedReferenceCount',
                expressionAttributeNames: {
                    '#revision': 'revision',
                    '#referenceCount': 'referenceCount',
                },
                expressionAttributeValues: {
                    ':expectedRevision': authorized.revision,
                    ':expectedReferenceCount': authorized.referenceCount,
                },
            },
            {
                type: 'delete',
                tableName: assetsMetaTableName(),
                key: {
                    scopeAndOwner: buildAssetScopeAndOwnerKey(authorized.scope, authorized.scopeOwnerId),
                    assetId,
                },
            },
            ...buildAssetSearchDelete(
                authorized,
                buildAssetScopeAndOwnerKey(authorized.scope, authorized.scopeOwnerId),
            ),
            ...await buildAssetProjectionOperations(nextAsset, { includeBaseScope: false }),
        ],
        origin: 'Asset.detachCatalogReference',
    })
    publishAssetEvent(NATS_SUBJECTS.ASSET_SUBJECTS.EVENTS.UPDATED, nextAsset)

    if (deleting) {
        await enqueueAssetDeletion({
            organizationId: authorized.organizationId,
            assetId,
        })
    }

    return {
        success: true,
        deleting,
    }
}

const AssetModel = {
    create: async (input: CreateAssetInput & {
        assertCurrent?: () => Promise<Extract<TransactOperation, { type: 'check' }> | void>
    }): Promise<Asset> => {
        const prepared = await AssetModel.prepareCreate(input)
        const publicationFence = await input.assertCurrent?.()
        await dynamoDBService.transactWrite({
            operations: publicationFence ? [publicationFence, ...prepared.operations] : prepared.operations,
            origin: 'Asset.create',
        })
        await input.assertCurrent?.()
        publishAssetEvent(NATS_SUBJECTS.ASSET_SUBJECTS.EVENTS.CREATED, prepared.asset)

        return prepared.asset
    },
    // Callers can atomically activate an Asset with a durable domain command.
    // Preparation may store immutable bytes, but does not make the Asset live.
    prepareCreate: async ({
        assetId: requestedAssetId,
        organizationId,
        title,
        scope,
        scopeOwnerId,
        originWorkspaceId,
        ownerUserId,
        documents = {},
        conversationRuntime,
        artifactRevisionState,
        media,
        composition,
        artifact,
        lineage,
        generatedOutputReview,
        descriptor,
        depictionMedium = 'unknown',
        subjectIdentity = DEFAULT_ASSET_SUBJECT_IDENTITY,
        states,
        importedFromAssetId,
        workspaceReference,
    }: CreateAssetInput): Promise<{
        asset: Asset
        operations: TransactOperation[]
    }> => {
        if (!title.trim())
            throw new Error('TITLE_REQUIRED')

        if (
            scope === 'organization'
            && scopeOwnerId !== organizationId
        )
            throw new Error('INVALID_ORGANIZATION_SCOPE_OWNER')

        if (
            scope === 'workspace'
            && scopeOwnerId !== originWorkspaceId
        )
            throw new Error('INVALID_WORKSPACE_SCOPE_OWNER')

        if (
            scope === 'user'
            && scopeOwnerId !== ownerUserId
        )
            throw new Error('INVALID_USER_SCOPE_OWNER')

        const originWorkspace = await dynamoDBService.getItem({
            tableName: getDynamoDbTableStageName(
                'WORKSPACES',
                ORG_NAME,
                STAGE,
            ),
            key: { workspaceId: originWorkspaceId },
            consistentRead: true,
            origin: 'Asset.create.validateOriginWorkspace',
        }) as {
            organizationId?: string
            deletingAt?: number
        } | undefined

        if (!originWorkspace)
            throw new Error('WORKSPACE_NOT_FOUND')

        if (originWorkspace.organizationId !== organizationId)
            throw new Error('ORGANIZATION_BOUNDARY_VIOLATION')

        if (originWorkspace.deletingAt)
            throw new Error('WORKSPACE_DELETING')

        await ensureOrganizationAssetStorage(organizationId)
        const now = Date.now()
        const assetId = requestedAssetId ?? uuid()
        let resolvedDocuments = documents

        if (
            Object.keys(resolvedDocuments).length === 0
            && (media || lineage)
        ) {
            const snapshotBytes = Buffer.from(
                JSON.stringify({
                    type: 'doc',
                    content: [{ type: 'paragraph' }],
                }),
                'utf8',
            )
            const snapshotBlob = await BlobModel.store({
                organizationId,
                bytes: snapshotBytes,
                mimeType: 'application/json',
                description: `Initial content snapshot for Asset ${assetId}`,
            })
            resolvedDocuments = {
                content: {
                    role: 'content',
                    blobHash: snapshotBlob.blobHash,
                    version: 0,
                    schemaVersion: PROSEMIRROR_SCHEMA_VERSION,
                    byteSize: snapshotBytes.byteLength,
                    updatedAt: now,
                },
            }
        }

        const catalogReference: AssetReference = {
            assetId,
            referenceKey: buildAssetCatalogReferenceKey(scope, scopeOwnerId),
            type: 'catalog',
            scope,
            scopeOwnerId,
            createdAt: now,
            updatedAt: now,
        }
        const initialWorkspaceReference = workspaceReference?.workspaceId
            ? {
                assetId,
                referenceKey: buildAssetWorkspaceReferenceKey(workspaceReference.workspaceId),
                type: 'workspace' as const,
                workspaceId: workspaceReference.workspaceId,
                nodeIds: [...new Set(
                    // Archive placement IDs have already been validated and remapped across every imported canvas.
                    importedFromAssetId
                        ? workspaceReference.nodeIds ?? []
                        : (workspaceReference.nodeIds ?? []).map(nodeId => canvasReferenceNodeId(workspaceReference.workspaceId!, nodeId)),
                )],
                surfaceIds: [...new Set(workspaceReference.surfaceIds ?? [])],
                createdAt: now,
                updatedAt: now,
            }
            : undefined

        if (
            initialWorkspaceReference
            && (initialWorkspaceReference.workspaceId !== originWorkspaceId
                || (initialWorkspaceReference.nodeIds.length === 0 && initialWorkspaceReference.surfaceIds.length === 0))
        )
            throw new Error('INVALID_INITIAL_WORKSPACE_REFERENCE')

        const asset: Asset = {
            assetId,
            organizationId,
            title: title.trim(),
            scope,
            scopeOwnerId,
            originWorkspaceId,
            ownerUserId,
            documents: resolvedDocuments,
            ...(conversationRuntime ? { conversationRuntime } : {}),
            ...(artifactRevisionState ? { artifactRevisionState } : {}),
            ...(media ? { media } : {}),
            ...(composition ? { composition } : {}),
            ...(artifact ? { artifact } : {}),
            ...(lineage ? { lineage } : {}),
            ...(generatedOutputReview ? { generatedOutputReview } : {}),
            ...(descriptor ? { descriptor } : {}),
            depictionMedium,
            subjectIdentity: structuredClone(subjectIdentity),
            states: states ?? {
                lifecycle: media ? 'creating' : 'active',
                media: media ? 'processing' : 'none',
                conversation: resolvedDocuments.conversation ? 'idle' : 'none',
                provenance: resolvedDocuments.provenance ? 'sealed' : 'none',
            },
            referenceCount: initialWorkspaceReference ? 2 : 1,
            revision: 1,
            ...(importedFromAssetId ? { importedFromAssetId } : {}),
            createdAt: now,
            updatedAt: now,
        }
        assertAssetComponents(asset)
        const ownerAccess: AssetAccessList = {
            assetId,
            principalId: ownerUserId,
            accessLevel: ACCESS_LEVEL.OWNER,
            createdAt: now,
            updatedAt: now,
        }
        const blobReferences = await buildAssetBlobReferences(asset)

        return {
            asset,
            operations: [
                {
                    type: 'update',
                    tableName: getDynamoDbTableStageName(
                        'WORKSPACES',
                        ORG_NAME,
                        STAGE,
                    ),
                    key: { workspaceId: originWorkspaceId },
                    updateExpression: 'SET #updatedAt = #updatedAt',
                    conditionExpression: '#organizationId = :organizationId AND attribute_not_exists(#deletingAt)',
                    expressionAttributeNames: {
                        '#updatedAt': 'updatedAt',
                        '#organizationId': 'organizationId',
                        '#deletingAt': 'deletingAt',
                    },
                    expressionAttributeValues: { ':organizationId': organizationId },
                },
                {
                    type: 'put',
                    tableName: assetsTableName(),
                    item: asset,
                    conditionExpression: 'attribute_not_exists(#assetId)',
                    expressionAttributeNames: { '#assetId': 'assetId' },
                },
                {
                    type: 'put',
                    tableName: assetsMetaTableName(),
                    item: buildAssetMeta(asset),
                },
                ...(buildAssetSearchRecord(asset)
                    ? [{
                        type: 'put' as const,
                        tableName: assetsSearchTableName(),
                        item: buildAssetSearchRecord(asset)!,
                    }]
                    : []),
                {
                    type: 'put',
                    tableName: assetsAccessListTableName(),
                    item: ownerAccess,
                },
                {
                    type: 'put',
                    tableName: assetReferencesTableName(),
                    item: catalogReference,
                },
                ...(initialWorkspaceReference
                    ? [{
                        type: 'put' as const,
                        tableName: assetReferencesTableName(),
                        item: initialWorkspaceReference,
                    }]
                    : []),
                ...blobReferences,
            ],
        }
    },
    get: async ({
        assetId,
        requester,
        origin,
    }: {
        assetId: string
        requester: AssetRequesterContext
        origin?: string
    }): Promise<Asset | { error: string }> => await getAuthorizedAsset({
        assetId,
        requester,
        origin,
    }),
    listAvailable: async ({
        scopeAndOwners,
        principalId,
        organizationIds,
        limit = 25,
        cursor,
        primaryCategory,
    }: {
        scopeAndOwners: string[]
        principalId: string
        organizationIds: string[]
        limit?: number
        cursor?: string
        primaryCategory?: AssetPrimaryCategory
    }): Promise<{
        items: AssetMeta[]
        cursor?: string
    }> => {
        const pageSize = Math.min(
            Math.max(limit, 1),
            100,
        )
        const allowedOrganizationIds = new Set(organizationIds)
        const partitions = [...new Set([
            ...scopeAndOwners,
            buildAssetPrincipalScopeKey(principalId),
        ])]
        const decoded = decodeCursor(cursor)
        const fetchLimit = Math.min(
            Math.max(pageSize * 2, 25),
            100,
        )
        const pages = await Promise.all(
            partitions.map(async scopeAndOwner => {
                const result = await dynamoDBService.queryItems({
                    tableName: assetsMetaTableName(),
                    indexName: 'updatedAt',
                    keyConditions: { scopeAndOwner },
                    limit: fetchLimit,
                    scanIndexForward: false,
                    consistentRead: true,
                    exclusiveStartKey: decoded.partitions[scopeAndOwner],
                    origin: `Asset.listAvailable(${scopeAndOwner})`,
                })

                return {
                    scopeAndOwner,
                    items: (result?.items ?? []) as AssetMeta[],
                    lastEvaluatedKey: result?.lastEvaluatedKey as Record<string, unknown> | undefined,
                }
            }),
        )
        const merged = pages.flatMap(
            page => page.items.map(
                item => ({
                    item,
                    partition: page.scopeAndOwner,
                }),
            ),
        )
            .sort((left, right) => right.item.updatedAt - left.item.updatedAt || left.item.assetId.localeCompare(right.item.assetId))

        const items: AssetMeta[] = []
        const seen = new Set<string>()
        const nextPartitions = { ...decoded.partitions }
        let stoppedBeforeEnd = false

        for (const entry of merged) {
            const isDuplicate = seen.has(entry.item.assetId)

            if (
                items.length >= pageSize
                && !isDuplicate
            ) {
                stoppedBeforeEnd = true

                break
            }

            nextPartitions[entry.partition] = {
                scopeAndOwner: entry.item.scopeAndOwner,
                assetId: entry.item.assetId,
                updatedAt: entry.item.updatedAt,
            }

            if (!allowedOrganizationIds.has(entry.item.organizationId))
                continue

            if (entry.item.lifecycleStatus === 'deleting')
                continue

            if (
                primaryCategory
                && entry.item.primaryCategory !== primaryCategory
            )
                continue

            if (isDuplicate)
                continue

            seen.add(entry.item.assetId)
            items.push(entry.item)
        }

        const hasMore = stoppedBeforeEnd || pages.some(page => page.lastEvaluatedKey)

        return {
            items,
            ...(hasMore ? { cursor: encodeCursor({ partitions: nextPartitions }) } : {}),
        }
    },
    searchAvailable: async ({
        scopeAndOwners,
        principalId,
        organizationIds,
        query = '',
        categories = ['image', 'video', 'audio', 'document'],
        limit = 20,
        cursor,
    }: {
        scopeAndOwners: string[]
        principalId: string
        organizationIds: string[]
        query?: string
        categories?: Array<Exclude<AssetPrimaryCategory, 'conversation'>>
        limit?: number
        cursor?: string
    }): Promise<{
        items: AssetSearchRecord[]
        cursor?: string
    }> => {
        if (
            !Number.isSafeInteger(limit)
            || limit < 1
            || limit > 20
        )
            throw new Error('INVALID_ASSET_SEARCH_LIMIT')

        if (
            categories.length === 0
            || categories.some(category => !['image', 'video', 'audio', 'document', 'capabilityArtifact'].includes(category))
        )
            throw new Error('INVALID_ASSET_SEARCH_CATEGORY')

        const normalizedQuery = normalizeAssetTitle(query)
        const uniqueCategories = [...new Set(categories)]
        const partitions = [...new Set([
            ...scopeAndOwners,
            buildAssetPrincipalScopeKey(principalId),
        ])]
        const allowedCursorKeys = new Map(
            partitions.flatMap(
                partition =>
                    uniqueCategories.map(
                        category =>
                            [
                                `${partition}|${category}`,
                                {
                                    scopeAndOwner: partition,
                                    searchPrefix: `${category}#${normalizedQuery}`,
                                },
                            ] as const,
                    ),
            ),
        )
        const decoded = decodeSearchCursor(
            cursor,
            normalizedQuery,
            uniqueCategories,
            allowedCursorKeys,
        )
        const bufferedRows = await Promise.all(
            (decoded.buffered ?? []).map(
                async key =>
                    await dynamoDBService.getItem({
                        tableName: assetsSearchTableName(),
                        key,
                        consistentRead: true,
                        origin: 'Asset.searchAvailable.buffered',
                    }) as AssetSearchRecord | undefined,
            ),
        )
        const requests = partitions.flatMap(
            partition =>
                uniqueCategories.map(async category => {
                    const cursorKey = `${partition}|${category}`

                    if (decoded.completed?.includes(cursorKey))
                        return {
                            cursorKey,
                            items: [] as AssetSearchRecord[],
                            completed: true,
                            lastKey: undefined,
                        }

                    const result = await dynamoDBService.queryItems({
                        tableName: assetsSearchTableName(),
                        keyConditions: { scopeAndOwner: partition },
                        sortKeyCondition: {
                            key: 'searchKey',
                            operator: 'begins_with',
                            value: `${category}#${normalizedQuery}`,
                        },
                        exclusiveStartKey: decoded.partitions[cursorKey],
                        limit,
                        scanIndexForward: true,
                        consistentRead: true,
                        origin: `Asset.searchAvailable(${cursorKey})`,
                    })

                    return {
                        cursorKey,
                        items: (result?.items ?? []) as AssetSearchRecord[],
                        completed: !result?.lastEvaluatedKey,
                        lastKey: result?.lastEvaluatedKey as Record<string, unknown> | undefined,
                    }
                }),
        )
        const pages = await Promise.all(requests)
        const allowedOrganizationIds = new Set(organizationIds)
        const candidates = bufferedRows.filter((row): row is AssetSearchRecord => row !== undefined)
        const nextPartitions: Record<string, Record<string, unknown>> = {}
        const completed = new Set(decoded.completed ?? [])

        for (const page of pages) {
            candidates.push(...page.items)

            if (page.lastKey)
                nextPartitions[page.cursorKey] = page.lastKey

            if (page.completed)
                completed.add(page.cursorKey)
        }

        const byAssetId = new Map<string, AssetSearchRecord>()

        for (const item of candidates) {
            if (
                !allowedOrganizationIds.has(item.organizationId)
                || item.lifecycleStatus !== 'active'
                || (!['document', 'capabilityArtifact'].includes(item.primaryCategory)
                    && !['ready', 'degraded'].includes(item.mediaStatus))
            )
                continue

            const existing = byAssetId.get(item.assetId)

            if (
                !existing
                || item.scopeAndOwner.startsWith('principal#')
            )
                byAssetId.set(item.assetId, item)
        }

        const sorted = [...byAssetId.values()].sort(
            (left, right) =>
                left.normalizedTitle.localeCompare(right.normalizedTitle)
                || right.updatedAt - left.updatedAt
                || left.assetId.localeCompare(right.assetId),
        )
        const items = sorted.slice(0, limit)
        const buffered = sorted.slice(limit)
        const hasMore = Object.keys(nextPartitions).length > 0 || buffered.length > 0

        return {
            items,
            ...(hasMore
                ? {
                    cursor: Buffer.from(
                        JSON.stringify(
                            {
                                partitions: nextPartitions,
                                query: normalizedQuery,
                                categories: uniqueCategories,
                                completed: [...completed],
                                ...(buffered.length
                                    ? {
                                        buffered: buffered.map(
                                            ({
                                                scopeAndOwner,
                                                searchKey,
                                            }) => ({
                                                scopeAndOwner,
                                                searchKey,
                                            }),
                                        ),
                                    }
                                    : {}),
                            } satisfies AssetSearchCursor,
                        ),
                        'utf8',
                    ).toString('base64url'),
                }
                : {}),
        }
    },
    updateMetadata: async ({
        withWrite,
        companionOperations = [],
        assetId,
        requester,
        expectedRevision,
        title,
        descriptor,
        depictionMedium,
    }: {
        assetId: string
        requester: AssetRequesterContext
        expectedRevision: number
        title?: string
        descriptor?: Asset['descriptor']
        depictionMedium?: Asset['depictionMedium']
        withWrite?: <T>(write: () => Promise<T>) => Promise<T>
        companionOperations?: TransactOperation[]
    }): Promise<Asset | { error: string }> => {
        const authorized = await getAuthorizedAsset({
            assetId,
            requester,
        })

        if ('error' in authorized)
            return authorized

        if (!await canEditAssetMetadata(authorized, requester))
            return { error: 'PERMISSION_DENIED' }

        if (authorized.revision !== expectedRevision)
            return { error: 'REVISION_CONFLICT' }

        if (
            title !== undefined
            && !title.trim()
        )
            return { error: 'TITLE_REQUIRED' }

        if (
            descriptor !== undefined
            && !isValidDescriptor(descriptor)
        )
            return { error: 'INVALID_DESCRIPTOR' }

        if (
            depictionMedium !== undefined
            && !DEPICTION_MEDIA.includes(depictionMedium)
        )
            return { error: 'INVALID_DEPICTION_MEDIUM' }

        const now = Date.now()
        const next: Asset = {
            ...authorized,
            ...(title !== undefined ? { title: title.trim() } : {}),
            ...(descriptor !== undefined ? { descriptor } : {}),
            ...(depictionMedium !== undefined ? { depictionMedium } : {}),
            revision: authorized.revision + 1,
            updatedAt: now,
        }
        const write = async () => await dynamoDBService.transactWrite({
            operations: [
                {
                    type: 'update',
                    tableName: assetsTableName(),
                    key: { assetId },
                    updates: {
                        title: next.title,
                        ...(descriptor !== undefined ? { descriptor } : {}),
                        ...(depictionMedium !== undefined ? { depictionMedium } : {}),
                        revision: next.revision,
                        updatedAt: now,
                    },
                    conditionExpression: '#revision = :expectedRevision',
                    expressionAttributeNames: { '#revision': 'revision' },
                    expressionAttributeValues: { ':expectedRevision': expectedRevision },
                },
                ...await buildChangedAssetSearchKeyDeletes(authorized, next),
                ...await buildAssetProjectionOperations(next),
                ...companionOperations,
            ],
            origin: 'Asset.updateMetadata',
        })

        if (withWrite)
            await withWrite(write)
        else
            await write()

        publishAssetEvent(NATS_SUBJECTS.ASSET_SUBJECTS.EVENTS.UPDATED, next)

        return next
    },
    updateGeneratedOutputReview: async ({
        assetId,
        requester,
        status,
        supersededByAssetId,
        regenerationMode,
    }: {
        assetId: string
        requester: AssetRequesterContext
        status: 'accepted' | 'superseded'
        supersededByAssetId?: string
        regenerationMode?: 'existing-prompt' | 'regenerate-prompt'
    }): Promise<Asset | { error: string }> => {
        const authorized = await getAuthorizedAsset({
            assetId,
            requester,
        })

        if ('error' in authorized)
            return authorized

        if (!await canEditAssetMetadata(authorized, requester))
            return { error: 'PERMISSION_DENIED' }

        if (!authorized.lineage)
            return { error: 'NOT_GENERATED_OUTPUT' }

        if (authorized.generatedOutputReview?.status === status)
            return authorized

        if (authorized.generatedOutputReview?.status === 'accepted')
            return { error: 'ACCEPTED_OUTPUT_IMMUTABLE' }

        if (status === 'accepted') {
            const outputReady = authorized.artifact
                ? Boolean(authorized.documents.capabilityArtifact)
                : authorized.media?.renditions.original?.status === 'ready'

            if (!outputReady)
                return { error: 'GENERATED_OUTPUT_NOT_READY' }

            if (
                !authorized.documents.provenance
                || authorized.states.provenance !== 'sealed'
            )
                return { error: 'GENERATED_OUTPUT_PROVENANCE_NOT_READY' }
        }

        const now = Date.now()
        const generatedOutputReview = status === 'accepted'
            ? {
                status,
                acceptedAt: now,
                acceptedBy: requester.userId,
            } as const
            : {
                status,
                supersededAt: now,
                ...(supersededByAssetId ? { supersededByAssetId } : {}),
                ...(regenerationMode ? { regenerationMode } : {}),
            } as const
        const next: Asset = {
            ...authorized,
            generatedOutputReview,
            revision: authorized.revision + 1,
            updatedAt: now,
        }
        await dynamoDBService.transactWrite({
            operations: [
                {
                    type: 'update',
                    tableName: assetsTableName(),
                    key: { assetId },
                    updates: {
                        generatedOutputReview,
                        revision: next.revision,
                        updatedAt: now,
                    },
                    conditionExpression: '#revision = :expectedRevision',
                    expressionAttributeNames: { '#revision': 'revision' },
                    expressionAttributeValues: { ':expectedRevision': authorized.revision },
                },
                ...await buildAssetProjectionOperations(next),
            ],
            origin: 'Asset.updateGeneratedOutputReview',
        })
        publishAssetEvent(NATS_SUBJECTS.ASSET_SUBJECTS.EVENTS.UPDATED, next)

        return next
    },
    changeScope: async ({
        assetId,
        requester,
        expectedRevision,
        scope,
        scopeOwnerId,
    }: {
        assetId: string
        requester: AssetRequesterContext
        expectedRevision: number
        scope: AssetScope
        scopeOwnerId: string
    }): Promise<Asset | { error: string }> => {
        const authorized = await getAuthorizedAsset({
            assetId,
            requester,
        })

        if ('error' in authorized)
            return authorized

        if (authorized.ownerUserId !== requester.userId)
            return { error: 'PERMISSION_DENIED' }

        if (authorized.revision !== expectedRevision)
            return { error: 'REVISION_CONFLICT' }

        if (
            authorized.scope === scope
            && authorized.scopeOwnerId === scopeOwnerId
        )
            return authorized

        if (
            scope === 'organization'
            && scopeOwnerId !== authorized.organizationId
        )
            return { error: 'INVALID_SCOPE_OWNER' }

        if (
            scope === 'user'
            && scopeOwnerId !== authorized.ownerUserId
        )
            return { error: 'INVALID_SCOPE_OWNER' }

        if (scope === 'workspace') {
            if (!requester.editableWorkspaceIds.includes(scopeOwnerId))
                return { error: 'INVALID_SCOPE_OWNER' }

            const targetWorkspace = await dynamoDBService.getItem({
                tableName: getDynamoDbTableStageName(
                    'WORKSPACES',
                    ORG_NAME,
                    STAGE,
                ),
                key: { workspaceId: scopeOwnerId },
                consistentRead: true,
                origin: 'Asset.changeScope.validateTargetWorkspace',
            }) as {
                organizationId?: string
                deletingAt?: number
            } | undefined

            if (
                !targetWorkspace
                || targetWorkspace.organizationId !== authorized.organizationId
                || targetWorkspace.deletingAt
            )
                return { error: 'INVALID_SCOPE_OWNER' }
        }

        const references = await listReferences(assetId)
        const referencedWorkspaceIds = references.filter(reference => reference.type === 'workspace' && reference.workspaceId).map(
            reference => reference.workspaceId!,
        )

        if (
            scope === 'workspace'
            && referencedWorkspaceIds.some(workspaceId => workspaceId !== scopeOwnerId)
        )
            return { error: 'SCOPE_WOULD_BREAK_REFERENCE' }

        if (scope === 'user') {
            const allowedWorkspaces = new Set(requester.workspaceIds)

            if (referencedWorkspaceIds.some(workspaceId => !allowedWorkspaces.has(workspaceId)))
                return { error: 'SCOPE_WOULD_BREAK_REFERENCE' }
        }

        if (scope === 'organization') {
            const workspaces = await Promise.all(
                referencedWorkspaceIds.map(
                    async workspaceId =>
                        await dynamoDBService.getItem({
                            tableName: getDynamoDbTableStageName(
                                'WORKSPACES',
                                ORG_NAME,
                                STAGE,
                            ),
                            key: { workspaceId },
                            consistentRead: true,
                            origin: 'Asset.changeScope.validateOrganizationWorkspace',
                        }) as { organizationId?: string } | undefined,
                ),
            )

            if (workspaces.some(workspace => workspace?.organizationId !== scopeOwnerId))
                return { error: 'SCOPE_WOULD_BREAK_REFERENCE' }
        }

        const now = Date.now()
        const next: Asset = {
            ...authorized,
            scope,
            scopeOwnerId,
            revision: authorized.revision + 1,
            updatedAt: now,
        }
        const oldScopeKey = buildAssetScopeAndOwnerKey(authorized.scope, authorized.scopeOwnerId)
        const oldSearchRecord = buildAssetSearchRecord(authorized, oldScopeKey)
        const oldCatalogKey = buildAssetCatalogReferenceKey(authorized.scope, authorized.scopeOwnerId)
        const oldCatalogReference = references.find(reference => reference.referenceKey === oldCatalogKey)

        if (!oldCatalogReference)
            return { error: 'ASSET_NOT_CATALOGED' }

        const newCatalogReference: AssetReference = {
            assetId,
            referenceKey: buildAssetCatalogReferenceKey(scope, scopeOwnerId),
            type: 'catalog',
            scope,
            scopeOwnerId,
            createdAt: oldCatalogReference.createdAt,
            updatedAt: now,
        }

        await dynamoDBService.transactWrite({
            operations: [
                {
                    type: 'update',
                    tableName: assetsTableName(),
                    key: { assetId },
                    updates: {
                        scope,
                        scopeOwnerId,
                        revision: next.revision,
                        updatedAt: now,
                    },
                    conditionExpression: '#revision = :expectedRevision',
                    expressionAttributeNames: { '#revision': 'revision' },
                    expressionAttributeValues: { ':expectedRevision': expectedRevision },
                },
                {
                    type: 'delete',
                    tableName: assetsMetaTableName(),
                    key: {
                        scopeAndOwner: oldScopeKey,
                        assetId,
                    },
                },
                ...(oldSearchRecord
                    ? [{
                        type: 'delete' as const,
                        tableName: assetsSearchTableName(),
                        key: {
                            scopeAndOwner: oldScopeKey,
                            searchKey: oldSearchRecord.searchKey,
                        },
                    }]
                    : []),
                ...await buildAssetProjectionOperations(next, { includeBaseScope: true }),
                {
                    type: 'delete',
                    tableName: assetReferencesTableName(),
                    key: {
                        assetId,
                        referenceKey: oldCatalogKey,
                    },
                },
                {
                    type: 'put',
                    tableName: assetReferencesTableName(),
                    item: newCatalogReference,
                },
            ],
            origin: 'Asset.changeScope',
        })
        publishAssetEvent(NATS_SUBJECTS.ASSET_SUBJECTS.EVENTS.UPDATED, next)

        return next
    },
    grantAccess: async ({
        assetId,
        requester,
        principalId,
        accessLevel,
    }: {
        assetId: string
        requester: AssetRequesterContext
        principalId: string
        accessLevel: 'viewer' | 'editor'
    }): Promise<AssetAccessList | { error: string }> => {
        const authorized = await getAuthorizedAsset({
            assetId,
            requester,
        })

        if ('error' in authorized)
            return authorized

        if (authorized.ownerUserId !== requester.userId)
            return { error: 'PERMISSION_DENIED' }

        if (principalId === authorized.ownerUserId)
            return { error: 'PERMISSION_DENIED' }

        const now = Date.now()
        const existing = await getAccess(assetId, principalId)
        const next: Asset = {
            ...authorized,
            revision: authorized.revision + 1,
            updatedAt: now,
        }
        const grant: AssetAccessList = {
            assetId,
            principalId,
            accessLevel,
            createdAt: existing?.createdAt ?? now,
            updatedAt: now,
        }
        const projectionOperations = await buildAssetProjectionOperations(next)

        if (
            !existing
            && projectionOperations.length >= MAX_ASSET_PROJECTION_SCOPES * 2
        )
            return { error: 'ASSET_PROJECTION_LIMIT_EXCEEDED' }

        await dynamoDBService.transactWrite({
            operations: [
                {
                    type: 'update',
                    tableName: assetsTableName(),
                    key: { assetId },
                    updates: {
                        revision: next.revision,
                        updatedAt: now,
                    },
                    conditionExpression: '#revision = :expectedRevision',
                    expressionAttributeNames: { '#revision': 'revision' },
                    expressionAttributeValues: { ':expectedRevision': authorized.revision },
                },
                {
                    type: 'put',
                    tableName: assetsAccessListTableName(),
                    item: grant,
                    conditionExpression: existing ? '#updatedAt = :expectedUpdatedAt' : 'attribute_not_exists(#principalId)',
                    expressionAttributeNames: existing
                        ? { '#updatedAt': 'updatedAt' }
                        : { '#principalId': 'principalId' },
                    ...(existing ? { expressionAttributeValues: { ':expectedUpdatedAt': existing.updatedAt } } : {}),
                },
                ...projectionOperations,
                ...(!existing
                    ? [{
                        type: 'put',
                        tableName: assetsMetaTableName(),
                        item: buildAssetMeta(
                            next,
                            buildAssetPrincipalScopeKey(principalId),
                        ),
                    } as TransactOperation]
                    : []),
                ...(!existing
                    && buildAssetSearchRecord(
                        next,
                        buildAssetPrincipalScopeKey(principalId),
                    )
                    ? [{
                        type: 'put',
                        tableName: assetsSearchTableName(),
                        item: buildAssetSearchRecord(
                            next,
                            buildAssetPrincipalScopeKey(principalId),
                        )!,
                    } as TransactOperation]
                    : []),
            ],
            origin: 'Asset.grantAccess',
        })
        publishAssetEvent(NATS_SUBJECTS.ASSET_SUBJECTS.EVENTS.UPDATED, next)

        return grant
    },
    revokeAccess: async ({
        assetId,
        requester,
        principalId,
    }: {
        assetId: string
        requester: AssetRequesterContext
        principalId: string
    }): Promise<{ success: true } | { error: string }> => {
        const authorized = await getAuthorizedAsset({
            assetId,
            requester,
        })

        if ('error' in authorized)
            return authorized

        if (
            authorized.ownerUserId !== requester.userId
            || principalId === authorized.ownerUserId
        )
            return { error: 'PERMISSION_DENIED' }

        const existing = await getAccess(assetId, principalId)

        if (!existing)
            return { success: true }

        const now = Date.now()
        const next: Asset = {
            ...authorized,
            revision: authorized.revision + 1,
            updatedAt: now,
        }
        await dynamoDBService.transactWrite({
            operations: [
                {
                    type: 'update',
                    tableName: assetsTableName(),
                    key: { assetId },
                    updates: {
                        revision: next.revision,
                        updatedAt: now,
                    },
                    conditionExpression: '#revision = :expectedRevision',
                    expressionAttributeNames: { '#revision': 'revision' },
                    expressionAttributeValues: { ':expectedRevision': authorized.revision },
                },
                {
                    type: 'delete',
                    tableName: assetsAccessListTableName(),
                    key: {
                        assetId,
                        principalId,
                    },
                    conditionExpression: '#updatedAt = :expectedUpdatedAt',
                    expressionAttributeNames: { '#updatedAt': 'updatedAt' },
                    expressionAttributeValues: { ':expectedUpdatedAt': existing.updatedAt },
                },
                {
                    type: 'delete',
                    tableName: assetsMetaTableName(),
                    key: {
                        scopeAndOwner: buildAssetPrincipalScopeKey(principalId),
                        assetId,
                    },
                },
                ...(buildAssetSearchRecord(
                    next,
                    buildAssetPrincipalScopeKey(principalId),
                )
                    ? [{
                        type: 'delete' as const,
                        tableName: assetsSearchTableName(),
                        key: {
                            scopeAndOwner: buildAssetPrincipalScopeKey(principalId),
                            searchKey: buildAssetSearchRecord(
                                next,
                                buildAssetPrincipalScopeKey(principalId),
                            )!.searchKey,
                        },
                    }]
                    : []),
                ...await buildAssetProjectionOperations(next, { excludePrincipalIds: [principalId] }),
            ],
            origin: 'Asset.revokeAccess',
        })
        publishAssetEvent(NATS_SUBJECTS.ASSET_SUBJECTS.EVENTS.UPDATED, next)

        return { success: true }
    },
    acquireLease: async ({
        assetId,
        workspaceId,
        holderId,
        requester,
        legacyConversation = false,
    }: {
        assetId: string
        workspaceId: string
        holderId: string
        requester: AssetRequesterContext
        legacyConversation?: boolean
    }): Promise<Asset['editLease'] | { error: string }> => {
        if (!holderId)
            return { error: 'LEASE_HOLDER_REQUIRED' }

        for (let attempt = 0; attempt < 5; attempt += 1) {
            const authorized = await getAuthorizedAsset({
                assetId,
                requester,
            })

            if ('error' in authorized)
                return authorized

            if (!await canEditAsset({
                asset: authorized,
                requester,
                workspaceId,
            }))
                return { error: 'PERMISSION_DENIED' }

            if (
                legacyConversation
                && authorized.conversationRuntime !== undefined
            )
                return { error: 'CONVERSATION_TRANSCRIPT_IS_SERVER_MANAGED' }

            const now = Date.now()
            const current = authorized.editLease

            if (
                current
                && current.expiresAt > now
                && current.workspaceId !== workspaceId
            )
                return { error: 'LEASE_HELD' }

            const expiresAt = now + ASSET_EDIT_LEASE_DURATION_MS
            const activeHolders = current?.workspaceId === workspaceId
                && current.expiresAt > now
                ? current.holders.filter(holder => holder.expiresAt > now && holder.holderId !== holderId)
                : []
            const editLease: NonNullable<Asset['editLease']> = {
                workspaceId,
                leaseId: current?.workspaceId === workspaceId
                    && current.expiresAt > now
                    ? current.leaseId
                    : uuid(),
                holders: [...activeHolders, {
                    holderId,
                    userId: requester.userId,
                    expiresAt,
                }],
                acquiredAt: current?.workspaceId === workspaceId
                    && current.expiresAt > now
                    ? current.acquiredAt
                    : now,
                renewedAt: now,
                expiresAt,
            }

            try {
                await updateAccountItem({
                    tableName: assetsTableName(),
                    key: { assetId },
                    updateExpression: 'SET #editLease = :editLease',
                    conditionExpression: [
                        current ? '#editLease = :expectedEditLease' : 'attribute_not_exists(#editLease)',
                        ...(legacyConversation ? ['attribute_not_exists(#runtime)'] : []),
                    ].join(' AND '),
                    expressionAttributeNames: {
                        '#editLease': 'editLease',
                        ...(legacyConversation ? { '#runtime': 'conversationRuntime' } : {}),
                    },
                    expressionAttributeValues: {
                        ':editLease': editLease,
                        ...(current ? { ':expectedEditLease': current } : {}),
                    },
                    logConditionalCheckFailures: false,
                    origin: 'Asset.acquireLease',
                })

                return editLease
            } catch (error) {
                if (!isTransactionConditionalCheckFailure(error))
                    throw error
            }
        }

        return { error: 'LEASE_CONFLICT' }
    },
    renewLease: async ({
        assetId,
        workspaceId,
        leaseId,
        holderId,
        legacyConversation = false,
    }: {
        assetId: string
        workspaceId: string
        leaseId: string
        holderId: string
        legacyConversation?: boolean
    }): Promise<Asset['editLease'] | { error: string }> => {
        for (let attempt = 0; attempt < 5; attempt += 1) {
            const asset = await getAssetRecord(assetId)
            const now = Date.now()
            const current = asset?.editLease

            if (
                !asset
                || asset.states.lifecycle === 'deleting'
                || !current
                || current.workspaceId !== workspaceId
                || current.leaseId !== leaseId
                || current.expiresAt <= now
                || !current.holders.some(holder => holder.holderId === holderId && holder.expiresAt > now)
            )
                return { error: 'LEASE_INVALID' }

            if (
                legacyConversation
                && asset.conversationRuntime !== undefined
            )
                return { error: 'CONVERSATION_TRANSCRIPT_IS_SERVER_MANAGED' }

            const holderExpiresAt = now + ASSET_EDIT_LEASE_DURATION_MS
            const holders = current.holders.filter(holder => holder.expiresAt > now && holder.holderId !== holderId)
                .concat({
                    ...current.holders.find(holder => holder.holderId === holderId),
                    holderId,
                    expiresAt: holderExpiresAt,
                })
            const editLease: NonNullable<Asset['editLease']> = {
                ...current,
                holders,
                renewedAt: now,
                expiresAt: Math.max(...holders.map(holder => holder.expiresAt)),
            }

            try {
                await updateAccountItem({
                    tableName: assetsTableName(),
                    key: { assetId },
                    updateExpression: 'SET #editLease = :editLease',
                    conditionExpression: legacyConversation
                        ? '#editLease = :expectedEditLease AND attribute_not_exists(#runtime)'
                        : '#editLease = :expectedEditLease',
                    expressionAttributeNames: {
                        '#editLease': 'editLease',
                        ...(legacyConversation ? { '#runtime': 'conversationRuntime' } : {}),
                    },
                    expressionAttributeValues: {
                        ':editLease': editLease,
                        ':expectedEditLease': current,
                    },
                    logConditionalCheckFailures: false,
                    origin: 'Asset.renewLease',
                })

                return editLease
            } catch (error) {
                if (!isTransactionConditionalCheckFailure(error))
                    throw error
            }
        }

        return { error: 'LEASE_CONFLICT' }
    },
    releaseLease: async ({
        assetId,
        workspaceId,
        leaseId,
        holderId,
    }: {
        assetId: string
        workspaceId: string
        leaseId: string
        holderId: string
    }): Promise<{ success: true } | { error: string }> => {
        for (let attempt = 0; attempt < 5; attempt += 1) {
            const asset = await getAssetRecord(assetId)
            const current = asset?.editLease

            if (!current)
                return { success: true }

            if (
                current.workspaceId !== workspaceId
                || current.leaseId !== leaseId
            )
                return { error: 'LEASE_INVALID' }

            if (!current.holders.some(holder => holder.holderId === holderId))
                return { success: true }

            const now = Date.now()
            const holders = current.holders.filter(holder => holder.holderId !== holderId && holder.expiresAt > now)

            try {
                await updateAccountItem({
                    tableName: assetsTableName(),
                    key: { assetId },
                    updateExpression: holders.length > 0 ? 'SET #editLease = :editLease' : 'REMOVE #editLease',
                    conditionExpression: '#editLease = :expectedEditLease',
                    expressionAttributeNames: { '#editLease': 'editLease' },
                    expressionAttributeValues: {
                        ':expectedEditLease': current,
                        ...(holders.length > 0
                            ? {
                                ':editLease': {
                                    ...current,
                                    holders,
                                    renewedAt: now,
                                    expiresAt: Math.max(...holders.map(holder => holder.expiresAt)),
                                },
                            }
                            : {}),
                    },
                    logConditionalCheckFailures: false,
                    origin: 'Asset.releaseLease',
                })

                return { success: true }
            } catch (error) {
                if (!isTransactionConditionalCheckFailure(error))
                    throw error
            }
        }

        return { error: 'LEASE_CONFLICT' }
    },
    updateConversationStateSystem: async ({
        assetId,
        organizationId,
        conversation,
        expectedConversation,
    }: {
        assetId: string
        organizationId: string
        conversation: Asset['states']['conversation']
        expectedConversation?: Asset['states']['conversation']
    }): Promise<Asset> => {
        for (let attempt = 0; attempt < 5; attempt += 1) {
            const asset = await getAssetRecord(assetId)

            if (
                !asset
                || asset.organizationId !== organizationId
                || !asset.documents.conversation
            )
                throw new Error('CONVERSATION_ASSET_NOT_FOUND')

            if (asset.states.lifecycle === 'deleting')
                throw new Error('CONVERSATION_ASSET_NOT_FOUND')

            if (asset.conversationRuntime !== undefined)
                throw new Error('CONVERSATION_TRANSCRIPT_IS_SERVER_MANAGED')

            if (
                expectedConversation
                && asset.states.conversation !== expectedConversation
            )
                return asset

            if (asset.states.conversation === conversation)
                return asset

            const now = Date.now()
            const next: Asset = {
                ...asset,
                states: {
                    ...asset.states,
                    conversation,
                },
                revision: asset.revision + 1,
                updatedAt: now,
            }

            try {
                await dynamoDBService.transactWrite({
                    operations: [
                        {
                            type: 'update',
                            tableName: assetsTableName(),
                            key: { assetId },
                            updates: {
                                states: next.states,
                                revision: next.revision,
                                updatedAt: now,
                            },
                            conditionExpression: expectedConversation
                                ? '#revision = :expectedRevision AND attribute_not_exists(#runtime) AND #states.#conversation = :expectedConversation'
                                : '#revision = :expectedRevision AND attribute_not_exists(#runtime)',
                            expressionAttributeNames: {
                                '#revision': 'revision',
                                '#runtime': 'conversationRuntime',
                                ...(expectedConversation ? {
                                    '#states': 'states',
                                    '#conversation': 'conversation',
                                } : {}),
                            },
                            expressionAttributeValues: {
                                ':expectedRevision': asset.revision,
                                ...(expectedConversation ? { ':expectedConversation': expectedConversation } : {}),
                            },
                        },
                        ...await buildAssetProjectionOperations(next),
                    ],
                    logConditionalCheckFailures: false,
                    origin: 'Asset.updateConversationStateSystem',
                })
                publishAssetEvent(NATS_SUBJECTS.ASSET_SUBJECTS.EVENTS.UPDATED, next)

                return next
            } catch (error) {
                if (!isTransactionConditionalCheckFailure(error))
                    throw error
            }
        }

        throw new Error('CONVERSATION_STATE_CONFLICT')
    },
    claimConversationReceivingSystem: async ({
        assetId,
        organizationId,
    }: {
        assetId: string
        organizationId: string
    }): Promise<Asset | { error: 'CONVERSATION_BUSY' | 'CONVERSATION_TRANSCRIPT_IS_SERVER_MANAGED' }> => {
        for (let attempt = 0; attempt < 5; attempt += 1) {
            const asset = await getAssetRecord(assetId)

            if (
                !asset
                || asset.organizationId !== organizationId
                || !asset.documents.conversation
                || asset.states.lifecycle === 'deleting'
            )
                throw new Error('CONVERSATION_ASSET_NOT_FOUND')

            if (asset.conversationRuntime !== undefined)
                return { error: 'CONVERSATION_TRANSCRIPT_IS_SERVER_MANAGED' }

            if (asset.states.conversation === 'receiving')
                return { error: 'CONVERSATION_BUSY' }

            const now = Date.now()
            const next: Asset = {
                ...asset,
                states: {
                    ...asset.states,
                    conversation: 'receiving',
                },
                revision: asset.revision + 1,
                updatedAt: now,
            }

            try {
                await dynamoDBService.transactWrite({
                    operations: [
                        {
                            type: 'update',
                            tableName: assetsTableName(),
                            key: { assetId },
                            updates: {
                                states: next.states,
                                revision: next.revision,
                                updatedAt: now,
                            },
                            conditionExpression: '#revision = :expectedRevision AND attribute_not_exists(#runtime) AND #states.#conversation = :expectedConversation',
                            expressionAttributeNames: {
                                '#revision': 'revision',
                                '#runtime': 'conversationRuntime',
                                '#states': 'states',
                                '#conversation': 'conversation',
                            },
                            expressionAttributeValues: {
                                ':expectedRevision': asset.revision,
                                ':expectedConversation': asset.states.conversation,
                            },
                        },
                        ...await buildAssetProjectionOperations(next),
                    ],
                    logConditionalCheckFailures: false,
                    origin: 'Asset.claimConversationReceivingSystem',
                })
                publishAssetEvent(NATS_SUBJECTS.ASSET_SUBJECTS.EVENTS.UPDATED, next)

                return next
            } catch (error) {
                if (!isTransactionConditionalCheckFailure(error))
                    throw error
            }
        }

        return { error: 'CONVERSATION_BUSY' }
    },
    attachWorkspaceReference: async ({
        assetId,
        workspaceId,
        requester,
        nodeId,
        surfaceId,
        workspaceMutation,
        activateOnAttach = false,
        assertCurrent,
    }: {
        assetId: string
        workspaceId: string
        requester: AssetRequesterContext
        nodeId?: string
        surfaceId?: string
        workspaceMutation?: AssetWorkspaceMutation
        activateOnAttach?: boolean
        assertCurrent?: () => Promise<Extract<TransactOperation, { type: 'check' }> | void>
    }): Promise<AssetReference | { error: string }> => {
        if (
            !nodeId
            && !surfaceId
        )
            return { error: 'PLACEMENT_REQUIRED' }

        if (
            nodeId
            && !workspaceMutation
        )
            return { error: 'CANVAS_MUTATION_REQUIRED' }

        for (let attempt = 0; attempt < 5; attempt += 1) {
            const authorized = await getAuthorizedAsset({
                assetId,
                requester,
            })

            if ('error' in authorized)
                return authorized

            if (!requester.editableWorkspaceIds.includes(workspaceId))
                return { error: 'PERMISSION_DENIED' }

            if (
                authorized.states.lifecycle !== 'active'
                && authorized.states.lifecycle !== 'creating'
            )
                return { error: 'ASSET_NOT_ATTACHABLE' }

            if (
                authorized.scope === 'workspace'
                && authorized.scopeOwnerId !== workspaceId
            )
                return { error: 'SCOPE_DENIES_WORKSPACE' }

            const workspace = await dynamoDBService.getItem({
                tableName: getDynamoDbTableStageName(
                    'WORKSPACES',
                    ORG_NAME,
                    STAGE,
                ),
                key: { workspaceId },
                consistentRead: true,
                origin: 'Asset.attachWorkspaceReference.validateWorkspace',
            }) as {
                organizationId?: string
                deletingAt?: number
            } | undefined

            if (!workspace)
                return { error: 'WORKSPACE_NOT_FOUND' }

            if (workspace.organizationId !== authorized.organizationId)
                return { error: 'ORGANIZATION_BOUNDARY_VIOLATION' }

            if (workspace.deletingAt)
                return { error: 'WORKSPACE_DELETING' }

            const referenceKey = buildAssetWorkspaceReferenceKey(workspaceId)
            const existing = await getReference(assetId, referenceKey)
            const placementId = nodeId ? canvasReferenceNodeId(workspaceId, nodeId) : undefined

            if (
                placementId
                && isEditableDocument(authorized)
                && existing?.nodeIds?.some(id => !id.startsWith(`${currentCanvasId(workspaceId)}#`))
            )
                return { error: 'DOCUMENT_BELONGS_TO_ANOTHER_CANVAS' }

            const documentFences: TransactOperation[] = placementId
                && isEditableDocument(authorized)
                ? [{
                    type: 'check',
                    tableName: getDynamoDbTableStageName(
                        'WORKSPACE_TREE',
                        ORG_NAME,
                        STAGE,
                    ),
                    key: workspaceArtifactKey(workspaceId, assetId),
                    conditionExpression: 'attribute_not_exists(pk)',
                }]
                : []
            const nextNodeIds = [...new Set([
                ...(existing?.nodeIds ?? []),
                ...(placementId ? [placementId] : []),
            ])]
            const nextSurfaceIds = [...new Set([
                ...(existing?.surfaceIds ?? []),
                ...(surfaceId ? [surfaceId] : []),
            ])]
            const referenceUnchanged = Boolean(
                existing
                && nextNodeIds.length === (existing.nodeIds ?? []).length
                && nextSurfaceIds.length === (existing.surfaceIds ?? []).length,
            )

            if (
                existing
                && referenceUnchanged
            ) {
                if (activateOnAttach)
                    return { error: 'ASSET_ACTIVATION_REQUIRES_NEW_REFERENCE' }

                if (
                    !nodeId
                    || !workspaceMutation
                )
                    return publicWorkspaceReference(workspaceId, existing)

                const workspaceOperations = await getWorkspaceMutationOperations({
                    workspaceId,
                    mutation: workspaceMutation,
                    assetId,
                    nodeId,
                    operation: 'attach',
                    allowExistingTargetMembership: true,
                })
                const publicationFence = await assertCurrent?.()
                await dynamoDBService.transactWrite({
                    operations: [
                        ...(publicationFence ? [publicationFence] : []),
                        ...documentFences,
                        ...workspaceOperations,
                    ],
                    origin: 'Asset.attachWorkspaceReference.canvasMutation',
                })

                return publicWorkspaceReference(workspaceId, existing)
            }

            const now = workspaceMutation?.canvasStateUpdatedAt ?? Date.now()
            const reference: AssetReference = {
                assetId,
                referenceKey,
                type: 'workspace',
                workspaceId,
                nodeIds: nextNodeIds,
                surfaceIds: nextSurfaceIds,
                createdAt: existing?.createdAt ?? now,
                updatedAt: now,
            }
            const nextAsset: Asset = {
                ...authorized,
                states: activateOnAttach
                ? {
                    ...authorized.states,
                    lifecycle: 'active',
                }
                : authorized.states,
                referenceCount: authorized.referenceCount + (existing ? 0 : 1),
                revision: authorized.revision + 1,
                updatedAt: now,
            }
            const workspaceOperations = nodeId
                && workspaceMutation
                ? await getWorkspaceMutationOperations({
                    workspaceId,
                    mutation: workspaceMutation,
                    assetId,
                    nodeId,
                    operation: 'attach',
                    allowExistingTargetMembership: Boolean(placementId && existing?.nodeIds?.includes(placementId)),
                })
                : []
            const workspaceGuardOperations: TransactOperation[] = workspaceOperations.length === 0
            ? [{
                type: 'update',
                tableName: getDynamoDbTableStageName(
                    'WORKSPACES',
                    ORG_NAME,
                    STAGE,
                ),
                key: { workspaceId },
                updateExpression: 'SET #updatedAt = #updatedAt',
                conditionExpression: '#organizationId = :organizationId AND attribute_not_exists(#deletingAt)',
                expressionAttributeNames: {
                    '#updatedAt': 'updatedAt',
                    '#organizationId': 'organizationId',
                    '#deletingAt': 'deletingAt',
                },
                expressionAttributeValues: { ':organizationId': authorized.organizationId },
            }]
            : []
            const projectionOperations = await buildAssetProjectionOperations(nextAsset)
            const publicationFence = await assertCurrent?.()

            try {
                await dynamoDBService.transactWrite({
                    operations: [
                        ...(publicationFence ? [publicationFence] : []),
                        ...workspaceOperations,
                        ...documentFences,
                        ...workspaceGuardOperations,
                        {
                            type: 'put',
                            tableName: assetReferencesTableName(),
                            item: reference,
                            conditionExpression: existing
                        ? '#updatedAt = :expectedUpdatedAt'
                        : 'attribute_not_exists(#referenceKey)',
                            expressionAttributeNames: existing
                        ? { '#updatedAt': 'updatedAt' }
                        : { '#referenceKey': 'referenceKey' },
                            ...(existing ? { expressionAttributeValues: { ':expectedUpdatedAt': existing.updatedAt } } : {}),
                        },
                        {
                            type: 'update',
                            tableName: assetsTableName(),
                            key: { assetId },
                            updates: {
                                ...(activateOnAttach ? { states: nextAsset.states } : {}),
                                referenceCount: nextAsset.referenceCount,
                                revision: nextAsset.revision,
                                updatedAt: now,
                            },
                            conditionExpression: activateOnAttach
                        ? '#revision = :expectedRevision AND #referenceCount = :expectedReferenceCount AND #states.#lifecycle = :creating'
                        : '#revision = :expectedRevision AND #referenceCount = :expectedReferenceCount AND (#states.#lifecycle = :active OR #states.#lifecycle = :creating)',
                            expressionAttributeNames: {
                                '#revision': 'revision',
                                '#referenceCount': 'referenceCount',
                                '#states': 'states',
                                '#lifecycle': 'lifecycle',
                            },
                            expressionAttributeValues: {
                                ':expectedRevision': authorized.revision,
                                ':expectedReferenceCount': authorized.referenceCount,
                                ...(activateOnAttach ? {} : { ':active': 'active' }),
                                ':creating': 'creating',
                            },
                        },
                        ...projectionOperations,
                    ],
                    logConditionalCheckFailures: false,
                    origin: 'Asset.attachWorkspaceReference',
                })
                publishAssetEvent(NATS_SUBJECTS.ASSET_SUBJECTS.EVENTS.UPDATED, nextAsset)

                return publicWorkspaceReference(workspaceId, reference)
            } catch (error) {
                if (!isTransactionConditionalCheckFailure(error))
                    throw error
            }
        }

        return { error: 'ASSET_ATTACH_CONFLICT' }
    },
    detachWorkspaceReference: (input: Parameters<typeof detachWorkspaceReference>[0]) => detachWorkspaceReference(input),
    detachDeletingCanvasReference: (input: WorkspaceDocumentRemoval & { nodeId: string }) => detachWorkspaceReference(input, true),
    replaceCanvasPlacement: async ({
        workspaceId,
        nodeId,
        previousAssetId,
        assetId,
        expectedCanvasStateUpdatedAt,
        requester,
    }: {
        workspaceId: string
        nodeId: string
        previousAssetId: string
        assetId: string
        expectedCanvasStateUpdatedAt: number
        requester: AssetRequesterContext
    }): Promise<{ success: true } | { error: string }> => {
        if (!requester.editableWorkspaceIds.includes(workspaceId))
            return { error: 'PERMISSION_DENIED' }

        const workspace = assertAssetMutationWorkspace(await readAssetMutationWorkspace(workspaceId, 'replace'), expectedCanvasStateUpdatedAt)
        const canvasState = workspace.canvasState
        const node = canvasState?.nodes.find(item => item.nodeId === nodeId)

        if (
            !canvasState
            || !node
        )
            return { error: 'CANVAS_NODE_NOT_FOUND' }

        if (
            node.assetId === assetId
            && previousAssetId === assetId
        )
            return { success: true }

        if (
            node.assetId !== previousAssetId
            || !['image', 'video', 'audio', 'mediaDocument'].includes(node.type ?? '')
            || node.generatedBy
            || node.generationProgress
        )
            return { error: 'CANVAS_MEDIA_NODE_NOT_REPLACEABLE' }

        const [previous, replacement] = await Promise.all([
            getAuthorizedAsset({
                assetId: previousAssetId,
                requester,
            }),
            getAuthorizedAsset({
                assetId,
                requester,
            }),
        ])

        if ('error' in previous)
            return previous

        if ('error' in replacement)
            return replacement

        if (
            previous.organizationId !== workspace.organizationId
            || replacement.organizationId !== workspace.organizationId
        )
            return { error: 'ORGANIZATION_BOUNDARY_VIOLATION' }

        if (
            replacement.scope === 'workspace'
            && replacement.scopeOwnerId !== workspaceId
        )
            return { error: 'SCOPE_DENIES_WORKSPACE' }

        const kind = node.type === 'mediaDocument' ? 'document' : node.type

        if (
            replacement.media?.kind !== kind
            || previous.media?.kind !== kind
        )
            return { error: 'CANVAS_MEDIA_KIND_MISMATCH' }

        if (
            replacement.states.lifecycle !== 'active'
            || replacement.media?.renditions.original?.status !== 'ready'
        )
            return { error: 'CANVAS_MEDIA_NOT_READY' }

        const referenceKey = buildAssetWorkspaceReferenceKey(workspaceId)
        const [previousReference, replacementReference] = await Promise.all([
            getReference(previousAssetId, referenceKey),
            getReference(assetId, referenceKey),
        ])

        const placementId = canvasReferenceNodeId(workspaceId, nodeId)

        if (
            !previousReference?.nodeIds?.includes(placementId)
            || replacementReference?.nodeIds?.includes(placementId)
        )
            return { error: 'CANVAS_ASSET_REFERENCE_MISMATCH' }

        const now = Math.max(
            Date.now(),
            expectedCanvasStateUpdatedAt + 1,
            previousReference.updatedAt + 1,
            (replacementReference?.updatedAt ?? 0) + 1,
        )
        const remainingNodeIds = previousReference.nodeIds.filter(id => id !== placementId)
        const removesReference = !remainingNodeIds.length && !previousReference.surfaceIds?.length
        const referenceCount = previous.referenceCount - (removesReference ? 1 : 0)

        if (referenceCount < 0)
            return { error: 'REFERENCE_COUNT_CORRUPT' }

        const previousAfter: Asset = {
            ...previous,
            referenceCount,
            revision: previous.revision + 1,
            updatedAt: now,
            states: referenceCount === 0 ? {
                ...previous.states,
                lifecycle: 'deleting',
            } : previous.states,
        }
        const replacementAfter: Asset = {
            ...replacement,
            referenceCount: replacement.referenceCount + (replacementReference ? 0 : 1),
            revision: replacement.revision + 1,
            updatedAt: now,
        }
        const operations = [
            ...buildAssetWorkspaceWrite(
                workspaceId,
                {
                    expectedCanvasStateUpdatedAt,
                    canvasStateUpdatedAt: now,
                    canvasState: {
                        ...canvasState,
                        nodes: canvasState.nodes.map(
                            item => item.nodeId === nodeId ? {
                                ...item,
                                assetId,
                            } : item,
                        ),
                    },
                },
                workspace.organizationId,
            ),
            buildCanvasPlacementReferenceOperation(
                previousReference,
                {
                    ...previousReference,
                    nodeIds: remainingNodeIds,
                    updatedAt: now,
                },
            ),
            buildCanvasPlacementReferenceOperation(
                replacementReference,
                {
                    assetId,
                    referenceKey,
                    type: 'workspace',
                    workspaceId,
                    nodeIds: [...replacementReference?.nodeIds ?? [], placementId],
                    surfaceIds: replacementReference?.surfaceIds ?? [],
                    createdAt: replacementReference?.createdAt ?? now,
                    updatedAt: now,
                },
            ),
            ...await buildCanvasPlacementAssetOperations(previous, previousAfter),
            ...await buildCanvasPlacementAssetOperations(replacement, replacementAfter),
        ]
        await dynamoDBService.transactWrite({
            operations,
            origin: 'Asset.replaceCanvasPlacement',
        })
        publishAssetEvent(NATS_SUBJECTS.ASSET_SUBJECTS.EVENTS.UPDATED, previousAfter)
        publishAssetEvent(NATS_SUBJECTS.ASSET_SUBJECTS.EVENTS.UPDATED, replacementAfter)

        if (referenceCount === 0)
            await enqueueAssetDeletion({
                organizationId: previous.organizationId,
                assetId: previousAssetId,
            })

        return { success: true }
    },
    detachCatalogReference: (input: Parameters<typeof detachCatalogReference>[0]) => detachCatalogReference(input),
    detachWorkspaceDocumentCatalog: (input: WorkspaceDocumentRemoval) => detachCatalogReference(input, input.workspaceId),
    removeWorkspaceReferenceForImport: async ({
        assetId,
        workspaceId,
        requester,
    }: {
        assetId: string
        workspaceId: string
        requester: AssetRequesterContext
    }): Promise<void> => {
        if (!requester.editableWorkspaceIds.includes(workspaceId))
            throw new Error('PERMISSION_DENIED')

        const asset = await getAssetRecord(assetId)

        if (!asset)
            return

        const referenceKey = buildAssetWorkspaceReferenceKey(workspaceId)
        const reference = await getReference(assetId, referenceKey)

        if (!reference)
            return

        const now = Date.now()
        const referenceCount = asset.referenceCount - 1
        const next: Asset = {
            ...asset,
            referenceCount,
            states: referenceCount === 0 ? {
                ...asset.states,
                lifecycle: 'deleting',
            } : asset.states,
            revision: asset.revision + 1,
            updatedAt: now,
        }
        await dynamoDBService.transactWrite({
            operations: [
                {
                    type: 'delete',
                    tableName: assetReferencesTableName(),
                    key: {
                        assetId,
                        referenceKey,
                    },
                    conditionExpression: '#updatedAt = :expectedUpdatedAt',
                    expressionAttributeNames: { '#updatedAt': 'updatedAt' },
                    expressionAttributeValues: { ':expectedUpdatedAt': reference.updatedAt },
                },
                {
                    type: 'update',
                    tableName: assetsTableName(),
                    key: { assetId },
                    updates: {
                        referenceCount,
                        states: next.states,
                        revision: next.revision,
                        updatedAt: now,
                    },
                    conditionExpression: '#revision = :expectedRevision AND #referenceCount = :expectedReferenceCount',
                    expressionAttributeNames: {
                        '#revision': 'revision',
                        '#referenceCount': 'referenceCount',
                    },
                    expressionAttributeValues: {
                        ':expectedRevision': asset.revision,
                        ':expectedReferenceCount': asset.referenceCount,
                    },
                },
                ...await buildAssetProjectionOperations(next),
            ],
            origin: 'Asset.removeWorkspaceReferenceForImport',
        })
        publishAssetEvent(NATS_SUBJECTS.ASSET_SUBJECTS.EVENTS.UPDATED, next)

        if (referenceCount === 0)
            await enqueueAssetDeletion({
                organizationId: asset.organizationId,
                assetId,
            })
    },
    removeWorkspaceCatalogForImport: async ({
        assetId,
        workspaceId,
        requester,
    }: {
        assetId: string
        workspaceId: string
        requester: AssetRequesterContext
    }): Promise<void> => {
        if (!requester.editableWorkspaceIds.includes(workspaceId))
            throw new Error('PERMISSION_DENIED')

        const asset = await getAssetRecord(assetId)

        if (
            !asset
            || asset.scope !== 'workspace'
            || asset.scopeOwnerId !== workspaceId
        )
            return

        const referenceKey = buildAssetCatalogReferenceKey('workspace', workspaceId)
        const reference = await getReference(assetId, referenceKey)

        if (!reference)
            return

        const referenceCount = asset.referenceCount - 1

        if (referenceCount < 0)
            throw new Error('REFERENCE_COUNT_CORRUPT')

        const now = Date.now()
        const next: Asset = {
            ...asset,
            referenceCount,
            states: referenceCount === 0 ? {
                ...asset.states,
                lifecycle: 'deleting',
            } : asset.states,
            revision: asset.revision + 1,
            updatedAt: now,
        }
        await dynamoDBService.transactWrite({
            operations: [
                {
                    type: 'delete',
                    tableName: assetReferencesTableName(),
                    key: {
                        assetId,
                        referenceKey,
                    },
                    conditionExpression: '#updatedAt = :expectedUpdatedAt',
                    expressionAttributeNames: { '#updatedAt': 'updatedAt' },
                    expressionAttributeValues: { ':expectedUpdatedAt': reference.updatedAt },
                },
                {
                    type: 'update',
                    tableName: assetsTableName(),
                    key: { assetId },
                    updates: {
                        referenceCount,
                        states: next.states,
                        revision: next.revision,
                        updatedAt: now,
                    },
                    conditionExpression: '#revision = :expectedRevision AND #referenceCount = :expectedReferenceCount',
                    expressionAttributeNames: {
                        '#revision': 'revision',
                        '#referenceCount': 'referenceCount',
                    },
                    expressionAttributeValues: {
                        ':expectedRevision': asset.revision,
                        ':expectedReferenceCount': asset.referenceCount,
                    },
                },
                {
                    type: 'delete',
                    tableName: assetsMetaTableName(),
                    key: {
                        scopeAndOwner: buildAssetScopeAndOwnerKey('workspace', workspaceId),
                        assetId,
                    },
                },
                ...buildAssetSearchDelete(
                    asset,
                    buildAssetScopeAndOwnerKey('workspace', workspaceId),
                ),
                ...await buildAssetProjectionOperations(next, { includeBaseScope: false }),
            ],
            origin: 'Asset.removeWorkspaceCatalogForImport',
        })
        publishAssetEvent(NATS_SUBJECTS.ASSET_SUBJECTS.EVENTS.UPDATED, next)

        if (referenceCount === 0)
            await enqueueAssetDeletion({
                organizationId: asset.organizationId,
                assetId,
            })
    },
    cleanupImportedWorkspaceAsset: async ({
        assetId,
        workspaceId,
        organizationId,
        ownerUserId,
        removeCatalog,
    }: {
        assetId: string
        workspaceId: string
        organizationId: string
        ownerUserId: string
        removeCatalog: boolean
    }): Promise<void> => {
        const workspace = await dynamoDBService.getItem({
            tableName: getDynamoDbTableStageName(
                'WORKSPACES',
                ORG_NAME,
                STAGE,
            ),
            key: { workspaceId },
            consistentRead: true,
            origin: 'Asset.cleanupImportedWorkspaceAsset.getWorkspace',
        }) as { organizationId?: string } | undefined
        const asset = await getAssetRecord(assetId)

        if (
            !workspace
            || workspace.organizationId !== organizationId
        )
            throw new Error('WORKSPACE_TENANT_MISMATCH')

        if (!asset)
            return

        if (asset.organizationId !== organizationId)
            throw new Error('ASSET_TENANT_MISMATCH')

        const requester: AssetRequesterContext = {
            userId: ownerUserId,
            workspaceIds: [workspaceId],
            editableWorkspaceIds: [workspaceId],
            organizationIds: [organizationId],
        }
        await AssetModel.removeWorkspaceReferenceForImport({
            assetId,
            workspaceId,
            requester,
        })
        const current = await getAssetRecord(assetId)

        if (
            !current
            || current.states.lifecycle === 'deleting'
        )
            return

        if (
            removeCatalog
            && current.scope === 'workspace'
            && current.scopeOwnerId === workspaceId
        )
            await AssetModel.removeWorkspaceCatalogForImport({
                assetId,
                workspaceId,
                requester,
            })
    },
    removeAllWorkspaceReferences: async ({
        workspaceId,
        requester,
    }: {
        workspaceId: string
        requester: AssetRequesterContext
    }): Promise<number> => {
        if (!requester.editableWorkspaceIds.includes(workspaceId))
            throw new Error('PERMISSION_DENIED')

        const result = await dynamoDBService.scanItems({
            tableName: assetReferencesTableName(),
            limit: 1000,
            fetchAllItems: true,
            consistentRead: true,
            origin: 'Asset.removeAllWorkspaceReferences',
        })
        const references = ((result?.items ?? []) as AssetReference[])
            .filter(reference => reference.type === 'workspace' && reference.workspaceId === workspaceId)

        for (const reference of references) {
            await AssetModel.removeWorkspaceReferenceForImport({
                assetId: reference.assetId,
                workspaceId,
                requester,
            })
        }

        const catalogResult = await dynamoDBService.queryItems({
            tableName: assetsMetaTableName(),
            indexName: 'updatedAt',
            keyConditions: { scopeAndOwner: buildAssetScopeAndOwnerKey('workspace', workspaceId) },
            limit: 100,
            fetchAllItems: true,
            consistentRead: true,
            origin: 'Asset.removeAllWorkspaceReferences.catalogs',
        })
        const catalogAssetIds = [...new Set(
            ((catalogResult?.items ?? []) as AssetMeta[]).map(item => item.assetId),
        )]

        for (const assetId of catalogAssetIds) {
            const asset = await getAssetRecord(assetId)

            if (
                !asset
                || asset.scope !== 'workspace'
                || asset.scopeOwnerId !== workspaceId
            )
                continue

            const referenceKey = buildAssetCatalogReferenceKey(asset.scope, asset.scopeOwnerId)
            const reference = await getReference(assetId, referenceKey)

            if (!reference)
                continue

            const now = Date.now()
            const referenceCount = asset.referenceCount - 1

            if (referenceCount < 0)
                throw new Error('REFERENCE_COUNT_CORRUPT')

            const next: Asset = {
                ...asset,
                referenceCount,
                states: referenceCount === 0 ? {
                    ...asset.states,
                    lifecycle: 'deleting',
                } : asset.states,
                revision: asset.revision + 1,
                updatedAt: now,
            }
            await dynamoDBService.transactWrite({
                operations: [
                    {
                        type: 'delete',
                        tableName: assetReferencesTableName(),
                        key: {
                            assetId,
                            referenceKey,
                        },
                        conditionExpression: '#updatedAt = :expectedUpdatedAt',
                        expressionAttributeNames: { '#updatedAt': 'updatedAt' },
                        expressionAttributeValues: { ':expectedUpdatedAt': reference.updatedAt },
                    },
                    {
                        type: 'update',
                        tableName: assetsTableName(),
                        key: { assetId },
                        updates: {
                            referenceCount,
                            states: next.states,
                            revision: next.revision,
                            updatedAt: now,
                        },
                        conditionExpression: '#revision = :expectedRevision AND #referenceCount = :expectedReferenceCount',
                        expressionAttributeNames: {
                            '#revision': 'revision',
                            '#referenceCount': 'referenceCount',
                        },
                        expressionAttributeValues: {
                            ':expectedRevision': asset.revision,
                            ':expectedReferenceCount': asset.referenceCount,
                        },
                    },
                    {
                        type: 'delete',
                        tableName: assetsMetaTableName(),
                        key: {
                            scopeAndOwner: buildAssetScopeAndOwnerKey(asset.scope, asset.scopeOwnerId),
                            assetId,
                        },
                    },
                    ...buildAssetSearchDelete(
                        asset,
                        buildAssetScopeAndOwnerKey(asset.scope, asset.scopeOwnerId),
                    ),
                    ...await buildAssetProjectionOperations(next, { includeBaseScope: false }),
                ],
                origin: 'Asset.removeWorkspaceCatalogForDeletion',
            })
            publishAssetEvent(NATS_SUBJECTS.ASSET_SUBJECTS.EVENTS.UPDATED, next)

            if (referenceCount === 0)
                await enqueueAssetDeletion({
                    organizationId: asset.organizationId,
                    assetId,
                })
        }

        return references.length + catalogAssetIds.length
    },
    removeWorkspaceSurfaceReferencesByPrefix: async ({
        workspaceId,
        surfacePrefix,
        requester,
    }: {
        workspaceId: string
        surfacePrefix: string
        requester: AssetRequesterContext
    }): Promise<number> => {
        if (!requester.editableWorkspaceIds.includes(workspaceId))
            throw new Error('PERMISSION_DENIED')

        const result = await dynamoDBService.scanItems({
            tableName: assetReferencesTableName(),
            limit: 1000,
            fetchAllItems: true,
            consistentRead: true,
            origin: 'Asset.removeWorkspaceSurfaceReferencesByPrefix',
        })
        const references = ((result?.items ?? []) as AssetReference[]).filter(
            reference =>
                    reference.type === 'workspace'
                    && reference.workspaceId === workspaceId
                    && reference.surfaceIds?.some(surfaceId => surfaceId.startsWith(surfacePrefix)),
        )
        let removed = 0

        for (const reference of references) {
            for (const surfaceId of reference.surfaceIds?.filter(value => value.startsWith(surfacePrefix)) ?? []) {
                const detached = await AssetModel.detachWorkspaceReference({
                    assetId: reference.assetId,
                    workspaceId,
                    requester,
                    surfaceId,
                })

                if ('error' in detached)
                    throw new Error(detached.error)

                removed += 1
            }
        }

        return removed
    },
    removeSurfaceReferencesByPrefixSystem: async ({
        organizationId,
        surfacePrefix,
    }: {
        organizationId: string
        surfacePrefix: string
    }): Promise<number> => {
        const result = await dynamoDBService.scanItems({
            tableName: assetReferencesTableName(),
            limit: 1000,
            fetchAllItems: true,
            consistentRead: true,
            origin: 'Asset.removeSurfaceReferencesByPrefixSystem',
        })
        const references = ((result?.items ?? []) as AssetReference[]).filter(
            reference =>
                    reference.type === 'workspace'
                    && reference.workspaceId
                    && reference.surfaceIds?.some(surfaceId => surfaceId.startsWith(surfacePrefix)),
        )
        let removed = 0

        for (const reference of references) {
            const asset = await getAssetRecord(reference.assetId)

            if (
                !asset
                || asset.organizationId !== organizationId
            )
                continue

            const requester: AssetRequesterContext = {
                userId: asset.ownerUserId,
                workspaceIds: [reference.workspaceId!],
                editableWorkspaceIds: [reference.workspaceId!],
                organizationIds: [organizationId],
            }

            for (const surfaceId of reference.surfaceIds?.filter(value => value.startsWith(surfacePrefix)) ?? []) {
                const detached = await AssetModel.detachWorkspaceReference({
                    assetId: reference.assetId,
                    workspaceId: reference.workspaceId!,
                    requester,
                    surfaceId,
                })

                if ('error' in detached)
                    throw new Error(detached.error)

                removed += 1
            }
        }

        return removed
    },
    removeAssetSurfaceReferenceSystem: async ({
        assetId,
        organizationId,
        surfaceId,
    }: {
        assetId: string
        organizationId: string
        surfaceId: string
    }): Promise<void> => {
        const asset = await getAssetRecord(assetId)

        if (
            !asset
            || asset.organizationId !== organizationId
        )
            return

        const references = await listReferences(assetId)

        for (const reference of references) {
            if (
                reference.type !== 'workspace'
                || !reference.workspaceId
                || !reference.surfaceIds?.includes(surfaceId)
            )
                continue

            const requester: AssetRequesterContext = {
                userId: asset.ownerUserId,
                workspaceIds: [reference.workspaceId],
                editableWorkspaceIds: [reference.workspaceId],
                organizationIds: [organizationId],
            }
            const detached = await AssetModel.detachWorkspaceReference({
                assetId,
                workspaceId: reference.workspaceId,
                requester,
                surfaceId,
            })

            if ('error' in detached)
                throw new Error(detached.error)
        }
    },
    repairProjections: async ({ assetId }: { assetId: string }): Promise<Asset | null> => {
        const asset = await getAssetRecord(assetId)

        if (!asset)
            return null

        const [references, accessRows, metaResult, searchResult] = await Promise.all([
            listReferences(assetId),
            listAccess(assetId),
            dynamoDBService.scanItems({
                tableName: assetsMetaTableName(),
                limit: 1000,
                fetchAllItems: true,
                consistentRead: true,
                origin: 'Asset.repairProjections.listActualMeta',
            }),
            dynamoDBService.scanItems({
                tableName: assetsSearchTableName(),
                limit: 1000,
                fetchAllItems: true,
                consistentRead: true,
                origin: 'Asset.repairProjections.listActualSearch',
            }),
        ])
        const referenceCount = references.length
        const now = Date.now()
        const next: Asset = {
            ...asset,
            referenceCount,
            states: referenceCount === 0
                ? {
                    ...asset.states,
                    lifecycle: 'deleting',
                }
                : asset.states.lifecycle === 'deleting'
                    ? {
                        ...asset.states,
                        lifecycle: 'active',
                    }
                    : asset.states,
            revision: asset.revision + 1,
            updatedAt: now,
        }
        const hasCatalog = references.some(reference => reference.referenceKey === buildAssetCatalogReferenceKey(asset.scope, asset.scopeOwnerId))
        const expectedScopeKeys = new Set([
            ...(hasCatalog ? [buildAssetScopeAndOwnerKey(asset.scope, asset.scopeOwnerId)] : []),
            ...accessRows.filter(access => access.principalId !== asset.ownerUserId).map(access => buildAssetPrincipalScopeKey(access.principalId)),
        ])
        const actualMetaRows = ((metaResult?.items ?? []) as AssetMeta[]).filter(meta => meta.assetId === assetId)
        const actualMetaByScope = new Map(
            actualMetaRows.map(meta => [meta.scopeAndOwner, meta]),
        )
        const expectedMetaRows = [...expectedScopeKeys].map(scopeAndOwner => buildAssetMeta(next, scopeAndOwner))
        const expectedSearchRows = [...expectedScopeKeys].map(scopeAndOwner => buildAssetSearchRecord(next, scopeAndOwner)).filter(
            (row): row is AssetSearchRecord => row !== null,
        )
        const actualSearchRows = ((searchResult?.items ?? []) as AssetSearchRecord[]).filter(row => row.assetId === assetId)
        const expectedSearchKeys = new Set(
            expectedSearchRows.map(row => `${row.scopeAndOwner}\u0000${row.searchKey}`),
        )
        const staleMetaDeletes: TransactOperation[] = actualMetaRows.filter(meta => !expectedScopeKeys.has(meta.scopeAndOwner)).map(
            meta => ({
                type: 'delete',
                tableName: assetsMetaTableName(),
                key: {
                    scopeAndOwner: meta.scopeAndOwner,
                    assetId,
                },
                conditionExpression: '#updatedAt = :expectedUpdatedAt',
                expressionAttributeNames: { '#updatedAt': 'updatedAt' },
                expressionAttributeValues: { ':expectedUpdatedAt': meta.updatedAt },
            }),
        )
        const expectedMetaPuts: TransactOperation[] = expectedMetaRows.filter(
            meta => JSON.stringify(
                actualMetaByScope.get(meta.scopeAndOwner),
            ) !== JSON.stringify(meta),
        ).map(
            meta => ({
                type: 'put',
                tableName: assetsMetaTableName(),
                item: meta,
            }),
        )
        const staleSearchDeletes: TransactOperation[] = actualSearchRows.filter(
            row => !expectedSearchKeys.has(`${row.scopeAndOwner}\u0000${row.searchKey}`),
        ).map(
            row => ({
                type: 'delete',
                tableName: assetsSearchTableName(),
                key: {
                    scopeAndOwner: row.scopeAndOwner,
                    searchKey: row.searchKey,
                },
            }),
        )
        const actualSearchByKey = new Map(
            actualSearchRows.map(
                row => [
                    `${row.scopeAndOwner}\u0000${row.searchKey}`,
                    row,
                ],
            ),
        )
        const expectedSearchPuts: TransactOperation[] = expectedSearchRows.filter(
            row => JSON.stringify(
                actualSearchByKey.get(`${row.scopeAndOwner}\u0000${row.searchKey}`),
            ) !== JSON.stringify(row),
        ).map(
            row => ({
                type: 'put',
                tableName: assetsSearchTableName(),
                item: row,
            }),
        )

        if (1 + staleMetaDeletes.length + expectedMetaPuts.length + staleSearchDeletes.length + expectedSearchPuts.length > 100)
            throw new Error('ASSET_PROJECTION_REPAIR_TOO_LARGE')

        await dynamoDBService.transactWrite({
            operations: [
                {
                    type: 'update',
                    tableName: assetsTableName(),
                    key: { assetId },
                    updates: {
                        referenceCount,
                        states: next.states,
                        revision: next.revision,
                        updatedAt: now,
                    },
                    conditionExpression: '#revision = :expectedRevision',
                    expressionAttributeNames: { '#revision': 'revision' },
                    expressionAttributeValues: { ':expectedRevision': asset.revision },
                },
                ...staleMetaDeletes,
                ...expectedMetaPuts,
                ...staleSearchDeletes,
                ...expectedSearchPuts,
            ],
            origin: 'Asset.repairProjections',
        })
        publishAssetEvent(NATS_SUBJECTS.ASSET_SUBJECTS.EVENTS.UPDATED, next)

        if (referenceCount === 0)
            await enqueueAssetDeletion({
                organizationId: asset.organizationId,
                assetId,
            })

        return next
    },
    listReferences,
}

export default AssetModel
import { updateAccountItem } from '../services/account-model-update.ts'
