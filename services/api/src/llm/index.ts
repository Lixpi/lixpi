import { randomUUID } from 'node:crypto'
import type NatsService from '@lixpi/nats-service'
import {
    type ProviderName,
} from '@lixpi/constants'
import {
    type CapabilityModuleCatalog,
} from '@lixpi/capability-system/backend'
import {
    MEDIA_WORKFLOW_ROUTE,
    type MediaWorkflowData,
    type MediaWorkflowInput,
} from '@lixpi/agent-runtime/media/contract'
import { capabilityActionRegistry } from '../capability-system/capability-runtime.ts'
import { createDefaultCapabilityModuleCatalog } from '../installed-capabilities.ts'
import {
    type ProviderUsageClient,
} from '@lixpi/usage-reporter'
import { AccountRequestContext } from '../services/account-request-context.ts'
import { getAgentRunnerCustomerId } from '../services/account-orchestration-options.ts'
import { RunnerAccountIdentity } from '../services/runner-account-identity.ts'
import { settleMediaGenerationRequestOnCanvas } from '../services/asset-canvas-projection.ts'
import { withMediaGenerationCanvas } from '../services/media-generation-placement.ts'
import { settlePersistedAiChatGenerationRequest } from '../prosemirror/ai-chat-stream-assembler.ts'
import {
    createRunnerInferenceScope,
    dispatchRunnerInference,
} from './agent/runner-inference-dispatch.ts'
import { MediaWorkflowAuthority } from './media-workflow-authority.ts'
import { MediaBranchAmbiguityError } from '@lixpi/agent-runtime/media/graph/media-branch-resolver'

type MatrixRequestData = MediaWorkflowData & Record<string, any>
type ActiveWork = {
    controller: AbortController
    task: Promise<void>
    workspaceId: string
    conversationAssetId: string
    generationRequestId?: string
}

export type LlmModule = {
    process: (
        instanceKey: string,
        providerName: ProviderName,
        requestData: Record<string, any>,
    ) => Promise<void>
    processMediaGenerationMatrix: (requestData: MatrixRequestData) => Promise<void>
    stop: (instanceKey: string) => Promise<void>
    stopMediaGenerationMatrix: (params: {
        workspaceId: string
        aiChatThreadId: string
        generationRequestId?: string
        placementCanvasId?: string
    }) => Promise<void>
    shutdown: () => Promise<void>
    seedCapabilities: () => Promise<void>
    capabilityModuleCatalog: CapabilityModuleCatalog
}

export type LlmModuleDeps = {
    natsService: NatsService
    // Metrics integration (optional — absent/disabled = the open-source plug, i.e.
    // today's behavior). Request authorization and usage recording run through this client.
    providerUsage?: ProviderUsageClient
}

export const createLlmModule = (deps: LlmModuleDeps): LlmModule => {
    const capabilityModules = createDefaultCapabilityModuleCatalog({
        providerUsage: deps.providerUsage,
    })
    capabilityModules.registerActions(capabilityActionRegistry)
    const active = new Map<string, ActiveWork>()
    let closing = false
    const run = async (
        key: string,
        input: MediaWorkflowInput,
        raw: Record<string, any>,
    ): Promise<void> => {
        if (closing)
            throw new Error('MEDIA_WORKFLOW_SHUTTING_DOWN')

        if (active.has(key))
            return await active.get(key)!.task

        AccountRequestContext.assertActive()
        const account = AccountRequestContext.current()
        const controller = new AbortController()
        const signal = account ? AbortSignal.any([controller.signal, account.signal]) : controller.signal
        const identity = RunnerAccountIdentity.current() ?? account?.account
        const scope = createRunnerInferenceScope(signal, identity ? getAgentRunnerCustomerId(identity.identityKey) : '')
        const {
            assetLeaseId,
            assetLeaseHolderId,
            proseMirrorInitialDoc,
            proseMirrorBaseVersion,
            placementCanvasId,
            ...data
        } = raw
        const accepted = structuredClone({
            ...data,
            eventMeta: {
                ...data.eventMeta,
                generationRequestId: data.mediaGenerationRequest?.generationRequestId
                    ?? data.durableGenerationRequestId
                    ?? data.generationRun?.generationRequestId
                    ?? data.eventMeta?.generationRequestId
                    ?? `media-${randomUUID()}`,
            },
            billing: { enabled: deps.providerUsage?.enabled ?? false },
        }) as MediaWorkflowData
        const authority = new MediaWorkflowAuthority(
            deps.natsService,
            {
                accepted,
                userId: raw.eventMeta?.userId ?? '',
                assetLeaseId,
                assetLeaseHolderId,
                proseMirrorInitialDoc,
                proseMirrorBaseVersion,
                placementCanvasId,
                inference: scope,
            },
            deps.providerUsage,
        )
        const task = (async () => {
            await Promise.resolve()

            try {
                const result = await dispatchRunnerInference(
                    {
                        kind: 'inference',
                        route: MEDIA_WORKFLOW_ROUTE,
                        request: {
                            operation: 'media-workflow',
                            input: {
                                ...input,
                                data: accepted,
                            },
                        },
                    },
                    scope,
                    authority,
                )

                if (result.operation !== 'media-workflow')
                    throw new Error('MEDIA_WORKFLOW_RESULT_INVALID')

                await authority.assertCurrent()

                if (result.value.status === 'branch-ambiguous')
                    throw new MediaBranchAmbiguityError(result.value)
            } finally {
                try {
                    await authority.abandon()
                } finally {
                    active.delete(key)
                }
            }
        })()
        active.set(
            key,
            {
                controller,
                task,
                workspaceId: accepted.workspaceId,
                conversationAssetId: accepted.aiChatThreadId,
                generationRequestId: accepted.mediaGenerationRequest?.generationRequestId ?? accepted.durableGenerationRequestId ?? accepted.eventMeta?.generationRequestId,
            },
        )
        await task
    }
    const stopWork = async (works: ActiveWork[]): Promise<void> => {
        for (const work of works)
            work.controller.abort(
                new Error('MEDIA_WORKFLOW_STOPPED'),
            )

        await Promise.allSettled(
            works.map(work => work.task),
        )
    }

    return {
        capabilityModuleCatalog: capabilityModules,
        process: (
            instanceKey,
            providerName,
            requestData,
        ) => run(
            instanceKey,
            {
                kind: 'single',
                provider: providerName,
                instanceKey,
                data: requestData as MediaWorkflowData,
            },
            requestData,
        ),
        processMediaGenerationMatrix: requestData => run(
            `matrix:${requestData.workspaceId}:${requestData.aiChatThreadId}:${requestData.mediaGenerationRequest?.generationRequestId ?? ''}`,
            {
                kind: 'matrix',
                data: requestData,
            },
            requestData,
        ),
        stop: async instanceKey => await stopWork(active.has(instanceKey) ? [active.get(instanceKey)!] : []),
        stopMediaGenerationMatrix: async params => {
            await stopWork(
                [...active.values()].filter(
                    work => work.workspaceId === params.workspaceId
                        && work.conversationAssetId === params.aiChatThreadId
                        && (!params.generationRequestId || work.generationRequestId === params.generationRequestId),
                ),
            )

            if (params.generationRequestId) {
                const coordinates = {
                    workspaceId: params.workspaceId,
                    aiChatThreadId: params.aiChatThreadId,
                    generationRequestId: params.generationRequestId,
                }
                const results = await Promise.allSettled([
                    withMediaGenerationCanvas(
                        params,
                        () => settleMediaGenerationRequestOnCanvas({
                            ...coordinates,
                            removeProjectedPendingNodes: true,
                        }),
                    ),
                    settlePersistedAiChatGenerationRequest(coordinates),
                ])
                const failures = results.filter(result => result.status === 'rejected')

                if (failures.length)
                    throw new AggregateError(
                        failures.map(result => result.reason),
                        'MEDIA_CANCELLATION_SETTLEMENT_FAILED',
                    )
            }
        },
        shutdown: async () => {
            closing = true
            await stopWork([...active.values()])
        },
        seedCapabilities: async () => await capabilityModules.seedAll(capabilityActionRegistry),
    }
}
