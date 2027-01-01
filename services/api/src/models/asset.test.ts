import {
    type Asset,
    type AssetReference,
    type CanvasState,
} from '@lixpi/constants'
import {
    beforeEach,
    describe,
    expect,
    it,
    vi,
} from 'vitest'

vi.mock('@lixpi/nats-service', () => ({
    default: { getInstance: vi.fn(() => undefined) },
}))
vi.mock('./blob.ts', () => ({
    default: { get: vi.fn() },
    buildBlobReferenceBatchOperations: vi.fn(async () => []),
}))
vi.mock('../services/blob-storage.ts', () => ({
    ensureOrganizationAssetStorage: vi.fn(),
}))
vi.mock('../services/asset-maintenance-queue.ts', () => ({
    enqueueAssetDeletion: vi.fn(),
}))

import { runWithWorkspaceCanvas } from '../services/workspace-canvas-scope.ts'
import { workspaceCanvasKey } from '../services/workspace-navigation/table-keys.ts'
import BlobModel, { buildBlobReferenceBatchOperations } from './blob.ts'
import AssetModel, {
    buildAssetSearchRecord,
    composeAssetCreateWithWorkspaceMutation,
    buildAssetWorkspaceReferenceKey,
    normalizeAssetTitle,
} from './asset.ts'

const canvasKey = workspaceCanvasKey('workspace-1', 'canvas-1')
const onCanvas = <T>(work: () => T): T => runWithWorkspaceCanvas(
    'workspace-1',
    'canvas-1',
    work,
)

const itOnCanvas = (
    title: string,
    work: () => Promise<unknown>,
) => it(title, () => onCanvas(work))

const dynamo = {
    getItem: vi.fn(),
    queryItems: vi.fn(),
    transactWrite: vi.fn(),
    updateItem: vi.fn(),
}

const asset: Asset = {
    assetId: 'asset-1',
    organizationId: 'organization-1',
    title: 'Generated image',
    scope: 'workspace',
    scopeOwnerId: 'workspace-1',
    originWorkspaceId: 'workspace-1',
    ownerUserId: 'user-1',
    depictionMedium: 'unknown',
    subjectIdentity: {
        classification: 'unknown',
        source: 'automatic-lineage',
        providerVerifications: [],
    },
    documents: {
        content: {
            role: 'content',
            blobHash: 'a'.repeat(64),
            version: 1,
            schemaVersion: '1',
            byteSize: 100,
            updatedAt: 1,
        },
    },
    states: {
        lifecycle: 'creating',
        media: 'none',
        conversation: 'none',
        provenance: 'none',
    },
    referenceCount: 2,
    revision: 3,
    createdAt: 1,
    updatedAt: 10,
}

const reference: AssetReference = {
    assetId: 'asset-1',
    referenceKey: buildAssetWorkspaceReferenceKey('workspace-1'),
    type: 'workspace',
    workspaceId: 'workspace-1',
    nodeIds: ['canvas-1#node-1'],
    surfaceIds: [],
    createdAt: 1,
    updatedAt: 10,
}

const canvasState = (positionX: number): CanvasState => ({
    viewport: {
        x: 0,
        y: 0,
        zoom: 1,
    },
    nodes: [{
        nodeId: 'node-1',
        type: 'image',
        assetId: 'asset-1',
        position: {
            x: positionX,
            y: 20,
        },
        dimensions: {
            width: 800,
            height: 450,
        },
        mediaGenerationPhase: 'ready',
    }],
    edges: [],
})

const requester = {
    userId: 'user-1',
    workspaceIds: ['workspace-1'],
    editableWorkspaceIds: ['workspace-1'],
    organizationIds: ['organization-1'],
}

beforeEach(() => {
    vi.clearAllMocks()
    dynamo.getItem.mockReset()
    ;(globalThis as any).dynamoDBService = dynamo
    dynamo.queryItems.mockResolvedValue({ items: [] })
    dynamo.transactWrite.mockResolvedValue(undefined)
    dynamo.updateItem.mockResolvedValue(undefined)
})

describe('Asset lease account ownership', () => {
    it('cannot acquire a legacy conversation lease after migration wins the transaction', async () => {
        const legacy = {
            ...asset,
            states: {
                ...asset.states,
                lifecycle: 'active',
            },
        }
        const migrated = {
            ...legacy,
            conversationRuntime: 'deep-agents',
        }
        dynamo.getItem.mockResolvedValue(legacy)
        dynamo.updateItem.mockImplementationOnce(async input => {
            expect(input.conditionExpression).toContain('attribute_not_exists(#runtime)')
            expect(input.expressionAttributeNames['#runtime']).toBe('conversationRuntime')
            dynamo.getItem.mockResolvedValue(migrated)

            const error = new Error('Lost legacy lease race')
            error.name = 'ConditionalCheckFailedException'

            throw error
        })

        await expect(AssetModel.acquireLease({
            assetId: asset.assetId,
            workspaceId: 'workspace-1',
            holderId: 'legacy-writer',
            requester,
            legacyConversation: true,
        })).resolves.toEqual({ error: 'CONVERSATION_TRANSCRIPT_IS_SERVER_MANAGED' })
        expect(dynamo.updateItem).toHaveBeenCalledOnce()
    })

    it('rejects a legacy state update after an intervening migration', async () => {
        const legacy: Asset = {
            ...asset,
            documents: { conversation: {
                ...asset.documents.content!,
                role: 'conversation',
            } },
            states: {
                ...asset.states,
                lifecycle: 'active',
                conversation: 'receiving',
            },
        }
        const migrated = {
            ...legacy,
            conversationRuntime: 'deep-agents',
        }
        dynamo.getItem.mockResolvedValue(legacy)
        dynamo.transactWrite.mockImplementationOnce(async ({ operations }) => {
            expect(operations[0].conditionExpression).toContain('attribute_not_exists(#runtime)')
            expect(operations[0].expressionAttributeNames['#runtime']).toBe('conversationRuntime')
            dynamo.getItem.mockResolvedValue(migrated)

            const error = new Error('Lost state update race')
            error.name = 'ConditionalCheckFailedException'

            throw error
        })

        await expect(AssetModel.updateConversationStateSystem({
            assetId: asset.assetId,
            organizationId: asset.organizationId,
            conversation: 'paused',
        })).rejects.toThrow('CONVERSATION_TRANSCRIPT_IS_SERVER_MANAGED')
        expect(dynamo.transactWrite).toHaveBeenCalledOnce()
    })

    it('records the authenticated editor and preserves it during renewal', async () => {
        const editable = {
            ...asset,
            states: {
                ...asset.states,
                lifecycle: 'active',
            },
        }
        dynamo.getItem.mockResolvedValue(editable)
        const acquired = await AssetModel.acquireLease({
            assetId: asset.assetId,
            workspaceId: 'workspace-1',
            holderId: 'browser-tab',
            requester,
        })
        expect(acquired).not.toHaveProperty('error')

        if (
            !acquired
            || 'error' in acquired
        )
            throw new Error('Lease acquisition failed')

        expect(acquired.holders).toEqual([expect.objectContaining({
            holderId: 'browser-tab',
            userId: requester.userId,
        })])
        dynamo.getItem.mockResolvedValue({
            ...editable,
            editLease: acquired,
        })
        const renewed = await AssetModel.renewLease({
            assetId: asset.assetId,
            workspaceId: 'workspace-1',
            holderId: 'browser-tab',
            leaseId: acquired.leaseId,
        })
        expect(renewed).toMatchObject({
            holders: [expect.objectContaining({
                holderId: 'browser-tab',
                userId: requester.userId,
            })],
        })
    })
})

describe('Asset.replaceCanvasPlacement', () => {
    const replacementId = 'asset-2'
    const workspace = {
        organizationId: 'organization-1',
        canvasStateUpdatedAt: 100,
        canvasState: {
            ...canvasState(10),
            edges: [{
                edgeId: 'edge-1',
                sourceNodeId: 'node-1',
                targetNodeId: 'node-2',
            }],
        },
    }
    const makeMediaAsset = (assetId: string): Asset => ({
        ...asset,
        assetId,
        states: {
            ...asset.states,
            lifecycle: 'active',
            media: 'ready',
        },
        media: {
            kind: 'image',
            originalName: 'image.png',
            sourceMimeType: 'image/png',
            modelSafe: true,
            renditions: {
                original: {
                    name: 'original',
                    status: 'ready',
                    blobHash: 'a'.repeat(64),
                    mimeType: 'image/png',
                    byteSize: 100,
                    updatedAt: 20,
                },
            },
        },
    })
    const request = {
        workspaceId: 'workspace-1',
        nodeId: 'node-1',
        previousAssetId: 'asset-1',
        assetId: replacementId,
        expectedCanvasStateUpdatedAt: 100,
        requester,
    }

    itOnCanvas('swaps one placement and both references and catalog projections in the same commit', async () => {
        const existingReplacement = {
            ...reference,
            assetId: replacementId,
            nodeIds: ['canvas-2#node-2'],
            surfaceIds: ['same-workspace-surface'],
        }
        dynamo.getItem.mockImplementation(async input => {
            if (input.origin === 'Asset.replace.getWorkspace')
                return workspace

            if (input.key.referenceKey?.startsWith('catalog#'))
                return { referenceKey: input.key.referenceKey }

            if (input.key.referenceKey)
                return input.key.assetId === replacementId ? existingReplacement : reference

            return makeMediaAsset(input.key.assetId)
        })

        await expect(AssetModel.replaceCanvasPlacement(request)).resolves.toEqual({ success: true })

        expect(dynamo.transactWrite).toHaveBeenCalledOnce()
        const [{ operations }] = dynamo.transactWrite.mock.calls[0]!
        expect(operations[0]).toMatchObject({
            key: canvasKey,
            updates: {
                canvasState: {
                    ...workspace.canvasState,
                    nodes: [{
                        ...workspace.canvasState.nodes[0],
                        assetId: replacementId,
                    }],
                },
            },
        })
        expect(operations).toEqual(expect.arrayContaining([
            expect.objectContaining({
                type: 'delete',
                key: {
                    assetId: 'asset-1',
                    referenceKey: reference.referenceKey,
                },
            }),
            expect.objectContaining({
                type: 'put',
                item: {
                    ...existingReplacement,
                    nodeIds: ['canvas-2#node-2', 'canvas-1#node-1'],
                    updatedAt: expect.any(Number),
                },
            }),
            expect.objectContaining({
                type: 'update',
                key: { assetId: 'asset-1' },
                updates: expect.objectContaining({
                    referenceCount: 1,
                    revision: 4,
                }),
            }),
            expect.objectContaining({
                type: 'update',
                key: { assetId: replacementId },
                updates: expect.objectContaining({
                    referenceCount: 2,
                    revision: 4,
                }),
            }),
            expect.objectContaining({
                type: 'put',
                item: expect.objectContaining({
                    assetId: 'asset-1',
                    scopeAndOwner: 'workspace#workspace-1',
                }),
            }),
            expect.objectContaining({
                type: 'put',
                item: expect.objectContaining({
                    assetId: replacementId,
                    scopeAndOwner: 'workspace#workspace-1',
                }),
            }),
        ]))
    })

    itOnCanvas('rejects a stale workspace revision before writing either reference', async () => {
        dynamo.getItem.mockResolvedValueOnce({
            ...workspace,
            canvasStateUpdatedAt: 101,
        })

        await expect(AssetModel.replaceCanvasPlacement(request)).rejects.toThrow('STALE_CANVAS_STATE')
        expect(dynamo.transactWrite).not.toHaveBeenCalled()
    })
})

describe('Asset.attachWorkspaceReference', () => {
    itOnCanvas('keeps the other canvas placement when deleting a canvas with the same node ID', async () => {
        dynamo.getItem
            .mockResolvedValueOnce(asset)
            .mockResolvedValueOnce({
                ...reference,
                nodeIds: ['canvas-1#node-1', 'canvas-2#node-1'],
                surfaceIds: ['document#asset-1'],
            })
        await AssetModel.detachDeletingCanvasReference({
            workspaceId: 'workspace-1',
            nodeId: 'node-1',
            assetId: asset.assetId,
            requester,
        })
        const { operations } = dynamo.transactWrite.mock.calls[0][0]
        expect(operations).toEqual(expect.arrayContaining([
            expect.objectContaining({
                type: 'check',
                key: canvasKey,
                conditionExpression: expect.stringContaining('attribute_exists(#deletingAt)'),
            }),
            expect.objectContaining({
                type: 'put',
                item: expect.objectContaining({
                    nodeIds: ['canvas-2#node-1'],
                    surfaceIds: ['document#asset-1'],
                }),
            }),
        ]))
    })

    itOnCanvas('rejects an editable document placement on another canvas', async () => {
        dynamo.getItem
            .mockResolvedValueOnce(asset)
            .mockResolvedValueOnce({ organizationId: asset.organizationId })
            .mockResolvedValueOnce({
                ...reference,
                nodeIds: ['canvas-2#node-1'],
            })
        await expect(AssetModel.attachWorkspaceReference({
            workspaceId: 'workspace-1',
            assetId: asset.assetId,
            nodeId: 'node-1',
            requester,
            workspaceMutation: {
                expectedCanvasStateUpdatedAt: 10,
                canvasStateUpdatedAt: 11,
                canvasState: canvasState(5),
            },
        })).resolves.toEqual({ error: 'DOCUMENT_BELONGS_TO_ANOTHER_CANVAS' })
        expect(dynamo.transactWrite).not.toHaveBeenCalled()
    })

    it.each([false, true])('rechecks the generation before the canvas transaction with an existing reference of %s', async existing => await onCanvas(async () => {
        const abort = new AbortController()
        dynamo.getItem
            .mockResolvedValueOnce(asset)
            .mockResolvedValueOnce({ organizationId: 'organization-1' })
            .mockResolvedValueOnce(existing ? reference : undefined)
            .mockImplementationOnce(async () => {
                abort.abort(new Error('MEDIA_OUTPUT_CANCELLED'))

                return {
                    canvasStateUpdatedAt: 100,
                    canvasState: existing ? canvasState(10) : {
                        ...canvasState(10),
                        nodes: [],
                    },
                }
            })

        await expect(AssetModel.attachWorkspaceReference({
            assetId: asset.assetId,
            workspaceId: 'workspace-1',
            requester,
            nodeId: 'node-1',
            workspaceMutation: {
                expectedCanvasStateUpdatedAt: 100,
                canvasStateUpdatedAt: 101,
                canvasState: canvasState(500),
            },
            assertCurrent: async () => abort.signal.throwIfAborted(),
        })).rejects.toThrow('MEDIA_OUTPUT_CANCELLED')
        expect(dynamo.transactWrite).not.toHaveBeenCalled()
    }))

    itOnCanvas('rebuilds the attachment from the latest Asset when rendition completion races the first commit', async () => {
        const completed: Asset = {
            ...asset,
            title: 'Converted audio',
            media: {
                kind: 'audio',
                originalName: 'audio.wav',
                sourceMimeType: 'audio/wav',
                modelSafe: true,
                renditions: { original: {
                    name: 'original',
                    status: 'ready',
                    blobHash: 'a'.repeat(64),
                    mimeType: 'audio/wav',
                    byteSize: 100,
                    updatedAt: 20,
                } },
            },
            states: {
                ...asset.states,
                lifecycle: 'active',
                media: 'ready',
            },
            revision: asset.revision + 1,
        }

        for (const current of [asset, completed])
            dynamo.getItem
                .mockResolvedValueOnce(current)
                .mockResolvedValueOnce({ organizationId: 'organization-1' })
                .mockResolvedValueOnce(undefined)
                .mockResolvedValueOnce({
                    canvasStateUpdatedAt: 100,
                    canvasState: {
                        ...canvasState(10),
                        nodes: [],
                    },
                })
                .mockResolvedValueOnce({ referenceKey: 'catalog#workspace#workspace-1' })

        dynamo.transactWrite.mockRejectedValueOnce({
            name: 'TransactionCanceledException',
            CancellationReasons: [{ Code: 'ConditionalCheckFailed' }],
        })

        const result = await AssetModel.attachWorkspaceReference({
            assetId: asset.assetId,
            workspaceId: 'workspace-1',
            requester,
            nodeId: 'node-1',
            workspaceMutation: {
                expectedCanvasStateUpdatedAt: 100,
                canvasStateUpdatedAt: 101,
                canvasState: canvasState(500),
            },
        })

        expect(result).toMatchObject({ nodeIds: ['node-1'] })
        expect(dynamo.transactWrite).toHaveBeenCalledTimes(2)
        const operations = dynamo.transactWrite.mock.calls[1][0].operations
        const update = operations.find((operation: any) => operation.updates?.referenceCount !== undefined)
        expect(update).toMatchObject({
            updates: {
                revision: completed.revision + 1,
                referenceCount: asset.referenceCount + 1,
            },
            expressionAttributeValues: { ':expectedRevision': completed.revision },
        })
        expect(update.updates).not.toHaveProperty('states')
        expect(operations).toEqual(expect.arrayContaining([
            expect.objectContaining({ item: expect.objectContaining({ title: completed.title }) }),
        ]))
    })

    it('rechecks lifecycle after an attachment conflict instead of reviving a deleting Asset', async () => {
        dynamo.getItem
            .mockResolvedValueOnce(asset)
            .mockResolvedValueOnce({ organizationId: 'organization-1' })
            .mockResolvedValueOnce(undefined)
            .mockResolvedValueOnce(undefined)
            .mockResolvedValueOnce({
                ...asset,
                states: {
                    ...asset.states,
                    lifecycle: 'deleting',
                },
            })
        dynamo.transactWrite.mockRejectedValueOnce({
            name: 'TransactionCanceledException',
            CancellationReasons: [{ Code: 'ConditionalCheckFailed' }],
        })

        await expect(AssetModel.attachWorkspaceReference({
            assetId: asset.assetId,
            workspaceId: 'workspace-1',
            requester,
            surfaceId: 'conversation-1',
        })).resolves.toEqual({ error: 'NOT_FOUND' })
        expect(dynamo.transactWrite).toHaveBeenCalledTimes(1)
    })

    it('bounds conflicting attachment attempts', async () => {
        for (let attempt = 0; attempt < 5; attempt += 1)
            dynamo.getItem
                .mockResolvedValueOnce(asset)
                .mockResolvedValueOnce({ organizationId: 'organization-1' })
                .mockResolvedValueOnce(undefined)
                .mockResolvedValueOnce(undefined)

        dynamo.transactWrite.mockRejectedValue({
            name: 'TransactionCanceledException',
            CancellationReasons: [{ Code: 'ConditionalCheckFailed' }],
        })

        await expect(AssetModel.attachWorkspaceReference({
            assetId: asset.assetId,
            workspaceId: 'workspace-1',
            requester,
            surfaceId: 'conversation-1',
        })).resolves.toEqual({ error: 'ASSET_ATTACH_CONFLICT' })
        expect(dynamo.transactWrite).toHaveBeenCalledTimes(5)
    })

    itOnCanvas('commits final API geometry even when the Asset reference already contains the generated node', async () => {
        dynamo.getItem
            .mockResolvedValueOnce(asset)
            .mockResolvedValueOnce({ organizationId: 'organization-1' })
            .mockResolvedValueOnce(reference)
            .mockResolvedValueOnce({
                updatedAt: 100,
                canvasStateUpdatedAt: 100,
                canvasState: canvasState(10),
            })

        const result = await AssetModel.attachWorkspaceReference({
            assetId: 'asset-1',
            workspaceId: 'workspace-1',
            requester,
            nodeId: 'node-1',
            workspaceMutation: {
                expectedCanvasStateUpdatedAt: 100,
                canvasStateUpdatedAt: 101,
                canvasState: canvasState(500),
            },
        })

        expect(result).toEqual({
            ...reference,
            nodeIds: ['node-1'],
        })
        expect(dynamo.transactWrite).toHaveBeenCalledTimes(1)
        const transaction = dynamo.transactWrite.mock.calls[0][0]
        expect(transaction.origin).toBe('Asset.attachWorkspaceReference.canvasMutation')
        expect(transaction.operations).toHaveLength(4)
        expect(transaction.operations[0]).toMatchObject({
            type: 'check',
            key: {
                pk: 'WORKSPACE_ARTIFACTS#workspace-1',
                sk: asset.assetId,
            },
            conditionExpression: 'attribute_not_exists(pk)',
        })
        expect(transaction.operations[1]).toMatchObject({
            type: 'update',
            key: canvasKey,
            updates: {
                canvasState: canvasState(500),
                canvasStateUpdatedAt: 101,
                updatedAt: 101,
            },
            expressionAttributeValues: { ':expectedCanvasStateUpdatedAt': 100 },
        })
    })

    it('keeps an unchanged surface-only attachment idempotent without a write', async () => {
        const surfaceReference: AssetReference = {
            ...reference,
            nodeIds: [],
            surfaceIds: ['conversation-1'],
        }
        dynamo.getItem
            .mockResolvedValueOnce(asset)
            .mockResolvedValueOnce({ organizationId: 'organization-1' })
            .mockResolvedValueOnce(surfaceReference)

        const result = await AssetModel.attachWorkspaceReference({
            assetId: 'asset-1',
            workspaceId: 'workspace-1',
            requester,
            surfaceId: 'conversation-1',
        })

        expect(result).toEqual(surfaceReference)
        expect(dynamo.transactWrite).not.toHaveBeenCalled()
    })

    itOnCanvas('activates a creating Artifact atomically with its first canvas placement', async () => {
        const nextCanvasState = {
            ...canvasState(500),
            nodes: [{
                nodeId: 'node-artifact',
                type: 'capabilityArtifact' as const,
                artifactTypeId: 'fixture-artifact',
                assetId: 'asset-1',
                position: {
                    x: 500,
                    y: 20,
                },
                dimensions: {
                    width: 520,
                    height: 360,
                },
            }],
        }
        dynamo.getItem
            .mockResolvedValueOnce({
                ...asset,
                artifact: {
                    artifactTypeId: 'fixture-artifact',
                    schemaVersion: 'fixture-artifact-v1',
                },
                documents: {
                    capabilityArtifact: {
                        role: 'capabilityArtifact',
                        blobHash: 'a'.repeat(64),
                        version: 0,
                        schemaVersion: 'fixture-artifact-v1',
                        byteSize: 100,
                        updatedAt: 10,
                    },
                },
                states: {
                    ...asset.states,
                    media: 'none',
                },
            })
            .mockResolvedValueOnce({ organizationId: 'organization-1' })
            .mockResolvedValueOnce(undefined)
            .mockResolvedValueOnce({
                updatedAt: 100,
                canvasStateUpdatedAt: 100,
                canvasState: {
                    ...nextCanvasState,
                    nodes: [],
                },
            })

        await AssetModel.attachWorkspaceReference({
            assetId: 'asset-1',
            workspaceId: 'workspace-1',
            requester,
            nodeId: 'node-artifact',
            activateOnAttach: true,
            workspaceMutation: {
                expectedCanvasStateUpdatedAt: 100,
                canvasStateUpdatedAt: 101,
                canvasState: nextCanvasState,
            },
        })

        const operations = dynamo.transactWrite.mock.calls[0][0].operations
        const activationOperation = operations.find((operation: any) => (
            operation.updates?.states?.lifecycle === 'active'
        ))
        expect(activationOperation).toMatchObject({
            updates: expect.objectContaining({ states: expect.objectContaining({ lifecycle: 'active' }) }),
            conditionExpression: expect.stringContaining('#states.#lifecycle = :creating'),
            expressionAttributeValues: {
                ':expectedRevision': asset.revision,
                ':expectedReferenceCount': asset.referenceCount,
                ':creating': 'creating',
            },
        })
        expect(activationOperation.expressionAttributeValues).not.toHaveProperty(':active')
        expect(operations).toEqual(expect.arrayContaining([
            expect.objectContaining({
                updates: expect.objectContaining({ canvasState: nextCanvasState }),
            }),
        ]))
    })
})

describe('Asset prompt-reference search', () => {
    it('normalizes titles and excludes conversation Assets from the search projection', () => {
        expect(normalizeAssetTitle('  PoRTRAIT\u00a0  Study  ')).toBe('portrait study')
        expect(buildAssetSearchRecord({
            ...asset,
            title: '  Portrait Study  ',
            documents: {
                content: {
                    role: 'content',
                    blobHash: 'a'.repeat(64),
                    version: 1,
                    schemaVersion: '1',
                    byteSize: 10,
                    updatedAt: 1,
                },
            },
        })).toMatchObject({
            searchKey: 'document#portrait study#asset-1',
            normalizedTitle: 'portrait study',
            primaryCategory: 'document',
        })
        expect(buildAssetSearchRecord({
            ...asset,
            documents: {
                conversation: {
                    role: 'conversation',
                    blobHash: 'a'.repeat(64),
                    version: 1,
                    schemaVersion: '1',
                    byteSize: 10,
                    updatedAt: 1,
                },
            },
        })).toBeNull()
        expect(buildAssetSearchRecord({
            ...asset,
            title: 'Fixture Artifact',
            artifact: {
                artifactTypeId: 'fixture-artifact',
                schemaVersion: 'fixture-artifact-v1',
            },
            documents: {
                capabilityArtifact: {
                    role: 'capabilityArtifact',
                    blobHash: 'b'.repeat(64),
                    version: 0,
                    schemaVersion: 'fixture-artifact-v1',
                    byteSize: 100,
                    updatedAt: 1,
                },
            },
            states: {
                ...asset.states,
                media: 'none',
            },
        })).toMatchObject({
            primaryCategory: 'capabilityArtifact',
            artifactTypeId: 'fixture-artifact',
            artifactSchemaVersion: 'fixture-artifact-v1',
            searchKey: 'capabilityArtifact#fixture-artifact#fixture artifact#asset-1',
        })
    })

    it('queries category prefixes, deduplicates scope rows, and prefers a principal projection', async () => {
        const baseRecord = buildAssetSearchRecord({
            ...asset,
            title: 'Portrait Study',
            scope: 'organization',
            scopeOwnerId: 'organization-1',
            states: {
                ...asset.states,
                lifecycle: 'active',
            },
        })!
        dynamo.queryItems.mockImplementation(async ({ keyConditions }: { keyConditions: { scopeAndOwner: string } }) => ({
            items: keyConditions.scopeAndOwner === 'organization#organization-1'
                ? [baseRecord]
                : keyConditions.scopeAndOwner === 'principal#user-1'
                ? [{
                    ...baseRecord,
                    scopeAndOwner: 'principal#user-1',
                }]
                : [],
        }))

        const result = await AssetModel.searchAvailable({
            scopeAndOwners: ['organization#organization-1'],
            principalId: 'user-1',
            organizationIds: ['organization-1'],
            query: 'POR',
            categories: ['document'],
        })

        expect(result.items).toEqual([{
            ...baseRecord,
            scopeAndOwner: 'principal#user-1',
        }])
        expect(dynamo.queryItems).toHaveBeenCalledWith(expect.objectContaining({
            sortKeyCondition: {
                key: 'searchKey',
                operator: 'begins_with',
                value: 'document#por',
            },
        }))
    })

    it('does not autocomplete Assets that are not active and model-usable', async () => {
        const creatingDocument = buildAssetSearchRecord({
            ...asset,
            title: 'Still creating',
        })!
        const failedImage = {
            ...creatingDocument,
            primaryCategory: 'image' as const,
            searchKey: 'image#failed image#asset-1',
            normalizedTitle: 'failed image',
            lifecycleStatus: 'active' as const,
            mediaStatus: 'failed' as const,
        }
        dynamo.queryItems.mockResolvedValue({ items: [creatingDocument, failedImage] })

        const result = await AssetModel.searchAvailable({
            scopeAndOwners: [creatingDocument.scopeAndOwner],
            principalId: 'user-1',
            organizationIds: ['organization-1'],
            categories: ['document', 'image'],
        })

        expect(result.items).toEqual([])
    })

    it('binds opaque cursors to the normalized query and category set', async () => {
        const record = buildAssetSearchRecord({
            ...asset,
            title: 'Portrait Study',
        })!
        dynamo.queryItems.mockResolvedValue({
            items: [record],
            lastEvaluatedKey: {
                scopeAndOwner: record.scopeAndOwner,
                searchKey: record.searchKey,
            },
        })
        const first = await AssetModel.searchAvailable({
            scopeAndOwners: [record.scopeAndOwner],
            principalId: 'user-1',
            organizationIds: ['organization-1'],
            query: 'portrait',
            categories: ['document'],
            limit: 1,
        })

        expect(first.cursor).toEqual(expect.any(String))
        await expect(AssetModel.searchAvailable({
            scopeAndOwners: [record.scopeAndOwner],
            principalId: 'user-1',
            organizationIds: ['organization-1'],
            query: 'different',
            categories: ['document'],
            cursor: first.cursor,
        })).rejects.toThrow('INVALID_ASSET_SEARCH_CURSOR')
    })

    it('reauthorizes buffered search cursor rows instead of trusting cursor metadata', async () => {
        const cursor = Buffer.from(
            JSON.stringify({
                partitions: {},
                query: 'portrait',
                categories: ['document'],
                completed: [
                    'organization#organization-1|document',
                    'principal#user-1|document',
                ],
                buffered: [{
                    scopeAndOwner: 'organization#organization-1',
                    searchKey: 'document#portrait secret#asset-secret',
                }],
            }),
            'utf8',
        ).toString('base64url')
        dynamo.getItem.mockResolvedValue(undefined)

        const result = await AssetModel.searchAvailable({
            scopeAndOwners: ['organization#organization-1'],
            principalId: 'user-1',
            organizationIds: ['organization-1'],
            query: 'portrait',
            categories: ['document'],
            cursor,
        })

        expect(dynamo.getItem).toHaveBeenCalledWith(expect.objectContaining({
            key: {
                scopeAndOwner: 'organization#organization-1',
                searchKey: 'document#portrait secret#asset-secret',
            },
        }))
        expect(result.items).toEqual([])
    })

    it('atomically replaces title-dependent search keys with every metadata projection', async () => {
        const catalogReference: AssetReference = {
            assetId: asset.assetId,
            referenceKey: 'catalog#workspace#workspace-1',
            type: 'catalog',
            scope: 'workspace',
            scopeOwnerId: 'workspace-1',
            createdAt: 1,
            updatedAt: 10,
        }
        dynamo.getItem
            .mockResolvedValueOnce(asset)
            .mockResolvedValueOnce(undefined)
            .mockResolvedValueOnce(catalogReference)
            .mockResolvedValueOnce(catalogReference)
        dynamo.queryItems.mockResolvedValue({ items: [] })

        const catalogRename = {
            type: 'put' as const,
            tableName: 'Workspace-Tree',
            item: {
                pk: 'WORKSPACE_ARTIFACTS#workspace-1',
                sk: asset.assetId,
                title: 'Renamed Portrait',
            },
            conditionExpression: 'attribute_not_exists(deletingAt)',
        }
        await AssetModel.updateMetadata({
            assetId: asset.assetId,
            requester,
            expectedRevision: asset.revision,
            title: 'Renamed Portrait',
            companionOperations: [catalogRename],
        })

        expect(dynamo.transactWrite).toHaveBeenCalledOnce()
        const transaction = dynamo.transactWrite.mock.calls[0]![0]
        expect(transaction.origin).toBe('Asset.updateMetadata')
        expect(transaction.operations).toEqual(expect.arrayContaining([
            catalogRename,
            expect.objectContaining({
                type: 'update',
                key: { assetId: asset.assetId },
                updates: expect.objectContaining({ title: catalogRename.item.title }),
                conditionExpression: '#revision = :expectedRevision',
            }),
            expect.objectContaining({
                type: 'delete',
                key: expect.objectContaining({ searchKey: 'document#generated image#asset-1' }),
            }),
            expect.objectContaining({
                type: 'put',
                item: expect.objectContaining({ searchKey: 'document#renamed portrait#asset-1' }),
            }),
        ]))
    })

    it('creates and removes principal search projections with Asset grants', async () => {
        const grant = {
            assetId: asset.assetId,
            principalId: 'user-2',
            accessLevel: 'viewer' as const,
            createdAt: 1,
            updatedAt: 2,
        }
        dynamo.getItem
            .mockResolvedValueOnce(asset)
            .mockResolvedValueOnce(undefined)
        dynamo.queryItems.mockResolvedValue({ items: [] })

        await AssetModel.grantAccess({
            assetId: asset.assetId,
            requester,
            principalId: 'user-2',
            accessLevel: 'viewer',
        })
        expect(dynamo.transactWrite.mock.calls[0]![0]).toMatchObject({
            origin: 'Asset.grantAccess',
            operations: expect.arrayContaining([
                expect.objectContaining({
                    type: 'put',
                    item: expect.objectContaining({
                        scopeAndOwner: 'principal#user-2',
                        searchKey: 'document#generated image#asset-1',
                    }),
                }),
            ]),
        })

        vi.clearAllMocks()
        ;(globalThis as any).dynamoDBService = dynamo
        dynamo.getItem
            .mockResolvedValueOnce(asset)
            .mockResolvedValueOnce(grant)
        dynamo.queryItems.mockResolvedValue({ items: [grant] })
        dynamo.transactWrite.mockResolvedValue(undefined)

        await AssetModel.revokeAccess({
            assetId: asset.assetId,
            requester,
            principalId: 'user-2',
        })
        expect(dynamo.transactWrite.mock.calls[0]![0]).toMatchObject({
            origin: 'Asset.revokeAccess',
            operations: expect.arrayContaining([
                expect.objectContaining({
                    type: 'delete',
                    key: {
                        scopeAndOwner: 'principal#user-2',
                        searchKey: 'document#generated image#asset-1',
                    },
                }),
            ]),
        })
    })

    it('removes the searchable catalog projection when an Asset leaves the catalog', async () => {
        const catalogReference: AssetReference = {
            assetId: asset.assetId,
            referenceKey: 'catalog#workspace#workspace-1',
            type: 'catalog',
            scope: 'workspace',
            scopeOwnerId: 'workspace-1',
            createdAt: 1,
            updatedAt: 10,
        }
        dynamo.getItem
            .mockResolvedValueOnce(asset)
            .mockResolvedValueOnce(catalogReference)

        await AssetModel.detachCatalogReference({
            assetId: asset.assetId,
            requester,
        })

        expect(dynamo.transactWrite).toHaveBeenCalledWith(expect.objectContaining({
            origin: 'Asset.detachCatalogReference',
            operations: expect.arrayContaining([expect.objectContaining({
                type: 'delete',
                tableName: expect.stringContaining('Assets-Search'),
                key: {
                    scopeAndOwner: 'workspace#workspace-1',
                    searchKey: 'document#generated image#asset-1',
                },
            })]),
        }))
    })
})

// =============================================================================
// ASSET CREATION WITH A CANVAS ATTACH
// =============================================================================

describe('Asset creation with a canvas attach', () => {
    const attachedCanvas = {
        viewport: {
            x: 0,
            y: 0,
            zoom: 1,
        },
        nodes: [{
            nodeId: 'node-1',
            type: 'document',
            assetId: 'asset-1',
        }],
        edges: [],
    }
    const compose = async (organizationId: string) => {
        const prepared = await AssetModel.prepareCreate({
            assetId: 'asset-1',
            organizationId: 'organization-1',
            title: 'Cat poem',
            scope: 'workspace',
            scopeOwnerId: 'workspace-1',
            originWorkspaceId: 'workspace-1',
            ownerUserId: 'user-1',
            documents: { content: asset.documents.content },
            workspaceReference: {
                workspaceId: 'workspace-1',
                nodeIds: ['node-1'],
                surfaceIds: [],
            },
        })

        return await composeAssetCreateWithWorkspaceMutation({
            createOperations: prepared.operations,
            organizationId,
            workspaceId: 'workspace-1',
            assetId: 'asset-1',
            nodeId: 'node-1',
            operation: 'attach',
            mutation: {
                expectedCanvasStateUpdatedAt: 5,
                canvasStateUpdatedAt: 6,
                canvasState: attachedCanvas,
            },
        })
    }

    beforeEach(() => {
        vi.mocked(BlobModel.get).mockResolvedValue({
            blobKey: 'blob-1',
            blobHash: 'a'.repeat(64),
            organizationId: 'organization-1',
        } as never)
        vi.mocked(buildBlobReferenceBatchOperations).mockReturnValue({ operations: [] } as never)
        dynamo.getItem.mockResolvedValue({
            workspaceId: 'workspace-1',
            organizationId: 'organization-1',
            canvasState: {
                viewport: attachedCanvas.viewport,
                nodes: [],
                edges: [],
            },
            canvasStateUpdatedAt: 5,
        })
    })

    itOnCanvas('writes each transaction item once', async () => {
        const operations = await compose('organization-1')
        const items = operations.map(operation => JSON.stringify([
            operation.tableName,
            operation.type === 'put' ? operation.item : operation.key,
        ]))
        const workspaceWrites = operations.filter(operation => operation.type !== 'put' && operation.tableName.includes('Workspaces') && !operation.tableName.includes('Meta'))

        expect(new Set(items).size).toBe(items.length)
        expect(workspaceWrites).toHaveLength(1)
    })

    itOnCanvas('keeps the organization, deletion and canvas revision guards on the workspace update', async () => {
        const operations = await compose('organization-1')
        const workspace = operations.find(operation => operation.type === 'update' && operation.tableName.includes('Workspace-Tree'))

        expect(workspace).toMatchObject({
            key: canvasKey,
            updates: expect.objectContaining({ canvasStateUpdatedAt: 6 }),
            expressionAttributeNames: expect.objectContaining({
                '#organizationId': 'organizationId',
                '#deletingAt': 'deletingAt',
                '#canvasStateUpdatedAt': 'canvasStateUpdatedAt',
            }),
            expressionAttributeValues: {
                ':expectedCanvasStateUpdatedAt': 5,
                ':organizationId': 'organization-1',
            },
        })

        const condition = workspace?.type === 'update' ? workspace.conditionExpression ?? '' : ''

        for (const guard of [
            '#organizationId = :organizationId',
            'attribute_not_exists(#deletingAt)',
            '#canvasStateUpdatedAt = :expectedCanvasStateUpdatedAt',
        ])
            expect(condition.includes(guard), `workspace condition should contain ${guard}`).toBe(true)
    })

    itOnCanvas('rejects a workspace owned by another organization', async () =>
        await expect(compose('organization-2')).rejects.toThrow('ORGANIZATION_BOUNDARY_VIOLATION'))
})
