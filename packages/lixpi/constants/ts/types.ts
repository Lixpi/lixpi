import {
    type ChartSpec,
} from './chart.ts'
import {
    type AccountWorkContext,
} from './account-admission.ts'
import {
    type AccountPreferences,
    type AgentOrchestrationOptions,
} from './account-preferences.ts'
import {
    type AgentLocalModelDescriptor,
} from './agent-local-model.ts'
import {
    type AssetSubjectIdentity,
    type DepictionMedium,
} from './asset-types.ts'

export const PROVIDER_NAMES = ['OpenAI', 'Anthropic', 'Google', 'Stability', 'BytePlus'] as const
export type ProviderName = typeof PROVIDER_NAMES[number]

export type User = {
    userId: string
    email: string
    name: string
    givenName: string
    familyName: string
    avatar: string
    recentTags: string[]
    organizations: string[]
    preferences?: AccountPreferences
    agentOrchestrationOptions?: AgentOrchestrationOptions
    conversationLocalModels?: AgentLocalModelDescriptor[]
    createdAt: number
    updatedAt: number
}

export const ACCESS_LEVEL = {
    OWNER: 'owner',
    EDITOR: 'editor',
    VIEWER: 'viewer',
} as const
export type AccessLevel = typeof ACCESS_LEVEL[keyof typeof ACCESS_LEVEL]

export type Organization = {
    organizationId: string
    name: string
    tags: Record<string, {
        name: string
        color: string
    }>
    accessList: Record<string, AccessLevel> // userId -> accessLevel
    createdAt: number
    updatedAt: number
}

export type OrganizationAccessList = {
    userId: string
    organizationId: string
    accessLevel: AccessLevel
    createdAt: number
    updatedAt: number
}

// Detected media kind. Drives canvas node type, serving headers, and which
// transcoder runs. A fifth value is intentionally NOT added — a new kind means
// a new transcoder + renderer, by design (unified-upload Principle 4).
export type MediaKind = 'image' | 'video' | 'audio' | 'document'

// The stored-file record. `kind`/`modelSafe` are recorded on every uploaded or
// generated file; `canonical*` is present iff the original was not model-safe
// and a transcoded derivative was produced.
// One row of the ingest policy. Absence from MEDIA_POLICY == not allowed.
export type MediaPolicyEntry = {
    kind: MediaKind
    modelSafe: boolean // true => no transcode needed
    canonicalMime: string // target mime when modelSafe is false
}

// Allow-list: sniffed-mime -> policy. The single source of truth for what may
// be uploaded and what it transcodes to. The map keys are the exact sniffed
// MIME strings (authoritative); `canonicalMime` records the transcode target so
// the decision lives in data, not branching code.
export const MEDIA_POLICY: Readonly<Record<string, MediaPolicyEntry>> = {
    'image/png': {
        kind: 'image',
        modelSafe: true,
        canonicalMime: 'image/png',
    },
    'image/jpeg': {
        kind: 'image',
        modelSafe: true,
        canonicalMime: 'image/jpeg',
    },
    'image/webp': {
        kind: 'image',
        modelSafe: true,
        canonicalMime: 'image/webp',
    },
    'image/gif': {
        kind: 'image',
        modelSafe: true,
        canonicalMime: 'image/gif',
    },
    'image/svg+xml': {
        kind: 'image',
        modelSafe: false,
        canonicalMime: 'image/png',
    },
    'image/avif': {
        kind: 'image',
        modelSafe: false,
        canonicalMime: 'image/png',
    },
    'image/heic': {
        kind: 'image',
        modelSafe: false,
        canonicalMime: 'image/jpeg',
    },
    'image/heif': {
        kind: 'image',
        modelSafe: false,
        canonicalMime: 'image/jpeg',
    },
    'image/tiff': {
        kind: 'image',
        modelSafe: false,
        canonicalMime: 'image/png',
    },
    'video/mp4': {
        kind: 'video',
        modelSafe: true,
        canonicalMime: 'video/mp4',
    },
    'video/quicktime': {
        kind: 'video',
        modelSafe: false,
        canonicalMime: 'video/mp4',
    },
    'video/webm': {
        kind: 'video',
        modelSafe: false,
        canonicalMime: 'video/mp4',
    },
    'video/x-matroska': {
        kind: 'video',
        modelSafe: false,
        canonicalMime: 'video/mp4',
    },
    'audio/mpeg': {
        kind: 'audio',
        modelSafe: true,
        canonicalMime: 'audio/mpeg',
    },
    'audio/wav': {
        kind: 'audio',
        modelSafe: true,
        canonicalMime: 'audio/wav',
    },
    'audio/mp4': {
        kind: 'audio',
        modelSafe: false,
        canonicalMime: 'audio/mpeg',
    },
    'audio/x-m4a': {
        kind: 'audio',
        modelSafe: false,
        canonicalMime: 'audio/mpeg',
    },
    'audio/aac': {
        kind: 'audio',
        modelSafe: false,
        canonicalMime: 'audio/mpeg',
    },
    'audio/ogg': {
        kind: 'audio',
        modelSafe: false,
        canonicalMime: 'audio/mpeg',
    },
    'audio/flac': {
        kind: 'audio',
        modelSafe: false,
        canonicalMime: 'audio/mpeg',
    },
    'application/pdf': {
        kind: 'document',
        modelSafe: true,
        canonicalMime: 'application/pdf',
    },
    'text/plain': {
        kind: 'document',
        modelSafe: true,
        canonicalMime: 'text/plain',
    },
    'text/markdown': {
        kind: 'document',
        modelSafe: true,
        canonicalMime: 'text/markdown',
    },
    'application/msword': {
        kind: 'document',
        modelSafe: false,
        canonicalMime: 'application/pdf',
    },
    'application/vnd.openxmlformats-officedocument.wordprocessingml.document': {
        kind: 'document',
        modelSafe: false,
        canonicalMime: 'application/pdf',
    },
    'application/vnd.openxmlformats-officedocument.presentationml.presentation': {
        kind: 'document',
        modelSafe: false,
        canonicalMime: 'application/pdf',
    },
    'application/vnd.oasis.opendocument.text': {
        kind: 'document',
        modelSafe: false,
        canonicalMime: 'application/pdf',
    },
    'application/rtf': {
        kind: 'document',
        modelSafe: false,
        canonicalMime: 'application/pdf',
    },
}

// Deny-list: matched BEFORE the allow-list so these produce a specific
// "executables/scripts/archives are not permitted" error rather than a generic
// "unsupported type". Belt-and-suspenders on top of deny-by-default.
export const UPLOAD_DENYLIST_MIME: readonly string[] = [
    'application/x-msdownload',
    'application/x-executable',
    'application/x-mach-binary',
    'application/x-elf',
    'application/vnd.microsoft.portable-executable',
    'application/x-sh',
    'application/x-shellscript',
    'text/x-shellscript',
    'application/zip',
    'application/x-tar',
    'application/gzip',
    'application/x-rar-compressed',
    'application/x-7z-compressed',
    'application/x-msi',
    'application/x-apple-diskimage',
    'application/java-archive',
    'application/vnd.ms-word.document.macroEnabled.12',
    'application/vnd.ms-excel.sheet.macroEnabled.12',
    'application/vnd.ms-powerpoint.presentation.macroEnabled.12',
]

// 1 GiB ceiling for any uploaded file. The single upload size limit across the
// API route, remote-URL import, and the web-ui uploader.
export const MAX_UPLOAD_FILE_SIZE = 1024 * 1024 * 1024

// NOTE: 'document' is an editable content-Asset node (server-authoritative ProseMirror).
// Uploaded documents use the distinct 'mediaDocument' type to avoid colliding
// with it. 'audio' is the uploaded-audio node.
export type CanvasNodeType = 'document' | 'mediaDocument' | 'image' | 'video' | 'audio' | 'operationStatus' | 'branchOrigin' | 'branchFork' | 'branchLine' | 'capabilityArtifact' | 'shape' | 'composition' | 'chart'

export type CanvasNodePosition = {
    x: number
    y: number
}

export type CanvasNodeDimensions = {
    width: number
    height: number
}

// When parentId is set, position is relative to the parent's top-left corner.
// Extent limits connection geometry using either local bounds or the parent rect.
// expandParent remains stored metadata; connection projection does not persist parent growth.
export type CanvasNodeParentingFields = {
    parentId?: string
    extent?: 'parent' | [[number, number], [number, number]]
    expandParent?: boolean
}

export type DocumentCanvasNode = CanvasNodeParentingFields & {
    nodeId: string
    type: 'document'
    assetId: string
    position: CanvasNodePosition
    dimensions: CanvasNodeDimensions
}

export type ImageGenerationSize =
    | '1024x1024'
    | '1536x1024'
    | '1024x1536'
    | '1:1'
    | '3:2'
    | '2:3'
    | '16:9'
    | '9:16'
    | '4:3'
    | '3:4'
    | '4:5'
    | '5:4'
    | '21:9'
    | '9:21'
    | 'auto'

export type ImageSizeOption = {
    value: string
    label: string
    description?: string
}

export type ImageSizeMode = 'resolution' | 'aspectRatio'

export type ImageReferenceConditioningMode = 'edit' | 'identity' | 'style' | 'structure' | 'pose'

export type ImageReferenceCapabilities = {
    maxReferenceImages: number
    maxIdentityReferenceImages: number
    conditioningModes: ImageReferenceConditioningMode[]
    inputFidelity: 'provider-managed' | 'standard' | 'high'
    supportsIterativeEdit: boolean
    supportsMask: boolean
    supportsStructureControl: boolean
    supportsPoseControl: boolean
    supportsDeterministicSeed: boolean
    maxOutputPixels: number
    supportedAspectRatios: string[]
}

export type CharacterFidelityObjectCoordinate = {
    organizationId: string
    bucketName: string
    objectKey: string
    mimeType: 'image/jpeg' | 'image/png' | 'image/webp'
    byteLength: number
}

export type CharacterFidelityAssessmentRequest = {
    accountContext?: AccountWorkContext
    jobId: string
    organizationId: string
    panelId: string
    attemptId: string
    sources: CharacterFidelityObjectCoordinate[]
    candidate: CharacterFidelityObjectCoordinate
    expectedFaceVisibility: 'required' | 'optional' | 'hidden'
    sourceMedium: 'photograph' | 'illustration' | 'render' | 'mixed' | 'unknown'
}

export type CharacterFaceDetection = {
    x: number
    y: number
    width: number
    height: number
    confidence: number
}

export type CharacterFidelityUnavailableReason =
    | 'non-photographic'
    | 'face-not-required'
    | 'source-face-not-found'
    | 'candidate-face-not-found'
    | 'ambiguous-source-face'
    | 'ambiguous-candidate-face'
    | 'assessor-unavailable'

export type CharacterFidelityAssessmentResponse = {
    jobId: string
    panelId: string
    attemptId: string
    metric: {
        available: boolean
        unavailableReason?: CharacterFidelityUnavailableReason
        cosineSimilarity?: number
    }
    sourceDetections: CharacterFaceDetection[]
    candidateDetections: CharacterFaceDetection[]
    detector: {
        artifactId: string
        sha256: string
    }
    recognizer: {
        artifactId: string
        sha256: string
    }
    error?: {
        code: string
        message: string
    }
}

export type MediaGenerationConfigControlKey =
    | 'imageSize'
    | 'aspectRatio'
    | 'resolution'
    | 'duration'
    | 'outputFormat'
    | 'outputCount'
    | 'generateAudio'
    | 'negativePrompt'
    | 'personGeneration'
    | 'watermark'
    | 'returnLastFrame'
    | 'background'
    | 'quality'
    | 'reasoningEffort'
    | 'reasoningMode'
    | 'reasoningVerbosity'
    | 'thinkingLevel'

export const MEDIA_GENERATION_CONFIG_TOGGLE_HELP_TEXT: Readonly<Partial<Record<MediaGenerationConfigControlKey, string>>> = {
    generateAudio: 'Generates synchronized dialogue, sound effects, and music for the video.',
    watermark: 'Adds an AI-generated watermark to the lower-right corner of the output video.',
    returnLastFrame: 'Returns the final video frame as a separate image that can continue a video sequence.',
}

export const GOOGLE_VIDEO_CONFIG_OPTION_HELP_TEXT: Readonly<Partial<Record<MediaGenerationConfigControlKey, Readonly<Record<string, string>>>>> = {
    resolution: {
        '1080p': '1080p requires an 8 second duration.',
        '4k': '4K requires an 8 second duration.',
    },
    duration: {
        '8': 'Required for reference-image, extension, and high-resolution requests.',
    },
}

export type MediaGenerationConfigControlKind =
    | 'aspect-ratio'
    | 'segmented'
    | 'duration'
    | 'toggle'
    | 'fixed'

export type MediaGenerationConfigControl = {
    key: MediaGenerationConfigControlKey
    label: string
    kind: MediaGenerationConfigControlKind
    options: ImageSizeOption[]
    defaultValue?: string
    description?: string
    readOnly?: boolean
}

export type MediaGenerationConfigGroup = {
    groupId: string
    mediaType: 'reasoning' | 'image' | 'video'
    provider: string
    providerTitle?: string
    title: string
    modelIds: AiModelId[]
    controls: MediaGenerationConfigControl[]
}

export type MediaGenerationConfigMatrix = {
    version: 'media-generation-config-matrix-v1'
    groups: MediaGenerationConfigGroup[]
}

export type MediaGenerationConfigSelectionGroup = {
    groupId: string
    modelIds: AiModelId[]
    values: Partial<Record<MediaGenerationConfigControlKey, string>>
}

// Capabilities a model can be marked as the catalog default for.
export const AI_MODEL_DEFAULT_CAPABILITIES = ['reasoning', 'image', 'video', 'media-descriptor'] as const

export type DefaultAiModelCapability = typeof AI_MODEL_DEFAULT_CAPABILITIES[number]

// Default model selection per capability. Configured in
// the AI Model Registry (which flags the matching catalog records), derived
// by the API, and projected to the UI so dropdowns pre-select a sensible model
// instead of falling back to whatever happens to sort first.
export type DefaultAiModelSelection = Record<Exclude<DefaultAiModelCapability, 'media-descriptor'>, AiModelId>

export type AiModelsCatalogResponse = {
    models: AiModel[]
    mediaGenerationConfigMatrix: MediaGenerationConfigMatrix
    defaultModels: DefaultAiModelSelection
}

export type ImageGenerationOperationKind = 'new_image' | 'edit_existing' | 'style_transfer' | 'compare_branches' | 'fresh_branch'

export type MediaBranchSelectionMode = 'context-only' | 'edit-active-branch' | 'all-branches' | 'fresh-branch' | 'ambiguous'

export type MediaBranchCandidateRoleHint =
    | 'base-context'
    | 'generated-variant'
    | 'branch-leaf'
    | 'branch-ancestor'
    | 'embedded-thread-image'
    | 'active-target'

export type MediaBranchCandidateImage = {
    candidateId: string
    nodeId?: string
    assetId: string
    imageUrl: string
    // Whether `imageUrl` points at a still image or at a video's representative
    // frame. Videos are grounded by a single extracted frame — never the MP4 —
    // so the resolver pays the same per-candidate cost regardless of media type.
    // Defaults to 'image' when absent so existing image candidates are unchanged.
    mediaKind?: 'image' | 'video'
    roleHints: MediaBranchCandidateRoleHint[]
    branchId?: string
    parentMediaNodeId?: string
    parentImageNodeId?: string
    ancestorNodeIds: string[]
    sourceContextNodeIds: string[]
    sourceMessageId?: string
    promptText?: string
    visualEntitySummary?: string
    visualStyleSummary?: string
    entityTags?: string[]
    styleTags?: string[]
    createdAt?: number
}

export type MediaBranchCandidateSnapshot = {
    resolverVersion: string
    conversationAssetId: string
    regionNodeId: string
    activeTargetCandidateId?: string
    resolvedTargetCandidateId?: string
    // Candidate identities the user explicitly attached in the message or
    // composer context. Asset-only references have no canvas node, so resolver
    // routing must never key on nodeId. The API filters against this allowlist
    // before authorizing or resolving candidate media.
    explicitReferenceCandidateIds?: string[]
    promptText: string
    promptFingerprint: string
    candidates: MediaBranchCandidateImage[]
    transcriptContext: string
}

// One compact entry per canvas node explicitly attached to the submitted turn.
// Unselected workspace nodes are omitted from the request.
export type WorkspaceContextNode = {
    nodeId: string
    type: CanvasNodeType
    assetId?: string
    artifactTypeId?: string
    descriptorStatus?: ContentDescriptorStatus
    title?: string
    descriptorSummary?: string
    entityTags?: string[]
    styleTags?: string[]
    branchId?: string
    sourceConversationAssetId?: string
    isCurrentConversationGenerated?: boolean
    isExplicitChip: boolean
    // Transport compatibility only. Context resolution ignores canvas edges.
    isEdgeForced: boolean
}

export type WorkspaceContextSnapshot = {
    resolverVersion: string
    workspaceId: string
    conversationAssetId: string
    promptText: string
    nodes: WorkspaceContextNode[]
}

export type WorkspaceContextSelectionRole = 'forced-chip'

export type WorkspaceContextSelection = {
    nodeId: string
    role: WorkspaceContextSelectionRole
    rationale?: string
}

export type WorkspaceContextResolution = {
    resolverVersion: string
    selections: WorkspaceContextSelection[]
    improvedDescriptors?: Record<string, ContentDescriptor>
    narrowedMediaNodeIds: string[]
}

export type MediaBranchReferenceRole =
    | 'target'
    | 'base-context'
    | 'style-reference'
    | 'comparison-target'
    | 'excluded'

export type MediaBranchVlmReferenceDecision = {
    candidateId: string
    role: MediaBranchReferenceRole
    reason: string
}

export type MediaBranchVlmResolution = {
    resolverKind: 'structured-vlm'
    resolverVersion: string
    resolverModelProvider: string
    resolverModelId: string
    mode: MediaBranchSelectionMode
    operationKind: ImageGenerationOperationKind
    targetCandidateId: string | null
    parentCandidateId?: string
    branchId: string | null
    includeGeneratedCandidateIds: string[]
    referenceCandidateIds: string[]
    sourceContextNodeIds: string[]
    styleReferenceCandidateIds: string[]
    excludedCandidateIds: string[]
    visualEntitySummary?: string
    visualStyleSummary?: string
    entityTags: string[]
    styleTags: string[]
    confidence: number
    rationale: string
    decisions: MediaBranchVlmReferenceDecision[]
}

export type BranchOriginProvenance = {
    kind: 'branch-root-fork-decision'
    promptText: string
    reasoningResponseText?: string
    // Canonical referenced Asset set. Prompt documents preserve every inline
    // mention separately; execution traces must not treat those occurrences as
    // separate inputs. Optional only for persisted pre-field marker records.
    referenceAssetIds?: string[]
    providedReferenceNodeIds?: string[]
    referenceNodeIds: string[]
    sourceContextNodeIds: string[]
    forked: boolean
    forkCount: number
}

export type BranchForkProvenance = {
    kind: 'reasoning-run'
    promptText: string
    reasoningResponseText?: string
    referenceAssetIds?: string[]
    providedReferenceNodeIds?: string[]
    referenceNodeIds: string[]
    sourceContextNodeIds: string[]
    reasoningRunId: string
    reasoningModelId: AiModelId
    reasoningIndex: number
}

// A branchLine marks a plain (non-split) branch continuation: exactly one media
// generation descends from its lineage source. Unlike branchFork it does not
// represent a split — it carries the prompt message that drove the continuation.
export type BranchLineProvenance = {
    kind: 'branch-continuation'
    promptText: string
    reasoningResponseText?: string
    referenceAssetIds?: string[]
    providedReferenceNodeIds?: string[]
    referenceNodeIds: string[]
    sourceContextNodeIds: string[]
    reasoningRunId: string
    reasoningModelId: AiModelId
    reasoningIndex: number
    mediaRunId?: string
    mediaModelId?: AiModelId
    mediaType?: 'image' | 'video'
}

export type BranchMarkerPendingState = {
    phase: 'preflight' | 'planned'
    promptText: string
    reasoningModelIds: AiModelId[]
    reasoningModelId?: AiModelId
    reasoningIndex?: number
    imageModelIds: AiModelId[]
    videoModelIds: AiModelId[]
}

export type BranchOriginLineagePlan = {
    nodeId: string
    generationRequestId: string
    branchId: string
    promptFingerprint?: string
    provenance: BranchOriginProvenance
}

export type BranchForkLineagePlan = {
    nodeId: string
    generationRequestId: string
    branchId: string
    parentBranchNodeId?: string
    reasoningRunId: string
    reasoningModelId: AiModelId
    reasoningIndex: number
    promptFingerprint?: string
    provenance: BranchForkProvenance
}

export type BranchLineLineagePlan = {
    nodeId: string
    generationRequestId: string
    branchId: string
    parentBranchNodeId: string
    reasoningRunId: string
    reasoningModelId: AiModelId
    reasoningIndex: number
    mediaRunId?: string
    mediaModelId?: AiModelId
    mediaType?: 'image' | 'video'
    promptFingerprint?: string
    provenance: BranchLineProvenance
}

export type MediaRunLineageAssignment = {
    assetId: string
    generationRequestId: string
    reasoningRunId?: string
    mediaRunId?: string
    reasoningModelId?: AiModelId
    reasoningIndex?: number
    mediaModelId?: AiModelId
    mediaType?: 'image' | 'video'
    mediaIndex?: number
    branchId: string
    parentMediaNodeId?: string
    // Image-named schema alias. Lineage code uses parentMediaNodeId so
    // image/video/future media share one contract.
    parentImageNodeId?: string
    branchOriginNodeId?: string
    branchForkNodeId?: string
    branchLineNodeId?: string
    lineageParentNodeId?: string
    referenceAssetIds: string[]
    referenceNodeIds: string[]
    sourceContextNodeIds: string[]
    operationKind?: ImageGenerationOperationKind
    promptText: string
    promptFingerprint?: string
    createdAt: number
}

export type MediaBranchLineagePlan = {
    planVersion: 'media-branch-lineage-v1'
    generationRequestId: string
    branchId: string
    promptText: string
    promptFingerprint?: string
    sourceNodeId?: string
    placementAnchorNodeId?: string
    referenceAssetIds: string[]
    referenceNodeIds: string[]
    sourceContextNodeIds: string[]
    regenerationTarget?: {
        branchId: string
        lineageParentNodeId: string
        lineageParentType: 'branchOrigin' | 'branchFork' | 'branchLine'
        sourceMediaNodeId?: string
        sourceMediaAssetId?: string
    }
    branchOrigin?: BranchOriginLineagePlan
    branchForks: BranchForkLineagePlan[]
    branchLines: BranchLineLineagePlan[]
    runAssignments: MediaRunLineageAssignment[]
    createdAt: number
}

export type MediaBranchResolvedStreamPayload = {
    status: 'MEDIA_BRANCH_RESOLVED'
    aiProvider: string
    generationRun?: MediaGenerationRunMeta
    resolution: MediaBranchVlmResolution
}

export type MediaLineagePlannedStreamPayload = {
    status: 'MEDIA_LINEAGE_PLANNED'
    aiProvider: string
    generationRun?: MediaGenerationRunMeta
    lineagePlan: MediaBranchLineagePlan
}

// Published when a lineage plan was announced but the reasoning model finished
// without emitting a generate_image/generate_video tool call, so the planned
// media runs will never start. Lets the UI settle the pending markers instead
// of spinning forever.
export type MediaGenerationSkippedStreamPayload = {
    status: 'MEDIA_GENERATION_SKIPPED'
    aiProvider: string
    generationRun?: MediaGenerationRunMeta
    generationRequestId: string
}

export type MediaBranchResolutionErrorStreamPayload = {
    status: 'MEDIA_BRANCH_RESOLUTION_ERROR'
    aiProvider: string
    generationRun?: MediaGenerationRunMeta
    error: string
}

export type MediaGenerationRequestStartedPayload = {
    status: 'MEDIA_GENERATION_REQUEST_STARTED'
    aiProvider: string
    generationRequestId: string
    reasoningModelIds: AiModelId[]
    imageModelIds: AiModelId[]
    videoModelIds: AiModelId[]
    expectedReasoningRuns: number
    expectedMediaRunsUpperBound: number
}

export type MediaGenerationRequestCompletePayload = {
    status: 'MEDIA_GENERATION_REQUEST_COMPLETE'
    aiProvider: string
    generationRequestId: string
}

export type MediaPromptSegment =
    | {
        kind: 'text'
        text: string
        from: number
        to: number
    }
    | {
        kind: 'non-media-reference'
        referenceType: 'capability-artifact' | 'capability-module' | 'tool' | 'skill'
        displayName: string
        from: number
        to: number
    }
    | {
        kind: 'reference'
        referenceType: 'media'
        assetId: string
        nodeId?: string
        mediaKind: MediaKind
        displayName: string
        from: number
        to: number
    }

export type MediaReferenceBinding = {
    assetId: string
    assetRevision: number
    nodeId?: string
    mediaKind: MediaKind
    alias: `REFERENCE_${number}`
    displayNameSnapshot: string
    forbiddenNameVariants: string[]
    semanticDescriptor: string
    depictionMedium: DepictionMedium
    subjectIdentity: AssetSubjectIdentity
}

export type UnresolvedReferenceBinding = {
    bindingId: string
    promptRange: {
        from: number
        to: number
    }
    originalText: string
    matcherVersion: string
    candidates: Array<{
        assetId: string
        score: number
        previewRenditionName: string
    }>
}

export type ProviderSafeMediaIntent = {
    intentVersion: 'media-provider-safe-intent-v1'
    originalSegments: MediaPromptSegment[]
    safePrompt: string
    bindings: MediaReferenceBinding[]
    forbiddenNameVariants: string[]
    promptFingerprint: string
}

export type MediaGenerationRequestStatus =
    | 'submitted'
    | 'awaiting-reference-resolution'
    | 'running'
    | 'action-required'
    | 'completed'
    | 'completed-with-errors'
    | 'failed'
    | 'cancelled'

export type MediaGenerationRunStatus =
    | 'pending'
    | 'awaiting-provider-verification'
    | 'running'
    | 'completed'
    | 'failed'
    | 'cancelled'

export type OperationProgressItemStatus =
    | 'pending'
    | 'running'
    | 'completed'
    | 'attention'
    | 'failed'
    | 'cancelled'
    | 'skipped'

// A handle names one thing the pipeline passed around — an Asset, a Capability
// module, a Tool, a Skill, or a generated Artifact. The UI renders handles with
// the same chip and hover card the prompt editor uses, so a trace row and a user
// message refer to the same entity in the same visual language.
export type ExecutionTraceHandleKind =
    | 'capability-module'
    | 'tool'
    | 'skill'
    | 'media'
    | 'capability-artifact'

export type ExecutionTraceHandle = {
    kind: ExecutionTraceHandleKind
    // moduleId for capability/tool/skill handles, assetId for media and artifacts.
    id: string
    displayName: string
    mediaKind?: 'image' | 'video' | 'audio' | 'document'
    nodeId?: string
    artifactTypeId?: string
    // Why this handle was part of the step: 'target', 'message-reference',
    // 'pose-reference', 'output', and so on.
    role?: string
    note?: string
}

export type ExecutionTraceParam = {
    name: string
    value: string
}

// One model invocation made while a step ran, with everything the model was
// given: the params it was called with and the handles that went into its input.
export type ExecutionTraceModelCall = {
    id: string
    role: 'reasoning' | 'media' | 'resolver' | 'assessor' | 'compositor'
    provider: string
    modelId: string
    purpose?: string
    params?: ExecutionTraceParam[]
    prompt?: string
    systemPrompt?: string
    inputHandles?: ExecutionTraceHandle[]
    outputHandles?: ExecutionTraceHandle[]
    responseExcerpt?: string
    providerOperationId?: string
    startedAt?: number
    completedAt?: number
    tokenUsage?: {
        input?: number
        output?: number
        reasoning?: number
    }
    errorMessage?: string
}

export type ExecutionTraceFact = {
    label: string
    value: string
}

// The durable, per-step record of what actually happened. Carried by progress
// items and Capability run events alike, so live progress, sealed provenance,
// and replayed history all render from one shape.
export type ExecutionTrace = {
    traceVersion: 'execution-trace-v1'
    reasoning?: string
    handles?: ExecutionTraceHandle[]
    modelCalls?: ExecutionTraceModelCall[]
    facts?: ExecutionTraceFact[]
    inputSummary?: string
    outputSummary?: string
    errorMessage?: string
}

export type OperationProgressItem = {
    id: string
    title: string
    status: OperationProgressItemStatus
    summary?: string
    meta?: string
    trace?: ExecutionTrace
    children?: OperationProgressItem[]
}

export type MediaGenerationRunProgress = {
    phase: 'preparing' | 'rendering' | 'assessing' | 'composing'
    completedSteps: number
    totalSteps: number
    message: string
    items?: OperationProgressItem[]
}

export type MediaGenerationProblem = {
    problemVersion: '1'
    type: `urn:lixpi:media-problem:${string}`
    title: string
    detail: string
    category:
        | 'reference-ambiguity'
        | 'provider-verification-required'
        | 'provider-moderation'
        | 'provider-configuration'
        | 'provider-capacity'
        | 'provider-transport'
        | 'provider-output'
        | 'internal'
    stage: 'preflight' | 'submit' | 'poll' | 'download' | 'persist'
    generationRequestId: string
    generationRun?: number
    provider?: ProviderName
    modelId?: AiModelId
    providerCode?: string
    providerReason?: string
    moderationStage?: 'input' | 'output' | 'unknown'
    moderationCategories?: string[]
    supportCode: string
    action: 'resolve-reference' | 'verify-with-provider' | 'edit-request' | 'none'
}

export type MediaGenerationRun = {
    generationRun: number
    reasoningModelId: AiModelId
    reasoningIndex: number
    reasoningRunId?: string
    provider: ProviderName
    modelId: AiModelId
    mediaRunId?: string
    mediaType?: 'image' | 'video'
    mediaIndex?: number
    outputAssetId?: string
    outputNodeId?: string
    status: MediaGenerationRunStatus
    operationNodeId: string
    providerOperationId?: string
    requiredVerificationAssetIds?: string[]
    problem?: MediaGenerationProblem
    progress?: MediaGenerationRunProgress
    startedAt?: number
    completedAt?: number
}

export type ProviderVerificationSession = {
    sessionId: string
    requestedByUserId?: string
    generationRun: number
    provider: ProviderName
    assetId: string
    providerAccountScope: string
    status: 'pending' | 'consumed' | 'expired' | 'cancelled'
    stateNonceHash: string
    providerSessionTokenHash?: string
    expiresAt: number
    createdAt: number
    consumedAt?: number
}

export type MediaGenerationRequest = {
    generationRequestId: string
    workspaceId: string
    placementCanvasId?: string
    organizationId: string
    userId: string
    conversationAssetId: string
    status: MediaGenerationRequestStatus
    checkpointBlobHash: string
    checkpointSchemaVersion: string
    bindings: MediaReferenceBinding[]
    unresolvedBindings: UnresolvedReferenceBinding[]
    resolvedReferences: Array<{
        bindingId: string
        originalText: string
        assetId: string
        resolvedByUserId: string
        resolvedAt: number
    }>
    runs: MediaGenerationRun[]
    plannedCanvasNodeIds: string[]
    verificationSessions?: ProviderVerificationSession[]
    revision: number
    createdAt: number
    updatedAt: number
    statusUpdatedAt: number
}

export type MediaGenerationRequestMeta = Pick<
    MediaGenerationRequest,
    | 'generationRequestId'
    | 'workspaceId'
    | 'organizationId'
    | 'conversationAssetId'
    | 'status'
    | 'revision'
    | 'createdAt'
    | 'updatedAt'
    | 'statusUpdatedAt'
>

export type MediaGenerationRequestAccessList = {
    generationRequestId: string
    principalId: string
    accessLevel: AccessLevel
    createdAt: number
    updatedAt: number
}

export type MediaGenerationRequestEvent = {
    eventId: string
    generationRequestId: string
    sequence: number
    status: 'MEDIA_GENERATION_REQUEST_STATUS' | 'MEDIA_GENERATION_PROGRESS' | 'MEDIA_GENERATION_ACTION_REQUIRED' | 'MEDIA_GENERATION_PROBLEM'
    requestRevision: number
    payload: Record<string, unknown>
    createdAt: number
}

// One node's API-resolved canvas geometry. Positions are world-absolute for
// top-level nodes; parentNodeId is present for parent-relative positions.
export type CanvasNodeGeometry = {
    nodeId: string
    position: {
        x: number
        y: number
    }
    dimensions: {
        width: number
        height: number
    }
    parentNodeId?: string
}

// Authoritative canvas geometry resolved by the API after a lineage mutation
// (plan upsert, media upsert, settle). Carries every node the layout moved or
// resized — collision resolution can shift unrelated siblings — plus API-owned
// node/edge snapshots and removals for clients that have not locally seen
// projected pending nodes yet. layoutRevision is the persisted
// canvasStateUpdatedAt, so clients discard stale events that arrive out of
// order. Media projection updates include generationRequestId so a client that
// locally cancelled a request can ignore late upserts while still accepting the
// authoritative removal update.
export type CanvasGeometryUpdate = {
    canvasId?: string
    generationRequestId?: string
    layoutRevision: number
    nodes: CanvasNodeGeometry[]
    nodeSnapshots?: CanvasNode[]
    removedNodeIds?: string[]
    edgeSnapshots?: WorkspaceEdge[]
    removedEdgeIds?: string[]
}

// Broadcast on the chat stream after an async canvas projection (lineage plan
// upsert / request settle) resolves, so every connected client applies the
// API-resolved geometry instead of computing its own layout.
export type CanvasGeometryResolvedStreamPayload = {
    status: 'CANVAS_GEOMETRY_RESOLVED'
    aiProvider: string
    generationRun?: MediaGenerationRunMeta
    canvasGeometry: CanvasGeometryUpdate
}

export type ContextRelevanceResolvedStreamPayload = {
    status: 'CONTEXT_RELEVANCE_RESOLVED'
    aiProvider: string
    generationRun?: MediaGenerationRunMeta
    workspaceContextResolution: WorkspaceContextResolution
}

export type ContextRelevanceErrorStreamPayload = {
    status: 'CONTEXT_RELEVANCE_ERROR'
    aiProvider: string
    generationRun?: MediaGenerationRunMeta
    error: string
}

export type ImageGenerationTraceReferenceRole = MediaBranchReferenceRole | 'capability-reference' | 'message-reference'

export type ImageGenerationTraceReference = {
    id: string
    imageUrl: string
    source: 'branch-candidate' | 'capability-reference' | 'message-reference'
    label: string
    role: ImageGenerationTraceReferenceRole
    candidateId?: string
    nodeId?: string
    assetId?: string
    branchId?: string
    reason?: string
}

export type ImageGenerationTraceExcludedReference = {
    candidateId: string
    nodeId?: string
    label: string
    role: 'excluded'
    reason: string
    assetId?: string
    branchId?: string
}

export type CapabilityMediaReviewStep = {
    stepId: string
    title: string
    status: 'completed' | 'needs-review' | 'unavailable'
    score?: number
    issues: string[]
}

export type CapabilityMediaReviewTrace = {
    traceVersion: 'capability-media-review-v1'
    capabilityId: string
    summary: string
    automaticRetries: 0
    recommendation?: string
    steps: CapabilityMediaReviewStep[]
}

export type ImageGenerationTrace = {
    traceVersion: 'image-generation-trace-v1'
    generationRun?: MediaGenerationRunMeta
    chatModelProvider: string
    chatModelId: string
    imageModelProvider: string
    imageModelId: string
    imageSize: string
    toolPrompt: string
    finalPrompt: string
    promptWasChanged: boolean
    referenceImages: ImageGenerationTraceReference[]
    excludedReferences: ImageGenerationTraceExcludedReference[]
    capabilityReview?: CapabilityMediaReviewTrace
    resolver?: {
        resolverKind: 'structured-vlm'
        resolverVersion: string
        resolverModelProvider: string
        resolverModelId: string
        mode: MediaBranchSelectionMode
        operationKind: ImageGenerationOperationKind
        confidence: number
        rationale: string
        targetCandidateId: string | null
        parentCandidateId?: string
        branchId: string | null
    }
}

export type ImageGenerationTraceStreamPayload = {
    status: 'IMAGE_GENERATION_TRACE'
    aiProvider: string
    generationRun?: MediaGenerationRunMeta
    imageGenerationTrace: ImageGenerationTrace
}

export type ImageGenerationErrorStreamPayload = {
    status: 'IMAGE_ERROR'
    aiProvider: string
    generationRun?: MediaGenerationRunMeta
    error: string
}

// Mirrors ImageGenerationTrace but for VEO video generation. Reuses the same
// reference-trace shape so the frontend can render selected/excluded media
// candidates the same way it does for images.
export type VideoGenerationTrace = {
    traceVersion: 'video-generation-trace-v1'
    generationRun?: MediaGenerationRunMeta
    chatModelProvider: string
    chatModelId: string
    videoModelProvider: string
    videoModelId: string
    aspectRatio: string
    resolution: string
    durationSeconds: number
    toolPrompt: string
    finalPrompt: string
    promptWasChanged: boolean
    referenceImages: ImageGenerationTraceReference[]
    excludedReferences: ImageGenerationTraceExcludedReference[]
    resolver?: {
        resolverKind: 'structured-vlm'
        resolverVersion: string
        resolverModelProvider: string
        resolverModelId: string
        mode: MediaBranchSelectionMode
        operationKind: ImageGenerationOperationKind
        confidence: number
        rationale: string
        targetCandidateId: string | null
        parentCandidateId?: string
        branchId: string | null
    }
}

export type VideoGenerationTraceStreamPayload = {
    status: 'VIDEO_GENERATION_TRACE'
    aiProvider: string
    generationRun?: MediaGenerationRunMeta
    videoGenerationTrace: VideoGenerationTrace
}

export type CapabilityGenerationTraceStep = {
    stepId: string
    title: string
    status: 'completed' | 'skipped' | 'failed' | 'cancelled'
    inputSummary?: string
    outputSummary?: string
    errorMessage?: string
    trace?: ExecutionTrace
}

export type CapabilityGenerationTrace = {
    traceVersion: 'capability-generation-trace-v1'
    generationRun?: MediaGenerationRunMeta
    capabilityId: string
    capabilityName: string
    capabilityRunId: string
    chatModelProvider: string
    chatModelId: string
    input: Record<string, CapabilityJsonValue>
    outputAssetIds: string[]
    steps: CapabilityGenerationTraceStep[]
}

export type CapabilityGenerationTraceStreamPayload = {
    status: 'CAPABILITY_GENERATION_TRACE'
    aiProvider: string
    generationRun?: MediaGenerationRunMeta
    capabilityGenerationTrace: CapabilityGenerationTrace
}

export type MediaGenerationRunMeta = {
    requestKind?: 'single-media' | 'media-generation-matrix' | 'capability-output'
    generationRequestId: string
    reasoningRunId: string
    mediaRunId?: string
    reasoningModelId: AiModelId
    mediaModelId?: AiModelId
    mediaType?: 'image' | 'video'
    reasoningIndex: number
    mediaIndex?: number
    variantIndex?: number
    lineageAssignment?: MediaRunLineageAssignment
}

export type GeneratedOutputVariantMetadata = {
    outputKind?: 'image' | 'video' | 'capabilityArtifact'
    // Branch lineage is assigned by the API for every generated output kind,
    // artifacts included, so it belongs to the shared variant metadata.
    branchId?: string
    generationRequestId?: string
    reasoningRunId?: string
    mediaRunId?: string
    reasoningModelId?: AiModelId
    reasoningIndex?: number
    mediaModelId?: AiModelId
    mediaType?: 'image' | 'video'
    mediaIndex?: number
    variantIndex?: number
    // API-assigned lineage marker IDs. The browser applies these to canvas
    // state and may compute layout, but it must not derive branch topology.
    parentMediaNodeId?: string
    branchOriginNodeId?: string
    branchForkNodeId?: string
    branchLineNodeId?: string
    lineageParentNodeId?: string
    referenceAssetIds?: string[]
    // Durable fallback for generated-output controls when the conversation
    // document has not resumed yet or its lineage marker is unavailable.
    promptText?: string
}

export type GeneratedMediaVariantMetadata = GeneratedOutputVariantMetadata

export type MediaGenerationCanvasPhase = 'pending-before-first-frame' | 'ready'

export type GeneratedOutputReviewScope = 'output-node' | 'branch-lineage'

export type GeneratedOutputReviewAction = 'accept' | 'supersede' | 'reject'

export type GeneratedOutputReviewRequest = {
    workspaceId: string
    scope: GeneratedOutputReviewScope
    action: 'accept'
    nodeId: string
} | {
    workspaceId: string
    scope: GeneratedOutputReviewScope
    action: 'reject'
    nodeId: string
} | {
    workspaceId: string
    scope: 'output-node'
    action: 'supersede'
    nodeId: string
    preserveLineage: true
} | {
    workspaceId: string
    scope: 'branch-lineage'
    action: 'supersede'
    nodeId: string
    preserveLineage: boolean
}

export type GeneratedOutputReviewResponse = {
    success: true
    workspaceId: string
    affectedAssetIds: string[]
    acceptedAssetIds: string[]
    supersededAssetIds: string[]
    rejectedAssetIds: string[]
    canvasGeometry: CanvasGeometryUpdate
}

export type ImageGeneratedByMetadata = GeneratedMediaVariantMetadata & {
    conversationAssetId: string
    responseId: string
    aiModel: AiModelId
    imageModelProvider?: string
    revisedPrompt: string
    responseMessageId?: string
    // Image-named schema alias for parentMediaNodeId.
    parentImageNodeId?: string
    sourceContextNodeIds?: string[]
    referenceImageNodeIds?: string[]
    operationKind?: ImageGenerationOperationKind
    promptFingerprint?: string
    entitySummary?: string
    visualEntitySummary?: string
    visualStyleSummary?: string
    entityTags?: string[]
    styleTags?: string[]
    targetImageNodeId?: string
    styleReferenceNodeIds?: string[]
    excludedNodeIds?: string[]
    resolverKind?: 'structured-vlm'
    resolverModelProvider?: string
    resolverModelId?: string
    resolverRationale?: string
    resolverConfidence?: number
    resolverVersion?: string
    createdAt?: number
}

// A compact, model-friendly description of a single context-bearing canvas node
// (image, video, or document) stored on the node so any feature can
// read it without re-deriving it. Media descriptors come from a VLM pass over the
// actual still/final frame; document descriptors are a text summary of the
// node's content (no pixels).
// Deliberately short so it can be fed into model context (e.g. the branch-resolver
// transcript, the workspace relevance snapshot) without bloat.
export type ContentDescriptorStatus = 'analyzing' | 'ready' | 'failed'

export type ContentDescriptor = {
    status: ContentDescriptorStatus
    summary: string
    entityTags: string[]
    styleTags: string[]
    // VLM caption (media) or text summary (document/conversation).
    source: 'analysis'
    version: string
    updatedAt: number
}

// Domain aliases keep media-focused call sites readable while sharing one shape.
export type MediaDescriptorStatus = ContentDescriptorStatus
export type MediaDescriptor = ContentDescriptor

export type ImageCanvasNode = CanvasNodeParentingFields & {
    nodeId: string
    type: 'image'
    assetId: string
    // API-persisted layout footprint. Asset remains authoritative for media lifecycle and renditions.
    mediaGenerationPhase?: MediaGenerationCanvasPhase
    generationProgress?: MediaGenerationProgressState
    position: CanvasNodePosition
    dimensions: CanvasNodeDimensions
    generatedBy?: ImageGeneratedByMetadata
}

// Provenance + lineage for an AI-generated video node. Mirrors
// ImageGeneratedByMetadata and reuses the same branch-lineage audit field
// names so the structured VLM resolver output maps over without translation.
export type VideoGeneratedByMetadata = GeneratedMediaVariantMetadata & {
    conversationAssetId: string
    responseId: string
    videoModel: AiModelId
    videoModelProvider?: string
    revisedPrompt: string
    responseMessageId?: string
    // video-specific generation parameters
    aspectRatio?: string
    resolution?: string
    durationSeconds?: number
    hasAudio?: boolean
    veoOperationName?: string
    sourceVideoNodeId?: string // set for extend/edit continuations (Phase 6)
    // Image-named schema alias for parentMediaNodeId.
    parentImageNodeId?: string
    sourceContextNodeIds?: string[]
    referenceImageNodeIds?: string[]
    operationKind?: ImageGenerationOperationKind
    promptFingerprint?: string
    entitySummary?: string
    visualEntitySummary?: string
    visualStyleSummary?: string
    entityTags?: string[]
    styleTags?: string[]
    targetImageNodeId?: string
    styleReferenceNodeIds?: string[]
    excludedNodeIds?: string[]
    resolverKind?: 'structured-vlm'
    resolverModelProvider?: string
    resolverModelId?: string
    resolverRationale?: string
    resolverConfidence?: number
    resolverVersion?: string
    createdAt?: number
}

export type VideoCanvasNode = CanvasNodeParentingFields & {
    nodeId: string
    type: 'video'
    assetId: string
    // API-persisted layout footprint. Asset remains authoritative for media lifecycle and renditions.
    mediaGenerationPhase?: MediaGenerationCanvasPhase
    generationProgress?: MediaGenerationProgressState
    position: CanvasNodePosition
    dimensions: CanvasNodeDimensions
    generatedBy?: VideoGeneratedByMetadata
}

export type AudioCanvasNode = CanvasNodeParentingFields & {
    nodeId: string
    type: 'audio'
    assetId: string
    position: CanvasNodePosition
    dimensions: CanvasNodeDimensions
}

export type CapabilityArtifactGeneratedByMetadata = GeneratedOutputVariantMetadata & {
    outputKind: 'capabilityArtifact'
    conversationAssetId: string
    responseMessageId?: string
    capabilityRunId: string
    capabilityId: string
    toolId: string
    input: Record<string, CapabilityJsonValue>
}

export type CapabilityArtifactCanvasNode = CanvasNodeParentingFields & {
    nodeId: string
    type: 'capabilityArtifact'
    artifactTypeId: string
    assetId: string
    position: CanvasNodePosition
    dimensions: CanvasNodeDimensions
    generatedBy?: CapabilityArtifactGeneratedByMetadata
}

export type DocumentMediaCanvasNode = CanvasNodeParentingFields & {
    nodeId: string
    type: 'mediaDocument'
    assetId: string
    position: CanvasNodePosition
    dimensions: CanvasNodeDimensions
}

export type OperationStatusCanvasNode = CanvasNodeParentingFields & {
    nodeId: string
    type: 'operationStatus'
    operation: 'upload' | 'media-generation'
    status: 'in-progress' | 'action-required' | 'failed'
    title: string
    message: string
    assetId?: string
    kind?: MediaKind
    generationRequestId?: string
    generationRun?: number
    mediaRunId?: string
    outputNodeId?: string
    plannedMediaType?: 'image' | 'video'
    // Preserves the failed output's branch identity after its provisional media
    // reservation is replaced by this visible error leaf.
    lineageAssignment?: MediaRunLineageAssignment
    problem?: MediaGenerationProblem
    candidateAssetIds?: string[]
    unresolvedBindingId?: string
    requestRevision?: number
    verificationAssetId?: string
    progress?: MediaGenerationRunProgress
    position: CanvasNodePosition
    dimensions: CanvasNodeDimensions
    createdAt: number
    updatedAt: number
}

export type MediaGenerationProgressState = {
    generationRequestId: string
    status: MediaGenerationRunStatus
    message: string
    progress: MediaGenerationRunProgress
    mediaModelId?: AiModelId
    mediaModelProvider?: ProviderName
    lineageAssignment?: MediaRunLineageAssignment
    generationRun?: number
    mediaRunId?: string
    updatedAt: number
}

export type BranchOriginCanvasNode = CanvasNodeParentingFields & {
    nodeId: string
    type: 'branchOrigin'
    branchId: string
    generationRequestId: string
    conversationAssetId?: string
    promptFingerprint?: string
    provenance?: BranchOriginProvenance
    pendingState?: BranchMarkerPendingState
    position: CanvasNodePosition
    dimensions: CanvasNodeDimensions
    temporary: true
}

export type BranchForkCanvasNode = CanvasNodeParentingFields & {
    nodeId: string
    type: 'branchFork'
    branchId: string
    generationRequestId: string
    conversationAssetId?: string
    reasoningRunId?: string
    reasoningModelId?: AiModelId
    reasoningIndex?: number
    parentBranchNodeId?: string
    promptFingerprint?: string
    provenance?: BranchForkProvenance
    pendingState?: BranchMarkerPendingState
    position: CanvasNodePosition
    dimensions: CanvasNodeDimensions
    temporary: true
}

export type BranchLineCanvasNode = CanvasNodeParentingFields & {
    nodeId: string
    type: 'branchLine'
    branchId: string
    generationRequestId: string
    conversationAssetId?: string
    reasoningRunId?: string
    reasoningModelId?: AiModelId
    reasoningIndex?: number
    mediaRunId?: string
    mediaModelId?: AiModelId
    mediaType?: 'image' | 'video'
    parentBranchNodeId?: string
    promptFingerprint?: string
    provenance?: BranchLineProvenance
    pendingState?: BranchMarkerPendingState
    position: CanvasNodePosition
    dimensions: CanvasNodeDimensions
    temporary: true
}

// The configuration of a native canvas shape. An absent field uses the
// canvas theme, and null removes that part of the frame.
export type CanvasShapeKind = 'rectangle' | 'ellipse'
export type CanvasShapeBorderStyle = 'solid' | 'dashed' | 'dotted'

export type CanvasShapeBorder = {
    width: number
    style: CanvasShapeBorderStyle
    color: string
}

export type CanvasShapeShadow = {
    offsetX: number
    offsetY: number
    blur: number
    spread: number
    color: string
}

export type CanvasShapeStyle = {
    fill?: string | null
    radius?: number
    border?: CanvasShapeBorder | null
    shadow?: CanvasShapeShadow | null
}

export type ShapeCanvasNode = CanvasNodeParentingFields & {
    nodeId: string
    type: 'shape'
    shape: CanvasShapeKind
    style: CanvasShapeStyle
    text?: string
    textColor?: string
    position: CanvasNodePosition
    dimensions: CanvasNodeDimensions
}

export type CompositionCanvasNode = CanvasNodeParentingFields & {
    nodeId: string
    type: 'composition'
    composition: {
        pin: {
            entryId: string
            revision: number
        }
        configuration: Record<string, unknown>
        deploymentId?: string
    }
    position: CanvasNodePosition
    dimensions: CanvasNodeDimensions
}

export type ChartCanvasNode = CanvasNodeParentingFields & {
    nodeId: string
    type: 'chart'
    chart: ChartSpec
    position: CanvasNodePosition
    dimensions: CanvasNodeDimensions
}

export type CanvasNode = DocumentCanvasNode | DocumentMediaCanvasNode | ImageCanvasNode | VideoCanvasNode | AudioCanvasNode | OperationStatusCanvasNode | BranchOriginCanvasNode | BranchForkCanvasNode | BranchLineCanvasNode | CapabilityArtifactCanvasNode | ShapeCanvasNode | CompositionCanvasNode | ChartCanvasNode

export type CanvasViewport = {
    x: number
    y: number
    zoom: number
}

export type WorkspaceEdgePathType = 'bezier' | 'straight' | 'smoothstep' | 'horizontal-bezier' | 'orthogonal'

export type WorkspaceEdge = {
    edgeId: string
    sourceNodeId: string
    targetNodeId: string
    sourceHandle?: string
    targetHandle?: string
    sourcePortId?: string
    targetPortId?: string
    sourceT?: number // Position along source side (0=start, 1=end, 0.5=center). Default: 0.5
    targetT?: number // Position along target side (0=start, 1=end, 0.5=center). Default: 0.5
    sourceMessageId?: string // Links generated-media lineage to the originating aiResponseMessage in its conversation Asset
    pathType?: WorkspaceEdgePathType
}

export type CapabilityKind = 'tool' | 'skill'
export type CapabilityScope = 'user' | 'organization' | 'global'
export type CapabilityStatus = 'active' | 'disabled' | 'removed'
export type CapabilityPackageExposure = 'standalone' | 'module-internal'

export type CapabilityJsonPrimitive = string | number | boolean | null
export type CapabilityJsonValue =
    | CapabilityJsonPrimitive
    | CapabilityJsonValue[]
    | { [key: string]: CapabilityJsonValue }

export type CapabilityReference = {
    capabilityId: string
    kind: CapabilityKind
    import?: string[]
}

export type CapabilityPromptReference = {
    capabilityId: string
    kind: CapabilityKind
}

export type PromptReferenceType = 'media' | 'capability-artifact' | 'capability-module' | 'tool' | 'skill'

export type MediaPromptReference = {
    referenceType: 'media'
    assetId: string
    nodeId?: string
    mediaKind: 'image' | 'video' | 'audio' | 'document'
}

export type CapabilityModulePromptReference = {
    referenceType: 'capability-module'
    moduleId: string
}

export type CapabilityArtifactPromptReference = {
    referenceType: 'capability-artifact'
    artifactTypeId: string
    assetId: string
    nodeId?: string
}

export type StandaloneCapabilityPromptReference = {
    referenceType: CapabilityKind
    capabilityId: string
}

export type PromptReference =
    | MediaPromptReference
    | CapabilityArtifactPromptReference
    | CapabilityModulePromptReference
    | StandaloneCapabilityPromptReference

export type PromptReferenceAtomAttrs = PromptReference & {
    displayName: string
}

export type PromptReferenceCategory = 'media' | 'artifacts' | 'capabilities' | 'tools' | 'skills'

export type MediaPromptReferenceCatalogItem = MediaPromptReference & {
    referenceId: string
    source: 'canvas' | 'library'
    title: string
    scope: 'workspace' | 'user' | 'organization'
    updatedAt: number
    thumbnailAvailable?: boolean
}

export type CapabilityModulePromptReferenceCatalogItem = CapabilityModuleMeta & {
    referenceType: 'capability-module'
    referenceId: string
}

export type CapabilityArtifactPromptReferenceCatalogItem = CapabilityArtifactPromptReference & {
    referenceId: string
    source: 'canvas' | 'library'
    title: string
    scope: 'workspace' | 'user' | 'organization'
    updatedAt: number
    displayMetadata: Record<string, CapabilityJsonValue>
    referenceThumbnailAssetIds: string[]
}

export type StandaloneCapabilityPromptReferenceCatalogItem = CapabilityMeta & {
    referenceType: CapabilityKind
    referenceId: string
}

export type PromptReferenceCatalogItem =
    | MediaPromptReferenceCatalogItem
    | CapabilityArtifactPromptReferenceCatalogItem
    | CapabilityModulePromptReferenceCatalogItem
    | StandaloneCapabilityPromptReferenceCatalogItem

export type PromptReferenceCatalogPage = {
    items: PromptReferenceCatalogItem[]
    cursor?: string
}

export type PromptReferenceRecent = {
    userId: string
    referenceKey: string
    referenceType: PromptReferenceType
    referenceId: string
    updatedAt: number
}

export type CapabilityModuleMeta = {
    moduleId: string
    name: string
    normalizedName: string
    summary: string
    tags: string[]
    status: Extract<CapabilityStatus, 'active' | 'disabled'>
    descriptionSheet: CapabilityModuleDescriptionSheet
}

export type CapabilityExpectedInputKind =
    | 'prompt'
    | 'image'
    | 'video'
    | 'audio'
    | 'document'
    | 'artifact'
    | 'parameters'

export type CapabilityExpectedInput = {
    name: string
    requirement: 'required' | 'optional' | 'conditional'
    accepts: CapabilityExpectedInputKind[]
    description: string
}

export type CapabilityModuleDescriptionSheet = {
    purpose: string
    expectedInputs: CapabilityExpectedInput[]
    bestResults: string[]
    limitations: string[]
    executionCharacteristics: {
        cost: 'low' | 'medium' | 'high'
        latency: 'low' | 'medium' | 'high'
        summary: string
    }
}

export type CapabilityCatalogRecord = {
    capabilityId: string
    kind: CapabilityKind
    scope: CapabilityScope
    scopeOwnerId: string
    storageOwnerId: string
    manifestBlobHash: string
    parentModuleId?: string
    catalogExposure: CapabilityPackageExposure
    status: CapabilityStatus
    ownerUserId: string
    createdAt: number
    updatedAt: number
}

export type CapabilityMeta = {
    scopeAndOwner: string
    scope: CapabilityScope
    scopeOwnerId: string
    searchKey: string
    capabilityId: string
    kind: CapabilityKind
    name: string
    normalizedName: string
    summary: string
    tags: string[]
    manifestBlobHash: string
    parentModuleId?: string
    catalogExposure: CapabilityPackageExposure
    status: CapabilityStatus
    updatedAt: number
}

export type CapabilityResourceMediaType =
    | 'application/json'
    | 'application/schema+json'
    | 'text/markdown'
    | `image/${string}`

export type CapabilityResourceRole =
    | 'instructions'
    | 'reference'
    | 'schema'
    | 'example'
    | 'asset'

export type CapabilityResourceRef = {
    resourceId: string
    blobHash: string
    mediaType: CapabilityResourceMediaType
    role: CapabilityResourceRole
    name?: string
}

export type CapabilityInstructionExport = {
    resourceIds: string[]
}

export type CapabilityStepTemplateExport = {
    steps: CapabilityWorkflowStep[]
    outputs: Record<string, CapabilityValueBinding>
}

export type CapabilityExports = {
    instructions?: Record<string, CapabilityInstructionExport>
    stepTemplates?: Record<string, CapabilityStepTemplateExport>
}

export type CapabilityValueBinding =
    | {
        source: 'input'
        path: string[]
    }
    | {
        source: 'step'
        stepId: string
        path: string[]
    }
    | {
        source: 'resource'
        capabilityId?: string
        resourceId: string
    }
    | {
        source: 'literal'
        value: CapabilityJsonValue
    }

export type CapabilityComparisonOperator =
    | 'equals'
    | 'not-equals'
    | 'greater-than'
    | 'greater-than-or-equal'
    | 'less-than'
    | 'less-than-or-equal'
    | 'contains'

export type CapabilityCondition =
    | {
        type: 'compare'
        left: CapabilityValueBinding
        operator: CapabilityComparisonOperator
        right: CapabilityValueBinding
    }
    | {
        type: 'exists'
        value: CapabilityValueBinding
    }
    | {
        type: 'all' | 'any'
        conditions: CapabilityCondition[]
    }
    | {
        type: 'not'
        condition: CapabilityCondition
    }

export type CapabilityWorkflowStep = {
    stepId: string
    title: string
    action: string
    dependsOn: string[]
    input: Record<string, CapabilityValueBinding>
    condition?: CapabilityCondition
    retry?: {
        maxAttempts: number
        backoffMs: number
    }
    progress: {
        group?: string
        exposeReasoning?: boolean
    }
}

export type CapabilityWorkflow = {
    steps: CapabilityWorkflowStep[]
    outputs: Record<string, CapabilityValueBinding>
}

export type CapabilityToolDefinition = {
    toolType: string
    inputSchema: CapabilityResourceRef
    outputSchema: CapabilityResourceRef
    executionPolicy: 'required' | 'model-required' | 'model-choice'
    executionMultiplicity: CapabilityExecutionMultiplicity
    modelAxisPolicy: CapabilityModelAxisPolicy
    workflow: CapabilityWorkflow
}

export type CapabilityExecutionMultiplicity = 'once' | 'per-reasoning-model'

export type CapabilityModelAxisPolicy = {
    reasoning: 'all-selected' | 'first-selected' | 'ignore'
    image: 'all-selected' | 'ignore'
    video: 'all-selected' | 'ignore'
    outputMode: 'capability-only' | 'continue-media-generation'
}

export type CapabilityReasoningModelVariant = {
    axis: 'reasoning-model'
    variantKey: string
    reasoningIndex: number
    reasoningModelId: AiModelId
    provider: ProviderName
    modelVersion: string
    contextWindow: number
    maxCompletionSize: number
    inferenceCapabilities: AiModelInferenceCapabilities
}

export type CapabilityManifest = {
    schemaVersion: 1
    capabilityId: string
    kind: CapabilityKind
    name: string
    description: string
    references: CapabilityReference[]
    resources: CapabilityResourceRef[]
    exports?: CapabilityExports
    tool?: CapabilityToolDefinition
}

export type ResolvedCapability = {
    capabilityId: string
    kind: CapabilityKind
    manifestBlobHash: string
    manifest: CapabilityManifest
}

export type ResolvedCapabilityPlan = {
    rootCapabilityIds: string[]
    capabilities: ResolvedCapability[]
    resolvedManifests: Array<{
        capabilityId: string
        manifestBlobHash: string
    }>
}

export type CapabilityRunOrigin = 'prompt' | 'model' | 'panel'
export type CapabilityRunStatus = 'pending' | 'running' | 'completed' | 'failed' | 'cancelled'
export type CapabilityRunStepStatus = 'pending' | 'running' | 'completed' | 'skipped' | 'failed' | 'cancelled'

export type CapabilityRun = {
    runId: string
    rootCapabilityId: string
    resolvedManifests: Array<{
        capabilityId: string
        manifestBlobHash: string
    }>
    workspaceId: string
    conversationAssetId?: string
    origin: CapabilityRunOrigin
    variant?: {
        axis: 'request'
        variantKey: 'request'
    } | CapabilityReasoningModelVariant
    status: CapabilityRunStatus
    currentStepIds: string[]
    outputAssetIds: string[]
    eventStreamName: string
    createdAt: number
    updatedAt: number
}

export type CapabilityRunEventType =
    | 'RUN_STARTED'
    | 'STEP_STARTED'
    | 'STEP_COMPLETED'
    | 'STEP_SKIPPED'
    | 'STEP_FAILED'
    | 'STEP_CANCELLED'
    | 'RUN_COMPLETED'
    | 'RUN_FAILED'
    | 'RUN_CANCELLED'

export type CapabilityRunEvent = {
    runId: string
    sequence: number
    eventType: CapabilityRunEventType
    timestamp: number
    runStatus: CapabilityRunStatus
    stepId?: string
    stepTitle?: string
    stepStatus?: CapabilityRunStepStatus
    safeInputSummary?: string
    safeOutputSummary?: string
    trace?: ExecutionTrace
    outputAssetIds?: string[]
    canvasGeometry?: CanvasGeometryUpdate
    errorCode?: string
    errorMessage?: string
}

export type CapabilityRunEventStreamPayload = {
    status: 'CAPABILITY_RUN_EVENT'
    aiProvider: 'Capability'
    capabilityRunEvent: CapabilityRunEvent
    conversationAssetId: string
}

// Markdown stream parser segment shapes. These mirror what @lixpi/markdown-stream-parser
// emits from subscribeToTokenParse — the package defines the segment internally but does
// not export it (the callback is typed `any`), so the shape is centralized here and shared
// by every consumer (the ProseMirror aiChatThreadPlugin and the unified MarkdownStreamRenderer).
//
// TODO: a newer version of @lixpi/markdown-stream-parser is in development that EXPORTS proper
// segment types. Once that version is released, delete these definitions and import the types
// directly from @lixpi/markdown-stream-parser instead.
//
// See documentation/ai-chat/MARKDOWN-RENDERING.md.
export type MarkdownParsedSegment = {
    segment: string
    styles: string[]
    type: string
    level?: number
    isBlockDefining: boolean
    isProcessingNewLine?: boolean
    content?: string
    language?: string
    origin?: string
}

export type MarkdownStreamToken = {
    status: 'STREAMING' | 'END_STREAM'
    segment?: MarkdownParsedSegment
}

// Right side panel top-level surface: the Capability library, the unified Asset
// library, or conversation Assets.
export type CanvasRightSidePanelMode = 'capabilities' | 'artifacts' | 'media' | 'aiThreads'

export type CanvasGeneratedOutputDetailsTarget = {
    kind: 'output' | 'branch-marker'
    nodeId: string
}

export type CanvasAiChatPanelState = {
    isOpen: boolean
    // Which top-level surface the right side panel shows. Defaults to 'aiThreads'.
    topLevelMode: CanvasRightSidePanelMode
    generatedOutputDetailsTarget?: CanvasGeneratedOutputDetailsTarget
    // Explicit canvas node ids fed to the bottom-center composer as context
    // chips. When any chip is present, the API uses exactly that chip set and
    // skips automatic relevance expansion.
    contextChips: string[]
    width?: number
}

export type CanvasState = {
    viewport: CanvasViewport
    nodes: CanvasNode[]
    edges: WorkspaceEdge[]
    lastActiveConversationAssetId?: string
    aiChatPanel?: CanvasAiChatPanelState
}

export type WorkspaceArtifact = {
    kind: 'canvas' | 'document'
    id: string
    title: string
    createdAt: number
    updatedAt: number
    conversationAssetId?: string
    deletionRequested?: boolean
}

export type WorkspaceArtifactRequest = {
    workspaceId: string
    action: 'list' | 'create' | 'rename' | 'requestDelete' | 'delete' | 'cancelDelete'
    kind?: WorkspaceArtifact['kind']
    id?: string
    title?: string
    conversationAssetId?: string
    requestId?: string
    confirmed?: boolean
}

export type WorkspaceArtifactResult = {
    artifacts: WorkspaceArtifact[]
    artifact?: WorkspaceArtifact
}

export type Workspace = {
    workspaceId: string
    organizationId: string
    name: string
    // Plain text, up to WORKSPACE_NOTE_MAX_LENGTH characters.
    note?: string
    // Ids from the organization's `tags` map.
    tagIds: string[]
    parentWorkspaceId?: string
    // Root first, excluding the workspace itself.
    ancestorIds: string[]
    position: string
    canvasState: CanvasState
    createdAt: number
    canvasStateUpdatedAt?: number
    deletingAt?: number
    updatedAt: number
}

export type WorkspaceMeta = {
    workspaceId: string
    organizationId: string
    name: string
    // Plain text, up to WORKSPACE_NOTE_MAX_LENGTH characters.
    note?: string
    // Ids from the organization's `tags` map.
    tagIds: string[]
    parentWorkspaceId?: string
    // Root first, excluding the workspace itself.
    ancestorIds: string[]
    position: string
    deletingAt?: number
    createdAt: number
    updatedAt: number
}

export const WORKSPACE_NOTE_MAX_LENGTH = 280
// Headings and notes are text blocks the user types into, so their text can
// be empty and keeps its spacing.
export const WORKSPACE_OUTLINE_TEXT_MAX_LENGTH = 2000
// An outline block's level. Level 0 is a note, a plain line of text that
// groups nothing; levels 1 to 3 are headings, which group the entries after
// them. Any block can switch to any level.
export const WORKSPACE_NOTE_LEVEL = 0
export const WORKSPACE_HEADING_LEVELS = [
    0,
    1,
    2,
    3,
] as const
export type WorkspaceHeadingLevel = typeof WORKSPACE_HEADING_LEVELS[number]

export type WorkspaceHeading = {
    headingId: string
    organizationId: string
    parentWorkspaceId?: string
    level: WorkspaceHeadingLevel
    name: string
    note?: string
    position: string
    createdAt: number
    updatedAt: number
}

export type WorkspaceTreeEntry =
    | {
        entryType: 'workspace'
        workspace: WorkspaceMeta
        accessLevel: AccessLevel
        children: WorkspaceTreeEntry[]
    }
    | {
        entryType: 'heading'
        heading: WorkspaceHeading
    }

export type WorkspaceTree = {
    organizationId: string
    organizationName: string
    tags: Organization['tags']
    roots: WorkspaceTreeEntry[]
}

export type UserWorkspaceTrees = {
    organizations: WorkspaceTree[]
}

// JSON-only transport contract. The ProseMirror package owns its schema.
export type WorkspaceNavigationJsonValue = string | number | boolean | null | WorkspaceNavigationJsonValue[] | { [key: string]: WorkspaceNavigationJsonValue }

export type WorkspaceNavigationDocument = {
    type: string
    attrs?: Record<string, WorkspaceNavigationJsonValue>
    content?: WorkspaceNavigationDocument[]
    text?: string
}

export type WorkspaceNavigationSnapshot = {
    organizationId: string
    revision: number
    schemaVersion: 1
    document: WorkspaceNavigationDocument
    tree: WorkspaceTree
}

export type UserWorkspaceNavigation = {
    organizations: WorkspaceNavigationSnapshot[]
}

export type SaveWorkspaceNavigationRequest = {
    organizationId: string
    baseRevision: number
    mutationId: string
    deletedWorkspaceIds?: string[]
    createdWorkspaceIds?: string[]
    document: WorkspaceNavigationDocument
}

export type SaveWorkspaceNavigationResult =
    | { snapshot: WorkspaceNavigationSnapshot }
    | {
        error: 'WORKSPACE_NAVIGATION_RATE_LIMITED'
        retryAfterMs: number
    }
    | {
        error: 'WORKSPACE_NAVIGATION_STALE'
        snapshot: WorkspaceNavigationSnapshot
    }

// The grant an access decision used: the workspace that holds it, its level,
// and the target's ancestor chain at the time of the decision. Agent writes
// fence on all three.
export type WorkspaceAccessGrant = {
    grantWorkspaceId: string
    accessLevel: AccessLevel
    ancestorIds: string[]
}

export const WORKSPACE_TREE_ERROR = {
    BUSY: 'WORKSPACE_TREE_BUSY',
    STALE: 'WORKSPACE_TREE_STALE',
    CYCLE: 'WORKSPACE_TREE_CYCLE',
    CROSS_ORGANIZATION: 'WORKSPACE_TREE_CROSS_ORGANIZATION',
    TAG_UNKNOWN: 'WORKSPACE_TAG_UNKNOWN',
    NOTE_TOO_LONG: 'WORKSPACE_NOTE_TOO_LONG',
    PERMISSION_DENIED: 'PERMISSION_DENIED',
    NOT_FOUND: 'NOT_FOUND',
} as const
export type WorkspaceTreeErrorCode = typeof WORKSPACE_TREE_ERROR[keyof typeof WORKSPACE_TREE_ERROR]

// Neighbor ids place an entry among its new siblings. The server computes the
// position, so clients never send position strings.
export type WorkspaceTreePlacement = {
    parentWorkspaceId?: string
    beforeEntryId?: string
    afterEntryId?: string
}

export type CreateWorkspaceRequest = WorkspaceTreePlacement & {
    organizationId: string
    name: string
}

export type UpdateWorkspaceRequest = {
    workspaceId: string
    name?: string
    // null clears the note.
    note?: string | null
    tagIds?: string[]
}

export type MoveWorkspaceRequest = WorkspaceTreePlacement & {
    workspaceId: string
}

export type CreateWorkspaceHeadingRequest = WorkspaceTreePlacement & {
    organizationId: string
    level: WorkspaceHeadingLevel
    name: string
    note?: string
}

export type UpdateWorkspaceHeadingRequest = {
    headingId: string
    organizationId: string
    name?: string
    level?: WorkspaceHeadingLevel
    // null clears the note.
    note?: string | null
}

export type MoveWorkspaceHeadingRequest = WorkspaceTreePlacement & {
    headingId: string
    organizationId: string
}

export type DeleteWorkspaceHeadingRequest = {
    headingId: string
    organizationId: string
}

export type DeleteWorkspaceResult = {
    deletedWorkspaceIds: string[]
    tree: WorkspaceTree
}

export type WorkspaceAccessList = {
    userId: string
    workspaceId: string
    accessLevel: AccessLevel
    createdAt: number
    updatedAt: number
}

// AI Chat message types - multimodal support (OpenAI Responses API format)
export type TextContentBlock = {
    type: 'input_text'
    text: string
}
export type ImageContentBlock = {
    type: 'input_image'
    image_url: string
    detail?: 'auto' | 'low' | 'high'
}
export type MessageContentBlock = TextContentBlock | ImageContentBlock
export type MessageContent = string | MessageContentBlock[]

export type AiInteractionChatSendMessagePayload = {
    // Ordered reasoning-model selection (length 1 = singular). The scalar
    // provider path reads index 0; the matrix path reads the full list
    // via `mediaGenerationRequest.reasoningModelIds`.
    aiReasoningModels: string[]
    conversationAssetId: string
    // Allocated by the browser before a media turn is submitted so provisional
    // canvas ownership, cancellation, and the durable request all share one ID.
    generationRequestId?: string
    sourceGenerationRequestId?: string
    mediaBranchCandidateSnapshot?: MediaBranchCandidateSnapshot
    mediaGenerationRequest?: AiInteractionMediaGenerationRequest
    canvasId?: string
    placementCanvasId?: string
    // Explicit composer context attached to this submitted turn.
    workspaceContextSnapshot?: WorkspaceContextSnapshot
    canvasVisibleArea?: {
        width: number
        height: number
    }
}

// Local editor submission contract. The browser uses these messages to update
// the persisted conversation document, but does not publish them to NATS; the
// API reconstructs the authoritative messages from that document instead.
export type AiInteractionChatSubmitPayload = AiInteractionChatSendMessagePayload & {
    messages: Array<{
        role: string
        content: MessageContent
    }>
}

export type AiInteractionMediaGenerationRequest = {
    requestVersion: 'media-generation-matrix-v1'
    generationRequestId: string
    mediaGenerationMode?: 'image' | 'video'
    outputMediaTypes?: Array<'image' | 'video'>
    useMultipleReasoningModels?: boolean
    useMultipleImageModels?: boolean
    useMultipleVideoModels?: boolean
    reasoningModelIds: AiModelId[]
    imageModelIds: AiModelId[]
    videoModelIds: AiModelId[]
    reasoningOptions?: {
        configGroups?: MediaGenerationConfigSelectionGroup[]
    }
    imageOptions?: {
        imageSize: ImageGenerationSize
        configGroups?: MediaGenerationConfigSelectionGroup[]
    }
    videoOptions?: {
        aspectRatio?: string
        resolution?: string
        duration?: string
        sourceVideoNodeId?: string
        sourceForExtension?: string
        configGroups?: MediaGenerationConfigSelectionGroup[]
    }
    regeneration?: {
        mode: 'existing-prompt'
        branchId: string
        lineageParentNodeId: string
        lineageParentType: 'branchOrigin' | 'branchFork' | 'branchLine'
        sourceNodeId?: string
        replayPrompts: Array<{
            sourceAssetId: string
            reasoningModelId: AiModelId
            mediaModelId: AiModelId
            mediaType: 'image' | 'video'
            finalPrompt: string
        }>
    } | {
        mode: 'regenerate-prompt'
        forceFreshLineage: true
    }
}

export type AiInteractionChatSendMessagePayloadV2 = AiInteractionChatSubmitPayload & {
    mediaGenerationRequest: AiInteractionMediaGenerationRequest
}

export type AiInteractionImageGenerationPayload = AiInteractionChatSubmitPayload & {
    aiImageModels: AiModelId[]
    imageSize?: ImageGenerationSize
    previousResponseId?: string
}

export type AiInteractionChatStopMessagePayload = {
    conversationAssetId: string
    generationRequestId?: string
}

export type AiModelInputKind = 'image' | 'video-frame' | 'audio' | 'document-text'

export type AiModelThinkingMode =
    | 'none'
    | 'anthropic-manual'
    | 'anthropic-adaptive'
    | 'google-budget'
    | 'google-level'

export type AiModelInferenceCapabilities = {
    thinkingMode: AiModelThinkingMode
    requiresAutoToolChoiceWithThinking: boolean
    supportsTemperature: boolean
    supportsSystemPrompt: boolean
    requiresClosedJsonSchema: boolean
    supportedInputKinds: AiModelInputKind[]
}

export type AiModel = {
    provider: string
    model: string
    title: string
    shortTitle?: string
    // Human-facing provider brand name, e.g. "OpenAI" or "ByteDance" (the provider field
    // stays the internal key). Authored per model in the AI Model Registry; consumers
    // concatenate it with title for a provider-attributed name ("ByteDance Seedance 2.0"),
    // or use it standalone where only the provider brand is needed.
    providerTitle?: string
    modelVersion: string
    imagePromptMaxChars?: number
    contextWindow: number
    maxCompletionSize: number
    defaultTemperature: number
    inferenceCapabilities: AiModelInferenceCapabilities
    color: string
    iconName: string
    // Colored brand-icon variant key (e.g. geminiColorIcon). Synced per model by
    // the AI Model Registry, which falls back to iconName when a provider has
    // no colored variant, so catalog models always carry a usable value here.
    colorIconName?: string
    sortingPosition: number
    modalities: Array<{
        modality: string
        title: string
        shortTitle: string
    }>
    // Describes what imageSizes values mean for this image-generation model.
    imageSizeMode?: ImageSizeMode
    imageSizes?: ImageSizeOption[]
    // Required for image-generation models. Describes reference budgets and
    // conditioning controls without leaking provider request syntax upstream.
    imageReferenceCapabilities?: ImageReferenceCapabilities
    // Provider/model-specific controls authored in the AI Model Registry.
    // The API projects these directly into the shared configuration matrix.
    reasoningGenerationControls?: MediaGenerationConfigControl[]
    imageGenerationControls?: MediaGenerationConfigControl[]
    // Legacy normalized video axes retained for routing, usage, and trace fields.
    // Interactive provider/model controls are authored in videoGenerationControls.
    videoAspectRatios?: ImageSizeOption[]
    videoResolutions?: ImageSizeOption[]
    videoDurations?: ImageSizeOption[]
    // Provider/model-specific video controls authored in the AI Model Registry.
    // Catalog, UI, orchestration, and provider adapters consume this profile
    // without reconstructing vendor capabilities elsewhere.
    videoGenerationControls?: MediaGenerationConfigControl[]
    // Max reference images this video model accepts (VEO 3, Seedance 9). Absent => 3.
    videoMaxReferenceImages?: number
    // Capabilities for which this model is the catalog default, set by
    // the AI Model Registry. The API derives AiModelsCatalogResponse.defaultModels
    // from these flags so the UI can pre-select the configured defaults.
    isDefaultFor?: DefaultAiModelCapability[]
    // Which endpoint the platform is calling this model through, and what the same
    // model costs and allows through every endpoint it can be reached on. The
    // top-level fields describe the current call; this says what the alternatives
    // are, so a routing change is a lookup rather than a re-fetch. Written by the
    // AI Model Registry from `catalog-settings.json`.
    inferenceProviderCalledByThePlatform?: string
    inferenceProviders?: Record<string, AiModelInferenceProvider>
    createdAt: number
    updatedAt: number
}

// One endpoint's view of a model: what that endpoint calls it, what it allows there,
// and which sources reported it. A model reached through a vendor's own API and
// through AWS Bedrock is the same model with two sets of limits and two rates, so
// these are recorded per endpoint rather than once.
export type AiModelInferenceProvider = {
    inferenceProviderTitle: string
    isCalledByThePlatform: boolean
    // What that endpoint calls the model, which is not always what the vendor
    // calls it.
    title?: string
    reportedBySources: string[]
    modelKeyAtSource: Record<string, string>
    contextWindow?: number
    maxCompletionSize?: number
    // Rates are deliberately absent. What a model costs is metering data, and it
    // lives in @lixpi/usage-reporter with everything else that reads a price.
    //
    // What that endpoint reports that no model field holds, such as AWS Bedrock's
    // lifecycle status and the id to invoke.
    providerReportedFacts?: Record<string, unknown>
}

export type AiModelId = `${string}:${string}`

export type CanvasCollaborationPoint = {
    x: number
    y: number
}

export type CanvasCollaborationComposerPresence = {
    composer?: {
        conversationAssetId?: string | null
        content: object
    } | null
    composerSelection?: {
        anchor: number
        head: number
    } | null
}

export type CanvasCollaborationPresence = CanvasCollaborationComposerPresence & {
    // The camera position is the workspace point at the viewport center.
    camera?: CanvasViewport
    cursor?: CanvasCollaborationPoint | null
    selection?: {
        nodeIds: string[]
        edgeIds: string[]
    }
    menu?: {
        kind: string
        nodeId?: string
        edgeId?: string
        controlId?: string
        textSelection?: {
            anchor: number
            head: number
        }
        position?: CanvasCollaborationPoint
    } | null
    caret?: {
        nodeId: string
        field?: 'content' | 'title'
        anchor: number
        head: number
    } | null
    panel?: {
        isOpen: boolean
        mode: CanvasRightSidePanelMode
        width?: number
        detailsTarget?: CanvasGeneratedOutputDetailsTarget | null
        contextNodeIds?: string[]
    }
    playback?: {
        nodeId: string
        time: number
        paused: boolean
        rate: number
        volume: number
        muted: boolean
        fullscreen?: boolean
    } | null
    library?: {
        kind: 'media' | 'artifacts' | 'capabilities'
        selectedId: string | null
        scrollTop?: number
    } | null
    connector?: {
        source: CanvasCollaborationPoint
        target: CanvasCollaborationPoint
        pathType: WorkspaceEdgePathType
        lineStyle: 'solid' | 'dashed'
    } | null
    geometry?: (CanvasCollaborationPoint & {
        nodeId: string
        width: number
        height: number
    })[]
}

export type CanvasCollaborationMainCamera = {
    viewerId: string
    actorId: string
    sequence: number
    updatedAt: number
    camera: CanvasViewport
}

export const isNewerCanvasMainCamera = (
    candidate: CanvasCollaborationMainCamera,
    current?: CanvasCollaborationMainCamera,
): boolean => {
    if (
        !current
        || candidate.updatedAt !== current.updatedAt
    )
        return !current || candidate.updatedAt > current.updatedAt

    if (candidate.actorId !== current.actorId)
        return candidate.actorId > current.actorId

    return candidate.sequence > current.sequence
}

export type CanvasCollaborationActor = CanvasCollaborationPresence & {
    actorId: string
    viewerId?: string
    lastActiveAt?: number
    mainCamera?: CanvasCollaborationMainCamera
    kind: 'human' | 'agent'
    name: string
    followingActorId?: string | null
    followingViewerId?: string | null
    presenceSequence?: number
    composerSequence?: number
}

export const resolveCanvasViewerActor = <Actor extends Pick<CanvasCollaborationActor, 'actorId' | 'viewerId' | 'lastActiveAt'>>(
    actors: readonly Actor[],
    viewerId: string,
    excludedActorId?: string,
): Actor | undefined => {
    let active: Actor | undefined

    for (const actor of actors) {
        if (
            actor.viewerId !== viewerId
            || actor.actorId === excludedActorId
        )
            continue

        const activity = actor.lastActiveAt ?? -1
        const current = active?.lastActiveAt ?? -1

        if (
            !active
            || activity > current
            || (activity === current && actor.actorId < active.actorId)
        )
            active = actor
    }

    return active
}

export type CanvasCollaborationLease = {
    target: string
    actorId: string
    leaseId: string
}

export type CanvasCollaborationQueueEntry = {
    target: string
    actorId: string
    requestId: string
}

export type CanvasCollaborationChanges = {
    nodes?: CanvasNode[]
    removedNodeIds?: string[]
    edges?: WorkspaceEdge[]
    removedEdgeIds?: string[]
    compositionRepairNodeIds?: string[]
}

export type CanvasCollaborationCommit = {
    requestId: string
    baseCanvasRevision: number
    changes: CanvasCollaborationChanges
    leases?: Record<string, string>
}

export type CanvasCollaborationComposerReader = {
    inboxId: string
    publicKey: string
}

export type EncryptedCanvasCollaborationComposerEvent = {
    publicKey: string
    iv: string
    ciphertext: string
}

type CanvasCollaborationAction =
    | {
        action: 'join'
        composerReader?: CanvasCollaborationComposerReader
    }
    | { action: 'leave' }
    | ({
        action: 'presence'
        sequence: number
        knownCanvasRevision?: number
        activityAt?: number
        mainCameraAt?: number
    } & CanvasCollaborationPresence)
    | {
        action: 'follow'
        actorId: string | null
        viewerId?: string
        sequence?: number
    }
    | {
        action: 'acquire'
        target: string
        requestId: string
    }
    | {
        action: 'release'
        target: string
        leaseId: string
    }
    | ({ action: 'commit' } & CanvasCollaborationCommit)

export type CanvasCollaborationRequest = CanvasCollaborationAction & {
    workspaceId: string
    canvasId?: string
    sessionId: string
}

export type CanvasCollaborationEvent = {
    workspaceId: string
    canvasId?: string
    mainCamera?: CanvasCollaborationMainCamera
    revision: number
    canvasRevision: number
    actors: CanvasCollaborationActor[]
    ownership: CanvasCollaborationLease[]
    queue: CanvasCollaborationQueueEntry[]
    canvasState?: CanvasState
}

export type CanvasCollaborationPresenceEvent = {
    workspaceId: string
    canvasId?: string
    mainCamera?: CanvasCollaborationMainCamera
    presence: Omit<CanvasCollaborationPresence, keyof CanvasCollaborationComposerPresence> & {
        actorId: string
        sequence: number
        lastActiveAt?: number
    }
}

export type CanvasCollaborationComposerEvent = {
    workspaceId: string
    canvasId?: string
    recipientActorId: string
    composerPresence: CanvasCollaborationComposerPresence & {
        actorId: string
        sequence: number
    }
}

export type CanvasCollaborationMessage = CanvasCollaborationEvent | CanvasCollaborationPresenceEvent

export type CanvasCollaborationSnapshot = CanvasCollaborationEvent & {
    actorId: string
    lease?: CanvasCollaborationLease
}

export type CanvasCollaborationPresenceAck = {
    workspaceId: string
    canvasId?: string
    actorId: string
    presenceSequence: number
}

export type CanvasCollaborationResponse = CanvasCollaborationSnapshot | CanvasCollaborationPresenceAck | {
    error: string
}
