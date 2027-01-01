import { createHash } from 'node:crypto'

import {
    beforeEach,
    describe,
    expect,
    it,
    vi,
} from 'vitest'
import AdmZip from 'adm-zip'

import {
    MEDIA_PIPELINE_ARTIFACT_TYPE_ID,
    MEDIA_PIPELINE_SCHEMA_VERSION,
    createMediaPipelineDocument,
} from '@lixpi/capability-system/shared'

const mocks = vi.hoisted(() => ({
    verify: vi.fn(),
    getWorkspace: vi.fn(),
    replaceWorkspaceContent: vi.fn(),
    assetGet: vi.fn(),
    assetCreate: vi.fn(),
    assetListReferences: vi.fn(),
    assetAttachWorkspaceReference: vi.fn(),
    assetRemoveWorkspaceReferenceForImport: vi.fn(),
    assetRemoveWorkspaceCatalogForImport: vi.fn(),
    assetDetachCatalogReference: vi.fn(),
    blobGet: vi.fn(),
    blobStore: vi.fn(),
    getUserOrganizations: vi.fn(),
    getAssetRequesterContext: vi.fn(),
    loadCurrentSnapshot: vi.fn(),
    assertAssetBackedMediaNodes: vi.fn(),
    enqueueBlobDeletion: vi.fn(),
    enqueueRenditionRetry: vi.fn(),
    enqueueWorkspaceReferenceCleanup: vi.fn(),
    getObject: vi.fn(),
    getNatsInstance: vi.fn(),
    archiveAppend: vi.fn(),
    archivePipe: vi.fn(),
    archiveOn: vi.fn().mockReturnThis(),
    archiveAbort: vi.fn(),
    archiveFinalize: vi.fn().mockResolvedValue(undefined),
    queryItems: vi.fn(),
    getItem: vi.fn(),
    scanItems: vi.fn(),
}))

vi.mock('archiver', () => ({
    ZipArchive: class {
        append = mocks.archiveAppend
        pipe = mocks.archivePipe
        on = mocks.archiveOn
        abort = mocks.archiveAbort
        finalize = mocks.archiveFinalize
    },
}))

vi.mock('@lixpi/debug-tools', () => ({
    err: vi.fn(),
    info: vi.fn(),
}))
vi.mock('@lixpi/nats-service', () => ({
    default: { getInstance: mocks.getNatsInstance },
}))
vi.mock('../helpers/auth.ts', () => ({
    jwtVerifier: { verify: mocks.verify },
}))
vi.mock('../models/workspace.ts', () => ({
    assertRevision2CanvasStorage: vi.fn(),
    default: {
        getWorkspace: mocks.getWorkspace,
        replaceWorkspaceContent: mocks.replaceWorkspaceContent,
    },
}))
vi.mock('../models/asset.ts', () => ({
    default: {
        get: mocks.assetGet,
        create: mocks.assetCreate,
        listReferences: mocks.assetListReferences,
        attachWorkspaceReference: mocks.assetAttachWorkspaceReference,
        removeWorkspaceReferenceForImport: mocks.assetRemoveWorkspaceReferenceForImport,
        removeWorkspaceCatalogForImport: mocks.assetRemoveWorkspaceCatalogForImport,
        detachCatalogReference: mocks.assetDetachCatalogReference,
    },
    buildAssetScopeAndOwnerKey: (scope: string, ownerId: string) => `${scope}#${ownerId}`,
}))
vi.mock('../models/blob.ts', () => ({
    default: {
        get: mocks.blobGet,
        store: mocks.blobStore,
    },
}))
vi.mock('../models/organization.ts', () => ({
    default: { getUserOrganizations: mocks.getUserOrganizations },
}))
vi.mock('../services/asset-requester-context.ts', () => ({
    getAssetRequesterContext: mocks.getAssetRequesterContext,
}))
vi.mock('../services/asset-document-service.ts', () => ({
    default: {
        loadCurrentSnapshot: mocks.loadCurrentSnapshot,
        assertAssetBackedMediaNodes: mocks.assertAssetBackedMediaNodes,
    },
}))
vi.mock('../services/asset-maintenance-queue.ts', () => ({
    enqueueBlobDeletion: mocks.enqueueBlobDeletion,
    enqueueRenditionRetry: mocks.enqueueRenditionRetry,
    enqueueWorkspaceReferenceCleanup: mocks.enqueueWorkspaceReferenceCleanup,
}))

import workspaceExportRoutes from './workspace-export-routes.ts'

const findRoute = (path: string, method: string) => {
    return (workspaceExportRoutes as any).stack
        .find((layer: any) => layer.route?.path === path && layer.route?.methods?.[method])
        .route
}

const createResponse = () => ({
    status: vi.fn().mockReturnThis(),
    json: vi.fn().mockReturnThis(),
    setHeader: vi.fn(),
    set: vi.fn(),
    on: vi.fn(),
    end: vi.fn().mockReturnThis(),
    send: vi.fn(),
})

const createManifestZip = (manifest: object) => {
    const zip = new AdmZip()
    zip.addFile('manifest.json', Buffer.from(JSON.stringify(manifest)))

    return zip.toBuffer()
}

const makeWorkspaceRouteEnv = () => ({
    params: { workspaceId: 'workspace-1' },
    headers: { authorization: 'Bearer token-1' },
    query: {},
})

const runRouteAuthAndAccess = async (route: any, req: any, res: any) => {
    await route.stack[0].handle(req, res, vi.fn())
    await route.stack[1].handle(req, res, vi.fn())
}

const emptyManifest = () => ({
    exportVersion: 2,
    exportedAt: new Date().toISOString(),
    workspace: {
        name: 'Test workspace',
        artifacts: [],
        canvasState: {
            viewport: {
                x: 0,
                y: 0,
                zoom: 1,
            },
            nodes: [],
            edges: [],
        },
        createdAt: 100,
        updatedAt: 200,
    },
    assets: [],
    references: [],
    blobs: [],
})

describe('Workspace export route', () => {
    beforeEach(() => {
        vi.clearAllMocks()
        ;(globalThis as any).dynamoDBService = {
            getItem: mocks.getItem,
            queryItems: mocks.queryItems,
            scanItems: mocks.scanItems,
        }
        mocks.verify.mockResolvedValue({ decoded: { sub: 'user-1' } })
        mocks.queryItems.mockResolvedValue({ items: [] })
        mocks.scanItems.mockResolvedValue({ items: [] })
        mocks.getAssetRequesterContext.mockResolvedValue({
            userId: 'user-1',
            workspaceIds: ['workspace-1'],
            editableWorkspaceIds: ['workspace-1'],
            organizationIds: ['org-1'],
        })
        mocks.getWorkspace.mockResolvedValue({
            workspaceId: 'workspace-1',
            organizationId: 'org-1',
            name: 'Test workspace',
            canvasState: {
                viewport: {
                    x: 0,
                    y: 0,
                    zoom: 1,
                },
                nodes: [],
                edges: [],
            },
            createdAt: 100,
            updatedAt: 200,
        })
        mocks.getNatsInstance.mockReturnValue({ getObject: mocks.getObject })
    })

    it('exports an empty workspace as a manifest-only archive', async () => {
        const route = findRoute('/:workspaceId/export', 'get')
        const handler = route.stack.at(-1).handle
        const req: any = makeWorkspaceRouteEnv()
        const res = createResponse()

        await runRouteAuthAndAccess(route, req, res)
        await handler(req, res)

        expect(res.setHeader).toHaveBeenCalledWith('Content-Type', 'application/zip')
        expect(res.setHeader).toHaveBeenCalledWith('Content-Disposition', 'attachment; filename="workspace-assets-v2.zip"')

        const manifestCall = mocks.archiveAppend.mock.calls.find((entry: any[]) => entry[1]?.name === 'manifest.json')
        expect(manifestCall).toBeDefined()
        const manifestOutput = JSON.parse(manifestCall?.[0] as string)
        expect(manifestOutput.exportVersion).toBe(2)
        expect(manifestOutput.assets).toEqual([])
        expect(manifestOutput.blobs).toEqual([])
        expect(mocks.archiveFinalize).toHaveBeenCalledOnce()
    })

    it('exports named canvases without session or deletion state', async () => {
        const id = '30f1ae29-2b78-4b97-9617-ba421ba8d597'
        const entry = {
            kind: 'canvas',
            id,
            title: 'Board',
            createdAt: 10,
            updatedAt: 11,
        }
        mocks.queryItems.mockResolvedValueOnce({ items: [{
            ...entry,
            deletionRequested: true,
        }] })
        mocks.getItem.mockResolvedValueOnce({
            ...entry,
            workspaceId: 'workspace-1',
            organizationId: 'org-1',
            canvasState: emptyManifest().workspace.canvasState,
            canvasStateUpdatedAt: 15,
        })
        const route = findRoute('/:workspaceId/export', 'get')
        const req = makeWorkspaceRouteEnv()
        const res = createResponse()
        await runRouteAuthAndAccess(route, req, res)
        await route.stack.at(-1).handle(req, res)
        const manifest = JSON.parse(mocks.archiveAppend.mock.calls[0]![0])
        expect(manifest.workspace.artifacts).toEqual([{
            ...entry,
            canvasState: emptyManifest().workspace.canvasState,
            canvasStateUpdatedAt: 15,
        }])
    })

    it('returns 404 when workspace is missing', async () => {
        const route = findRoute('/:workspaceId/export', 'get')
        const req = makeWorkspaceRouteEnv()
        const res = createResponse()
        mocks.getWorkspace.mockResolvedValue({ error: 'NOT_FOUND' })

        await route.stack[0].handle(req, res, vi.fn())
        await route.stack[1].handle(req, res, vi.fn())

        expect(res.status).toHaveBeenCalledWith(404)
    })
})

describe('Workspace import route', () => {
    beforeEach(() => {
        vi.clearAllMocks()
        ;(globalThis as any).dynamoDBService = {
            getItem: mocks.getItem,
            queryItems: mocks.queryItems,
            scanItems: mocks.scanItems,
        }
        mocks.verify.mockResolvedValue({ decoded: { sub: 'user-1' } })
        mocks.queryItems.mockResolvedValue({ items: [] })
        mocks.scanItems.mockResolvedValue({ items: [] })
        mocks.getUserOrganizations.mockResolvedValue([{ organizationId: 'org-1' }])
        mocks.getAssetRequesterContext.mockResolvedValue({
            userId: 'user-1',
            workspaceIds: ['workspace-1'],
            editableWorkspaceIds: ['workspace-1'],
            organizationIds: ['org-1'],
        })
        mocks.getWorkspace.mockResolvedValue({
            workspaceId: 'workspace-1',
            organizationId: 'org-1',
            canvasState: {
                viewport: {
                    x: 0,
                    y: 0,
                    zoom: 1,
                },
                nodes: [],
                edges: [],
            },
            canvasStateUpdatedAt: 200,
        })
        mocks.replaceWorkspaceContent.mockResolvedValue(undefined)
        mocks.enqueueBlobDeletion.mockResolvedValue(undefined)
        mocks.enqueueRenditionRetry.mockResolvedValue(undefined)
        mocks.enqueueWorkspaceReferenceCleanup.mockResolvedValue(undefined)
    })

    it('rejects import archives missing manifest.json', async () => {
        const route = findRoute('/:workspaceId/import', 'post')
        const handler = route.stack.at(-1).handle
        const zip = new AdmZip()
        zip.addFile('note.txt', Buffer.from('not a manifest'))
        const req: any = {
            ...makeWorkspaceRouteEnv(),
            file: { buffer: zip.toBuffer() },
        }
        const res = createResponse()

        await runRouteAuthAndAccess(route, req, res)
        await handler(req, res)

        expect(res.status).toHaveBeenCalledWith(400)
        expect(res.json).toHaveBeenCalledWith({ error: 'MISSING_MANIFEST' })
    })

    it('rejects archives with invalid manifest JSON', async () => {
        const route = findRoute('/:workspaceId/import', 'post')
        const handler = route.stack.at(-1).handle
        const zip = new AdmZip()
        zip.addFile('manifest.json', Buffer.from('{ this is invalid json'))
        const req: any = {
            ...makeWorkspaceRouteEnv(),
            file: { buffer: zip.toBuffer() },
        }
        const res = createResponse()

        await runRouteAuthAndAccess(route, req, res)
        await handler(req, res)

        expect(res.status).toHaveBeenCalledWith(500)
        expect(res.json.mock.calls[0][0]).toHaveProperty('error')
    })

    it('rejects unsupported export versions', async () => {
        const route = findRoute('/:workspaceId/import', 'post')
        const handler = route.stack.at(-1).handle
        const req: any = {
            ...makeWorkspaceRouteEnv(),
            file: { buffer: createManifestZip({
                ...emptyManifest(),
                exportVersion: 1,
            }) },
        }
        const res = createResponse()

        await runRouteAuthAndAccess(route, req, res)
        await handler(req, res)

        expect(res.status).toHaveBeenCalledWith(400)
        expect(res.json).toHaveBeenCalledWith({ error: 'REVISION_2_ARCHIVE_REQUIRED' })
    })

    it('imports a valid empty-workspace archive and replaces workspace canvas state', async () => {
        const route = findRoute('/:workspaceId/import', 'post')
        const handler = route.stack.at(-1).handle
        const req: any = {
            ...makeWorkspaceRouteEnv(),
            file: { buffer: createManifestZip(emptyManifest()) },
        }
        const res = createResponse()
        mocks.queryItems.mockResolvedValueOnce({
            items: [{
                id: 'old',
                title: 'Previous',
                kind: 'canvas',
                createdAt: 11,
                updatedAt: 12,
            }],
        })
        mocks.getItem.mockResolvedValueOnce({
            id: 'old',
            workspaceId: 'workspace-1',
            organizationId: 'org-1',
            canvasState: emptyManifest().workspace.canvasState,
            canvasStateUpdatedAt: 29,
        })

        await runRouteAuthAndAccess(route, req, res)
        await handler(req, res)

        expect(mocks.getUserOrganizations).toHaveBeenCalledWith({ userId: 'user-1' })
        expect(mocks.replaceWorkspaceContent).toHaveBeenCalledWith(expect.objectContaining({
            workspaceId: 'workspace-1',
            canvasState: expect.objectContaining({
                nodes: [],
                edges: [],
            }),
            expectedCanvasStateUpdatedAt: 200,
            archive: expect.objectContaining({
                operations: [
                    expect.objectContaining({
                        type: 'delete',
                        key: {
                            pk: 'WORKSPACE_ARTIFACTS#workspace-1',
                            sk: 'old',
                        },
                        expressionAttributeValues: { ':expected': 12 },
                    }),
                    expect.objectContaining({
                        type: 'delete',
                        key: {
                            pk: 'ARTIFACTS#workspace-1',
                            sk: 'canvas#old',
                        },
                        expressionAttributeValues: { ':expected': 29 },
                    }),
                    expect.objectContaining({
                        type: 'delete',
                        key: {
                            pk: 'CANVAS#workspace-1',
                            sk: 'COLLABORATION#old',
                        },
                    }),
                ],
            }),
        }))
        expect(res.json).toHaveBeenCalledWith({
            success: true,
            importedAssets: 0,
        })
    })

    it('remaps the standalone document, catalog identity and surface together', async () => {
        const id = 'a65cedde-b167-40c9-b045-c66f4cfa8d95'
        const title = 'Notes'
        const bytes = Buffer.from(JSON.stringify({
            type: 'doc',
            content: [{ type: 'paragraph' }],
        }))
        const blobHash = createHash('sha256').update(bytes).digest('hex')
        const timestamp = {
            createdAt: 10,
            updatedAt: 11,
        }
        const manifest = {
            ...emptyManifest(),
            workspace: {
                ...emptyManifest().workspace,
                artifacts: [{
                    kind: 'document',
                    id,
                    title,
                    ...timestamp,
                }],
            },
            assets: [{
                assetId: id,
                organizationId: 'org',
                scope: 'workspace',
                scopeOwnerId: 'source',
                originWorkspaceId: 'source',
                ownerUserId: 'author',
                title,
                documents: {
                    content: {
                        role: 'content',
                        version: 0,
                        blobHash,
                        byteSize: bytes.byteLength,
                        schemaVersion: '1',
                        updatedAt: 11,
                    },
                },
                states: {
                    lifecycle: 'active',
                    media: 'none',
                    conversation: 'none',
                    provenance: 'none',
                },
                referenceCount: 2,
                revision: 1,
                ...timestamp,
            }],
            references: [{
                type: 'workspace',
                assetId: id,
                workspaceId: 'source',
                referenceKey: 'workspace#source',
                nodeIds: [],
                surfaceIds: [`document#${id}`],
                ...timestamp,
            }],
            blobs: [{
                blobHash,
                byteSize: bytes.byteLength,
                mimeType: 'application/json',
            }],
        }
        const zip = new AdmZip()
        zip.addFile('manifest.json', Buffer.from(JSON.stringify(manifest)))
        zip.addFile(`blobs/${blobHash}`, bytes)
        mocks.blobStore.mockResolvedValue({ blobHash })
        const route = findRoute('/:workspaceId/import', 'post')
        const req = {
            ...makeWorkspaceRouteEnv(),
            file: { buffer: zip.toBuffer() },
        }
        const res = createResponse()
        await runRouteAuthAndAccess(route, req, res)
        await route.stack.at(-1).handle(req, res)

        expect(res.json).toHaveBeenCalledWith({
            success: true,
            importedAssets: 1,
        })
        const created = mocks.assetCreate.mock.calls[0]![0]
        expect(created.assetId).not.toBe(id)
        expect(created.workspaceReference.surfaceIds).toEqual([`document#${created.assetId}`])
        const { operations } = mocks.replaceWorkspaceContent.mock.calls[0]![0].archive
        expect(operations).toMatchObject([{
            type: 'put',
            item: {
                pk: 'WORKSPACE_ARTIFACTS#workspace-1',
                sk: created.assetId,
                id: created.assetId,
                kind: 'document',
                title,
            },
            conditionExpression: 'attribute_not_exists(pk)',
        }])
    })

    it('rejects oversized workspace replacement before staging Assets', async () => {
        const route = findRoute('/:workspaceId/import', 'post')
        const req = {
            ...makeWorkspaceRouteEnv(),
            file: { buffer: createManifestZip(emptyManifest()) },
        }
        const res = createResponse()
        mocks.queryItems.mockResolvedValueOnce({
            items: Array.from({ length: 97 }, (_, index) => ({
                id: String(index),
                kind: 'document',
                updatedAt: index,
            })),
        })
        await runRouteAuthAndAccess(route, req, res)
        await route.stack.at(-1).handle(req, res)
        expect(res.json).toHaveBeenCalledWith({ error: 'WORKSPACE_ARCHIVE_TRANSACTION_TOO_LARGE' })
        expect(mocks.assetCreate).not.toHaveBeenCalled()
        expect(mocks.replaceWorkspaceContent).not.toHaveBeenCalled()
    })

    it('imports a Media Pipeline Artifact document with its module-owned schema', async () => {
        const canvasId = '30f1ae29-2b78-4b97-9617-ba421ba8d597'
        const sourceAssetId = '7e7d5caa-58b1-44dd-b9bd-38ab99f28b4a'
        const sourceWorkspaceId = 'source-workspace-1'
        const nodeId = 'capability-artifact-node-1'
        const document = createMediaPipelineDocument({
            schemaVersion: 'media-pipeline-v1',
            pipelineId: 'fixture-pipeline',
            revision: 1,
            requestedOutcome: 'Prepare a reference composition',
            constraints: [],
            sources: [],
            nodes: [{
                nodeId: 'prepare',
                operationKey: 'fixture.prepare',
                parameters: {},
                inputs: [],
                outputs: [{
                    portId: 'result',
                    kind: 'image',
                    required: true,
                }],
            }],
            edges: [],
            executionPolicy: {
                maxConcurrency: 1,
                maxFanout: 1,
            },
            outputBindings: [{
                outputId: 'result',
                nodeId: 'prepare',
                portId: 'result',
            }],
            origin: {
                conversationAssetId: 'conversation-1',
                turnId: 'turn-1',
            },
        })
        const documentBytes = Buffer.from(JSON.stringify(document))
        const blobHash = createHash('sha256').update(documentBytes).digest('hex')
        const manifest = {
            ...emptyManifest(),
            workspace: {
                ...emptyManifest().workspace,
                artifacts: [{
                    id: canvasId,
                    kind: 'canvas',
                    title: 'New board',
                    createdAt: 100,
                    updatedAt: 200,
                    canvasState: {
                        viewport: {
                            x: 0,
                            y: 0,
                            zoom: 1,
                        },
                        nodes: [{
                            nodeId,
                            type: 'capabilityArtifact',
                            assetId: sourceAssetId,
                            artifactTypeId: MEDIA_PIPELINE_ARTIFACT_TYPE_ID,
                            position: {
                                x: 0,
                                y: 0,
                            },
                            dimensions: {
                                width: 520,
                                height: 360,
                            },
                        }],
                        edges: [],
                    },
                }],
            },
            assets: [{
                assetId: sourceAssetId,
                organizationId: 'source-organization-1',
                title: 'Media Pipeline',
                scope: 'workspace',
                scopeOwnerId: sourceWorkspaceId,
                originWorkspaceId: sourceWorkspaceId,
                ownerUserId: 'source-user-1',
                documents: {
                    capabilityArtifact: {
                        role: 'capabilityArtifact',
                        blobHash,
                        version: 0,
                        schemaVersion: MEDIA_PIPELINE_SCHEMA_VERSION,
                        byteSize: documentBytes.byteLength,
                        updatedAt: 100,
                    },
                },
                artifact: {
                    artifactTypeId: MEDIA_PIPELINE_ARTIFACT_TYPE_ID,
                    schemaVersion: MEDIA_PIPELINE_SCHEMA_VERSION,
                },
                states: {
                    lifecycle: 'active',
                    media: 'none',
                    conversation: 'none',
                    provenance: 'none',
                },
                referenceCount: 1,
                revision: 1,
                createdAt: 100,
                updatedAt: 100,
            }],
            references: [{
                assetId: sourceAssetId,
                referenceKey: `workspace#${sourceWorkspaceId}`,
                type: 'workspace',
                workspaceId: sourceWorkspaceId,
                nodeIds: [`${canvasId}#${nodeId}`],
                surfaceIds: [],
                createdAt: 100,
                updatedAt: 100,
            }],
            blobs: [{
                blobHash,
                mimeType: 'application/json',
                byteSize: documentBytes.byteLength,
            }],
        }
        const zip = new AdmZip()
        zip.addFile('manifest.json', Buffer.from(JSON.stringify(manifest)))
        zip.addFile(`blobs/${blobHash}`, documentBytes)
        mocks.blobStore.mockImplementation(async ({ bytes }: { bytes: Uint8Array }) => ({
            blobHash: createHash('sha256').update(bytes).digest('hex'),
        }))
        const route = findRoute('/:workspaceId/import', 'post')
        const handler = route.stack.at(-1).handle
        const req: any = {
            ...makeWorkspaceRouteEnv(),
            file: { buffer: zip.toBuffer() },
        }
        const res = createResponse()

        await runRouteAuthAndAccess(route, req, res)
        await handler(req, res)

        const { archive } = mocks.replaceWorkspaceContent.mock.calls[0]![0]
        const graph = archive.operations.find((operation: any) => operation.item?.canvasState).item
        const created = mocks.assetCreate.mock.calls[0]![0]
        expect(graph.id).not.toBe(canvasId)
        expect(graph.sk).toBe(`canvas#${graph.id}`)
        expect(graph.canvasState.nodes[0].assetId).toBe(created.assetId)
        expect(created.workspaceReference.nodeIds).toEqual([`${graph.id}#${nodeId}`])
        expect(mocks.assetCreate).toHaveBeenCalledWith(expect.objectContaining({
            artifact: {
                artifactTypeId: MEDIA_PIPELINE_ARTIFACT_TYPE_ID,
                schemaVersion: MEDIA_PIPELINE_SCHEMA_VERSION,
            },
            documents: {
                capabilityArtifact: expect.objectContaining({
                    role: 'capabilityArtifact',
                    schemaVersion: MEDIA_PIPELINE_SCHEMA_VERSION,
                }),
            },
        }))
        expect(res.json).toHaveBeenCalledWith({
            success: true,
            importedAssets: 1,
        })
    })

    it('denies import when the workspace organization is not accessible to the user', async () => {
        const route = findRoute('/:workspaceId/import', 'post')
        const handler = route.stack.at(-1).handle
        mocks.getUserOrganizations.mockResolvedValue([{ organizationId: 'other-org' }])
        const req: any = {
            ...makeWorkspaceRouteEnv(),
            file: { buffer: createManifestZip(emptyManifest()) },
        }
        const res = createResponse()

        await runRouteAuthAndAccess(route, req, res)
        await handler(req, res)

        expect(res.status).toHaveBeenCalledWith(403)
        expect(res.json).toHaveBeenCalledWith({ error: 'ORGANIZATION_ACCESS_DENIED' })
        expect(mocks.replaceWorkspaceContent).not.toHaveBeenCalled()
    })

    it('denies import when the requester cannot edit the target workspace', async () => {
        const route = findRoute('/:workspaceId/import', 'post')
        const handler = route.stack.at(-1).handle
        mocks.getAssetRequesterContext.mockResolvedValue({
            userId: 'user-1',
            workspaceIds: ['workspace-1'],
            editableWorkspaceIds: [],
            organizationIds: ['org-1'],
        })
        const req: any = {
            ...makeWorkspaceRouteEnv(),
            file: { buffer: createManifestZip(emptyManifest()) },
        }
        const res = createResponse()

        await runRouteAuthAndAccess(route, req, res)
        await handler(req, res)

        expect(res.status).toHaveBeenCalledWith(403)
        expect(res.json).toHaveBeenCalledWith({ error: 'PERMISSION_DENIED' })
        expect(mocks.replaceWorkspaceContent).not.toHaveBeenCalled()
    })
})
