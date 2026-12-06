import {
    PROVIDER_NAMES,
    type AiInteractionMediaGenerationRequest,
    type AiModelId,
    type ProviderName,
} from '@lixpi/constants'
import {
    type ProviderState,
} from './graph/state.ts'
import {
    type MediaPublisherCallback,
} from './publishing.ts'
import {
    type MediaApplicationCallback,
} from './application.ts'

export const MEDIA_WORKFLOW_ROUTE = 'media-workflow'

// The orchestration request contains the admitted model selection and reference
// projections. The application keeps its asset leases, live publishers and
// executable Capability subscriptions in its own request scope.
export type MediaWorkflowData = Omit<Partial<ProviderState>,
    | 'resolvedCapabilityPlan'
    | 'capabilityMediaExecutionPlan'
    | 'resolvedImageGenerationReferences'
    | 'imageReferenceAdaptation'
    | 'requestAuthorizationId'
> & {
    workspaceId: string
    aiChatThreadId: string
    organizationId: string
    hasProseMirrorStream?: boolean
    aiReasoningModels?: AiModelId[]
    aiImageModels?: AiModelId[]
    aiVideoModels?: AiModelId[]
    videoDuration?: string | number
    mediaGenerationRequest?: AiInteractionMediaGenerationRequest
    billing?: { enabled: boolean }
}

export type MediaWorkflowInput =
    | {
        kind: 'single'
        provider: ProviderName
        instanceKey: string
        data: MediaWorkflowData
    }
    | {
        kind: 'matrix'
        data: MediaWorkflowData
    }

export type MediaWorkflowOutcome =
    | { status: 'completed' }
    | {
        status: 'branch-ambiguous'
        candidateAssetIds: string[]
        rationale: string
    }

export type MediaWorkflowCallback =
    | {
        operation: 'media-model'
        modelId: AiModelId
    }
    | MediaPublisherCallback
    | MediaApplicationCallback

const isScopeId = (id: unknown): id is string => typeof id === 'string' && id.length > 0 && id.length <= 256

export const isMediaWorkflowInput = (input: unknown): input is MediaWorkflowInput => {
    if (
        !input
        || typeof input !== 'object'
    )
        return false

    const invocation = input as Partial<MediaWorkflowInput>

    if (
        !invocation.data
        || typeof invocation.data !== 'object'
        || !isScopeId(invocation.data.workspaceId)
        || !isScopeId(invocation.data.aiChatThreadId)
        || !isScopeId(invocation.data.organizationId)
    )
        return false

    return invocation.kind === 'matrix' || (invocation.kind === 'single'
        && Boolean(invocation.provider && PROVIDER_NAMES.includes(invocation.provider))
        && typeof invocation.instanceKey === 'string'
        && invocation.instanceKey.length <= 1024)
}
