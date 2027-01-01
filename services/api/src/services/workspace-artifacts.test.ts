import {
    getDynamoDbTableStageName,
    type WorkspaceArtifactRequest,
} from '@lixpi/constants'
import {
    type TransactOperation,
} from '@lixpi/dynamodb-service'
import {
    afterEach,
    beforeEach,
    describe,
    expect,
    it,
    vi,
} from 'vitest'
import {
    canvasRoomKey,
    workspaceArtifactKey,
    workspaceCanvasKey,
} from './workspace-navigation/table-keys.ts'
import { workspaceArtifacts } from './workspace-artifacts.ts'

const mocks = vi.hoisted(() => ({
    workspace: vi.fn(),
    organization: vi.fn(),
    store: vi.fn(),
    enqueue: vi.fn(),
}))

vi.mock('../models/workspace.ts', () => ({ default: { getWorkspace: mocks.workspace } }))
vi.mock('../models/organization.ts', () => ({ default: { getOrganization: mocks.organization } }))
vi.mock('@lixpi/nats-service', () => ({ default: { getInstance: () => undefined } }))
vi.mock('./blob-storage.ts', () => ({ ensureOrganizationAssetStorage: vi.fn() }))
vi.mock('./asset-maintenance-queue.ts', () => ({ enqueueAssetDeletion: mocks.enqueue }))
vi.mock('../models/blob.ts', () => ({
    default: {
        store: mocks.store,
        get: async (input: object) => ({
            ...input,
            blobKey: 'content',
        }),
    },
    buildBlobReferenceBatchOperations: () => ({ operations: [] }),
}))

const workspaceId = 'workspace'
const organizationId = 'organization'
const userId = 'author'
const table = (name: string) => getDynamoDbTableStageName(
    name,
    process.env.ORG_NAME,
    process.env.STAGE,
)
const tree = table('WORKSPACE_TREE')
const assets = table('ASSETS')
const references = table('ASSET_REFERENCES')
const workspace = {
    workspaceId,
    organizationId,
    accessLevel: 'editor',
    accessGrant: {
        grantWorkspaceId: 'parent',
        accessLevel: 'editor',
        ancestorIds: ['parent'],
    },
}

type Row = Record<string, unknown>
type Transaction = {
    operations: TransactOperation[]
    origin: string
}

// Keep the real Asset model, document engine and workspace access fences.
// Store the records read back by the catalog and capture the emitted transactions.
class CatalogDatabase {
    readonly writes: Transaction[] = []
    private readonly rows = new Map<string, Row>()
    failNextOrigin?: string

    private key(
        tableName: string,
        row: Row,
    ): string {
        if (tableName === tree)
            return JSON.stringify([tree, row.pk, row.sk])

        if (tableName === references)
            return JSON.stringify([references, row.assetId, row.referenceKey])

        return JSON.stringify([tableName, row.assetId])
    }

    save(
        tableName: string,
        row: Row,
    ): void {
        this.rows.set(this.key(tableName, row), structuredClone(row))
    }

    read(
        tableName: string,
        key: Row,
    ): Row | undefined {
        return structuredClone(this.rows.get(this.key(tableName, key)))
    }

    remove(
        tableName: string,
        key: Row,
    ): void {
        this.rows.delete(this.key(tableName, key))
    }

    getItem = vi.fn(async ({
        tableName,
        key,
    }) => {
        if (tableName === table('WORKSPACES'))
            return workspace

        return this.read(tableName, key)
    })

    queryItems = vi.fn(async ({
        tableName,
        keyConditions,
    }) => ({
        items: tableName === tree
            ? [...this.rows.values()].filter(item => item.pk === keyConditions.pk)
            : [],
    }))

    transactWrite = vi.fn(async (transaction: Transaction) => {
        if (transaction.origin === this.failNextOrigin) {
            this.failNextOrigin = undefined

            throw new Error('CONDITIONAL_WRITE_FAILED')
        }

        this.writes.push(transaction)

        for (const operation of transaction.operations) {
            const { tableName } = operation

            if (![tree, assets, references].includes(tableName))
                continue

            if (operation.type === 'put')
                this.save(tableName, operation.item)
            else if (operation.type === 'delete')
                this.remove(tableName, operation.key)
            else if (operation.type === 'update')
                this.save(tableName, {
                    ...this.read(tableName, operation.key),
                    ...operation.updates,
                })
        }
    })
}

let database: CatalogDatabase

const execute = (input: Omit<WorkspaceArtifactRequest, 'workspaceId'>) => workspaceArtifacts.execute(
    userId,
    {
        workspaceId,
        ...input,
    },
)

const create = async (
    kind: 'canvas' | 'document',
    requestId?: string,
) => (await execute({
    action: 'create',
    kind,
    title: '  Notes  ',
    requestId,
})).artifact!

beforeEach(() => {
    vi.clearAllMocks()
    mocks.workspace.mockResolvedValue(workspace)
    mocks.organization.mockResolvedValue({ organizationId })
    mocks.store.mockResolvedValue({ blobHash: 'a'.repeat(64) })
    database = new CatalogDatabase()
    vi.stubGlobal('dynamoDBService', database)
})

afterEach(() => void vi.unstubAllGlobals())

// =============================================================================
// CATALOG ACCESS AND CREATION
// =============================================================================

describe('Workspace artifacts', () => {
    it('checks membership before listing and requires an editor for writes', async () => {
        mocks.workspace.mockResolvedValueOnce({ error: 'PERMISSION_DENIED' })
        await expect(execute({ action: 'list' })).rejects.toThrow('PERMISSION_DENIED')
        mocks.workspace.mockResolvedValueOnce({
            ...workspace,
            deletingAt: 12,
        })
        await expect(execute({ action: 'list' })).rejects.toThrow('WORKSPACE_DELETING')
        mocks.organization.mockResolvedValueOnce({ error: 'NOT_FOUND' })
        await expect(execute({ action: 'list' })).rejects.toThrow('ORGANIZATION_ACCESS_DENIED')
        expect(database.queryItems).not.toHaveBeenCalled()

        mocks.workspace.mockResolvedValue({
            ...workspace,
            accessLevel: 'viewer',
        })
        await expect(execute({ action: 'list' })).resolves.toEqual({ artifacts: [] })
        await expect(create('canvas')).rejects.toThrow('PERMISSION_DENIED')
        expect(database.writes).toHaveLength(0)
    })

    it('creates a separately revisioned graph and reuses the creation request without fetching graphs on list', async () => {
        const first = await create('canvas', 'first')
        const second = await create('canvas', 'second')
        expect(first.id).not.toBe(second.id)
        expect(first.title).toBe('Notes')
        await expect(create('canvas', 'first')).resolves.toEqual(first)
        await expect(create('document', 'first')).rejects.toThrow('ARTIFACT_REQUEST_CONFLICT')
        expect(database.writes).toHaveLength(2)
        expect(database.writes[0]!.operations).toEqual(expect.arrayContaining([
            expect.objectContaining({
                type: 'check',
                key: {
                    userId,
                    workspaceId: 'parent',
                },
                expressionAttributeValues: { ':accessLevel': 'editor' },
            }),
            expect.objectContaining({
                type: 'put',
                conditionExpression: 'attribute_not_exists(pk)',
                item: expect.objectContaining({
                    ...workspaceCanvasKey(workspaceId, first.id),
                    workspaceId,
                    organizationId,
                    canvasStateUpdatedAt: first.createdAt,
                    canvasState: {
                        nodes: [],
                        edges: [],
                        viewport: {
                            x: 0,
                            y: 0,
                            zoom: 1,
                        },
                    },
                }),
            }),
        ]))

        database.getItem.mockClear()
        const { artifacts } = await execute({ action: 'list' })
        expect(artifacts).toEqual(expect.arrayContaining([first, second]))
        expect(database.getItem).not.toHaveBeenCalled()
        await expect(workspaceArtifacts.requireActive('other', 'canvas', first.id)).rejects.toThrow('WORKSPACE_CANVAS_NOT_FOUND')
    })

    it('writes standalone document content and its catalog entry together and retries without storing more bytes', async () => {
        const document = await create('document', 'document')
        const { id } = document
        await expect(create('document', 'document')).resolves.toEqual(document)
        expect(mocks.store).toHaveBeenCalledOnce()
        expect(JSON.parse(mocks.store.mock.calls[0]![0].bytes.toString())).toMatchObject({
            type: 'doc',
            content: [expect.objectContaining({ type: 'paragraph' })],
        })
        expect(database.writes).toHaveLength(1)
        expect(database.read(tree, workspaceArtifactKey(workspaceId, id))).toMatchObject(document)
        expect(database.read(tree, workspaceCanvasKey(workspaceId, id))).toBeUndefined()
        expect(database.read(assets, { assetId: id })).toMatchObject({
            scope: 'workspace',
            scopeOwnerId: workspaceId,
            documents: { content: { version: 0 } },
        })
        expect(database.read(references, {
            assetId: id,
            referenceKey: `workspace#${workspaceId}`,
        })).toMatchObject({
            surfaceIds: [`document#${id}`],
            nodeIds: [],
        })
    })
})

// =============================================================================
// CATALOG CHANGES AND CLEANUP
// =============================================================================

describe('Workspace artifact mutations', () => {
    it('commits a document rename under the Asset revision, catalog revision and workspace grant', async () => {
        const previous = await create('document')
        const { id } = previous
        const input = {
            action: 'rename' as const,
            id,
            title: 'Revised',
        }
        database.failNextOrigin = 'Asset.updateMetadata'
        await expect(execute(input)).rejects.toThrow('CONDITIONAL_WRITE_FAILED')
        expect(database.read(tree, workspaceArtifactKey(workspaceId, id))?.title).toBe('Notes')
        expect(database.read(assets, { assetId: id })?.title).toBe('Notes')

        const result = await execute(input)
        expect(result.artifact?.title).toBe('Revised')
        expect(database.writes).toHaveLength(2)
        expect(database.writes[1]!.operations).toEqual(expect.arrayContaining([
            expect.objectContaining({
                type: 'check',
                key: {
                    userId,
                    workspaceId: 'parent',
                },
            }),
            expect.objectContaining({
                type: 'put',
                item: expect.objectContaining({
                    id,
                    title: 'Revised',
                }),
                conditionExpression: '#updatedAt = :previous AND attribute_not_exists(#deletingAt)',
                expressionAttributeValues: { ':previous': previous.updatedAt },
            }),
            expect.objectContaining({
                type: 'update',
                key: { assetId: id },
                updates: expect.objectContaining({ title: 'Revised' }),
                expressionAttributeValues: { ':expectedRevision': 1 },
            }),
        ]))
    })

    it('requires deletion confirmation after a request and allows cancellation', async () => {
        const { id } = await create('document')
        await expect(execute({
            action: 'requestDelete',
            id,
        })).resolves.toMatchObject({
            artifact: { deletionRequested: true },
        })
        await expect(execute({
            action: 'delete',
            id,
        })).rejects.toThrow('ARTIFACT_CONFIRMATION_REQUIRED')
        const cancelled = await execute({
            action: 'cancelDelete',
            id,
        })
        expect(cancelled.artifact?.deletionRequested).toBeFalsy()
        expect(mocks.enqueue).not.toHaveBeenCalled()

        await expect(execute({
            action: 'delete',
            id,
            confirmed: true,
        })).resolves.toEqual({ artifacts: [] })
        expect(database.read(assets, { assetId: id })).toMatchObject({
            referenceCount: 0,
            states: { lifecycle: 'deleting' },
        })
        expect(mocks.enqueue).toHaveBeenCalledWith({
            assetId: id,
            organizationId,
        })
    })

    it('resumes interrupted deletion without exposing the graph or disturbing another canvas', async () => {
        const { id } = await create('canvas')
        const other = await create('canvas')
        const document = await create('document')
        const assetId = document.id
        const graphKey = workspaceCanvasKey(workspaceId, id)
        const roomKey = canvasRoomKey(workspaceId, id)
        const otherRoomKey = canvasRoomKey(workspaceId, other.id)

        // Represent a contained document using the same Asset model fixture.
        database.remove(tree, workspaceArtifactKey(workspaceId, assetId))
        database.save(references, {
            ...database.read(references, {
                assetId,
                referenceKey: `workspace#${workspaceId}`,
            }),
            nodeIds: [`${id}#node`],
        })
        database.save(tree, {
            ...database.read(tree, graphKey),
            canvasState: { nodes: [{
                type: 'document',
                nodeId: 'node',
                assetId,
            }] },
        })
        database.save(tree, roomKey)
        database.save(tree, otherRoomKey)
        database.failNextOrigin = 'Asset.detachWorkspaceReference'
        const remove = () => execute({
            action: 'delete',
            id,
            confirmed: true,
        })
        await expect(remove()).rejects.toThrow('CONDITIONAL_WRITE_FAILED')
        expect(database.read(tree, graphKey)?.deletingAt).toEqual(expect.any(Number))
        await expect(execute({ action: 'list' })).resolves.toEqual({ artifacts: [other] })
        await expect(workspaceArtifacts.requireActive(workspaceId, 'canvas', id)).rejects.toThrow('WORKSPACE_CANVAS_NOT_FOUND')
        await expect(execute({
            action: 'rename',
            id,
            title: 'Lost',
        })).rejects.toThrow('ARTIFACT_DELETING')

        await expect(remove()).resolves.toEqual({ artifacts: [other] })
        expect(database.read(tree, graphKey)).toBeUndefined()
        expect(database.read(tree, roomKey)).toBeUndefined()
        expect(database.read(tree, otherRoomKey)).toBeDefined()
        expect(database.read(tree, workspaceCanvasKey(workspaceId, other.id))).toBeDefined()
        expect(mocks.enqueue).toHaveBeenCalledWith({
            organizationId,
            assetId,
        })
    })
})
