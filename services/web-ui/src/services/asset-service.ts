import {
    WorkspaceAssetProjection,
    WorkspaceAssetSynchronization,
} from '@lixpi/canvas-components/workspace'
import {
    getAssetEventSubject,
    NATS_SUBJECTS,
    type Asset,
    type AssetDocumentRole,
    type AssetMeta,
    type AssetPrimaryCategory,
    type AssetScope,
    type CanvasState,
    type SubjectIdentityClassification,
    type GeneratedOutputReviewRequest,
    type GeneratedOutputReviewResponse,
} from '@lixpi/constants'
import {
    type AssetDocResumeResult,
    type AssetDocSnapshot,
    type AssetDocSnapshotReference,
} from '@lixpi/prosemirror'
import { fetchRetryableGet } from '@lixpi/canvas-engine/frontend/media'
import {
    type AuthTokenProvider,
    type UserStateStore,
} from '@lixpi/auth-client'

import { servicesStore } from '$src/stores/servicesStore.ts'
import { assetsStore } from '$src/stores/assetsStore.ts'
import {
    assetDocumentsStore,
    type AssetDocumentSnapshot,
} from '$src/stores/assetDocumentsStore.ts'
import { workspaceStore } from '$src/stores/workspaceStore.ts'

const { ASSET_SUBJECTS } = NATS_SUBJECTS
const ASSET_LOAD_CONCURRENCY = 8
const ASSET_DOCUMENT_RESUME_TIMEOUT_MS = 15000
const API_BASE_URL = (import.meta.env.VITE_API_URL || '').replace(/\/$/, '')

export type AssetServiceConfig = {
    auth: AuthTokenProvider
    userStore: UserStateStore
}

const mapWithConcurrency = async <T, R>(
    items: T[],
    concurrency: number,
    mapItem: (item: T) => Promise<R>,
): Promise<R[]> => {
    const results = new Array<R>(items.length)
    const entries = items.entries()

    const workers = Array.from(
        { length: Math.min(concurrency, items.length) },
        async () => {
            while (true) {
                const entry = entries.next()

                if (entry.done)
                    return

                const [index, item] = entry.value
                results[index] = await mapItem(item)
            }
        },
    )
    await Promise.all(workers)

    return results
}

export class AssetService {
    private readonly workspaceAssets: WorkspaceAssetProjection
    private readonly workspaceAssetReads = new Map<string, Promise<Asset | { error: string }>>()
    private readonly workspaceDocumentReads = new Map<string, Promise<AssetDocumentSnapshot>>()
    // Full workspace loads in progress, counted per workspace, and the
    // listeners told when one settles.
    private readonly workspaceLoads = new Map<string, number>()
    private readonly workspaceLoadSettled = new Set<() => void>()

    constructor(private readonly config: AssetServiceConfig) {
        this.workspaceAssets = new WorkspaceAssetProjection({
            get: (assetId, workspaceId) => this.readWorkspaceAsset(assetId, workspaceId),
            hasDocument: (
                assetId,
                role,
                version,
            ) => {
                const cached = assetDocumentsStore.get(assetId, role)

                return Boolean(cached && cached.version >= version)
            },
            loadDocument: coordinate => this.loadWorkspaceDocument(coordinate),
            readAsset: assetId => assetsStore.get(assetId),
            publishAsset: asset => assetsStore.upsert(asset),
            publishAssets: (workspaceId, assets) => assetsStore.setAssets(workspaceId, assets),
            publishDocuments: snapshots => assetDocumentsStore.setMany(snapshots),
            setLoading: workspaceId => assetsStore.setLoading(workspaceId),
            setError: error => assetsStore.setError(error),
            reportError: (message, error) => console.warn(
                '[AssetService]',
                message,
                error,
            ),
        })
    }

    private async request<T>(
        subject: string,
        payload: Record<string, unknown>,
        timeout?: number,
    ): Promise<T> {
        const nats = servicesStore.getData('nats')

        if (!nats)
            throw new Error('NATS service unavailable')

        return (await nats.request(
            subject,
            {
                token: await this.config.auth.getTokenSilently(),
                ...payload,
            },
            timeout,
        )) as T
    }

    private async loadAssetsById(
        assetIds: readonly string[],
        workspaceId?: string,
    ): Promise<Asset[]> {
        const results = await mapWithConcurrency(
            [...assetIds],
            ASSET_LOAD_CONCURRENCY,
            async assetId => {
                try {
                    return await this.get(assetId, workspaceId)
                } catch (error) {
                    console.warn(
                        '[AssetService] Asset load failed; synchronization will retry it',
                        {
                            assetId,
                            error,
                        },
                    )

                    return { error: 'ASSET_LOAD_FAILED' }
                }
            },
        )

        return results.filter((result): result is Asset => !('error' in result))
    }

    async fetchDocumentSnapshot(reference: Pick<AssetDocSnapshotReference, 'url' | 'assetId' | 'organizationId' | 'role'>): Promise<AssetDocSnapshot> {
        const response = await fetchRetryableGet(
            `${API_BASE_URL}${reference.url}`,
            {
                headers: { Authorization: `Bearer ${await this.config.auth.getTokenSilently()}` },
            },
        )

        if (!response.ok)
            throw new Error(`Asset document snapshot fetch failed: ${response.status}`)

        const snapshot = (await response.json()) as AssetDocSnapshot

        if (
            snapshot.assetId !== reference.assetId
            || snapshot.organizationId !== reference.organizationId
            || snapshot.role !== reference.role
        )
            throw new Error('ASSET_DOCUMENT_SNAPSHOT_COORDINATE_MISMATCH')

        return snapshot
    }

    private async readWorkspaceAsset(
        assetId: string,
        workspaceId: string,
    ): Promise<Asset | { error: string }> {
        const key = JSON.stringify([workspaceId, assetId])
        const request = this.workspaceAssetReads.get(key) ?? this.get(assetId, workspaceId)
        this.workspaceAssetReads.set(key, request)

        try {
            return await request
        } finally {
            if (this.workspaceAssetReads.get(key) === request)
                this.workspaceAssetReads.delete(key)
        }
    }

    private async loadWorkspaceDocument(coordinate: Pick<AssetDocSnapshotReference, 'assetId' | 'organizationId' | 'role'>): Promise<AssetDocumentSnapshot> {
        const key = JSON.stringify([coordinate.organizationId, coordinate.assetId, coordinate.role])
        const request = this.workspaceDocumentReads.get(key) ?? this.readWorkspaceDocument(coordinate)
        this.workspaceDocumentReads.set(key, request)

        try {
            return await request
        } finally {
            if (this.workspaceDocumentReads.get(key) === request)
                this.workspaceDocumentReads.delete(key)
        }
    }

    private async readWorkspaceDocument(coordinate: Pick<AssetDocSnapshotReference, 'assetId' | 'organizationId' | 'role'>): Promise<AssetDocumentSnapshot> {
        const snapshot = await this.fetchDocumentSnapshot({
            ...coordinate,
            url: `/api/assets/${encodeURIComponent(coordinate.assetId)}/documents/${coordinate.role}/snapshot`,
        })

        return {
            assetId: snapshot.assetId,
            role: snapshot.role,
            version: snapshot.version,
            doc: snapshot.doc,
        }
    }

    async hydrateArtifact(
        assetId: string,
        workspaceId: string,
    ): Promise<Asset | { error: string }> {
        const current = (): boolean => workspaceStore.getData('workspaceId') === workspaceId
        const asset = await this.readWorkspaceAsset(assetId, workspaceId)

        if (!current())
            return { error: 'WORKSPACE_CHANGED' }

        if ('error' in asset)
            return asset

        const pointer = asset.documents.capabilityArtifact

        if (!pointer)
            return { error: 'DOCUMENT_SNAPSHOT_NOT_FOUND' }

        assetsStore.upsert(asset)
        const cached = assetDocumentsStore.get(assetId, 'capabilityArtifact')

        if (
            !cached
            || cached.version < pointer.version
        ) {
            const snapshot = await this.loadWorkspaceDocument({
                organizationId: asset.organizationId,
                assetId,
                role: 'capabilityArtifact',
            })

            if (current())
                assetDocumentsStore.set(snapshot)
        }

        return asset
    }

    async get(
        assetId: string,
        workspaceId?: string,
    ): Promise<Asset | { error: string }> {
        return await this.request(
            ASSET_SUBJECTS.GET,
            {
                assetId,
                ...(workspaceId ? { workspaceId } : {}),
            },
        )
    }

    async ensureAssetsLoaded(assetIds: readonly string[]): Promise<Asset[]> {
        const missingAssetIds = [...new Set(assetIds)].filter(assetId => assetId && !assetsStore.get(assetId))
        const loadedAssets = await this.loadAssetsById(missingAssetIds)

        for (const asset of loadedAssets)
            assetsStore.upsert(asset)

        return loadedAssets
    }

    async refresh(
        assetId: string,
        workspaceId?: string,
    ): Promise<Asset | { error: string }> {
        const asset = await this.get(assetId, workspaceId)

        if ('error' in asset)
            return asset

        assetsStore.upsert(asset)

        for (const role of Object.keys(asset.documents) as AssetDocumentRole[]) {
            const cached = assetDocumentsStore.get(asset.assetId, role)

            if (
                cached
                && cached.version >= (asset.documents[role]?.version ?? 0)
            )
                continue

            await this.resumeDocument({
                organizationId: asset.organizationId,
                assetId: asset.assetId,
                role,
            })
        }

        return asset
    }

    startWorkspaceSynchronization(workspaceId: string): () => void {
        const owner = new WorkspaceAssetSynchronization(
            workspaceId,
            {
                subscribe: listener => {
                    const nats = servicesStore.getData('nats')
                    const userId = this.config.userStore.getData('userId') as string
                    const subscriptions: { unsubscribe: () => void }[] = []
                    const release = (): void => {
                        const errors: unknown[] = []

                        for (const subscription of subscriptions.splice(0)) {
                            try {
                                subscription.unsubscribe()
                            } catch (error) {
                                errors.push(error)
                            }
                        }

                        if (errors.length)
                            throw new AggregateError(errors, 'Asset event subscription cleanup failed')
                    }

                    try {
                        if (
                            nats
                            && userId
                        ) {
                            for (const [eventName, canonicalSubject] of Object.entries(ASSET_SUBJECTS.EVENTS)) {
                                subscriptions.push(
                                    nats.subscribe(
                                        getAssetEventSubject(userId, canonicalSubject),
                                        (data: unknown) => {
                                            const assetId = data
                                                && typeof data === 'object'
                                                && 'assetId' in data
                                                && typeof data.assetId === 'string'
                                                ? data.assetId
                                                : ''
                                            listener({
                                                assetId,
                                                deleted: eventName === 'DELETED',
                                            })
                                        },
                                    ),
                                )
                            }
                        }

                        return release
                    } catch (error) {
                        try {
                            release()
                        } catch (cleanupError) {
                            throw new AggregateError([error, cleanupError], 'Asset event subscription failed')
                        }

                        throw error
                    }
                },
                onReconnect: listener => servicesStore.getData('nats')?.onReconnect?.(() => {
                    this.workspaceAssetReads.clear()
                    this.workspaceDocumentReads.clear()
                    listener()
                }) ?? (() => {}),
                needsRecovery: () => workspaceStore.getData('workspaceId') === workspaceId
                    && this.workspaceAssets.needsHydration(
                        workspaceStore.getData('canvasState'),
                    ),
                // A full load already covers the canvas it started from, so
                // referenced Assets are reconciled after it settles.
                readCanvas: () => workspaceStore.getData('workspaceId') === workspaceId
                    && !this.workspaceLoads.has(workspaceId)
                    ? workspaceStore.getData('canvasState')
                    : undefined,
                observeCanvas: changed => {
                    const notify = (): void => void changed()
                    this.workspaceLoadSettled.add(notify)
                    let stopWorkspace: () => void

                    try {
                        stopWorkspace = workspaceStore.listen(notify)
                    } catch (error) {
                        this.workspaceLoadSettled.delete(notify)

                        throw error
                    }

                    return () => {
                        this.workspaceLoadSettled.delete(notify)
                        stopWorkspace()
                    }
                },
                setInterval: (callback, delay) => {
                    const timer = setInterval(callback, delay)

                    return () => clearInterval(timer)
                },
                load: current => this.loadWorkspaceAssets(workspaceId, current),
                read: assetId => assetsStore.get(assetId),
                fetch: (assetId, sourceWorkspaceId) => this.get(assetId, sourceWorkspaceId),
                publish: asset => assetsStore.upsert(asset),
                hydrate: (assets, current) => this.workspaceAssets.hydrate(assets, current),
                remove: assetId => assetsStore.remove(assetId),
                reportError: error => console.error('[AssetService] Asset synchronization failed', error),
            },
        )

        return owner.destroy
    }

    async list({
        workspaceId,
        primaryCategory,
        limit = 50,
        cursor,
    }: {
        workspaceId?: string
        primaryCategory?: AssetPrimaryCategory
        limit?: number
        cursor?: string
    } = {}): Promise<{
        items: AssetMeta[]
        cursor?: string
    }> {
        const result = await this.request<{
            items: AssetMeta[]
            cursor?: string
        } | { error: string }>(
            ASSET_SUBJECTS.LIST,
            {
                workspaceId,
                primaryCategory,
                limit,
                cursor,
            },
        )

        if ('error' in result)
            throw new Error(`Asset list failed: ${result.error}`)

        if (!Array.isArray(result.items))
            throw new Error('Asset list failed: invalid response')

        return result
    }

    // `canvasState` lets a caller load the assets of a workspace it fetched
    // before the store holds it; otherwise the store's canvas is used.
    async loadWorkspaceAssets(
        workspaceId: string,
        current: () => boolean = () => true,
        canvasState?: CanvasState,
    ): Promise<Asset[]> {
        const workspace = workspaceStore.getData()

        if (workspace?.workspaceId !== workspaceId)
            return []

        this.workspaceLoads.set(workspaceId, (this.workspaceLoads.get(workspaceId) ?? 0) + 1)

        try {
            return await this.workspaceAssets.load(
                workspaceId,
                canvasState ?? workspace.canvasState,
                () => current() && workspaceStore.getData('workspaceId') === workspaceId,
            )
        } finally {
            const remaining = (this.workspaceLoads.get(workspaceId) ?? 1) - 1

            if (remaining > 0)
                this.workspaceLoads.set(workspaceId, remaining)
            else
                this.workspaceLoads.delete(workspaceId)

            for (const settled of [...this.workspaceLoadSettled])
                settled()
        }
    }

    async resumeDocument({
        organizationId,
        assetId,
        role,
        localVersion = 0,
        localStreamSeq = 0,
    }: {
        organizationId: string
        assetId: string
        role: AssetDocumentRole
        localVersion?: number
        localStreamSeq?: number
    }): Promise<any> {
        const {
            result,
            snapshot,
        } = await this.requestDocumentResume({
            organizationId,
            assetId,
            role,
            localVersion,
            localStreamSeq,
        })

        if (snapshot)
            assetDocumentsStore.set(snapshot)

        return result
    }

    private async requestDocumentResume({
        organizationId,
        assetId,
        role,
        localVersion,
        localStreamSeq,
    }: {
        organizationId: string
        assetId: string
        role: AssetDocumentRole
        localVersion: number
        localStreamSeq: number
    }): Promise<{
        result: AssetDocResumeResult
        snapshot: AssetDocumentSnapshot | null
    }> {
        const result = await this.request<AssetDocResumeResult>(
            ASSET_SUBJECTS.DOCUMENT_RESUME,
            {
                organizationId,
                assetId,
                role,
                localVersion,
                localStreamSeq,
            },
            ASSET_DOCUMENT_RESUME_TIMEOUT_MS,
        )

        if (result.snapshot) {
            const snapshot = await this.fetchDocumentSnapshot(result.snapshot)

            return {
                result,
                snapshot: {
                    assetId,
                    role,
                    version: snapshot.version,
                    doc: snapshot.doc,
                },
            }
        }

        return {
            result,
            snapshot: null,
        }
    }

    async create({
        organizationId,
        workspaceId,
        title,
        primaryCategory,
        initialDoc,
        assetId,
    }: {
        organizationId: string
        workspaceId: string
        title: string
        primaryCategory: 'document' | 'conversation'
        initialDoc?: object
        assetId?: string
    }): Promise<Asset> {
        const result = await this.request<Asset | { error: string }>(
            ASSET_SUBJECTS.CREATE,
            {
                organizationId,
                originWorkspaceId: workspaceId,
                scope: 'workspace',
                scopeOwnerId: workspaceId,
                title,
                primaryCategory,
                ...(assetId ? { assetId } : {}),
                ...(initialDoc ? { initialDoc } : {}),
            },
        )

        if ('error' in result)
            throw new Error(`Asset creation failed: ${result.error}`)

        assetsStore.upsert(result)

        return result
    }

    async updateMetadata(
        assetId: string,
        expectedRevision: number,
        updates: {
            title?: string
            descriptor?: Asset['descriptor']
        },
        workspaceId?: string,
    ): Promise<Asset | { error: string }> {
        const result = await this.request<Asset | { error: string }>(
            ASSET_SUBJECTS.UPDATE_METADATA,
            {
                assetId,
                expectedRevision,
                ...(workspaceId ? { workspaceId } : {}),
                ...updates,
            },
        )

        if (!('error' in result))
            assetsStore.upsert(result)

        return result
    }

    async attestSubjectIdentity(
        assetId: string,
        assetRevision: number,
        classification: SubjectIdentityClassification,
    ): Promise<Asset | { error: string }> {
        const result = await this.request<Asset | { error: string }>(
            ASSET_SUBJECTS.SUBJECT_IDENTITY_ATTEST,
            {
                assetId,
                assetRevision,
                classification,
            },
        )

        if (!('error' in result))
            assetsStore.upsert(result)

        return result
    }

    async changeScope(
        assetId: string,
        expectedRevision: number,
        scope: AssetScope,
        scopeOwnerId: string,
    ): Promise<Asset | { error: string }> {
        const result = await this.request<Asset | { error: string }>(
            ASSET_SUBJECTS.CHANGE_SCOPE,
            {
                assetId,
                expectedRevision,
                scope,
                scopeOwnerId,
            },
        )

        if (!('error' in result))
            assetsStore.upsert(result)

        return result
    }

    async reviewGeneratedOutput(payload: GeneratedOutputReviewRequest): Promise<GeneratedOutputReviewResponse | { error: string }> {
        const result = await this.request<GeneratedOutputReviewResponse | { error: string }>(ASSET_SUBJECTS.REVIEW_GENERATED_OUTPUT, payload)

        if (!('error' in result))
            await Promise.all(
                result.affectedAssetIds.map(async assetId => await this.refresh(assetId)),
            )

        return result
    }

    async attach(payload: {
        canvasId?: string
        assetId: string
        workspaceId: string
        nodeId?: string
        surfaceId?: string
        workspaceMutation?: Record<string, unknown>
    }): Promise<unknown> {
        return await this.request(ASSET_SUBJECTS.ATTACH, payload)
    }

    async detach(payload: {
        canvasId?: string
        assetId: string
        workspaceId?: string
        nodeId?: string
        surfaceId?: string
        referenceType?: 'workspace' | 'catalog'
        workspaceMutation?: Record<string, unknown>
    }): Promise<unknown> {
        return await this.request(ASSET_SUBJECTS.DETACH, payload)
    }

    async acquireLease(
        assetId: string,
        workspaceId: string,
        holderId: string,
    ): Promise<Asset['editLease'] | { error: string }> {
        return await this.request(
            ASSET_SUBJECTS.ACQUIRE_LEASE,
            {
                assetId,
                workspaceId,
                holderId,
            },
        )
    }

    async renewLease(
        assetId: string,
        workspaceId: string,
        leaseId: string,
        holderId: string,
    ): Promise<Asset['editLease'] | { error: string }> {
        return await this.request(
            ASSET_SUBJECTS.RENEW_LEASE,
            {
                assetId,
                workspaceId,
                leaseId,
                holderId,
            },
        )
    }

    async releaseLease(
        assetId: string,
        workspaceId: string,
        leaseId: string,
        holderId: string,
    ): Promise<void> {
        await this.request(
            ASSET_SUBJECTS.RELEASE_LEASE,
            {
                assetId,
                workspaceId,
                leaseId,
                holderId,
            },
        )
    }

    getRenditionUrl(
        assetId: string,
        rendition: string,
    ): string {
        return `/api/assets/${assetId}/renditions/${rendition}`
    }
}

export default AssetService
