import {
    beforeEach,
    describe,
    expect,
    it,
    vi,
} from 'vitest'

import { runWithWorkspaceCanvas } from '../services/workspace-canvas-scope.ts'
import { workspaceCanvasKey } from '../services/workspace-navigation/table-keys.ts'
import Workspace from './workspace.ts'

vi.mock('@lixpi/debug-tools', () => ({ err: vi.fn() }))

const key = workspaceCanvasKey('workspace-1', 'canvas-1')
const itOnCanvas = (
    title: string,
    work: () => Promise<unknown>,
) => it(title, () => runWithWorkspaceCanvas('workspace-1', 'canvas-1', work))


const dynamo = {
    getItem: vi.fn(),
    updateItem: vi.fn(),
    transactRead: vi.fn(),
    transactWrite: vi.fn(),
}

// Transactions surface a failed per-item condition as a cancelled transaction,
// not as ConditionalCheckFailedException.
class TransactionCanceledError extends Error {
    readonly CancellationReasons = [{ Code: 'ConditionalCheckFailed' }, { Code: 'None' }]

    constructor(message: string) {
        super(message)
        this.name = 'TransactionCanceledException'
    }
}

const transactionalConditionalFailure = (message: string) => new TransactionCanceledError(message)

beforeEach(() => {
    vi.useRealTimers()
    vi.clearAllMocks()
    dynamo.getItem.mockReset()
    dynamo.transactWrite.mockReset()
    ;(globalThis as any).dynamoDBService = dynamo
})

const childMeta = (overrides: Record<string, unknown> = {}) => ({
    workspaceId: 'workspace-1',
    organizationId: 'org-1',
    name: 'Child',
    tagIds: [],
    ancestorIds: ['parent-1'],
    parentWorkspaceId: 'parent-1',
    position: 'V',
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
})

const parentMeta = (overrides: Record<string, unknown> = {}) => ({
    ...childMeta(),
    workspaceId: 'parent-1',
    ancestorIds: [],
    parentWorkspaceId: undefined,
    ...overrides,
})

// The resolver reads the workspace meta, then the organization lock with the
// access chain in one consistent read. The full workspace row is read
// alongside and returned only when access is granted.
const mockChain = ({
    parent = parentMeta(),
    child = childMeta(),
    parentGrant,
    childGrant,
    workspace,
}: {
    parent?: Record<string, unknown>
    child?: Record<string, unknown>
    parentGrant?: Record<string, unknown>
    childGrant?: Record<string, unknown>
    workspace?: Record<string, unknown>
}) => {
    dynamo.getItem.mockImplementation(async ({ origin }: { origin: string }) => {
        if (origin === 'WorkspaceTree.getWorkspaceMeta')
            return child

        if (origin === 'WorkspaceTree.getLock')
            return undefined

        if (origin === 'WorkspaceTree.getNavigationRecord')
            return {
                revision: 1,
                revisionId: 'navigation-1',
                schemaVersion: 1,
            }

        if (origin === 'model::Workspace->get(workspace-1)')
            return workspace

        throw new Error(`Unexpected workspace read: ${origin}`)
    })
    dynamo.transactRead.mockResolvedValueOnce([undefined, parent, parentGrant, child, childGrant])
}

describe('Workspace.getWorkspace', () => {
    it('normalizes missing workspaces into NOT_FOUND', async () => {
        dynamo.getItem.mockResolvedValueOnce(undefined)

        await expect(Workspace.getWorkspace({
            workspaceId: 'workspace-1',
            userId: 'user-1',
        })).resolves.toEqual(
            { error: 'NOT_FOUND' },
        )
        expect(dynamo.getItem).toHaveBeenCalledWith(expect.objectContaining({
            key: { workspaceId: 'workspace-1' },
        }))
    })

    it('returns PERMISSION_DENIED when no grant covers the workspace or its ancestors', async () => {
        mockChain({})

        await expect(Workspace.getWorkspace({
            workspaceId: 'workspace-1',
            userId: 'user-1',
        })).resolves.toEqual(
            { error: 'PERMISSION_DENIED' },
        )
    })

    it('grants through a parent grant and returns the effective level with the grant it used', async () => {
        mockChain({
            parentGrant: {
                userId: 'user-1',
                workspaceId: 'parent-1',
                accessLevel: 'editor',
            },
            workspace: {
                workspaceId: 'workspace-1',
                organizationId: 'org-1',
                updatedAt: 10,
                canvasStateUpdatedAt: 10,
                canvasState: {
                    viewport: {
                        x: 1,
                        y: 2,
                        zoom: 1,
                    },
                    nodes: [{
                        nodeId: 'n-1',
                        type: 'image',
                    }],
                },
            },
        })

        const result = await Workspace.getWorkspace({
            workspaceId: 'workspace-1',
            userId: 'user-1',
        })

        expect(result).toMatchObject({
            workspaceId: 'workspace-1',
            accessLevel: 'editor',
            accessGrant: {
                grantWorkspaceId: 'parent-1',
                accessLevel: 'editor',
                ancestorIds: ['parent-1'],
            },
            canvasStateUpdatedAt: 10,
            canvasState: {
                nodes: [],
                edges: [],
            },
        })
    })

    it('reports a workspace under a deleting ancestor as deleting', async () => {
        mockChain({
            parent: parentMeta({ deletingAt: 77 }),
            childGrant: {
                userId: 'user-1',
                workspaceId: 'workspace-1',
                accessLevel: 'owner',
            },
            workspace: {
                workspaceId: 'workspace-1',
                organizationId: 'org-1',
                updatedAt: 10,
                canvasState: { nodes: [] },
            },
        })

        await expect(Workspace.getWorkspace({
            workspaceId: 'workspace-1',
            userId: 'user-1',
        })).resolves.toMatchObject({
            deletingAt: 77,
            accessLevel: 'owner',
        })
    })
})

// =============================================================================
// WORKSPACE CANVAS MUTATION
// =============================================================================

describe('Workspace.mutateCanvasState', () => {
    itOnCanvas('commits the request condition with canvas writes and stops retrying after cancellation', async () => {
        dynamo.getItem.mockResolvedValue({
            updatedAt: 10,
            canvasStateUpdatedAt: 7,
            canvasState: {
                viewport: {
                    x: 0,
                    y: 0,
                    zoom: 1,
                },
                nodes: [],
                edges: [],
            },
        })
        const fence = {
            type: 'check' as const,
            tableName: 'MediaRequests',
            key: {
                workspaceId: 'workspace-1',
                generationRequestId: 'request-1',
            },
            conditionExpression: '#status <> :cancelled',
        }
        const assertCurrent = vi.fn()
            .mockResolvedValueOnce(fence)
            .mockRejectedValueOnce(new Error('MEDIA_REQUEST_CANCELLED'))
        dynamo.transactWrite.mockRejectedValueOnce(transactionalConditionalFailure('STOP won the request condition'))

        await expect(Workspace.mutateCanvasState({
            workspaceId: 'workspace-1',
            assertCurrent,
            mutate: canvasState => ({
                changed: true,
                canvasState: {
                    ...canvasState,
                    nodes: [{
                        nodeId: 'late-marker',
                        type: 'branchOrigin',
                    } as any],
                },
            }),
        })).rejects.toThrow('MEDIA_REQUEST_CANCELLED')

        expect(dynamo.transactWrite).toHaveBeenCalledOnce()
        expect(dynamo.transactWrite.mock.calls[0][0].operations[0]).toEqual(fence)
    })

    itOnCanvas('increments the persisted revision when multiple writes happen in the same millisecond', async () => {
        vi.useFakeTimers()
        vi.setSystemTime(1000)
        dynamo.getItem.mockResolvedValue({
            updatedAt: 1000,
            canvasStateUpdatedAt: 1000,
            canvasState: {
                viewport: {
                    x: 0,
                    y: 0,
                    zoom: 1,
                },
                nodes: [],
                edges: [],
            },
        })
        dynamo.transactWrite.mockResolvedValue(undefined)

        const result = await Workspace.mutateCanvasState({
            workspaceId: 'workspace-1',
            mutate: (canvasState) => ({
                changed: true,
                canvasState: {
                    ...canvasState,
                    nodes: [{
                        nodeId: 'node-1',
                        type: 'branchOrigin',
                    } as any],
                },
            }),
        })

        expect(result.canvasStateUpdatedAt).toBe(1001)
        expect(dynamo.transactWrite.mock.calls[0][0].operations[0].expressionAttributeValues).toMatchObject({
            ':expectedCanvasStateUpdatedAt': 1000,
            ':canvasStateUpdatedAt': 1001,
        })
    })

    itOnCanvas('writes the mutator result with a canvasStateUpdatedAt condition and updates workspace meta', async () => {
        dynamo.getItem.mockResolvedValue({
            updatedAt: 10,
            canvasStateUpdatedAt: 7,
            canvasState: {
                viewport: {
                    x: 1,
                    y: 2,
                    zoom: 3,
                },
                nodes: [],
                edges: [],
            },
        })
        dynamo.transactWrite.mockResolvedValue(undefined)

        const changed = await Workspace.mutateCanvasState({
            workspaceId: 'workspace-1',
            origin: 'testCanvasMutation',
            mutate: (canvasState) => ({
                changed: true,
                canvasState: {
                    ...canvasState,
                    nodes: [{
                        nodeId: 'node-1',
                        type: 'branchOrigin',
                    } as any],
                },
            }),
        })

        expect(changed.changed).toBe(true)
        expect(changed.canvasStateUpdatedAt).toBeGreaterThan(0)
        expect(dynamo.transactWrite).toHaveBeenCalledTimes(1)
        const {
            operations,
            origin,
        } = dynamo.transactWrite.mock.calls[0][0]
        expect(origin).toBe('testCanvasMutation')
        expect(operations[0]).toEqual(expect.objectContaining({
            type: 'update',
            tableName: expect.stringContaining('Workspace-Tree'),
            key,
            updateExpression: 'SET #canvasState = :canvasState, #updatedAt = :updatedAt, #canvasStateUpdatedAt = :canvasStateUpdatedAt',
            conditionExpression: '#canvasStateUpdatedAt = :expectedCanvasStateUpdatedAt AND attribute_not_exists(#deletingAt)',
            expressionAttributeNames: {
                '#canvasState': 'canvasState',
                '#updatedAt': 'updatedAt',
                '#canvasStateUpdatedAt': 'canvasStateUpdatedAt',
                '#deletingAt': 'deletingAt',
            },
            expressionAttributeValues: expect.objectContaining({
                ':canvasState': expect.objectContaining({
                    viewport: {
                        x: 1,
                        y: 2,
                        zoom: 3,
                    },
                    nodes: [expect.objectContaining({ nodeId: 'node-1' })],
                    edges: [],
                }),
                ':expectedCanvasStateUpdatedAt': 7,
                ':updatedAt': expect.any(Number),
                ':canvasStateUpdatedAt': expect.any(Number),
            }),
        }))
        expect(operations[1]).toEqual(expect.objectContaining({
            type: 'update',
            tableName: expect.stringContaining('Workspaces-Meta'),
            key: { workspaceId: 'workspace-1' },
            updates: { updatedAt: expect.any(Number) },
        }))
    })

    itOnCanvas('does not write when the mutator reports no canvas change', async () => {
        dynamo.getItem.mockResolvedValue({
            updatedAt: 10,
            canvasStateUpdatedAt: 9,
            canvasState: {
                viewport: {
                    x: 0,
                    y: 0,
                    zoom: 1,
                },
                nodes: [],
                edges: [],
            },
        })

        const changed = await Workspace.mutateCanvasState({
            workspaceId: 'workspace-1',
            mutate: (canvasState) => ({
                changed: false,
                canvasState,
            }),
        })

        expect(changed.changed).toBe(false)
        expect(changed.canvasStateUpdatedAt).toBe(9)
        expect(dynamo.transactWrite).not.toHaveBeenCalled()
    })

    it('refuses unscoped graph mutations', async () => {
        await expect(Workspace.mutateCanvasState({
            workspaceId: 'workspace-1',
            mutate: vi.fn(),
        })).rejects.toThrow('CANVAS_REQUIRED')
        expect(dynamo.transactWrite).not.toHaveBeenCalled()
    })

    itOnCanvas('ignores a deleted graph and never creates a missing row', async () => {
        dynamo.getItem.mockResolvedValueOnce({
            deletingAt: 1,
            canvasStateUpdatedAt: 4,
        })
        const mutate = vi.fn()
        const result = await Workspace.mutateCanvasState({
            workspaceId: 'workspace-1',
            mutate,
        })
        expect(result.canvasState).toBeNull()
        expect(mutate).not.toHaveBeenCalled()
        expect(dynamo.transactWrite).not.toHaveBeenCalled()
    })

    itOnCanvas('re-reads and retries when a concurrent canvas write wins the canvasStateUpdatedAt condition', async () => {
        const conditionalFailure = transactionalConditionalFailure('stale canvas write')
        dynamo.getItem
            .mockResolvedValueOnce({
                updatedAt: 10,
                canvasStateUpdatedAt: 5,
                canvasState: {
                    viewport: {
                        x: 0,
                        y: 0,
                        zoom: 1,
                    },
                    nodes: [],
                    edges: [],
                },
            })
            .mockResolvedValueOnce({
                updatedAt: 11,
                canvasStateUpdatedAt: 6,
                canvasState: {
                    viewport: {
                        x: 0,
                        y: 0,
                        zoom: 1,
                    },
                    nodes: [{
                        nodeId: 'concurrent-node',
                        type: 'branchOrigin',
                    }],
                    edges: [],
                },
            })
        dynamo.transactWrite
            .mockRejectedValueOnce(conditionalFailure)
            .mockResolvedValueOnce(undefined)

        const changed = await Workspace.mutateCanvasState({
            workspaceId: 'workspace-1',
            origin: 'testCanvasMutation',
            mutate: (canvasState) => ({
                changed: true,
                canvasState: {
                    ...canvasState,
                    nodes: [
                        ...canvasState.nodes,
                        {
                            nodeId: 'projection-node',
                            type: 'branchFork',
                        } as any,
                    ],
                },
            }),
        })

        expect(changed.changed).toBe(true)
        expect(changed.canvasStateUpdatedAt).toBeGreaterThan(0)
        expect(dynamo.getItem).toHaveBeenCalledTimes(2)
        expect(dynamo.transactWrite).toHaveBeenCalledTimes(2)
        expect(dynamo.transactWrite.mock.calls[0][0].operations[0].expressionAttributeValues[':expectedCanvasStateUpdatedAt']).toBe(5)
        expect(dynamo.transactWrite.mock.calls[1][0].operations[0].expressionAttributeValues[':expectedCanvasStateUpdatedAt']).toBe(6)
        expect(dynamo.transactWrite.mock.calls[1][0].operations[0].expressionAttributeValues[':canvasState'].nodes).toEqual([
            expect.objectContaining({ nodeId: 'concurrent-node' }),
            expect.objectContaining({ nodeId: 'projection-node' }),
        ])
    })

    itOnCanvas('exhausts retries after repeated conditional-check failures and throws a deterministic error', async () => {
        const conditionalFailure = transactionalConditionalFailure('continuous stale canvas write')

        dynamo.getItem.mockResolvedValue({
            updatedAt: 12,
            canvasStateUpdatedAt: 12,
            canvasState: {
                viewport: {
                    x: 0,
                    y: 0,
                    zoom: 1,
                },
                nodes: [],
                edges: [],
            },
        })
        dynamo.transactWrite.mockRejectedValue(conditionalFailure)

        await expect(Workspace.mutateCanvasState({
            workspaceId: 'workspace-1',
            mutate: () => ({
                changed: true,
                canvasState: {
                    viewport: {
                        x: 0,
                        y: 0,
                        zoom: 1,
                    },
                    nodes: [{
                        nodeId: 'retry-node',
                        type: 'branchOrigin',
                    } as any],
                    edges: [],
                },
            }),
        })).rejects.toThrow('Failed to mutate workspace canvas state after concurrent updates: workspace-1')

        expect(dynamo.getItem).toHaveBeenCalledTimes(5)
        expect(dynamo.transactWrite).toHaveBeenCalledTimes(5)
    })
})

// =============================================================================
// FULL WORKSPACE CANVAS SAVES
// =============================================================================

describe('Workspace.updateCanvasState', () => {
    it('persists chat tab state but rejects graph writes without a selected canvas', async () => {
        const input = {
            userId: 'user-1',
            workspaceId: 'workspace-1',
            expectedCanvasStateUpdatedAt: 9,
            canvasState: {
                viewport: {
                    x: 0,
                    y: 0,
                    zoom: 1,
                },
                nodes: [],
                edges: [],
                lastActiveConversationAssetId: 'conversation',
            },
        }
        dynamo.getItem.mockResolvedValueOnce({ canvasStateUpdatedAt: 9 })
        await expect(Workspace.updateCanvasState(input)).resolves.toMatchObject({ success: true })
        expect(dynamo.transactWrite.mock.calls[0][0].operations[0]).toMatchObject({
            key: { workspaceId: 'workspace-1' },
            expressionAttributeValues: { ':canvasState': input.canvasState },
        })
        await expect(Workspace.updateCanvasState({
            ...input,
            canvasState: {
                ...input.canvasState,
                nodes: [{
                    type: 'branchOrigin',
                    nodeId: 'node',
                } as never],
            },
        })).rejects.toThrow('CANVAS_REQUIRED')
        expect(dynamo.transactWrite).toHaveBeenCalledOnce()
    })

    itOnCanvas('returns a strictly newer revision when the wall clock has not advanced', async () => {
        vi.useFakeTimers()
        vi.setSystemTime(1000)
        dynamo.getItem.mockResolvedValueOnce({
            updatedAt: 1000,
            canvasStateUpdatedAt: 1000,
            canvasState: {
                viewport: {
                    x: 0,
                    y: 0,
                    zoom: 1,
                },
                nodes: [],
                edges: [],
            },
        })
        dynamo.transactWrite.mockResolvedValue(undefined)

        const result = await Workspace.updateCanvasState({
            userId: 'user-1',
            workspaceId: 'workspace-1',
            expectedCanvasStateUpdatedAt: 1000,
            canvasState: {
                viewport: {
                    x: 0,
                    y: 0,
                    zoom: 1,
                },
                nodes: [],
                edges: [],
            },
        })

        expect(result).toMatchObject({
            updatedAt: 1001,
            canvasStateUpdatedAt: 1001,
        })
        expect(dynamo.transactWrite.mock.calls[0][0].operations[0].expressionAttributeValues)
            .toMatchObject({ ':canvasStateUpdatedAt': 1001 })
    })

    itOnCanvas('writes full canvas state with a canvasStateUpdatedAt condition when the client supplies a save token', async () => {
        dynamo.getItem.mockResolvedValueOnce({
            updatedAt: 10,
            canvasStateUpdatedAt: 10,
            canvasState: {
                viewport: {
                    x: 0,
                    y: 0,
                    zoom: 1,
                },
                nodes: [{
                    nodeId: 'node-1',
                    type: 'image',
                    assetId: 'asset-1',
                }],
                edges: [],
            },
        })
        dynamo.transactWrite.mockResolvedValue(undefined)

        const result = await Workspace.updateCanvasState({
            userId: 'user-1',
            workspaceId: 'workspace-1',
            expectedCanvasStateUpdatedAt: 10,
            canvasState: {
                viewport: {
                    x: 1,
                    y: 2,
                    zoom: 1,
                },
                nodes: [{
                    nodeId: 'node-1',
                    type: 'image',
                    assetId: 'asset-1',
                } as any],
                edges: [],
            },
        })

        expect(result).toEqual({
            success: true,
            workspaceId: 'workspace-1',
            updatedAt: expect.any(Number),
            canvasStateUpdatedAt: expect.any(Number),
        })
        expect(dynamo.transactWrite).toHaveBeenCalledTimes(1)
        const {
            operations,
            origin,
        } = dynamo.transactWrite.mock.calls[0][0]
        expect(origin).toBe('updateWorkspaceCanvasState')
        expect(operations[0]).toEqual(expect.objectContaining({
            type: 'update',
            key,
            updateExpression: 'SET #canvasState = :canvasState, #updatedAt = :updatedAt, #canvasStateUpdatedAt = :canvasStateUpdatedAt',
            conditionExpression: '#canvasStateUpdatedAt = :expectedCanvasStateUpdatedAt AND attribute_not_exists(#deletingAt)',
            expressionAttributeNames: {
                '#canvasState': 'canvasState',
                '#updatedAt': 'updatedAt',
                '#canvasStateUpdatedAt': 'canvasStateUpdatedAt',
                '#deletingAt': 'deletingAt',
            },
            expressionAttributeValues: expect.objectContaining({
                ':expectedCanvasStateUpdatedAt': 10,
                ':canvasState': expect.objectContaining({
                    nodes: [expect.objectContaining({ nodeId: 'node-1' })],
                }),
                ':canvasStateUpdatedAt': expect.any(Number),
            }),
        }))
        expect(operations[1]).toEqual(expect.objectContaining({
            type: 'update',
            tableName: expect.stringContaining('Workspaces-Meta'),
            updates: { updatedAt: expect.any(Number) },
        }))
    })

    itOnCanvas('rejects stale full canvas saves instead of overwriting newer canonical state', async () => {
        const conditionalFailure = transactionalConditionalFailure('stale canvas write')
        dynamo.transactWrite.mockRejectedValueOnce(conditionalFailure)
        dynamo.getItem
            .mockResolvedValueOnce({
                updatedAt: 12,
                canvasStateUpdatedAt: 10,
                canvasState: {
                    viewport: {
                        x: 0,
                        y: 0,
                        zoom: 1,
                    },
                    nodes: [],
                    edges: [],
                },
            })
            .mockResolvedValueOnce({
                updatedAt: 22,
                canvasStateUpdatedAt: 18,
            })

        const result = await Workspace.updateCanvasState({
            userId: 'user-1',
            workspaceId: 'workspace-1',
            expectedCanvasStateUpdatedAt: 10,
            canvasState: {
                viewport: {
                    x: 0,
                    y: 0,
                    zoom: 1,
                },
                nodes: [],
                edges: [],
            },
        })

        expect(result).toEqual({
            success: false,
            workspaceId: 'workspace-1',
            error: 'STALE_CANVAS_STATE',
            currentUpdatedAt: 22,
            currentCanvasStateUpdatedAt: 18,
        })
        expect(dynamo.transactWrite).toHaveBeenCalledTimes(1)
        expect(dynamo.getItem).toHaveBeenCalledWith(expect.objectContaining({
            key,
            origin: 'updateWorkspaceCanvasState:stale(workspace-1)',
        }))
    })

    itOnCanvas('rejects saves without a matching revision', async () => {
        dynamo.getItem.mockResolvedValueOnce({ canvasStateUpdatedAt: 11 })
        const result = await Workspace.updateCanvasState({
            userId: 'user-1',
            workspaceId: 'workspace-1',
            canvasState: {
                viewport: {
                    x: 0,
                    y: 0,
                    zoom: 1,
                },
                nodes: [],
                edges: [],
            },
        })
        expect(result).toMatchObject({ error: 'STALE_CANVAS_STATE' })
        expect(dynamo.transactWrite).not.toHaveBeenCalled()
    })

    itOnCanvas('rejects legacy canvas storage fields carried over from the pre-Asset data model', async () => {
        dynamo.getItem.mockResolvedValueOnce({ canvasStateUpdatedAt: 10 })
        dynamo.transactWrite.mockResolvedValue(undefined)

        await expect(Workspace.updateCanvasState({
            userId: 'user-1',
            workspaceId: 'workspace-1',
            expectedCanvasStateUpdatedAt: 10,
            canvasState: {
                viewport: {
                    x: 0,
                    y: 0,
                    zoom: 1,
                },
                nodes: [{
                    nodeId: 'node-1',
                    type: 'image',
                    fileId: 'legacy-file',
                } as any],
                edges: [],
            },
        })).rejects.toThrow('LEGACY_CANVAS_STORAGE_FIELD_REJECTED:fileId')

        expect(dynamo.transactWrite).not.toHaveBeenCalled()
    })

    itOnCanvas('rejects media nodes that are missing an assetId', async () => {
        dynamo.getItem.mockResolvedValueOnce({ canvasStateUpdatedAt: 10 })
        dynamo.transactWrite.mockResolvedValue(undefined)

        await expect(Workspace.updateCanvasState({
            userId: 'user-1',
            workspaceId: 'workspace-1',
            expectedCanvasStateUpdatedAt: 10,
            canvasState: {
                viewport: {
                    x: 0,
                    y: 0,
                    zoom: 1,
                },
                nodes: [{
                    nodeId: 'node-1',
                    type: 'image',
                } as any],
                edges: [],
            },
        })).rejects.toThrow('CANVAS_ASSET_ID_REQUIRED')

        expect(dynamo.transactWrite).not.toHaveBeenCalled()
    })

    itOnCanvas('rejects a canvas save that changes asset node membership', async () => {
        dynamo.getItem.mockResolvedValueOnce({
            updatedAt: 10,
            canvasStateUpdatedAt: 10,
            canvasState: {
                viewport: {
                    x: 0,
                    y: 0,
                    zoom: 1,
                },
                nodes: [{
                    nodeId: 'node-1',
                    type: 'image',
                    assetId: 'asset-1',
                }],
                edges: [],
            },
        })
        dynamo.transactWrite.mockResolvedValue(undefined)

        await expect(Workspace.updateCanvasState({
            userId: 'user-1',
            workspaceId: 'workspace-1',
            expectedCanvasStateUpdatedAt: 10,
            canvasState: {
                viewport: {
                    x: 0,
                    y: 0,
                    zoom: 1,
                },
                nodes: [{
                    nodeId: 'node-2',
                    type: 'image',
                    assetId: 'asset-2',
                } as any],
                edges: [],
            },
        })).rejects.toThrow('CANVAS_ASSET_MEMBERSHIP_MUTATION_REJECTED')

        expect(dynamo.transactWrite).not.toHaveBeenCalled()
    })
})

// =============================================================================
// WORKSPACE LIFECYCLE
// =============================================================================

describe('Workspace.getWorkspaceInternal', () => {
    itOnCanvas('loads only the selected graph and rejects a missing or mismatched record', async () => {
        const workspace = childMeta()
        const graph = {
            kind: 'canvas',
            id: 'canvas-1',
            workspaceId: workspace.workspaceId,
            organizationId: workspace.organizationId,
            canvasStateUpdatedAt: 22,
            canvasState: { nodes: [{ nodeId: 'selected' }] },
        }
        const read = () => Workspace.getWorkspaceInternal({ workspaceId: workspace.workspaceId })
        dynamo.getItem.mockResolvedValueOnce(workspace).mockResolvedValueOnce(graph)
        await expect(read()).resolves.toMatchObject({
            canvasStateUpdatedAt: 22,
            name: workspace.name,
            canvasState: { nodes: [{ nodeId: 'selected' }] },
        })
        expect(dynamo.getItem).toHaveBeenCalledWith(expect.objectContaining({ key }))

        for (const invalid of [undefined, {
            ...graph,
            deletingAt: 4,
        }, {
            ...graph,
            organizationId: 'other',
        }]) {
            dynamo.getItem.mockResolvedValueOnce(workspace).mockResolvedValueOnce(invalid)
            await expect(read()).resolves.toBeNull()
        }
    })

    it('returns null for a workspace that does not exist', async () => {
        dynamo.getItem.mockResolvedValueOnce(undefined)

        await expect(Workspace.getWorkspaceInternal({ workspaceId: 'workspace-1' })).resolves.toBeNull()
    })

    it('returns chat with an empty graph without an access check', async () => {
        dynamo.getItem.mockResolvedValueOnce({
            workspaceId: 'workspace-1',
            accessList: [],
        })

        await expect(Workspace.getWorkspaceInternal({ workspaceId: 'workspace-1' })).resolves.toMatchObject({
            canvasState: {
                nodes: [],
                edges: [],
            },
            workspaceId: 'workspace-1',
            accessList: [],
        })
    })
})

describe('Workspace.replaceWorkspaceContent', () => {
    itOnCanvas('rejects legacy canvas storage fields before writing', async () => {
        await expect(Workspace.replaceWorkspaceContent({
            workspaceId: 'workspace-1',
            expectedCanvasStateUpdatedAt: 10,
            canvasState: {
                viewport: {
                    x: 0,
                    y: 0,
                    zoom: 1,
                },
                nodes: [{
                    nodeId: 'node-1',
                    type: 'image',
                    fileId: 'legacy-file',
                } as any],
                edges: [],
            },
        })).rejects.toThrow('LEGACY_CANVAS_STORAGE_FIELD_REJECTED:fileId')

        expect(dynamo.transactWrite).not.toHaveBeenCalled()
    })

    itOnCanvas('replaces the workspace canvas state under the expected canvasStateUpdatedAt condition', async () => {
        dynamo.transactWrite.mockResolvedValue(undefined)

        await Workspace.replaceWorkspaceContent({
            workspaceId: 'workspace-1',
            expectedCanvasStateUpdatedAt: 10,
            canvasState: {
                viewport: {
                    x: 0,
                    y: 0,
                    zoom: 1,
                },
                nodes: [{
                    nodeId: 'node-1',
                    type: 'image',
                    assetId: 'asset-1',
                } as any],
                edges: [],
            },
        })

        const { operations } = dynamo.transactWrite.mock.calls[0][0]
        expect(operations[0]).toEqual(expect.objectContaining({
            type: 'update',
            key,
            conditionExpression: '#canvasStateUpdatedAt = :expectedCanvasStateUpdatedAt AND attribute_not_exists(#deletingAt)',
            expressionAttributeValues: expect.objectContaining({ ':expectedCanvasStateUpdatedAt': 10 }),
        }))
        expect(operations[1]).toEqual(expect.objectContaining({
            type: 'update',
            tableName: expect.stringContaining('Workspaces-Meta'),
            updates: { updatedAt: expect.any(Number) },
        }))
    })
})
