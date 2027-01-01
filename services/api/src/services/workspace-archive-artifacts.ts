import {
    getDynamoDbTableStageName,
    type CanvasState,
    type WorkspaceArtifact,
} from '@lixpi/constants'
import {
    type TransactOperation,
} from '@lixpi/dynamodb-service'
import {
    canvasRoomKey,
    workspaceArtifactKey,
    workspaceCanvasKey,
} from './workspace-navigation/table-keys.ts'

export type ArchiveArtifact = Omit<WorkspaceArtifact, 'deletionRequested'> & {
    canvasState?: CanvasState
    canvasStateUpdatedAt?: number
}

// An archive contains the workspace catalog and its durable graphs. Room leases,
// participants, pending deletion requests and transient presence stay local.
export class WorkspaceArchiveArtifacts {
    private readonly tableName = getDynamoDbTableStageName(
        'WORKSPACE_TREE',
        process.env.ORG_NAME,
        process.env.STAGE,
    )

    constructor(
        private readonly workspaceId: string,
        private readonly organizationId: string,
    ) {}

    async read(): Promise<ArchiveArtifact[]> {
        const page = await dynamoDBService.queryItems({
            tableName: this.tableName,
            keyConditions: { pk: workspaceArtifactKey(this.workspaceId, '').pk },
            consistentRead: true,
            fetchAllItems: true,
            limit: 100,
            origin: 'WorkspaceArchiveArtifacts.read',
        })
        const artifacts: ArchiveArtifact[] = []

        for (const row of (page?.items ?? []) as (WorkspaceArtifact & { deletingAt?: number })[]) {
            if (row.deletingAt !== undefined)
                throw new Error('WORKSPACE_ARTIFACT_DELETING')

            const artifact: ArchiveArtifact = {
                id: row.id,
                kind: row.kind,
                title: row.title,
                createdAt: row.createdAt,
                updatedAt: row.updatedAt,
                ...(row.conversationAssetId ? { conversationAssetId: row.conversationAssetId } : {}),
            }

            if (row.kind === 'canvas') {
                const graph = await dynamoDBService.getItem({
                    tableName: this.tableName,
                    key: workspaceCanvasKey(this.workspaceId, row.id),
                    consistentRead: true,
                    origin: 'WorkspaceArchiveArtifacts.graph',
                })

                if (
                    graph?.id !== row.id
                    || graph.workspaceId !== this.workspaceId
                    || graph.organizationId !== this.organizationId
                    || graph.deletingAt !== undefined
                    || !graph.canvasState
                    || !Number.isSafeInteger(graph.canvasStateUpdatedAt)
                )
                    throw new Error('WORKSPACE_CANVAS_UNAVAILABLE')

                artifact.canvasState = graph.canvasState
                artifact.canvasStateUpdatedAt = graph.canvasStateUpdatedAt
            }

            artifacts.push(artifact)
        }

        return artifacts
    }

    replacement(
        previous: ArchiveArtifact[],
        imported: ArchiveArtifact[],
    ): TransactOperation[] {
        const operations: TransactOperation[] = []
        const tableName = this.tableName
        const workspaceId = this.workspaceId

        for (const artifact of previous) {
            operations.push({
                type: 'delete',
                tableName,
                key: workspaceArtifactKey(workspaceId, artifact.id),
                conditionExpression: '#updatedAt = :expected AND attribute_not_exists(#deletingAt)',
                expressionAttributeNames: {
                    '#updatedAt': 'updatedAt',
                    '#deletingAt': 'deletingAt',
                },
                expressionAttributeValues: { ':expected': artifact.updatedAt },
            })

            if (artifact.kind === 'canvas')
                operations.push(
                    {
                        type: 'delete',
                        tableName,
                        key: workspaceCanvasKey(workspaceId, artifact.id),
                        conditionExpression: '#revision = :expected AND attribute_not_exists(#deletingAt)',
                        expressionAttributeNames: {
                            '#revision': 'canvasStateUpdatedAt',
                            '#deletingAt': 'deletingAt',
                        },
                        expressionAttributeValues: { ':expected': artifact.canvasStateUpdatedAt },
                    },
                    {
                        type: 'delete',
                        tableName,
                        key: canvasRoomKey(workspaceId, artifact.id),
                    },
                )
        }

        for (const artifact of imported) {
            const item = {
                ...workspaceArtifactKey(workspaceId, artifact.id),
                id: artifact.id,
                kind: artifact.kind,
                title: artifact.title,
                createdAt: artifact.createdAt,
                updatedAt: artifact.updatedAt,
                ...(artifact.conversationAssetId ? { conversationAssetId: artifact.conversationAssetId } : {}),
            }
            operations.push({
                type: 'put',
                tableName,
                item,
                conditionExpression: 'attribute_not_exists(pk)',
            })

            if (artifact.kind === 'canvas')
                operations.push({
                    type: 'put',
                    tableName,
                    item: {
                        ...item,
                        ...workspaceCanvasKey(workspaceId, artifact.id),
                        workspaceId,
                        organizationId: this.organizationId,
                        canvasState: artifact.canvasState,
                        canvasStateUpdatedAt: Date.now(),
                    },
                    conditionExpression: 'attribute_not_exists(pk)',
                })
        }

        // Reserve the workspace, metadata, access grant and account admission slots.
        if (operations.length + 4 > 100)
            throw new Error('WORKSPACE_ARCHIVE_TRANSACTION_TOO_LARGE')

        return operations
    }
}
