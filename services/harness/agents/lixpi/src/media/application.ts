import {
    type AiModel,
    type AiModelId,
    type CapabilityGenerationTrace,
    type CapabilityJsonValue,
    type MediaBranchLineagePlan,
    type MediaBranchCandidateSnapshot,
    type MediaBranchVlmResolution,
    type MediaGenerationProblem,
    type MediaGenerationRunMeta,
    type MediaGenerationRunProgress,
    type WorkspaceContextSnapshot,
} from '@lixpi/constants'
import {
    type CapabilityMediaExecutionPlan,
    type CapabilityMediaExecutionResult,
    type CapabilityModelToolCall,
    type CapabilityModelToolDefinition,
} from '@lixpi/capability-system/backend'
import {
    type ProviderRequestAuthorizationRequest,
    type ProviderRequestAuthorizationResult,
    type ProviderRequestCompletionRequest,
    type ProviderUsageClient,
    type ProviderUsageRecordRequest,
} from '@lixpi/usage-reporter'
import {
    type AgentGraphCall,
} from '../wire.ts'
import {
    type ChatMessage,
    type ProviderState,
} from './graph/state.ts'
import {
    type VlmCallResult,
} from '../structured-vlm/contract.ts'
import {
    type ResolveMediaBranchDeps,
} from './graph/media-branch-resolver.ts'
import {
    MEDIA_TRANSFER_CHUNK_BYTES,
    MEDIA_TRANSFER_MAX_BYTES,
} from './publishing.ts'

export type MediaCapabilityView = {
    handle: string
    toolDefinitions: CapabilityModelToolDefinition[]
    requiredOnlyOutputIds: string[]
    mediaKind?: string
    exposeModelTools?: boolean
}

export type MediaStateInput = Omit<Partial<ProviderState>,
    | 'resolvedCapabilityPlan'
    | 'capabilityMediaExecutionPlan'
    | 'resolvedImageGenerationReferences'
    | 'imageReferenceAdaptation'
>

export type MediaStatePhase =
    | 'workspace-context'
    | 'capability-resolve'
    | 'capability-required'
    | 'capability-finalize'
    | 'capability-discard'

type StateCallback = {
    operation: 'media-state'
    phase: MediaStatePhase
    state: MediaStateInput
    streamId?: string
}

export type MediaLineagePlanInput = {
    generationRequestId: string
    reasoningModelIds: AiModelId[]
    imageModelIds?: AiModelId[]
    videoModelIds?: AiModelId[]
    preassignedMediaRuns?: Array<{
        assetId: string
        reasoningModelId: AiModelId
        reasoningRunId: string
        reasoningIndex: number
        mediaModelId: AiModelId
        mediaType: 'image' | 'video'
        mediaIndex: number
        mediaRunId: string
    }>
    mediaBranchCandidateSnapshot?: MediaBranchCandidateSnapshot
    mediaBranchResolution?: MediaBranchVlmResolution
    referenceAssetIds?: string[]
    workspaceContextSnapshot?: WorkspaceContextSnapshot
    regenerationTarget?: {
        branchId: string
        lineageParentNodeId: string
        lineageParentType: 'branchOrigin' | 'branchFork' | 'branchLine'
        sourceMediaNodeId?: string
        sourceMediaAssetId?: string
    }
    forceFreshLineage?: boolean
    createdAt?: number
}

type RunIdentity = {
    generationRequestId: string
    mediaRunId?: string
    mediaModelId: AiModelId
    reasoningIndex: number
}

type RunState = RunIdentity & {
    status: 'running' | 'completed' | 'failed'
    problem?: MediaGenerationProblem
}
type RunProgress = RunIdentity & { progress: MediaGenerationRunProgress }

export type MediaApplicationCallback =
    | StateCallback
    | {
        operation: 'media-resolve-images'
        content: ChatMessage['content']
    }
    | {
        operation: 'media-read-extension'
        reference: string
    }
    | {
        operation: 'media-read-extension-part'
        transferId: string
        offset: number
    }
    | {
        operation: 'media-branch-vlm'
        input: Omit<Parameters<ResolveMediaBranchDeps['callVlm']>[0], 'abortSignal'>
    }
    | {
        operation: 'media-capability-tool'
        state: MediaStateInput
        tool: CapabilityModelToolCall
    }
    | {
        operation: 'media-capability-strategy-plan'
        handle: string
        run?: MediaGenerationRunMeta
    }
    | {
        operation: 'media-capability-composition'
        handle: string
        run: MediaGenerationRunMeta
        composition: NonNullable<CapabilityMediaExecutionResult['mediaComposition']>
    }
    | {
        operation: 'media-plan-lineage'
        plan: MediaLineagePlanInput
    }
    | {
        operation: 'media-bind-lineage'
        lineage: MediaBranchLineagePlan
        state: MediaStateInput
    }
    | {
        operation: 'media-output-runs'
        assetIds: string[]
    }
    | {
        operation: 'media-status'
        run: RunState
    }
    | {
        operation: 'media-progress'
        run: RunProgress
    }
    | {
        operation: 'media-fail-requests'
        generationRequestId: string
        detail?: string
    }
    | {
        operation: 'media-seed'
        assetId: string
        maxValue: number
    }
    | {
        operation: 'media-byteplus-subjects'
        run?: RunIdentity
        pauseIfMissing?: boolean
    }
    | {
        operation: 'media-authorize'
        request: ProviderRequestAuthorizationRequest
    }
    | {
        operation: 'media-submitted'
        workflowId: string
        model: string
        modality: ProviderRequestAuthorizationRequest['modality']
        authorizationId?: string
    }
    | {
        operation: 'media-record-usage'
        record: ProviderUsageRecordRequest
    }
    | {
        operation: 'media-complete-usage'
        request: ProviderRequestCompletionRequest
    }

type ToolOutcome = {
    result: Record<string, CapabilityJsonValue>
    patch: MediaStateInput
    trace?: CapabilityGenerationTrace
}

export const stateForApplication = ({
    resolvedCapabilityPlan: _resolvedCapabilityPlan,
    capabilityMediaExecutionPlan: _capabilityMediaExecutionPlan,
    resolvedImageGenerationReferences: _resolvedImageGenerationReferences,
    imageReferenceAdaptation: _imageReferenceAdaptation,
    ...state
}: Partial<ProviderState>): MediaStateInput => state

// The transport carries one admitted application's narrow operations. The
// runner has no workspace database, object-store or metering connection.
export class MediaApplication {
    readonly providerUsage: Pick<ProviderUsageClient, 'authorizeRequest' | 'recordUsage' | 'completeRequest' | 'enabled'>
    private readonly extensions = new Map<string, Promise<Buffer | null>>()

    constructor(
        readonly call: AgentGraphCall,
        readonly signal: AbortSignal,
        billing: { enabled: boolean },
        readonly scratchDirectory?: string,
    ) {
        this.providerUsage = {
            ...billing,
            authorizeRequest: async request => await this.call<ProviderRequestAuthorizationResult>({
                operation: 'media-authorize',
                request,
            }),
            recordUsage: async record => await this.call({
                operation: 'media-record-usage',
                record,
            }),
            completeRequest: async request => await this.call({
                operation: 'media-complete-usage',
                request,
            }),
        }
    }

    async assertCurrent(): Promise<void> {
        this.signal.throwIfAborted()
        await this.call({ operation: 'assert-current' })
    }

    async model(modelId: AiModelId): Promise<AiModel> {
        return await this.call({
            operation: 'media-model',
            modelId,
        })
    }

    async resolveImages(content: ChatMessage['content']): Promise<ChatMessage['content']> {
        return await this.call({
            operation: 'media-resolve-images',
            content,
        })
    }

    async readExtension(reference: string): Promise<Buffer | null> {
        const existing = this.extensions.get(reference)

        if (existing)
            return await existing

        const transfer = this.receiveExtension(reference)
        this.extensions.set(reference, transfer)

        try {
            return await transfer
        } catch (error) {
            this.extensions.delete(reference)

            throw error
        }
    }

    private async receiveExtension(reference: string): Promise<Buffer | null> {
        const transfer = await this.call<{
            transferId: string
            byteLength: number
        } | null>({
            operation: 'media-read-extension',
            reference,
        })

        if (!transfer)
            return null

        if (
            typeof transfer.transferId !== 'string'
            || !Number.isSafeInteger(transfer.byteLength)
            || transfer.byteLength <= 0
            || transfer.byteLength > MEDIA_TRANSFER_MAX_BYTES
        )
            throw new Error('MEDIA_EXTENSION_TRANSFER_INVALID')

        const bytes = Buffer.allocUnsafe(transfer.byteLength)

        for (let offset = 0; offset < bytes.length; offset += MEDIA_TRANSFER_CHUNK_BYTES) {
            this.signal.throwIfAborted()
            const data = await this.call<string>({
                operation: 'media-read-extension-part',
                transferId: transfer.transferId,
                offset,
            })
            const expectedBytes = Math.min(MEDIA_TRANSFER_CHUNK_BYTES, bytes.length - offset)

            if (
                typeof data !== 'string'
                || data.length !== 4 * Math.ceil(expectedBytes / 3)
            )
                throw new Error('MEDIA_EXTENSION_TRANSFER_INVALID')

            const part = Buffer.from(data, 'base64')

            if (
                part.length !== expectedBytes
                || part.toString('base64') !== data
            )
                throw new Error('MEDIA_EXTENSION_TRANSFER_INVALID')

            part.copy(bytes, offset)
        }

        return bytes
    }

    async branchVlm<T>({
        abortSignal: _abortSignal,
        ...input
    }: Parameters<ResolveMediaBranchDeps['callVlm']>[0]): Promise<VlmCallResult<T>> {
        return await this.call({
            operation: 'media-branch-vlm',
            input,
        })
    }

    async prepare(
        phase: MediaStatePhase,
        state: Partial<ProviderState>,
        streamId?: string,
    ): Promise<MediaStateInput> {
        return await this.call({
            operation: 'media-state',
            phase,
            state: stateForApplication(state),
            streamId,
        })
    }

    async invokeCapabilityTool(
        state: ProviderState,
        tool: CapabilityModelToolCall,
    ): Promise<ToolOutcome> {
        return await this.call({
            operation: 'media-capability-tool',
            state: stateForApplication(state),
            tool,
        })
    }

    async capabilityStrategyPlan(
        handle: string,
        run?: MediaGenerationRunMeta,
    ): Promise<CapabilityMediaExecutionPlan> {
        return await this.call({
            operation: 'media-capability-strategy-plan',
            handle,
            run,
        })
    }

    async publishCapabilityComposition(
        handle: string,
        run: MediaGenerationRunMeta,
        composition: NonNullable<CapabilityMediaExecutionResult['mediaComposition']>,
    ): Promise<void> {
        await this.call({
            operation: 'media-capability-composition',
            handle,
            run,
            composition,
        })
    }

    async bindLineage(
        lineage: MediaBranchLineagePlan,
        state: Partial<ProviderState>,
    ): Promise<void> {
        await this.call({
            operation: 'media-bind-lineage',
            lineage,
            state: stateForApplication(state),
        })
    }

    async planLineage(plan: MediaLineagePlanInput): Promise<MediaBranchLineagePlan> {
        return await this.call({
            operation: 'media-plan-lineage',
            plan,
        })
    }

    async resolveOutputRuns<T>(assetIds: string[]): Promise<T> {
        return await this.call({
            operation: 'media-output-runs',
            assetIds,
        })
    }

    async reportStatus(run: RunState): Promise<void> {
        await this.call({
            operation: 'media-status',
            run,
        })
    }

    async reportProgress(run: RunProgress): Promise<void> {
        await this.call({
            operation: 'media-progress',
            run,
        })
    }

    async failRequest(
        generationRequestId: string,
        detail?: string,
    ): Promise<void> {
        await this.call({
            operation: 'media-fail-requests',
            generationRequestId,
            detail,
        })
    }

    async inheritedSeed(
        assetId: string,
        maxValue: number,
    ): Promise<number | undefined> {
        return await this.call({
            operation: 'media-seed',
            assetId,
            maxValue,
        })
    }

    async byteplusSubjects(
        run?: RunIdentity,
        pauseIfMissing?: boolean,
    ): Promise<{
        assetUris: string[]
        missingAssetIds: string[]
    }> {
        return await this.call({
            operation: 'media-byteplus-subjects',
            run,
            pauseIfMissing,
        })
    }

    async submitted(
        workflowId: string,
        model: string,
        modality: ProviderRequestAuthorizationRequest['modality'],
        authorizationId?: string,
    ): Promise<void> {
        await this.call({
            operation: 'media-submitted',
            workflowId,
            model,
            modality,
            authorizationId,
        })
    }
}
