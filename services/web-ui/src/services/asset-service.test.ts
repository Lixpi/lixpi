import {
    beforeEach,
    describe,
    expect,
    it,
    vi,
} from 'vitest'
import {
    getAssetEventSubject,
    NATS_SUBJECTS,
    type Asset,
    type CanvasState,
} from '@lixpi/constants'

import AssetService from './asset-service.ts'

const mocks = vi.hoisted(() => ({
    getTokenSilently: vi.fn(),
    request: vi.fn(),
    getWorkspace: vi.fn(),
    listenWorkspace: vi.fn(),
    getAsset: vi.fn(),
    setLoading: vi.fn(),
    setAssets: vi.fn(),
    setError: vi.fn(),
    upsert: vi.fn(),
    remove: vi.fn(),
    subscribe: vi.fn(),
    unsubscribe: vi.fn(),
    getDocument: vi.fn(() => undefined),
    setDocument: vi.fn(),
}))

vi.mock('$src/stores/servicesStore.ts', () => ({
    servicesStore: {
        getData: vi.fn(() => ({
            request: mocks.request,
            subscribe: mocks.subscribe,
        })),
    },
}))

vi.mock('$src/stores/assetsStore.ts', () => ({
    assetsStore: {
        get: mocks.getAsset,
        setLoading: mocks.setLoading,
        setAssets: mocks.setAssets,
        setError: mocks.setError,
        upsert: mocks.upsert,
        remove: mocks.remove,
    },
}))

vi.mock('$src/stores/assetDocumentsStore.ts', () => ({
    assetDocumentsStore: {
        get: mocks.getDocument,
        set: mocks.setDocument,
        setMany: vi.fn(),
    },
}))

vi.mock('$src/stores/workspaceStore.ts', () => ({
    workspaceStore: {
        getData: mocks.getWorkspace,
        listen: mocks.listenWorkspace,
    },
}))

const createAssetService = (): AssetService => new AssetService({
    auth: { getTokenSilently: mocks.getTokenSilently },
    userStore: { getData: () => 'user-1' } as never,
})

const makeAsset = (overrides: Partial<Asset> & Pick<Asset, 'assetId' | 'title'>): Asset => {
    return {
        organizationId: 'organization-1',
        scope: 'workspace',
        scopeOwnerId: 'workspace-1',
        originWorkspaceId: 'workspace-1',
        ownerUserId: 'user-1',
        documents: {},
        states: {
            lifecycle: 'active',
            media: 'ready',
            conversation: 'none',
            provenance: 'none',
        },
        referenceCount: 1,
        revision: 1,
        createdAt: 1,
        updatedAt: 1,
        ...overrides,
    }
}

describe('AssetService.refresh', () => {
    beforeEach(() => {
        vi.clearAllMocks()
        mocks.getTokenSilently.mockResolvedValue('token')
        mocks.getDocument.mockReset()
    })

    it.each([12, 13, 14])('refreshes the document only when cached version %i trails the Asset pointer', async cachedVersion => {
        const asset = makeAsset({
            assetId: 'sequence',
            title: 'Named sequence',
            documents: { capabilityArtifact: {
                role: 'capabilityArtifact',
                version: 13,
                blobHash: 'next',
                byteSize: 10,
                schemaVersion: 'media-sequence-v1',
                updatedAt: 1,
            } },
        })
        mocks.request.mockResolvedValueOnce(asset)
        mocks.getDocument.mockReturnValue({ version: cachedVersion } as never)
        const service = createAssetService()
        const resume = vi.spyOn(service, 'resumeDocument').mockResolvedValue({})

        try {
            await service.refresh('sequence', 'workspace-1')
            expect(mocks.upsert).toHaveBeenCalledWith(asset)

            if (cachedVersion < 13)
                expect(resume).toHaveBeenCalledExactlyOnceWith({
                    organizationId: 'organization-1',
                    assetId: 'sequence',
                    role: 'capabilityArtifact',
                })
            else
                expect(resume).not.toHaveBeenCalled()
        } finally {
            resume.mockRestore()
            mocks.getDocument.mockReset()
        }
    })
})

describe('AssetService.startWorkspaceSynchronization', () => {
    const stopWorkspace = vi.fn()
    let workspaceChanged = () => {}
    let workspace: {
        workspaceId: string
        canvasState: CanvasState
    }
    const documentCanvas = (assetIds: string[]): CanvasState => ({
        nodes: assetIds.map(assetId => ({
            nodeId: `node-${assetId}`,
            type: 'document',
            assetId,
            position: {
                x: 0,
                y: 0,
            },
            dimensions: {
                width: 300,
                height: 200,
            },
        })),
        edges: [],
        viewport: {
            x: 0,
            y: 0,
            zoom: 1,
        },
    })
    const assetRequests = () => mocks.request.mock.calls.filter(([subject]) => subject === NATS_SUBJECTS.ASSET_SUBJECTS.GET)

    beforeEach(() => {
        vi.clearAllMocks()
        mocks.subscribe.mockReturnValue({ unsubscribe: mocks.unsubscribe })
        mocks.getAsset.mockReturnValue(undefined)
        mocks.getTokenSilently.mockResolvedValue('token')
        workspace = {
            workspaceId: 'workspace-1',
            canvasState: documentCanvas([]),
        }
        mocks.getWorkspace.mockImplementation((key?: keyof typeof workspace) => key ? workspace[key] : workspace)
        mocks.listenWorkspace.mockImplementation((run: () => void) => {
            workspaceChanged = run

            return stopWorkspace
        })
    })

    it('loads the Asset of a new canvas placement when the canvas changes, without reloading the workspace', async () => {
        const placed = makeAsset({
            assetId: 'placed',
            title: 'Placed document',
        })
        mocks.request.mockResolvedValue(placed)
        const service = createAssetService()
        const loadWorkspaceAssets = vi.spyOn(service, 'loadWorkspaceAssets')
        const stop = service.startWorkspaceSynchronization('workspace-1')
        expect(assetRequests()).toHaveLength(0)

        workspace.canvasState = documentCanvas(['placed'])
        workspaceChanged()

        await vi.waitFor(() => expect(mocks.upsert).toHaveBeenCalledWith(placed))
        expect(assetRequests()).toEqual([[
            NATS_SUBJECTS.ASSET_SUBJECTS.GET,
            {
                token: 'token',
                assetId: 'placed',
                workspaceId: 'workspace-1',
            },
            undefined,
        ]])
        expect(loadWorkspaceAssets).not.toHaveBeenCalled()
        stop()
        expect(stopWorkspace).toHaveBeenCalledOnce()
    })

    it('leaves referenced Assets to a full workspace load in progress', async () => {
        const placed = makeAsset({
            assetId: 'placed',
            title: 'Placed document',
        })
        let respond!: (asset: Asset) => void
        mocks.request.mockImplementationOnce(() => new Promise(resolve => void (respond = resolve)))
        mocks.setAssets.mockImplementation(() => mocks.getAsset.mockImplementation(id => id === 'placed' ? placed : undefined))
        workspace.canvasState = documentCanvas(['placed'])
        const service = createAssetService()
        const load = service.loadWorkspaceAssets('workspace-1')
        const stop = service.startWorkspaceSynchronization('workspace-1')
        workspaceChanged()

        await vi.waitFor(() => expect(assetRequests()).toHaveLength(1))
        respond(placed)
        await load
        expect(assetRequests()).toHaveLength(1)
        expect(mocks.setAssets).toHaveBeenCalledWith('workspace-1', [placed])
        stop()
        mocks.setAssets.mockReset()
        mocks.getAsset.mockReset()
    })

    it('does not reload the workspace catalog for events about unloaded Assets', () => {
        vi.useFakeTimers()
        const service = createAssetService()
        const loadWorkspaceAssets = vi.spyOn(service, 'loadWorkspaceAssets').mockResolvedValue([])
        const stop = service.startWorkspaceSynchronization('workspace-1')
        const updatedSubject = getAssetEventSubject(
            'user-1',
            NATS_SUBJECTS.ASSET_SUBJECTS.EVENTS.UPDATED,
        )
        const updatedSubscription = mocks.subscribe.mock.calls.find(
            ([subject]) => subject === updatedSubject,
        )
        const onUpdated = updatedSubscription?.[1] as ((data: { assetId: string }) => void) | undefined

        expect(onUpdated).toBeTypeOf('function')
        onUpdated?.({ assetId: 'unloaded-asset' })
        expect(loadWorkspaceAssets).not.toHaveBeenCalled()

        stop()
        vi.useRealTimers()
    })
})

describe('AssetService.create', () => {
    beforeEach(() => {
        vi.clearAllMocks()
        mocks.getTokenSilently.mockResolvedValue('token')
    })

    it('rejects API errors without inserting the error reply into the Asset store', async () => {
        mocks.request.mockResolvedValue({ error: 'INITIAL_EMBEDDED_ASSETS_REQUIRE_ATTACH' })
        const service = createAssetService()

        await expect(service.create({
            organizationId: 'organization-1',
            workspaceId: 'workspace-1',
            title: 'Referenced Fixture Artifact request',
            primaryCategory: 'conversation',
            assetId: 'conversation-1',
            initialDoc: {
                type: 'doc',
                content: [],
            },
        })).rejects.toThrow('Asset creation failed: INITIAL_EMBEDDED_ASSETS_REQUIRE_ATTACH')

        expect(mocks.request).toHaveBeenCalledWith(
            NATS_SUBJECTS.ASSET_SUBJECTS.CREATE,
            expect.objectContaining({
                token: 'token',
                assetId: 'conversation-1',
                primaryCategory: 'conversation',
            }),
            undefined,
        )
        expect(mocks.upsert).not.toHaveBeenCalled()
    })
})

describe('AssetService.loadWorkspaceAssets', () => {
    beforeEach(() => {
        vi.clearAllMocks()
        mocks.getTokenSilently.mockResolvedValue('token')
        mocks.getAsset.mockReturnValue(undefined)
        mocks.getWorkspace.mockImplementation((key?: string) =>
            key === 'workspaceId' ? 'workspace-1' : ({
                workspaceId: 'workspace-1',
                canvasState: {
                    nodes: [{
                        nodeId: 'timeline-node',
                        type: 'capabilityArtifact',
                        assetId: 'timeline-asset',
                        artifactTypeId: 'fixture-artifact',
                        position: {
                            x: 0,
                            y: 0,
                        },
                        dimensions: {
                            width: 400,
                            height: 300,
                        },
                    }],
                },
            })
        )
    })

    it('shares pending Artifact metadata and reads the initial snapshot directly over HTTP', async () => {
        const asset = makeAsset({
            assetId: 'timeline-asset',
            title: 'Artifact',
            documents: { capabilityArtifact: {
                role: 'capabilityArtifact',
                version: 3,
                blobHash: 'snapshot',
                byteSize: 10,
                schemaVersion: 'fixture-artifact-v1',
                updatedAt: 1,
            } },
        })
        const pendingAsset = Promise.withResolvers<Asset>()
        const pendingSnapshot = Promise.withResolvers<Response>()
        mocks.request.mockReturnValue(pendingAsset.promise)
        const fetchSnapshot = vi.fn(() => pendingSnapshot.promise)
        vi.stubGlobal('fetch', fetchSnapshot)

        try {
            const service = createAssetService()
            const route = service.loadWorkspaceAssets('workspace-1')
            const artifact = service.hydrateArtifact(asset.assetId, 'workspace-1')
            await vi.waitFor(() => expect(mocks.request).toHaveBeenCalledOnce())
            pendingAsset.resolve(asset)
            await vi.waitFor(() => expect(mocks.setAssets).toHaveBeenCalledOnce())

            const snapshot = {
                organizationId: asset.organizationId,
                assetId: asset.assetId,
                role: 'capabilityArtifact',
                version: 3,
                schemaVersion: 'fixture-artifact-v1',
                doc: { type: 'doc' },
            }
            pendingSnapshot.resolve(Response.json(snapshot))

            await expect(route).resolves.toEqual([asset])
            await expect(artifact).resolves.toEqual(asset)
            expect(mocks.request).toHaveBeenCalledOnce()
            expect(fetchSnapshot).toHaveBeenCalledExactlyOnceWith(
                expect.stringContaining('/api/assets/timeline-asset/documents/capabilityArtifact/snapshot'),
                {
                    method: 'GET',
                    headers: { Authorization: 'Bearer token' },
                },
            )
            expect(mocks.setDocument).toHaveBeenCalledWith(expect.objectContaining({
                assetId: asset.assetId,
                role: 'capabilityArtifact',
                version: 3,
            }))
        } finally {
            vi.unstubAllGlobals()
        }
    })

    it('recovers a passive document while NATS stays connected through HTTP startup', async () => {
        vi.useFakeTimers()
        const asset = makeAsset({
            assetId: 'timeline-asset',
            title: 'Artifact',
            documents: { capabilityArtifact: {
                role: 'capabilityArtifact',
                version: 3,
                blobHash: 'snapshot',
                byteSize: 10,
                schemaVersion: 'fixture-artifact-v1',
                updatedAt: 1,
            } },
        })
        mocks.request.mockResolvedValue(asset)
        const snapshot = {
            assetId: asset.assetId,
            organizationId: asset.organizationId,
            role: 'capabilityArtifact',
            version: 3,
            schemaVersion: 'fixture-artifact-v1',
            doc: { type: 'doc' },
        }
        const fetchSnapshot = vi.fn()
            .mockRejectedValueOnce(new TypeError('Failed to fetch'))
            .mockResolvedValueOnce(new Response(null, { status: 502 }))
            .mockResolvedValueOnce(Response.json(snapshot))
        vi.stubGlobal('fetch', fetchSnapshot)

        try {
            const load = createAssetService().hydrateArtifact(asset.assetId, 'workspace-1')
            await vi.advanceTimersByTimeAsync(1000)
            await expect(load).resolves.toEqual(asset)
            expect(mocks.request).toHaveBeenCalledOnce()
            expect(fetchSnapshot).toHaveBeenCalledTimes(3)
            expect(mocks.setDocument).toHaveBeenCalledWith(expect.objectContaining({
                assetId: asset.assetId,
                version: 3,
            }))
        } finally {
            vi.unstubAllGlobals()
            vi.useRealTimers()
        }
    })

    it('loads lineage source Assets required by persisted Artifact references', async () => {
        const timelineAsset = makeAsset({
            assetId: 'timeline-asset',
            title: 'Fixture Artifact',
            artifact: {
                artifactTypeId: 'fixture-artifact',
                schemaVersion: 'fixture-artifact-v1',
            },
            lineage: { sourceAssetIds: ['shelby-asset', 'train-asset'] },
            states: {
                lifecycle: 'active',
                media: 'none',
                conversation: 'none',
                provenance: 'sealed',
            },
        })
        const shelbyAsset = makeAsset({
            assetId: 'shelby-asset',
            title: 'Shelby',
            media: {
                kind: 'image',
                originalName: 'shelby.png',
                sourceMimeType: 'image/png',
                modelSafe: true,
                renditions: {},
            },
        })
        const trainAsset = makeAsset({
            assetId: 'train-asset',
            title: 'Slop Train',
            media: {
                kind: 'image',
                originalName: 'train.png',
                sourceMimeType: 'image/png',
                modelSafe: true,
                renditions: {},
            },
        })
        mocks.request.mockImplementation(async (_subject: string, payload: Record<string, unknown>) => {
            if (payload.assetId === 'timeline-asset')
                return timelineAsset

            if (payload.assetId === 'shelby-asset')
                return shelbyAsset

            if (payload.assetId === 'train-asset')
                return trainAsset

            return { error: 'NOT_FOUND' }
        })

        const service = createAssetService()
        const assets = await service.loadWorkspaceAssets('workspace-1')

        expect(assets.map(asset => [asset.assetId, asset.title])).toEqual([
            ['timeline-asset', 'Fixture Artifact'],
            ['shelby-asset', 'Shelby'],
            ['train-asset', 'Slop Train'],
        ])
        expect(mocks.setAssets).toHaveBeenCalledWith('workspace-1', assets)
        expect(mocks.request).toHaveBeenCalledTimes(3)
        expect(mocks.request).not.toHaveBeenCalledWith(
            NATS_SUBJECTS.ASSET_SUBJECTS.LIST,
            expect.anything(),
            expect.anything(),
        )
    })
})

describe('AssetService.ensureAssetsLoaded', () => {
    beforeEach(() => {
        vi.clearAllMocks()
        mocks.getTokenSilently.mockResolvedValue('token')
    })

    it('hydrates missing Artifact reference Assets without reloading cached Assets', async () => {
        const cachedAsset = makeAsset({
            assetId: 'cached-asset',
            title: 'Shelby',
        })
        const missingAsset = makeAsset({
            assetId: 'missing-asset',
            title: 'Slop Train',
        })
        mocks.getAsset.mockImplementation((assetId: string) => (
            assetId === cachedAsset.assetId ? cachedAsset : undefined
        ))
        mocks.request.mockResolvedValue(missingAsset)

        const service = createAssetService()
        const loaded = await service.ensureAssetsLoaded([
            cachedAsset.assetId,
            missingAsset.assetId,
            missingAsset.assetId,
        ])

        expect(loaded).toEqual([missingAsset])
        expect(mocks.request).toHaveBeenCalledTimes(1)
        expect(mocks.request).toHaveBeenCalledWith(
            NATS_SUBJECTS.ASSET_SUBJECTS.GET,
            {
                token: 'token',
                assetId: missingAsset.assetId,
            },
            undefined,
        )
        expect(mocks.upsert).toHaveBeenCalledWith(missingAsset)
    })
})
