import {
    err as debugError,
    info as debugInfo,
} from '@lixpi/debug-tools'
import * as process from 'node:process'

import NATS_Service from '@lixpi/nats-service'
import {
    isTransactionConditionalCheckFailure,
    type TransactOperation,
} from '@lixpi/dynamodb-service'
import {
    ASSET_DOCUMENT_ROLES,
    getDynamoDbTableStageName,
    NATS_SUBJECTS,
    type Asset,
    type AssetDocumentPointer,
    type AssetDocumentRole,
    type AssetRequesterContext,
} from '@lixpi/constants'
import {
    HeadlessProseMirrorEngine,
    PROSEMIRROR_SCHEMA_VERSION,
    getAssetStepSubject,
    getOrganizationAssetStepStreamName,
    type AssetDocCoordinate,
    type AssetDocSnapshot,
    type AssetDocSnapshotReference,
    type AssetSubmitStepsPayload,
    type LoggedAssetStepStreamEvent,
    type SubmitResult,
} from '@lixpi/prosemirror'

import AssetModel, {
    buildAssetProjectionOperations,
    getAssetRecord,
    publishAssetEvent,
} from '../models/asset.ts'
import BlobModel, {
    buildBlobReferenceOperations,
    buildBlobReferenceRemovalOperations,
} from '../models/blob.ts'
import { AssetProseMirrorStepTransport } from '../prosemirror/asset-prosemirror-step-transport.ts'
import {
    enqueueAssetSurfaceCleanup,
    enqueueBlobDeletion,
} from './asset-maintenance-queue.ts'
import { ensureAssetDocumentEventRelay } from './asset-document-event-relay.ts'
import {
    CanvasDocumentPublication,
    type CanvasDocumentEdit,
} from './canvas-document-publication.ts'
import {
    readConversationProjectionClear,
    type ConversationDispatch,
} from '../llm/agent/conversation-repository.ts'
import { capabilityArtifactBackendRegistry } from '../capability-system/capability-artifacts.ts'
import {
    collectEmbeddedAssetIds,
    type AssetReferenceDocumentRole,
} from './prosemirror-asset-references.ts'
import {
    KeyedIdleBatchScheduler,
    KeyedOperationCoordinator,
    runOperationWithRetry,
} from './keyed-operation-coordinator.ts'
import {
    apiDocumentKinds,
    documentKindForAsset,
} from '../prosemirror/document-kinds.ts'

const {
    ORG_NAME,
    STAGE,
} = process.env
const assetsTableName = (): string => getDynamoDbTableStageName(
    'ASSETS',
    ORG_NAME,
    STAGE,
)
const SETTLED_STEP_REPLAY_GRACE_MS = 5 * 60 * 1000
const RESUME_EVENT_SCAN_LIMIT = 1000
const RESUME_EVENT_REPLY_BUDGET_BYTES = 256 * 1024
const ASSET_DOCUMENT_SETTLEMENT_MAX_ATTEMPTS = 5
const ASSET_DOCUMENT_SETTLEMENT_IDLE_MS = 1000
const assetDocumentSettlementCoordinator = new KeyedOperationCoordinator()

type AssetDocumentSettlementRequest = {
    organizationId: string
    assetId: string
    role: AssetDocumentRole
    workspaceId: string
    leaseId: string
    holderId?: string
    requester?: AssetRequesterContext
}

type AssetDocumentSettlementTrigger = 'direct' | 'final-snapshot' | 'step-idle'

type AssetDocumentSettlementExecution = AssetDocumentSettlementRequest & {
    trigger: AssetDocumentSettlementTrigger
    coalescedBatchCount: number
}

const getAssetDocumentSettlementKey = ({
    organizationId,
    assetId,
    role,
}: Pick<AssetDocumentSettlementRequest, 'organizationId' | 'assetId' | 'role'>): string => `${organizationId}:${assetId}:${role}`

const getSettlementErrorFields = (error: unknown): {
    errorName: string
    errorMessage: string
} => ({
    errorName: error instanceof Error ? error.name : 'UnknownError',
    errorMessage: error instanceof Error ? error.message : String(error),
})

const getArtifactDefinition = (asset: Asset) => asset.artifact
    ? capabilityArtifactBackendRegistry.require(asset.artifact.artifactTypeId).shared
    : undefined

const getHeadlessEngineConfig = (
    asset: Asset,
    role: AssetDocumentRole,
    doc: object | undefined,
    version: number,
) => ({
    registry: apiDocumentKinds(),
    kindId: documentKindForAsset(asset, role),
    doc,
    version,
})

const readSessionDocumentClear = (
    asset: Asset,
    role: AssetDocumentRole,
) => role === 'conversation'
    && asset.conversationRuntime === 'deep-agents'
    ? readConversationProjectionClear(asset.organizationId, asset.assetId)
    : undefined

const loadSnapshot = async (
    asset: Asset,
    role: AssetDocumentRole,
): Promise<AssetDocSnapshot | null> => {
    const pointer = asset.documents[role]

    if (!pointer)
        return null

    const clear = await readSessionDocumentClear(asset, role)

    if (
        clear
        && (clear.blankVersion === undefined || pointer.version < clear.blankVersion)
    )
        return null

    const blob = await BlobModel.get({
        organizationId: asset.organizationId,
        blobHash: pointer.blobHash,
    })

    if (!blob)
        throw new Error('DOCUMENT_BLOB_NOT_FOUND')

    const natsService = NATS_Service.getInstance()

    if (!natsService)
        throw new Error('NATS service unavailable')

    const bytes = await natsService.getObject(blob.bucketName, blob.objectKey)

    if (!bytes)
        throw new Error('DOCUMENT_OBJECT_NOT_FOUND')

    const latestClear = await readSessionDocumentClear(asset, role)

    if (
        latestClear
        && (latestClear.blankVersion === undefined || pointer.version < latestClear.blankVersion)
    )
        return null

    return {
        organizationId: asset.organizationId,
        assetId: asset.assetId,
        role,
        blobHash: pointer.blobHash,
        version: pointer.version,
        schemaVersion: pointer.schemaVersion,
        doc: JSON.parse(
            Buffer.from(bytes).toString('utf8'),
        ) as object,
    }
}

const getSnapshotReference = (
    asset: Asset,
    role: AssetDocumentRole,
): AssetDocSnapshotReference | null => {
    const pointer = asset.documents[role]

    if (!pointer)
        return null

    return {
        organizationId: asset.organizationId,
        assetId: asset.assetId,
        role,
        blobHash: pointer.blobHash,
        version: pointer.version,
        schemaVersion: pointer.schemaVersion,
        url: `/api/assets/${encodeURIComponent(asset.assetId)}/documents/${role}/snapshot`,
    }
}

const buildResumeEventPage = ({
    candidates,
    localStreamSeq,
    effectiveVersion,
}: {
    candidates: LoggedAssetStepStreamEvent[]
    localStreamSeq: number
    effectiveVersion: number
}): {
    events: LoggedAssetStepStreamEvent[]
    replayedThroughStreamSeq: number
} => {
    const events: LoggedAssetStepStreamEvent[] = []
    let replayedThroughStreamSeq = localStreamSeq
    let replyBytes = 2

    for (const event of candidates) {
        const include = event.kind !== 'STEP' || event.version > effectiveVersion

        if (include) {
            const eventBytes = Buffer.byteLength(
                JSON.stringify(event),
                'utf8',
            ) + 1

            if (eventBytes > RESUME_EVENT_REPLY_BUDGET_BYTES)
                throw new Error(`ASSET_DOCUMENT_EVENT_TOO_LARGE:${event.streamSequence}`)

            if (
                events.length > 0
                && replyBytes + eventBytes > RESUME_EVENT_REPLY_BUDGET_BYTES
            )
                break

            events.push(event)
            replyBytes += eventBytes
        }

        replayedThroughStreamSeq = event.streamSequence
    }

    return {
        events,
        replayedThroughStreamSeq,
    }
}

const loadCurrentSnapshot = async (
    asset: Asset,
    role: AssetDocumentRole,
): Promise<AssetDocSnapshot | null> => {
    const settledSnapshot = await loadSnapshot(asset, role)

    if (await readSessionDocumentClear(asset, role))
        return settledSnapshot

    const events = await AssetProseMirrorStepTransport.fromSingleton().replay(
        {
            organizationId: asset.organizationId,
            assetId: asset.assetId,
            role,
        },
        1,
        10000,
    )

    if (await readSessionDocumentClear(asset, role))
        return await loadSnapshot(asset, role)

    if (
        !settledSnapshot
        && events.length === 0
    )
        return null

    const engine = new HeadlessProseMirrorEngine({
        ...getHeadlessEngineConfig(
            asset,
            role,
            settledSnapshot?.doc,
            settledSnapshot?.version ?? 0,
        ),
    })

    for (const event of events) {
        if (
            event.kind !== 'STEP'
            || event.version <= engine.version
        )
            continue

        engine.applyStepJson(event.step)
    }

    return {
        organizationId: asset.organizationId,
        assetId: asset.assetId,
        role,
        ...(settledSnapshot?.blobHash ? { blobHash: settledSnapshot.blobHash } : {}),
        version: engine.version,
        schemaVersion: role === 'capabilityArtifact'
            ? getArtifactDefinition(asset)?.schemaVersion ?? settledSnapshot?.schemaVersion ?? PROSEMIRROR_SCHEMA_VERSION
            : PROSEMIRROR_SCHEMA_VERSION,
        doc: engine.snapshot(),
    }
}

const verifyLease = (
    asset: Asset,
    workspaceId: string,
    leaseId: string,
    holderId?: string,
): boolean =>
    Boolean(
        asset.editLease
            && asset.editLease.workspaceId === workspaceId
            && asset.editLease.leaseId === leaseId
            && asset.editLease.expiresAt > Date.now()
            && (!holderId || asset.editLease.holders.some(holder => holder.holderId === holderId && holder.expiresAt > Date.now())),
    )

const isMatchingAssetRenditionUrl = (
    value: unknown,
    assetId: string,
): boolean => {
    if (
        typeof value !== 'string'
        || !value.startsWith('/api/assets/')
    )
        return false

    try {
        const url = new URL(value, 'http://asset.local')
        const match = /^\/api\/assets\/([^/]+)\/renditions\/[^/]+$/.exec(url.pathname)

        return Boolean(
            match
                && decodeURIComponent(match[1]!) === assetId
                && !url.searchParams.has('token'),
        )
    } catch {
        return false
    }
}

export const assertAssetBackedMediaNodes = (node: unknown): void => {
    if (
        !node
        || typeof node !== 'object'
    )
        return

    const record = node as {
        type?: unknown
        attrs?: Record<string, unknown>
        content?: unknown
    }

    if (
        record.type === 'image'
        || record.type === 'aiGeneratedImage'
        || record.type === 'aiGeneratedVideo'
    ) {
        const assetId = record.attrs?.assetId

        if (
            typeof assetId !== 'string'
            || !assetId
        )
            throw new Error(`ASSET_ID_REQUIRED_FOR_MEDIA_NODE:${record.type}`)

        const urlFields = record.type === 'image'
            ? ['src']
            : record.type === 'aiGeneratedImage'
                ? ['imageData']
                : ['videoUrl', 'posterUrl']

        for (const field of urlFields) {
            const value = record.attrs?.[field]

            if (
                value !== undefined
                && value !== ''
                && !isMatchingAssetRenditionUrl(value, assetId)
            )
                throw new Error(`ASSET_RENDITION_URL_MISMATCH:${record.type}:${field}`)
        }
    }

    for (const traceField of ['imageGenerationTrace', 'videoGenerationTrace']) {
        const trace = record.attrs?.[traceField] as { referenceImages?: unknown } | undefined

        if (!Array.isArray(trace?.referenceImages))
            continue

        for (const reference of trace.referenceImages) {
            const imageUrl = (reference as { imageUrl?: unknown })?.imageUrl

            if (
                imageUrl === undefined
                || imageUrl === ''
            )
                continue

            if (
                typeof imageUrl !== 'string'
                || !imageUrl.startsWith('/api/')
            )
                throw new Error(`ASSET_TRACE_URL_INVALID:${traceField}`)

            const parsed = new URL(imageUrl, 'http://asset.local')

            if (parsed.searchParams.has('token'))
                throw new Error(`ASSET_TRACE_TOKEN_FORBIDDEN:${traceField}`)
        }
    }

    if (Array.isArray(record.content)) {
        for (const child of record.content)
            assertAssetBackedMediaNodes(child)
    }
}

const validateEmbeddedAssetReferences = async ({
    hostAsset,
    doc,
    role,
}: {
    hostAsset: Asset
    doc: object
    role: 'content' | 'conversation' | 'capabilityArtifact'
}): Promise<void> => {
    for (const embeddedAssetId of collectEmbeddedAssetIds(doc, role)) {
        if (embeddedAssetId === hostAsset.assetId)
            throw new Error('SELF_REFERENTIAL_ASSET_DOCUMENT')

        const embeddedAsset = await getAssetRecord(embeddedAssetId)

        if (
            !embeddedAsset
            || embeddedAsset.organizationId !== hostAsset.organizationId
        )
            throw new Error(`EMBEDDED_ASSET_TENANT_MISMATCH:${embeddedAssetId}`)

        const references = await AssetModel.listReferences(embeddedAssetId)
        const surfacePrefix = role === 'content'
            ? `document#${hostAsset.assetId}#content`
            : role === 'capabilityArtifact'
                ? `capabilityArtifact#${hostAsset.assetId}`
                : `conversation#${hostAsset.assetId}#media#`
        const referenced = references.some(
            reference =>
                reference.type === 'workspace'
                && (role === 'content'
                    || role === 'capabilityArtifact'
                    ? reference.surfaceIds?.includes(surfacePrefix)
                    : reference.surfaceIds?.some(surfaceId => surfaceId.startsWith(surfacePrefix))),
        )

        if (!referenced)
            throw new Error(`EMBEDDED_ASSET_REFERENCE_MISSING:${embeddedAssetId}`)
    }
}

type CanvasStepCommit = {
    step: object
    expectedVersion: number
    commit: (
        operations: TransactOperation[],
        priorStreamSequence: number,
    ) => Promise<void>
}

const settleOnce = async ({
    asset,
    role,
    workspaceId,
    leaseId,
    holderId,
    requester,
    canvasStep,
}: {
    asset: Asset
    role: AssetDocumentRole
    workspaceId: string
    leaseId: string
    holderId?: string
    requester?: AssetRequesterContext
    canvasStep?: CanvasStepCommit
}): Promise<AssetDocumentPointer> => {
    if (
        role === 'conversation'
        && asset.conversationRuntime !== undefined
    )
        throw new Error('CONVERSATION_TRANSCRIPT_IS_SERVER_MANAGED')

    if (!verifyLease(
        asset,
        workspaceId,
        leaseId,
        holderId,
    ))
        throw new Error('LEASE_INVALID')

    const snapshot = await loadSnapshot(asset, role)
    const transport = AssetProseMirrorStepTransport.fromSingleton()
    const events = await transport.replay(
        {
            organizationId: asset.organizationId,
            assetId: asset.assetId,
            role,
        },
        1,
        10000,
    )
    const incorporatedStreamSequence = events.reduce((latest, event) => Math.max(latest, event.streamSequence), 0)
    const engine = new HeadlessProseMirrorEngine({
        ...getHeadlessEngineConfig(
            asset,
            role,
            snapshot?.doc,
            snapshot?.version ?? 0,
        ),
    })

    for (const event of events) {
        if (event.kind !== 'STEP')
            continue

        if (event.version <= engine.version)
            continue

        engine.applyStepJson(event.step)
    }

    if (canvasStep) {
        const lastEvent = events.at(-1)

        if (
            engine.version !== canvasStep.expectedVersion
            || (lastEvent && lastEvent.version !== canvasStep.expectedVersion)
        )
            throw new Error('CANVAS_DOCUMENT_VERSION_CONFLICT')

        engine.applyStepJson(canvasStep.step)
    }

    if (
        snapshot
        && engine.version <= snapshot.version
    )
        return asset.documents[role]!

    const json = engine.snapshot()
    assertAssetBackedMediaNodes(json)

    if (role === 'capabilityArtifact') {
        const definition = getArtifactDefinition(asset)

        if (!definition)
            throw new Error('CAPABILITY_ARTIFACT_DEFINITION_REQUIRED')

        if (snapshot?.doc)
            definition.assertEditableMutation(snapshot.doc, json)
        else
            definition.assertInitialDocument(json)
    }

    const embeddedReferenceRole: AssetReferenceDocumentRole | undefined = role === 'content'
        || role === 'conversation'
        || role === 'capabilityArtifact'
        ? role
        : undefined
    const tracksEmbeddedAssets = Boolean(embeddedReferenceRole)
    const previousEmbeddedAssetIds = embeddedReferenceRole
        ? collectEmbeddedAssetIds(snapshot?.doc, embeddedReferenceRole)
        : new Set<string>()
    const nextEmbeddedAssetIds = embeddedReferenceRole
        ? collectEmbeddedAssetIds(json, embeddedReferenceRole)
        : new Set<string>()
    const embeddedSurfaceId = role === 'capabilityArtifact'
        ? `capabilityArtifact#${asset.assetId}`
        : `document#${asset.assetId}#content`
    const newlyAttachedEmbeddedAssetIds: string[] = []
    const bytes = Buffer.from(
        JSON.stringify(json),
        'utf8',
    )
    const blob = await BlobModel.store({
        organizationId: asset.organizationId,
        bytes,
        mimeType: 'application/json',
        description: `Asset ${asset.assetId} ${role} snapshot v${engine.version}`,
    })
    const now = Date.now()
    const pointer: AssetDocumentPointer = {
        role,
        blobHash: blob.blobHash,
        version: engine.version,
        schemaVersion: role === 'capabilityArtifact'
            ? getArtifactDefinition(asset)?.schemaVersion ?? PROSEMIRROR_SCHEMA_VERSION
            : PROSEMIRROR_SCHEMA_VERSION,
        byteSize: bytes.byteLength,
        updatedAt: now,
        ...(role === 'provenance' ? { sealedAt: now } : {}),
    }
    const referenceKey = `asset#${asset.assetId}#document#${role}`
    const operations = asset.documents[role]?.blobHash === blob.blobHash
        ? []
        : buildBlobReferenceOperations({
            blob,
            reference: {
                blobKey: blob.blobKey,
                blobHash: blob.blobHash,
                organizationId: blob.organizationId,
                referenceKey,
                ownerType: 'asset',
                ownerId: asset.assetId,
                createdAt: now,
            },
            now,
        })
    let oldBlobDeletionRequired = false
    const oldBlobHash = asset.documents[role]?.blobHash

    if (
        oldBlobHash
        && oldBlobHash !== blob.blobHash
    ) {
        const removal = await buildBlobReferenceRemovalOperations({
            organizationId: asset.organizationId,
            blobHash: oldBlobHash,
            referenceKey,
            now,
        })
        operations.push(...removal.operations)
        oldBlobDeletionRequired = removal.deletionRequired
    }

    const next: Asset = {
        ...asset,
        documents: {
            ...asset.documents,
            [role]: pointer,
        },
        revision: asset.revision + 1,
        updatedAt: now,
    }
    const projectionOperations = await buildAssetProjectionOperations(next)
    const documentUpdate: TransactOperation = {
        type: 'update',
        tableName: assetsTableName(),
        key: { assetId: asset.assetId },
        updates: {
            documents: next.documents,
            revision: next.revision,
            updatedAt: now,
        },
        conditionExpression: `#revision = :expectedRevision AND #editLease = :expectedEditLease AND #editLease.#expiresAt > :now${
                 role === 'conversation' ? ' AND attribute_not_exists(#runtime)' : ''}`,
        expressionAttributeNames: {
            '#revision': 'revision',
            '#editLease': 'editLease',
            '#expiresAt': 'expiresAt',
            ...(role === 'conversation' ? { '#runtime': 'conversationRuntime' } : {}),
        },
        expressionAttributeValues: {
            ':expectedRevision': asset.revision,
            ':expectedEditLease': asset.editLease,
            ':now': now,
        },
    }
    operations.push(documentUpdate, ...projectionOperations)

    try {
        if (tracksEmbeddedAssets) {
            if (
                role === 'content'
                || role === 'capabilityArtifact'
            ) {
                if (!requester)
                    throw new Error('DOCUMENT_SETTLEMENT_REQUESTER_REQUIRED')

                for (const embeddedAssetId of nextEmbeddedAssetIds) {
                    if (previousEmbeddedAssetIds.has(embeddedAssetId))
                        continue

                    const attached = await AssetModel.attachWorkspaceReference({
                        assetId: embeddedAssetId,
                        workspaceId,
                        requester,
                        surfaceId: embeddedSurfaceId,
                    })

                    if ('error' in attached)
                        throw new Error(attached.error)

                    newlyAttachedEmbeddedAssetIds.push(embeddedAssetId)
                }
            }

            await validateEmbeddedAssetReferences({
                hostAsset: asset,
                doc: json,
                role,
            })
        }

        if (!verifyLease(
            asset,
            workspaceId,
            leaseId,
            holderId,
        ))
            throw new Error('LEASE_INVALID')

        documentUpdate.expressionAttributeValues = {
            ...documentUpdate.expressionAttributeValues,
            ':now': Date.now(),
        }

        if (canvasStep)
            await canvasStep.commit(operations, incorporatedStreamSequence)
        else
            await dynamoDBService.transactWrite({
                operations,
                logConditionalCheckFailures: false,
                origin: 'AssetDocumentService.settle',
            })
    } catch (error) {
        for (const embeddedAssetId of newlyAttachedEmbeddedAssetIds) {
            await enqueueAssetSurfaceCleanup({
                assetId: embeddedAssetId,
                organizationId: asset.organizationId,
                surfaceId: embeddedSurfaceId,
            }).catch(() => undefined)
        }

        throw error
    }

    publishAssetEvent(NATS_SUBJECTS.ASSET_SUBJECTS.EVENTS.UPDATED, next)

    if (incorporatedStreamSequence > 0) {
        const timer = setTimeout(
            async () => {
                try {
                    await transport.purgeThrough(
                        {
                            organizationId: asset.organizationId,
                            assetId: asset.assetId,
                            role,
                        },
                        incorporatedStreamSequence,
                    )
                } catch (error) {
                    debugError(
                        'Settled Asset step purge failed:',
                        {
                            assetId: asset.assetId,
                            role,
                            error,
                        },
                    )
                }
            },
            SETTLED_STEP_REPLAY_GRACE_MS,
        )

        if (
            typeof timer === 'object'
            && 'unref' in timer
        )
            timer.unref()
    }

    if (
        oldBlobDeletionRequired
        && oldBlobHash
    )
        await enqueueBlobDeletion({
            organizationId: asset.organizationId,
            blobHash: oldBlobHash,
        })

    for (const embeddedAssetId of previousEmbeddedAssetIds) {
        if (nextEmbeddedAssetIds.has(embeddedAssetId))
            continue

        if (
            role === 'content'
            || role === 'capabilityArtifact'
        ) {
            await enqueueAssetSurfaceCleanup({
                assetId: embeddedAssetId,
                organizationId: asset.organizationId,
                surfaceId: embeddedSurfaceId,
            })

            continue
        }

        const references = await AssetModel.listReferences(embeddedAssetId)

        for (const reference of references) {
            for (const surfaceId of reference.surfaceIds?.filter(value => value.startsWith(`conversation#${asset.assetId}#media#`)) ?? []) {
                await enqueueAssetSurfaceCleanup({
                    assetId: embeddedAssetId,
                    organizationId: asset.organizationId,
                    surfaceId,
                })
            }
        }
    }

    return pointer
}

const settleImmediately = async ({
    organizationId,
    assetId,
    role,
    workspaceId,
    leaseId,
    holderId,
    requester,
    trigger,
    coalescedBatchCount,
}: AssetDocumentSettlementExecution): Promise<AssetDocumentPointer> => {
    const key = getAssetDocumentSettlementKey({
        organizationId,
        assetId,
        role,
    })
    const startedAt = Date.now()
    let attempts = 0
    debugInfo(
        '[AssetDocumentSettlement] started',
        {
            key,
            organizationId,
            assetId,
            role,
            trigger,
            coalescedBatchCount,
        },
    )

    try {
        const pointer = await assetDocumentSettlementCoordinator.run(
            key,
            async () =>
                await runOperationWithRetry({
                    operation: async () => {
                        attempts += 1
                        const asset = await getAssetRecord(assetId, 'AssetDocumentService.settle:getCurrent')

                        if (
                            !asset
                            || asset.organizationId !== organizationId
                        )
                            throw new Error('ASSET_NOT_FOUND')

                        return await settleOnce({
                            asset,
                            role,
                            workspaceId,
                            leaseId,
                            holderId,
                            requester,
                        })
                    },
                    shouldRetry: isTransactionConditionalCheckFailure,
                    maxAttempts: ASSET_DOCUMENT_SETTLEMENT_MAX_ATTEMPTS,
                }),
        )
        debugInfo(
            '[AssetDocumentSettlement] completed',
            {
                key,
                organizationId,
                assetId,
                role,
                trigger,
                coalescedBatchCount,
                version: pointer.version,
                attempts,
                durationMs: Date.now() - startedAt,
            },
        )

        return pointer
    } catch (error) {
        debugError(
            '[AssetDocumentSettlement] failed',
            {
                key,
                organizationId,
                assetId,
                role,
                trigger,
                coalescedBatchCount,
                attempts,
                durationMs: Date.now() - startedAt,
                ...getSettlementErrorFields(error),
            },
        )

        throw error
    }
}

const assetDocumentSettlementScheduler = new KeyedIdleBatchScheduler<AssetDocumentSettlementRequest>({
    delayMs: ASSET_DOCUMENT_SETTLEMENT_IDLE_MS,
    onFlush: async ({
        value,
        coalescedRequestCount,
    }) => {
        await settleImmediately({
            ...value,
            trigger: 'step-idle',
            coalescedBatchCount: coalescedRequestCount,
        })
    },
    onError: (error, batch) => {
        debugError(
            '[AssetDocumentSettlement] idle flush rejected',
            {
                key: batch.key,
                coalescedBatchCount: batch.coalescedRequestCount,
                ...getSettlementErrorFields(error),
            },
        )
    },
})

const settle = async ({
    trigger = 'direct',
    ...request
}: AssetDocumentSettlementRequest & {
    trigger?: AssetDocumentSettlementTrigger
}): Promise<AssetDocumentPointer> => {
    const key = getAssetDocumentSettlementKey(request)
    const cancelledBatchCount = trigger === 'step-idle'
        ? 0
        : assetDocumentSettlementScheduler.cancel(key)

    if (cancelledBatchCount > 0) {
        debugInfo(
            '[AssetDocumentSettlement] pending idle flush cancelled',
            {
                key,
                organizationId: request.organizationId,
                assetId: request.assetId,
                role: request.role,
                trigger,
                cancelledBatchCount,
            },
        )
    }

    return await settleImmediately({
        ...request,
        trigger,
        coalescedBatchCount: trigger === 'step-idle' ? 1 : cancelledBatchCount,
    })
}

const replaceSystemSnapshot = async ({
    asset,
    role,
    doc,
    version,
    commitWith,
    validateArtifactMutation,
    title,
}: {
    asset: Asset
    role: AssetDocumentRole
    doc: object
    version: number
    title?: string
    commitWith?: (
        operations: TransactOperation[],
        pointer: AssetDocumentPointer,
    ) => Promise<void>
    validateArtifactMutation?: (
        previous: object,
        proposed: object,
    ) => void
}): Promise<AssetDocumentPointer> => {
    if (role === 'provenance')
        throw new Error('USE_PROVENANCE_MATERIALIZER')

    if (
        title !== undefined
        && !title.trim()
    )
        throw new Error('TITLE_REQUIRED')

    new HeadlessProseMirrorEngine(
        getHeadlessEngineConfig(
            asset,
            role,
            doc,
            version,
        ),
    )

    if (role === 'capabilityArtifact') {
        const definition = getArtifactDefinition(asset)

        if (!definition)
            throw new Error('CAPABILITY_ARTIFACT_DEFINITION_REQUIRED')

        const previous = await loadSnapshot(asset, role)

        if (previous?.doc)
            (validateArtifactMutation ?? definition.assertEditableMutation)(previous.doc, doc)
        else
            definition.assertInitialDocument(doc)
    }

    assertAssetBackedMediaNodes(doc)
    const bytes = Buffer.from(
        JSON.stringify(doc),
        'utf8',
    )
    const blob = await BlobModel.store({
        organizationId: asset.organizationId,
        bytes,
        mimeType: 'application/json',
        description: `Asset ${asset.assetId} ${role} system snapshot v${version}`,
    })
    const now = Date.now()
    const pointer: AssetDocumentPointer = {
        role,
        blobHash: blob.blobHash,
        version,
        schemaVersion: role === 'capabilityArtifact'
            ? getArtifactDefinition(asset)?.schemaVersion ?? PROSEMIRROR_SCHEMA_VERSION
            : PROSEMIRROR_SCHEMA_VERSION,
        byteSize: bytes.byteLength,
        updatedAt: now,
    }
    const referenceKey = `asset#${asset.assetId}#document#${role}`
    const operations = asset.documents[role]?.blobHash === blob.blobHash
        ? []
        : buildBlobReferenceOperations({
            blob,
            reference: {
                blobKey: blob.blobKey,
                blobHash: blob.blobHash,
                organizationId: blob.organizationId,
                referenceKey,
                ownerType: 'asset',
                ownerId: asset.assetId,
                createdAt: now,
            },
            now,
        })
    const oldBlobHash = asset.documents[role]?.blobHash
    let oldBlobDeletionRequired = false

    if (
        oldBlobHash
        && oldBlobHash !== blob.blobHash
    ) {
        const removal = await buildBlobReferenceRemovalOperations({
            organizationId: asset.organizationId,
            blobHash: oldBlobHash,
            referenceKey,
            now,
        })
        operations.push(...removal.operations)
        oldBlobDeletionRequired = removal.deletionRequired
    }

    const next: Asset = {
        ...asset,
        ...(title !== undefined ? { title } : {}),
        documents: {
            ...asset.documents,
            [role]: pointer,
        },
        revision: asset.revision + 1,
        updatedAt: now,
    }
    operations.push(
        {
            type: 'update',
            tableName: assetsTableName(),
            key: { assetId: asset.assetId },
            updates: {
                documents: next.documents,
                ...(title !== undefined ? { title: next.title } : {}),
                revision: next.revision,
                updatedAt: now,
            },
            conditionExpression: '#revision = :expectedRevision',
            expressionAttributeNames: { '#revision': 'revision' },
            expressionAttributeValues: { ':expectedRevision': asset.revision },
        },
        ...await buildAssetProjectionOperations(next),
    )

    if (commitWith)
        await commitWith(operations, pointer)
    else
        await dynamoDBService.transactWrite({
            operations,
            origin: 'AssetDocumentService.replaceSystemSnapshot',
        })

    publishAssetEvent(NATS_SUBJECTS.ASSET_SUBJECTS.EVENTS.UPDATED, next)

    if (
        oldBlobDeletionRequired
        && oldBlobHash
    )
        await enqueueBlobDeletion({
            organizationId: asset.organizationId,
            blobHash: oldBlobHash,
        })

    return pointer
}

const AssetDocumentService = {
    loadSnapshot,
    loadCurrentSnapshot,
    getEmbeddedAssetIds: (doc: object, role: AssetReferenceDocumentRole): string[] => [
        ...collectEmbeddedAssetIds(doc, role),
    ],
    replaceSystemSnapshot,
    applySystemSteps: async ({
        asset,
        role,
        baseVersion,
        steps,
        commitWith,
    }: {
        asset: Asset
        role: AssetDocumentRole
        baseVersion: number
        steps: object[]
        commitWith: (operations: TransactOperation[]) => Promise<void>
    }): Promise<AssetDocumentPointer> => {
        if (
            !Number.isSafeInteger(baseVersion)
            || baseVersion < 0
            || steps.length < 1
            || steps.length > 50
        )
            throw new Error('INVALID_SYSTEM_STEP_BATCH')

        const snapshot = await loadSnapshot(asset, role)

        if ((snapshot?.version ?? 0) !== baseVersion)
            throw new Error('SYSTEM_DOCUMENT_VERSION_CONFLICT')

        const engine = new HeadlessProseMirrorEngine(
            getHeadlessEngineConfig(
                asset,
                role,
                snapshot?.doc,
                baseVersion,
            ),
        )

        for (const step of steps)
            engine.applyStepJson(step)

        engine.doc.check()

        return await replaceSystemSnapshot({
            asset,
            role,
            doc: engine.snapshot(),
            version: engine.version,
            commitWith,
        })
    },
    assertAssetBackedMediaNodes,
    assertValidLiveEdit: async ({
        asset,
        role,
        before,
        after,
        requester,
    }: {
        asset: Asset
        role: 'content' | 'capabilityArtifact'
        before: object
        after: object
        requester: AssetRequesterContext
    }): Promise<void> => {
        assertAssetBackedMediaNodes(after)

        if (role === 'capabilityArtifact') {
            const definition = getArtifactDefinition(asset)

            try {
                definition?.assertEditableMutation(before, after)
            } catch {
                throw new Error('CANVAS_DOCUMENT_ARTIFACT_CHANGE_INVALID')
            }
        }

        const previousAssets = collectEmbeddedAssetIds(before, role)

        for (const assetId of collectEmbeddedAssetIds(after, role)) {
            if (previousAssets.has(assetId))
                continue

            const embedded = await AssetModel.get({
                assetId,
                requester,
                origin: 'AssetDocumentService.assertValidLiveEdit',
            })

            if (
                'error' in embedded
                || embedded.assetId === asset.assetId
                || embedded.organizationId !== asset.organizationId
                || !['active', 'creating'].includes(embedded.states.lifecycle)
            )
                throw new Error('CANVAS_DOCUMENT_INVALID_EMBEDDED_ASSET')
        }
    },
    admitCanvasDocumentStep: async (
        edit: CanvasDocumentEdit,
        lease: Pick<AssetDocumentSettlementRequest, 'leaseId' | 'holderId' | 'requester'>,
        source: Pick<ConversationDispatch, 'conversationAssetId' | 'userId'>,
        acceptedEffect?: TransactOperation,
    ): Promise<{
        job: ConversationDispatch
        pointer: AssetDocumentPointer
    }> => {
        if (
            edit.role !== 'content'
            && edit.role !== 'capabilityArtifact'
        )
            throw new Error('CANVAS_DOCUMENT_ROLE_UNAVAILABLE')

        const asset = await getAssetRecord(edit.assetId, 'AssetDocumentService.admitCanvasDocumentStep')

        if (
            !asset
            || asset.organizationId !== edit.organizationId
            || !asset.documents[edit.role]
        )
            throw new Error('DOCUMENT_ROLE_NOT_FOUND')

        const publication = new CanvasDocumentPublication()

        if (await publication.hasPending(edit))
            throw new Error('CANVAS_ASSET_WRITE_BUSY')

        let job: ConversationDispatch | undefined
        const pointer = await settleOnce({
            ...lease,
            asset,
            role: edit.role,
            workspaceId: edit.workspaceId,
            canvasStep: {
                step: edit.step.step,
                expectedVersion: edit.expectedVersion,
                commit: async (operations, priorStreamSequence) => void (job = await publication.admit(
                    edit,
                    source,
                    priorStreamSequence,
                    acceptedEffect ? [...operations, acceptedEffect] : operations,
                )),
            },
        })

        if (!job)
            throw new Error('CANVAS_DOCUMENT_ADMISSION_MISSING')

        return {
            job,
            pointer,
        }
    },
    submitSteps: async ({
        payload,
        requester,
        withWrite,
    }: {
        payload: AssetSubmitStepsPayload
        requester: AssetRequesterContext
        withWrite?: <T>(write: () => Promise<T>) => Promise<T>
    }): Promise<SubmitResult | { error: string }> => {
        if (!ASSET_DOCUMENT_ROLES.includes(payload.role))
            return { error: 'INVALID_DOCUMENT_ROLE' }

        if (payload.role === 'provenance')
            return { error: 'PROVENANCE_IS_READ_ONLY' }

        if (
            !Array.isArray(payload.steps)
            || payload.steps.length < 1
            || payload.steps.length > 50
        )
            return { error: 'INVALID_STEP_BATCH' }

        if (
            !Number.isSafeInteger(payload.baseVersion)
            || payload.baseVersion < 0
            || !Number.isSafeInteger(payload.expectedVersion)
            || payload.expectedVersion < 0
        )
            return { error: 'INVALID_DOCUMENT_VERSION' }

        const authorized = await AssetModel.get({
            assetId: payload.assetId,
            requester,
            origin: 'AssetDocumentService.submitSteps:authorize',
        })

        if ('error' in authorized)
            return authorized

        if (
            payload.role === 'conversation'
            && authorized.conversationRuntime === 'deep-agents'
        )
            return { error: 'CONVERSATION_TRANSCRIPT_IS_SERVER_MANAGED' }

        const asset = authorized

        if (asset.organizationId !== payload.organizationId)
            return { error: 'NOT_FOUND' }

        if (!asset.documents[payload.role])
            return { error: 'DOCUMENT_ROLE_NOT_FOUND' }

        if (!requester.editableWorkspaceIds.includes(payload.workspaceId))
            return { error: 'PERMISSION_DENIED' }

        if (!verifyLease(
            asset,
            payload.workspaceId,
            payload.leaseId,
            payload.holderId,
        ))
            return { error: 'LEASE_INVALID' }

        const write = async (): Promise<SubmitResult | { error: string }> => {
            if (
                payload.role === 'content'
                || payload.role === 'capabilityArtifact'
            ) {
                const current = await getAssetRecord(payload.assetId, 'AssetDocumentService.submitSteps:currentVersion')
                const version = current?.documents[payload.role]?.version

                if (
                    !current
                    || current.organizationId !== payload.organizationId
                    || version === undefined
                )
                    return { error: 'DOCUMENT_ROLE_NOT_FOUND' }

                if (!verifyLease(
                    current,
                    payload.workspaceId,
                    payload.leaseId,
                    payload.holderId,
                ))
                    return { error: 'LEASE_INVALID' }

                if (
                    payload.expectedVersion < version
                    || await new CanvasDocumentPublication().hasPending(payload)
                )
                    return {
                        status: 'CONFLICT',
                        currentVersion: version,
                    }
            }

            return await AssetProseMirrorStepTransport.fromSingleton().submitSteps(payload)
        }
        const result = withWrite ? await withWrite(write) : await write()

        if (
            'status' in result
            && result.status === 'ACCEPTED'
        ) {
            const settlementRequest: AssetDocumentSettlementRequest = {
                organizationId: payload.organizationId,
                assetId: payload.assetId,
                role: payload.role,
                workspaceId: payload.workspaceId,
                leaseId: payload.leaseId,
                holderId: payload.holderId,
                requester,
            }
            assetDocumentSettlementScheduler.schedule(
                getAssetDocumentSettlementKey(settlementRequest),
                settlementRequest,
            )
        }

        return result
    },
    resume: async ({
        coordinate,
        requester,
        localVersion = 0,
        localStreamSeq = 0,
        acceptSnapshot = true,
        activateLiveRelay = false,
        workspaceId,
    }: {
        coordinate: AssetDocCoordinate
        requester: AssetRequesterContext
        localVersion?: number
        localStreamSeq?: number
        acceptSnapshot?: boolean
        activateLiveRelay?: boolean
        workspaceId?: string
    }) => {
        if (!ASSET_DOCUMENT_ROLES.includes(coordinate.role))
            return { error: 'INVALID_DOCUMENT_ROLE' }

        if (
            !Number.isSafeInteger(localVersion)
            || localVersion < 0
            || !Number.isSafeInteger(localStreamSeq)
            || localStreamSeq < 0
        )
            return { error: 'INVALID_DOCUMENT_CURSOR' }

        const authorized = await AssetModel.get({
            assetId: coordinate.assetId,
            requester,
            origin: 'AssetDocumentService.resume:authorize',
        })

        if ('error' in authorized)
            return authorized

        if (authorized.organizationId !== coordinate.organizationId)
            return { error: 'NOT_FOUND' }

        if (!authorized.documents[coordinate.role])
            return { error: 'DOCUMENT_ROLE_NOT_FOUND' }

        const asset = authorized
        const clear = await readSessionDocumentClear(asset, coordinate.role)

        if (
            clear
            && (clear.blankVersion === undefined || asset.documents.conversation!.version < clear.blankVersion)
        )
            return { error: 'DOCUMENT_ROLE_NOT_FOUND' }

        const liveSubject = activateLiveRelay
            && !clear
            ? workspaceId
                ? ensureAssetDocumentEventRelay({
                    coordinate,
                    requester,
                    workspaceId,
                })
                : undefined
            : undefined

        if (
            activateLiveRelay
            && !workspaceId
        )
            return { error: 'WORKSPACE_ID_REQUIRED' }

        const snapshot = getSnapshotReference(asset, coordinate.role)
        const transport = AssetProseMirrorStepTransport.fromSingleton()
        const state = await transport.getCurrentSubjectState(coordinate)
        const candidates = !clear
            && state.streamSequence > localStreamSeq
            ? await transport.replay(
                coordinate,
                localStreamSeq + 1,
                RESUME_EVENT_SCAN_LIMIT,
            )
            : []

        if (
            !clear
            && await readSessionDocumentClear(asset, coordinate.role)
        )
            return { error: 'DOCUMENT_ROLE_NOT_FOUND' }

        const page = buildResumeEventPage({
            candidates,
            localStreamSeq,
            effectiveVersion: acceptSnapshot
                ? Math.max(localVersion, snapshot?.version ?? 0)
                : localVersion,
        })

        return {
            snapshot,
            currentVersion: Math.max(snapshot?.version ?? 0, state.documentVersion),
            currentStreamSeq: page.replayedThroughStreamSeq,
            latestStreamSeq: state.streamSequence,
            hasMore: page.replayedThroughStreamSeq < state.streamSequence,
            streamName: getOrganizationAssetStepStreamName(coordinate.organizationId),
            subject: getAssetStepSubject(coordinate),
            ...(liveSubject ? { liveSubject } : {}),
            events: page.events,
        }
    },
    settle,
}

export default AssetDocumentService
