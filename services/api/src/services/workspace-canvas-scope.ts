import { AsyncLocalStorage } from 'node:async_hooks'
import { getDynamoDbTableStageName } from '@lixpi/constants'
import {
    type TransactOperation,
} from '@lixpi/dynamodb-service'
import { workspaceCanvasKey } from './workspace-navigation/table-keys.ts'

const workspaceCanvas = new AsyncLocalStorage<{
    workspaceId: string
    canvasId?: string
}>()

export const runWithWorkspaceCanvas = <T>(
    workspaceId: string,
    canvasId: string | undefined,
    work: () => T,
): T =>
    workspaceCanvas.run(
        {
            workspaceId,
            canvasId,
        },
        work,
    )

export const currentCanvasId = (workspaceId: string): string | undefined => {
    const scope = workspaceCanvas.getStore()

    return scope?.workspaceId === workspaceId ? scope?.canvasId : undefined
}

export const canvasScopeKey = (workspaceId: string): string => JSON.stringify([workspaceId, currentCanvasId(workspaceId)])

export const scopedCanvasItem = (workspaceId: string) => {
    const canvasId = currentCanvasId(workspaceId)

    if (!canvasId)
        throw new Error('CANVAS_REQUIRED')

    return {
        tableName: getDynamoDbTableStageName(
            'WORKSPACE_TREE',
            process.env.ORG_NAME,
            process.env.STAGE,
        ),
        key: workspaceCanvasKey(workspaceId, canvasId),
    }
}

export const workspaceCanvasParentFence = (
    workspaceId: string,
    organizationId?: string,
): TransactOperation => ({
    type: 'check',
    tableName: getDynamoDbTableStageName(
        'WORKSPACES',
        process.env.ORG_NAME,
        process.env.STAGE,
    ),
    key: { workspaceId },
    conditionExpression: `attribute_exists(#workspaceId) AND attribute_not_exists(#deletingAt)${organizationId ? ' AND #organizationId = :organizationId' : ''}`,
    expressionAttributeNames: {
        '#workspaceId': 'workspaceId',
        '#deletingAt': 'deletingAt',
        ...(organizationId ? { '#organizationId': 'organizationId' } : {}),
    },
    ...(organizationId ? { expressionAttributeValues: { ':organizationId': organizationId } } : {}),
})

export const activeCanvasFences = (workspaceId: string): TransactOperation[] =>
    currentCanvasId(workspaceId)
        ? [{
            type: 'check',
            ...scopedCanvasItem(workspaceId),
            conditionExpression: 'attribute_exists(#pk) AND attribute_not_exists(#deletingAt)',
            expressionAttributeNames: {
                '#pk': 'pk',
                '#deletingAt': 'deletingAt',
            },
        }]
        : []

export const canvasReferenceNodeId = (
    workspaceId: string,
    nodeId: string,
): string => {
    const canvasId = currentCanvasId(workspaceId)

    if (!canvasId)
        throw new Error('CANVAS_REQUIRED')

    return `${canvasId}#${nodeId}`
}
