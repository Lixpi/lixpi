import {
    v4 as uuid,
    v5 as requestUuid,
    validate as isUuid,
} from 'uuid'
import {
    getDynamoDbTableStageName,
    NATS_SUBJECTS,
    type AssetRequesterContext,
    type CanvasState,
    type WorkspaceArtifact,
    type WorkspaceArtifactRequest,
    type WorkspaceArtifactResult,
} from '@lixpi/constants'
import {
    type TransactOperation,
} from '@lixpi/dynamodb-service'
import {
    DOCUMENT_TYPE,
    HeadlessProseMirrorEngine,
    PROSEMIRROR_SCHEMA_VERSION,
} from '@lixpi/prosemirror'
import Asset, { publishAssetEvent } from '../models/asset.ts'
import Blob from '../models/blob.ts'
import Organization from '../models/organization.ts'
import Workspace, {
    type AuthorizedWorkspace,
} from '../models/workspace.ts'
import { apiDocumentKinds } from '../prosemirror/document-kinds.ts'
import { canEditWorkspace } from './workspace-navigation/access.ts'
import {
    canvasRoomKey,
    workspaceArtifactKey as key,
    workspaceCanvasKey,
} from './workspace-navigation/table-keys.ts'
import { runWithWorkspaceCanvas } from './workspace-canvas-scope.ts'
import { createAssetRequesterForWorkspaceUser } from './workspace-reference-scope.ts'
import { workspaceTreeRepository } from './workspace-tree.ts'

type CatalogRow = WorkspaceArtifact & {
    pk: string
    sk: string
    deletingAt?: number
}

type Access = {
    workspace: AuthorizedWorkspace
    userId: string
    requester: AssetRequesterContext
    fences: TransactOperation[]
}

const table = () => getDynamoDbTableStageName(
    'WORKSPACE_TREE',
    process.env.ORG_NAME,
    process.env.STAGE,
)

// Listing the browser must never fetch the graphs or the document bodies.
const partition = (workspaceId: string) => key(workspaceId, '').pk

const summary = (row: CatalogRow): WorkspaceArtifact => ({
    kind: row.kind,
    id: row.id,
    title: row.title,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    ...(row.conversationAssetId ? { conversationAssetId: row.conversationAssetId } : {}),
    ...(row.deletionRequested ? { deletionRequested: true } : {}),
})

const titleOf = (value?: string): string => {
    if (
        typeof value !== 'string'
        || !value.trim()
        || value.trim().length > 280
    )
        throw new Error('INVALID_ARTIFACT_TITLE')

    return value.trim()
}

const ensureSuccess = (result: { success: true } | { error: string }): void => {
    if (
        'error' in result
        && !['ASSET_NOT_FOUND', 'NOT_FOUND'].includes(result.error)
    )
        throw new Error(result.error)
}

class WorkspaceArtifacts {
    async requireActive(
        workspaceId: string,
        kind: WorkspaceArtifact['kind'],
        id: string,
    ): Promise<WorkspaceArtifact> {
        const artifact = await this.read(workspaceId, id)

        if (
            !artifact
            || artifact.kind !== kind
            || artifact.deletingAt
        )
            throw new Error(kind === 'canvas' ? 'WORKSPACE_CANVAS_NOT_FOUND' : 'WORKSPACE_DOCUMENT_NOT_FOUND')

        return summary(artifact)
    }

    activeFence(
        workspaceId: string,
        kind: WorkspaceArtifact['kind'],
        id: string,
    ): TransactOperation {
        return {
            type: 'check',
            tableName: table(),
            key: key(workspaceId, id),
            conditionExpression: '#kind = :kind AND attribute_not_exists(#deletingAt)',
            expressionAttributeNames: {
                '#kind': 'kind',
                '#deletingAt': 'deletingAt',
            },
            expressionAttributeValues: { ':kind': kind },
        }
    }

    async execute(
        userId: string,
        request: WorkspaceArtifactRequest,
    ): Promise<WorkspaceArtifactResult> {
        const {
            workspaceId,
            action,
        } = request

        if (
            !workspaceId
            || typeof workspaceId !== 'string'
        )
            throw new Error('WORKSPACE_REQUIRED')

        const access = await this.access(workspaceId, userId)

        if (action === 'list')
            return { artifacts: await this.list(workspaceId) }

        if (!canEditWorkspace(access.workspace.accessLevel))
            throw new Error('PERMISSION_DENIED')

        if (action === 'create') {
            const artifact = await this.create(access, request)

            return {
                artifact,
                artifacts: await this.list(workspaceId),
            }
        }

        if (
            !request.id
            || !isUuid(request.id)
        )
            throw new Error('INVALID_ARTIFACT_ID')

        const row = await this.read(workspaceId, request.id)

        if (
            !row
            || (request.kind && row.kind !== request.kind)
        )
            throw new Error('ARTIFACT_NOT_FOUND')

        if (action === 'delete') {
            if (request.confirmed !== true)
                throw new Error('ARTIFACT_CONFIRMATION_REQUIRED')

            await this.remove(access, row)

            return { artifacts: await this.list(workspaceId) }
        }

        if (row.deletingAt)
            throw new Error('ARTIFACT_DELETING')

        const next = {
            ...row,
            updatedAt: Math.max(
                Date.now(),
                row.updatedAt + 1,
            ),
        }

        if (action === 'rename') {
            next.title = titleOf(request.title)

            if (row.kind === 'document') {
                const asset = await Asset.get({
                    assetId: row.id,
                    requester: access.requester,
                })

                if ('error' in asset)
                    throw new Error(asset.error)

                const result = await Asset.updateMetadata({
                    assetId: row.id,
                    title: next.title,
                    requester: access.requester,
                    expectedRevision: asset.revision,
                    companionOperations: [...access.fences, this.replace(row, next)],
                })

                if ('error' in result)
                    throw new Error(result.error)

                return {
                    artifact: summary(next),
                    artifacts: await this.list(workspaceId),
                }
            }
        } else if (
            action === 'requestDelete'
            || action === 'cancelDelete'
        )
            next.deletionRequested = action === 'requestDelete'
        else
            throw new Error('INVALID_ARTIFACT_ACTION')

        await this.commit(access, [this.replace(row, next)])

        return {
            artifact: summary(next),
            artifacts: await this.list(workspaceId),
        }
    }

    private async access(
        workspaceId: string,
        userId: string,
    ): Promise<Access> {
        const workspace = await Workspace.getWorkspace({
            workspaceId,
            userId,
        })

        if ('error' in workspace)
            throw new Error(workspace.error)

        if (workspace.deletingAt)
            throw new Error('WORKSPACE_DELETING')

        const { organizationId } = workspace
        const organization = await Organization.getOrganization({
            organizationId,
            userId,
        })

        if ('error' in organization)
            throw new Error('ORGANIZATION_ACCESS_DENIED')

        return {
            workspace,
            userId,
            requester: createAssetRequesterForWorkspaceUser(
                workspace,
                userId,
                true,
            ),
            fences: workspaceTreeRepository().accessFenceOperations({
                userId,
                workspaceId,
                organizationId,
                grant: workspace.accessGrant,
            }),
        }
    }

    private async read(
        workspaceId: string,
        id: string,
    ): Promise<CatalogRow | undefined> {
        const item = (await dynamoDBService.getItem({
            tableName: table(),
            key: key(workspaceId, id),
            consistentRead: true,
            origin: 'workspace-artifacts.read',
        })) as CatalogRow | undefined

        return item?.id === id ? item : undefined
    }

    private async rows(workspaceId: string): Promise<CatalogRow[]> {
        const page = await dynamoDBService.queryItems({
            tableName: table(),
            keyConditions: { pk: partition(workspaceId) },
            consistentRead: true,
            fetchAllItems: true,
            limit: 100,
            origin: 'workspace-artifacts.list',
        })

        return (page?.items ?? []) as CatalogRow[]
    }

    private async list(workspaceId: string): Promise<WorkspaceArtifact[]> {
        return (await this.rows(workspaceId)).filter(row => !row.deletingAt).map(summary)
            .sort((left, right) => right.createdAt - left.createdAt || left.id.localeCompare(right.id))
    }

    private async commit(
        access: Access,
        operations: TransactOperation[],
    ): Promise<void> {
        await dynamoDBService.transactWrite({
            operations: [...access.fences, ...operations],
            origin: 'workspace-artifacts.write',
        })
    }

    private replace(
        previous: CatalogRow,
        next: CatalogRow,
    ): TransactOperation {
        return {
            type: 'put',
            tableName: table(),
            item: next,
            conditionExpression: '#updatedAt = :previous AND attribute_not_exists(#deletingAt)',
            expressionAttributeNames: {
                '#updatedAt': 'updatedAt',
                '#deletingAt': 'deletingAt',
            },
            expressionAttributeValues: { ':previous': previous.updatedAt },
        }
    }

    private async create(
        access: Access,
        request: WorkspaceArtifactRequest,
    ): Promise<WorkspaceArtifact> {
        const {
            workspaceId,
            kind,
            requestId,
            conversationAssetId,
        } = request

        if (
            kind !== 'canvas'
            && kind !== 'document'
        )
            throw new Error('INVALID_ARTIFACT_KIND')

        if (
            requestId !== undefined
            && (typeof requestId !== 'string' || !requestId || requestId.length > 512)
        )
            throw new Error('INVALID_ARTIFACT_REQUEST')

        if (
            conversationAssetId !== undefined
            && (typeof conversationAssetId !== 'string' || !conversationAssetId || conversationAssetId.length > 192)
        )
            throw new Error('INVALID_CONVERSATION_ID')

        const title = titleOf(request.title)
        const id = requestId
            ? requestUuid(
                JSON.stringify([workspaceId, access.userId, conversationAssetId, requestId]),
                requestUuid.URL,
            )
            : uuid()
        const previous = requestId ? await this.read(workspaceId, id) : undefined

        if (previous) {
            if (
                previous.deletingAt
                || previous.kind !== kind
            )
                throw new Error('ARTIFACT_REQUEST_CONFLICT')

            return summary(previous)
        }

        const now = Date.now()
        const row: CatalogRow = {
            ...key(workspaceId, id),
            id,
            kind,
            title,
            createdAt: now,
            updatedAt: now,
            ...(conversationAssetId ? { conversationAssetId } : {}),
        }
        const catalog: TransactOperation = {
            type: 'put',
            tableName: table(),
            item: row,
            conditionExpression: 'attribute_not_exists(pk)',
        }
        const { organizationId } = access.workspace

        if (kind === 'canvas') {
            const canvasState: CanvasState = {
                viewport: {
                    x: 0,
                    y: 0,
                    zoom: 1,
                },
                nodes: [],
                edges: [],
            }
            await this.commit(
                access,
                [catalog, {
                    type: 'put',
                    tableName: table(),
                    item: {
                        ...row,
                        ...workspaceCanvasKey(workspaceId, id),
                        organizationId,
                        workspaceId,
                        canvasStateUpdatedAt: now,
                        canvasState,
                    },
                    conditionExpression: 'attribute_not_exists(pk)',
                }],
            )
        } else {
            const doc = new HeadlessProseMirrorEngine({
                registry: apiDocumentKinds(),
                kindId: DOCUMENT_TYPE.ASSET_CONTENT,
                version: 0,
                doc: {
                    type: 'doc',
                    content: [{ type: 'paragraph' }],
                },
            }).snapshot()
            const bytes = Buffer.from(
                JSON.stringify(doc),
            )
            const blob = await Blob.store({
                organizationId,
                bytes,
                mimeType: 'application/json',
                description: `Initial content snapshot for Asset ${id}`,
            })
            const prepared = await Asset.prepareCreate({
                assetId: id,
                organizationId,
                title,
                scope: 'workspace',
                scopeOwnerId: workspaceId,
                originWorkspaceId: workspaceId,
                ownerUserId: access.userId,
                documents: {
                    content: {
                        role: 'content',
                        blobHash: blob.blobHash,
                        version: 0,
                        schemaVersion: PROSEMIRROR_SCHEMA_VERSION,
                        byteSize: bytes.byteLength,
                        updatedAt: now,
                    },
                },
                workspaceReference: {
                    workspaceId,
                    surfaceIds: [`document#${id}`],
                },
            })
            await this.commit(access, [catalog, ...prepared.operations])
            publishAssetEvent(NATS_SUBJECTS.ASSET_SUBJECTS.EVENTS.CREATED, prepared.asset)
        }

        return summary(row)
    }

    private async remove(
        access: Access,
        row: CatalogRow,
    ): Promise<void> {
        const { workspaceId } = access.workspace
        const { requester } = access
        const { id } = row
        const graphKey = workspaceCanvasKey(workspaceId, id)

        if (!row.deletingAt) {
            const deletingAt = Date.now()
            const operations = [this.replace(
                row,
                {
                    ...row,
                    deletingAt,
                },
            )]

            if (row.kind === 'canvas')
                operations.push({
                    type: 'update',
                    tableName: table(),
                    key: graphKey,
                    updates: { deletingAt },
                    conditionExpression: 'attribute_exists(pk) AND attribute_not_exists(deletingAt)',
                })

            await this.commit(access, operations)
        }

        if (row.kind === 'canvas') {
            const graph = (await dynamoDBService.getItem({
                tableName: table(),
                key: graphKey,
                consistentRead: true,
                origin: 'workspace-artifacts.remove',
            })) as { canvasState: CanvasState }

            await runWithWorkspaceCanvas(
                workspaceId,
                id,
                async () => {
                    for (const node of graph.canvasState.nodes) {
                        if (
                            !('assetId' in node)
                            || !node.assetId
                        )
                            continue

                        const item = {
                            workspaceId,
                            requester,
                            assetId: node.assetId,
                        }
                        ensureSuccess(await Asset.detachDeletingCanvasReference({
                            ...item,
                            nodeId: node.nodeId,
                        }))

                        if (
                            node.type === 'document'
                            && !await this.read(workspaceId, node.assetId)
                        )
                            ensureSuccess(await Asset.detachWorkspaceDocumentCatalog(item))
                    }
                },
            )
        } else {
            const item = {
                workspaceId,
                requester,
                assetId: id,
            }
            ensureSuccess(await Asset.detachWorkspaceReference({
                ...item,
                surfaceId: `document#${id}`,
            }))
            ensureSuccess(await Asset.detachWorkspaceDocumentCatalog(item))
        }

        await this.commit(
            access,
            this.deletes(workspaceId, row),
        )
    }

    private deletes(
        workspaceId: string,
        row: CatalogRow,
    ): TransactOperation[] {
        const keys = [key(workspaceId, row.id)]

        if (row.kind === 'canvas')
            keys.push(
                workspaceCanvasKey(workspaceId, row.id),
                canvasRoomKey(workspaceId, row.id),
            )

        return keys.map(
            item => ({
                type: 'delete',
                tableName: table(),
                key: item,
            }),
        )
    }

    async clearWorkspace(workspaceId: string): Promise<void> {
        const rows = await this.rows(workspaceId)

        // A canvas has up to three rows. Keep its catalog entry, room and
        // graph together so an interrupted cleanup can always discover it.
        for (let index = 0; index < rows.length; index += 33)
            await dynamoDBService.transactWrite({
                operations: rows.slice(index, index + 33).flatMap(row => this.deletes(workspaceId, row)),
                origin: 'workspace-artifacts.clear',
            })
    }
}

export const workspaceArtifacts = new WorkspaceArtifacts()
