import {
    type TransactOperation,
} from '@lixpi/dynamodb-service'
import { AsyncLocalStorage } from 'node:async_hooks'
import {
    AgentExecutionScope,
    assertLegacyMutationTargets,
    type AgentExecution,
} from '../llm/agent/agent-execution-scope.ts'

export type CanvasToolOwner = Pick<AgentExecution['owner'], 'ownerId' | 'abort' | 'fences'> & {
    participantName?: string
    job: Pick<AgentExecution['owner']['job'], 'workspaceId' | 'organizationId' | 'conversationAssetId' | 'userId'>
}

export type CanvasToolExecution = Pick<AgentExecution, 'continuationEpoch' | 'createdAssetIds' | 'assertContextCurrent'> & {
    owner:CanvasToolOwner
    turn:Pick<AgentExecution['turn'],'fragment'>
    documentEffectFence?: (
        assetId:string,
        version:number,
        requestId:string,
    ) => TransactOperation
    observeResource?: (target: string) => Promise<void>
    assertReadTargets: (ids: readonly string[]) => Promise<void>
    assertMutationTargets: (ids: readonly string[]) => void | Promise<void>
}

export class CanvasToolScope {
    private static readonly external = new AsyncLocalStorage<CanvasToolExecution>()
    static run<T>(
        execution:CanvasToolExecution,
        work:()=>Promise<T>,
    ):Promise<T> {
        return this.external.run(execution, work)
    }
    static current():CanvasToolExecution {
        const external = this.external.getStore()

        if (external)
            return external

        const execution = AgentExecutionScope.current()

        return {
            ...execution,
            assertReadTargets: ids => AgentExecutionScope.assertReadTargets(ids),
            assertMutationTargets: ids => assertLegacyMutationTargets(
                execution.permissions.legacyIntent,
                ids,
                execution.createdAssetIds,
            ),
        }
    }
}
