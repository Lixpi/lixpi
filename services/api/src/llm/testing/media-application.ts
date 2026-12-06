import { MediaApplication } from '@lixpi/agent-runtime/media/application'
import {
    type ProviderUsageClient,
} from '@lixpi/usage-reporter'
import {
    type default as NatsService,
} from '@lixpi/nats-service'
import {
    type AgentGraphCall,
} from '@lixpi/agent-runtime/wire'
import { MediaPublishingAuthority } from '../media-publishing-authority.ts'
import { MediaBranchLineagePlanner } from '../lineage/media-branch-lineage-planner.ts'
import { resolveCapabilityOutputMediaRuns } from '../lineage/capability-output-media-runs.ts'
import { resolveWorkspaceContext } from '../graph/workspace-context-resolver.ts'
import {
    resolveCapabilitiesForState,
    executeRequiredCapabilitiesForState,
} from '../../capability-system/capability-state-resolver.ts'
import {
    finalizePendingCapabilityOutputsForState,
    discardPendingCapabilityOutputsForState,
} from '../../capability-system/capability-output-finalizer.ts'
import { getCapabilityDispatcher } from '../../capability-system/capability-runtime.ts'
import { MediaGenerationRequestService } from '../../services/media-generation-request-service.ts'
import {
    ensurePendingGeneratedAssets,
    resolveInheritedGenerationSeed,
} from '../../services/generated-asset-storage.ts'
import AiModelModel from '../../models/ai-model.ts'
import { resolveImageUrls } from '../utils/attachments.ts'
import { AccountRequestContext } from '../../services/account-request-context.ts'

// Test bridge for existing provider behavior tests. Production dispatch uses
// MediaWorkflowAuthority; its grant validation has independent boundary tests.
export const createMediaTestApplication = (
    nats: NatsService,
    options: {
        workspaceId?: string
        aiChatThreadId?: string
        organizationId?: string
        providerUsage?: ProviderUsageClient
        signal?: AbortSignal
    } = {},
): MediaApplication => {
    const workspaceId = options.workspaceId ?? 'ws-1'
    const conversationAssetId = options.aiChatThreadId ?? 'thread-1'
    const signal = options.signal
        ?? AccountRequestContext.current()?.signal
        ?? new AbortController().signal
    const publications = new MediaPublishingAuthority(
        nats,
        {
            workspaceId,
            conversationAssetId,
            organizationId: options.organizationId ?? 'org-1',
            assertRun: () => {},
            assertLineage: () => {},
            assertRequest: () => {},
            assertAsset: () => {},
            assertCurrent: async () => void signal.throwIfAborted(),
        },
    )
    const requests = new MediaGenerationRequestService()
    const call: AgentGraphCall = async callback => {
        if (callback.operation === 'assert-current') {
            signal.throwIfAborted()

            return undefined as never
        }

        if (callback.operation === 'media-state') {
            const state = callback.state as never

            switch (callback.phase) {
                case 'workspace-context':
                    return (await resolveWorkspaceContext(
                        state,
                        {
                            natsService: nats,
                            publisher: publications.projection(callback.streamId!),
                            abortSignal: signal,
                        },
                    )) as never
                case 'capability-resolve':
                    return (await resolveCapabilitiesForState(state, signal)) as never
                case 'capability-required':
                    return (await executeRequiredCapabilitiesForState(
                        state,
                        getCapabilityDispatcher(),
                        signal,
                    )) as never
                case 'capability-finalize':
                    return (await finalizePendingCapabilityOutputsForState(state)) as never
                case 'capability-discard':
                    return (await discardPendingCapabilityOutputsForState(state)) as never
            }
        }

        switch (callback.operation) {
            case 'media-model': {
                const [provider, ...model] = callback.modelId.split(':')

                return (await AiModelModel.getAiModel({
                    provider,
                    model: model.join(':'),
                    omitPricing: false,
                })) as never
            }
            case 'media-resolve-images':
                return (await resolveImageUrls(callback.content, nats)) as never
            case 'media-plan-lineage':
                return new MediaBranchLineagePlanner().buildPlan(callback.plan) as never
            case 'media-bind-lineage': {
                await ensurePendingGeneratedAssets({
                    lineagePlan: callback.lineage,
                    workspaceId,
                    conversationAssetId,
                    organizationId: options.organizationId ?? 'org-1',
                    ownerUserId: 'user-1',
                    workspaceContextSnapshot: callback.state.workspaceContextSnapshot,
                    mediaBranchCandidateSnapshot: callback.state.mediaBranchCandidateSnapshot,
                })

                if (callback.state.durableGenerationRequestId)
                    await requests.bindRunsToLineagePlan({
                        generationRequestId: callback.state.durableGenerationRequestId,
                        workspaceId,
                        lineagePlan: callback.lineage,
                    })

                return undefined as never
            }
            case 'media-output-runs':
                return (await resolveCapabilityOutputMediaRuns(callback.assetIds)) as never
            case 'media-status':
                return (await requests.recordRunStatus({
                    ...callback.run,
                    workspaceId,
                })) as never
            case 'media-progress':
                return (await requests.recordRunProgress({
                    ...callback.run,
                    workspaceId,
                })) as never
            case 'media-fail-requests':
                return (await requests.failUnfinishedRuns({
                    generationRequestId: callback.generationRequestId,
                    workspaceId,
                    ...(callback.detail === undefined ? {} : { detail: callback.detail }),
                })) as never
            case 'media-seed':
                return (await resolveInheritedGenerationSeed(callback)) as never
            case 'media-authorize':
                return ((await options.providerUsage?.authorizeRequest(callback.request)) ?? { authorized: true }) as never
            case 'media-submitted':
                return undefined as never
            case 'media-record-usage':
                return (await options.providerUsage?.recordUsage(callback.record)) as never
            case 'media-complete-usage':
                return (await options.providerUsage?.completeRequest(callback.request)) as never
            case 'media-byteplus-subjects':
                return {
                    assetUris: [],
                    missingAssetIds: [],
                } as never
            case 'media-stream-open':
            case 'media-stream-action':
            case 'media-output-open':
            case 'media-image-partial':
            case 'media-image-complete':
            case 'media-image-cleanup':
            case 'media-video-notify':
            case 'media-video-transfer-open':
            case 'media-video-transfer-chunk':
            case 'media-video-complete':
                return (await publications.apply(callback)) as never
            default:
                throw new Error(`UNEXPECTED_TEST_MEDIA_CALLBACK:${callback.operation}`)
        }
    }

    return new MediaApplication(
        call,
        signal,
        { enabled: options.providerUsage?.enabled ?? false },
    )
}
