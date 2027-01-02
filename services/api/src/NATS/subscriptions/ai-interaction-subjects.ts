import { createNatsSubscriptions } from '../create-nats-subscriptions.ts'
import { AccountRequestContext } from '../../services/account-request-context.ts'
import { createHash } from 'node:crypto'

import chalk from 'chalk'
import { v4 as uuid } from 'uuid'

import NATS_Service from '@lixpi/nats-service'
import {
    info,
    infoStr,
    warn,
    err,
} from '@lixpi/debug-tools'
import {
    aiGeneratedImageNodeType,
    aiGeneratedVideoNodeType,
    aiResponseMessageNodeType,
    aiUserMessageNodeType,
    aiChatThreadNodeType,
    collectProseMirrorPromptReferences,
    findAiChatThreadContentNode,
    LEGACY_CAPABILITY_REFERENCE_NODE_TYPE,
    parseCapabilityInputsAttr,
    parseProseMirrorJsonContent,
    PROMPT_REFERENCE_NODE_TYPE,
    type ProseMirrorJsonNode,
} from '@lixpi/prosemirror'
import {
    getNatsSubjectPath,
    getAiInteractionCanonicalResponseSubject,
    getAiInteractionResponseSubject,
    getMediaGenerationUserEventSubject,
    NATS_SUBJECTS,
    type AiInteractionChatSendMessagePayload,
    type AiInteractionMediaGenerationRequest,
    type AiModelId,
    type AssetRequesterContext,
    type CapabilityJsonValue,
    type CanvasGeometryUpdate,
    type CanvasNode,
    type Asset,
    type MediaGenerationRequest,
    type MediaGenerationRun,
    type ProviderSafeMediaIntent,
    type MediaBranchCandidateRoleHint,
    type MediaBranchCandidateSnapshot,
    type ProviderName,
    type WorkspaceContextSnapshot,
    type WorkspaceEdge,
} from '@lixpi/constants'
import { canEditWorkspace } from '../../services/workspace-navigation/access.ts'
import {
    resolveCapabilities,
    validateJsonSchemaValue,
} from '@lixpi/capability-system/backend'
import {
    getMediaGenerationOperationNodeId,
    getPendingGeneratedMediaNodeId,
    hasActiveGeneratedOutputLineage,
} from '@lixpi/canvas-components/workspace/shared'

import AiModel from '../../models/ai-model.ts'
import {
    type LlmModule,
} from '../../llm/index.ts'
import MediaGenerationRequestModel from '../../models/media-generation-request.ts'
import Workspace from '../../models/workspace.ts'
import Organization from '../../models/organization.ts'
import { PipelineEventLog } from '../../llm/graph/pipeline-event-log.ts'
import { MediaBranchAmbiguityError } from '@lixpi/agent-runtime/media/graph/media-branch-resolver'
import { MediaBranchLineagePlanner } from '../../llm/lineage/media-branch-lineage-planner.ts'
import AssetModel from '../../models/asset.ts'
import BlobModel from '../../models/blob.ts'
import { ensureAiInteractionEventRelay } from '../../services/ai-interaction-event-relay.ts'
import AssetDocumentService from '../../services/asset-document-service.ts'
import {
    buildCandidateTranscriptContext,
    deduplicateMediaBranchSnapshotCandidatesByAsset,
} from '@lixpi/agent-runtime/media/graph/media-branch-snapshot'
import {
    addPromptReferenceAudioToLatestUserMessage,
    addPromptReferenceMediaToLatestUserMessage,
    authorizePromptReferences,
    extractLatestUserPromptReferences,
} from '../../services/prompt-reference-resolver.ts'
import PromptReferenceRecentModel from '../../models/prompt-reference-recent.ts'
import { CapabilityModelResolverStore } from '../../capability-system/capability-runtime-adapters.ts'
import { capabilityActionRegistry } from '../../capability-system/capability-runtime.ts'
import { removeMediaGenerationRequestFromCanvas } from '../../services/asset-canvas-projection.ts'
import {
    createAssetRequesterForWorkspaceUser,
    isAssetAvailableInWorkspaceScope,
} from '../../services/workspace-reference-scope.ts'
import {
    compileMediaReferenceIntent,
    createMediaReferenceBindings,
    sanitizeMediaReferenceText,
} from '@lixpi/agent-runtime/media/media-reference/media-reference-compiler'
import {
    assertProviderSafeMediaIntent,
    formatProviderSafeReferenceContext,
} from '@lixpi/agent-runtime/media/media-reference/provider-safe-context'
import { MediaGenerationRequestService } from '../../services/media-generation-request-service.ts'
import { withMediaGenerationCanvas } from '../../services/media-generation-placement.ts'
import {
    currentCanvasId,
    runWithWorkspaceCanvas,
} from '../../services/workspace-canvas-scope.ts'
import { resolveScalarMediaModelSelection } from '../../llm/orchestration/scalar-media-output-routing.ts'

const { AI_INTERACTION_SUBJECTS } = NATS_SUBJECTS
type PipelineResumePayload = {
    user: { userId: string }
    workspaceId: string
    conversationAssetId?: string
    pipelineId?: string
    localStreamSeq?: number
    maxMessages?: number
}

let _llmModule: LlmModule | undefined

// Set by server.ts after createLlmModule is built — subscriptions are registered before the module exists.
export const setLlmModule = (mod: LlmModule): void => void (_llmModule = mod)

const getLlmModule = (): LlmModule => {
    if (!_llmModule)
        throw new Error('LLM module not initialized')

    return _llmModule
}

const normalizeModelOption = (
    requested: string | number | undefined,
    options: Array<{
        value?: string
        label?: string
    }> | undefined,
): string | undefined => {
    const requestedValue = requested == null ? '' : String(requested)

    if (
        !Array.isArray(options)
        || options.length === 0
    )
        return requestedValue || undefined

    const values = options.map(option => option.value).filter((value): value is string => typeof value === 'string' && value.length > 0)

    if (values.length === 0)
        return requestedValue || undefined

    if (
        requestedValue
        && values.includes(requestedValue)
    )
        return requestedValue

    return values[0]
}

type SealedMediaReplayTrace = {
    traceVersion: 'image-generation-trace-v1' | 'video-generation-trace-v1'
    finalPrompt: string
    imageSize?: string
    aspectRatio?: string
    resolution?: string
    durationSeconds?: number
    generationRun?: {
        reasoningRunId?: string
        mediaRunId?: string
        reasoningModelId?: string
        mediaModelId?: string
        mediaType?: 'image' | 'video'
    }
}

export const findSealedMediaReplayTrace = (
    doc: object,
    expected: {
        reasoningRunId?: string
        mediaRunId?: string
        reasoningModelId: string
        mediaModelId: string
        mediaType: 'image' | 'video'
    },
): SealedMediaReplayTrace | undefined => {
    const root = parseProseMirrorJsonContent(doc)

    if (!root)
        return undefined

    const traces: SealedMediaReplayTrace[] = []
    const visit = (node: ProseMirrorJsonNode): void => {
        const imageTrace = node.attrs?.imageGenerationTrace
        const videoTrace = node.attrs?.videoGenerationTrace
        const candidate = imageTrace ?? videoTrace

        if (
            candidate
            && typeof candidate === 'object'
        )
            traces.push(candidate as SealedMediaReplayTrace)

        for (const child of node.content ?? [])
            visit(child)
    }
    visit(root)
    const exactTrace = traces.find(trace => {
        const run = trace.generationRun
        const mediaType = trace.traceVersion === 'image-generation-trace-v1' ? 'image' : 'video'

        return mediaType === expected.mediaType
            && run?.reasoningModelId === expected.reasoningModelId
            && run.mediaModelId === expected.mediaModelId
            && (!expected.reasoningRunId || run.reasoningRunId === expected.reasoningRunId)
            && (!expected.mediaRunId || run.mediaRunId === expected.mediaRunId)
    })

    if (exactTrace)
        return exactTrace

    // Older sealed per-Asset projections can contain one correctly scoped trace
    // without embedded media-run metadata. The provenance document itself is
    // already scoped to this source Asset, so that single trace is authoritative.
    if (traces.length !== 1)
        return undefined

    const onlyTrace = traces[0]!
    const mediaType = onlyTrace.traceVersion === 'image-generation-trace-v1' ? 'image' : 'video'

    return mediaType === expected.mediaType ? onlyTrace : undefined
}

const collectAuthoritativeMessageText = (node: ProseMirrorJsonNode): string => {
    let text = ''

    for (const child of node.content ?? []) {
        if (child.type === 'text')
            text += child.text ?? ''
        else if (child.type === 'hard_break')
            text += '\n'
        else if (
            child.type === PROMPT_REFERENCE_NODE_TYPE
            || child.type === LEGACY_CAPABILITY_REFERENCE_NODE_TYPE
        )
            text += collectProseMirrorPromptReferences(child)[0]?.displayName ?? ''
        else if (child.type === 'code_block')
            text += `\n\`\`\`\n${collectAuthoritativeMessageText(child)}\n\`\`\`\n`
        else if (
            child.type === aiGeneratedImageNodeType
            || child.type === aiGeneratedVideoNodeType
        )
            continue
        else
            text += collectAuthoritativeMessageText(child)
    }

    return text
}

const buildAuthoritativeConversationMessages = (
    doc: object,
    conversationAssetId: string,
): Array<{
    role: 'user' | 'assistant'
    content: string
}> => {
    const root = parseProseMirrorJsonContent(doc)
    const thread = root ? findAiChatThreadContentNode(root, conversationAssetId) : null

    if (!thread)
        throw new Error('CONVERSATION_THREAD_NOT_FOUND')

    const messages: Array<{
        role: 'user' | 'assistant'
        content: string
    }> = []

    for (const child of thread.content ?? []) {
        if (
            child.type !== aiUserMessageNodeType
            && child.type !== aiResponseMessageNodeType
        )
            continue

        const role = child.type === aiResponseMessageNodeType ? ('assistant' as const) : ('user' as const)
        const content = collectAuthoritativeMessageText(child)
        const previous = messages.at(-1)

        if (previous?.role === role)
            previous.content += `\n${content}`
        else
            messages.push({
                role,
                content,
            })
    }

    if (!messages.some(message => message.role === 'user'))
        throw new Error('CONVERSATION_USER_MESSAGE_NOT_FOUND')

    return messages
}

const getLatestAuthoritativeUserMessageNode = (
    doc: object,
    conversationAssetId: string,
): ProseMirrorJsonNode => {
    const root = parseProseMirrorJsonContent(doc)
    const thread = root ? findAiChatThreadContentNode(root, conversationAssetId) : null
    const latest = [...(thread?.content ?? [])].reverse().find(node => node.type === aiUserMessageNodeType)

    if (!latest)
        throw new Error('CONVERSATION_USER_MESSAGE_NOT_FOUND')

    return latest
}

const createDurableMediaRuns = ({
    generationRequestId,
    reasoningModelIds,
    imageModelIds,
    videoModelIds,
}: {
    generationRequestId: string
    reasoningModelIds: string[]
    imageModelIds: string[]
    videoModelIds: string[]
}): MediaGenerationRun[] => {
    const mediaModels = [
        ...imageModelIds.map(
            (modelId, mediaIndex) => ({
                modelId,
                mediaIndex,
                mediaType: 'image' as const,
            }),
        ),
        ...videoModelIds.map(
            (modelId, mediaIndex) => ({
                modelId,
                mediaIndex,
                mediaType: 'video' as const,
            }),
        ),
    ]

    return reasoningModelIds.flatMap(
        (reasoningModelId, reasoningIndex) =>
            mediaModels.map((media, mediaAxisIndex) => {
                const generationRun = reasoningIndex * mediaModels.length + mediaAxisIndex
                const reasoningRunId = `${generationRequestId}:reasoning:${reasoningIndex}`
                const mediaRunId = `${reasoningRunId}:${media.mediaType}:${media.mediaIndex}`
                const assignment = {
                    generationRequestId,
                    reasoningRunId,
                    mediaRunId,
                    reasoningIndex,
                    mediaModelId: media.modelId as `${string}:${string}`,
                    mediaType: media.mediaType,
                    mediaIndex: media.mediaIndex,
                }
                const [provider] = media.modelId.split(':')

                return {
                    generationRun,
                    reasoningModelId: reasoningModelId as `${string}:${string}`,
                    reasoningIndex,
                    reasoningRunId,
                    provider: provider as ProviderName,
                    modelId: media.modelId as `${string}:${string}`,
                    mediaRunId,
                    mediaType: media.mediaType,
                    mediaIndex: media.mediaIndex,
                    outputAssetId: uuid(),
                    outputNodeId: getPendingGeneratedMediaNodeId(assignment),
                    status: 'pending',
                    operationNodeId: getMediaGenerationOperationNodeId(assignment),
                }
            }),
    )
}

const expandVideoModelIdsForOutputCount = async (
    videoModelIds: string[],
    mediaGenerationRequest: AiInteractionChatSendMessagePayload['mediaGenerationRequest'],
): Promise<string[]> => {
    return (await Promise.all(
        videoModelIds.map(async modelId => {
            const [provider, ...modelParts] = modelId.split(':')
            const model = modelParts.join(':')

            if (
                !provider
                || !model
            )
                return [modelId]

            const modelMeta = await AiModel.getAiModel({
                provider,
                model,
                omitPricing: true,
            })
            const outputCountControl = modelMeta?.videoGenerationControls?.find(control => control.key === 'outputCount')

            if (!outputCountControl)
                return [modelId]

            const requestedValue = mediaGenerationRequest?.videoOptions?.configGroups
                ?.find(group => group.modelIds.includes(modelId as `${string}:${string}`))
                ?.values.outputCount
            const allowedValues = outputCountControl.options.map(option => option.value)
            const normalizedValue = requestedValue
                && allowedValues.includes(requestedValue)
                ? requestedValue
                : outputCountControl.defaultValue ?? allowedValues[0] ?? '1'
            const outputCount = Math.max(1, Number.parseInt(normalizedValue, 10) || 1)

            return Array.from({ length: outputCount }, () => modelId)
        }),
    )).flat()
}

const readAuthoritativeCapabilityInputs = (
    doc: object,
    conversationAssetId: string,
): Record<string, Record<string, CapabilityJsonValue>> => {
    const root = parseProseMirrorJsonContent(doc)
    const thread = root ? findAiChatThreadContentNode(root, conversationAssetId) : null

    if (!thread)
        throw new Error('CONVERSATION_THREAD_NOT_FOUND')

    return parseCapabilityInputsAttr(thread.attrs?.capabilityInputs)
}

const validateCapabilityInputs = async ({
    inputs,
    references,
    requester,
    workspaceId,
    organizationId,
}: {
    inputs: Record<string, Record<string, CapabilityJsonValue>>
    references: Array<{
        capabilityId: string
        kind: 'tool' | 'skill'
    }>
    requester: AssetRequesterContext
    workspaceId: string
    organizationId: string
}): Promise<void> => {
    if (Object.keys(inputs).length === 0)
        return

    const allowedToolIds = new Set(
        references.filter(reference => reference.kind === 'tool').map(reference => reference.capabilityId),
    )

    for (const capabilityId of Object.keys(inputs)) {
        if (!allowedToolIds.has(capabilityId))
            throw new Error(`CAPABILITY_INPUT_NOT_AUTHORIZED:${capabilityId}`)
    }

    const plan = await resolveCapabilities(
        references,
        {
            store: new CapabilityModelResolverStore(),
            requester: {
                userId: requester.userId,
                workspaceId,
                organizationId,
            },
            allowedActions: capabilityActionRegistry.allowedActionKeys(),
        },
    )

    for (const [capabilityId, input] of Object.entries(inputs)) {
        const manifest = plan.getManifest(capabilityId)?.manifest
        const schemaRef = manifest?.tool?.inputSchema
        const resource = schemaRef ? plan.getResource(capabilityId, schemaRef.resourceId) : undefined

        if (
            !manifest?.tool
            || !resource
        )
            throw new Error(`CAPABILITY_INPUT_SCHEMA_NOT_FOUND:${capabilityId}`)

        let schema: unknown

        try {
            schema = JSON.parse(
                new TextDecoder().decode(resource.bytes),
            )
        } catch {
            throw new Error(`CAPABILITY_INPUT_SCHEMA_INVALID:${capabilityId}`)
        }

        const validation = validateJsonSchemaValue(schema, input)

        if (!validation.valid)
            throw new Error(`CAPABILITY_INPUT_INVALID:${capabilityId}:${validation.errors.join('; ')}`)
    }
}

const resolveAuthorizedCandidateSnapshot = async ({
    snapshot,
    requester,
    workspaceId,
    organizationId,
    conversationAssetId,
    workspaceNodes,
    workspaceEdges,
}: {
    snapshot: MediaBranchCandidateSnapshot | undefined
    requester: AssetRequesterContext
    workspaceId: string
    organizationId: string
    conversationAssetId: string
    workspaceNodes: CanvasNode[]
    workspaceEdges: WorkspaceEdge[]
}): Promise<MediaBranchCandidateSnapshot | undefined> => {
    if (!snapshot)
        return undefined

    if (!Array.isArray(snapshot.candidates))
        throw new Error('INVALID_MEDIA_BRANCH_CANDIDATES')

    if (snapshot.conversationAssetId !== conversationAssetId)
        throw new Error('MEDIA_BRANCH_CONVERSATION_MISMATCH')

    const workspaceNodeById = new Map(
        workspaceNodes.map(node => [node.nodeId, node]),
    )

    if (workspaceNodeById.size !== workspaceNodes.length)
        throw new Error('WORKSPACE_NODE_ID_CONFLICT')

    if (
        snapshot.regionNodeId !== `standalone:${conversationAssetId}`
        && !workspaceNodeById.has(snapshot.regionNodeId)
    )
        throw new Error('MEDIA_BRANCH_REGION_NOT_IN_WORKSPACE')

    const submittedCandidateIds = new Set(
        snapshot.candidates.map(candidate => candidate.candidateId),
    )

    if (submittedCandidateIds.size !== snapshot.candidates.length)
        throw new Error('DUPLICATE_MEDIA_BRANCH_CANDIDATE')

    if (
        snapshot.activeTargetCandidateId
        && !submittedCandidateIds.has(snapshot.activeTargetCandidateId)
    )
        throw new Error('MEDIA_BRANCH_ACTIVE_TARGET_INVALID')

    if (snapshot.explicitReferenceCandidateIds?.some(candidateId => !submittedCandidateIds.has(candidateId)))
        throw new Error('MEDIA_BRANCH_EXPLICIT_REFERENCE_INVALID')

    const explicitReferenceCandidateIds = new Set(snapshot.explicitReferenceCandidateIds ?? [])
    const submittedCandidates = snapshot.candidates.filter(candidate => explicitReferenceCandidateIds.has(candidate.candidateId))
    const activeTargetCandidateId = snapshot.activeTargetCandidateId
        && explicitReferenceCandidateIds.has(snapshot.activeTargetCandidateId)
        ? snapshot.activeTargetCandidateId
        : undefined
    const candidates = await Promise.all(
        submittedCandidates.map(async candidate => {
            if (
                !candidate.nodeId
                || candidate.candidateId !== `node:${candidate.nodeId}`
            )
                throw new Error(`INVALID_MEDIA_BRANCH_CANDIDATE_ID:${candidate.candidateId}`)

            const workspaceNode = workspaceNodeById.get(candidate.nodeId)

            if (
                !workspaceNode
                || (workspaceNode.type !== 'image' && workspaceNode.type !== 'video')
                || workspaceNode.assetId !== candidate.assetId
            )
                throw new Error(`MEDIA_BRANCH_NODE_NOT_IN_WORKSPACE:${candidate.nodeId}`)

            const asset = await AssetModel.get({
                assetId: candidate.assetId,
                requester,
            })

            if (
                'error' in asset
                || !isAssetAvailableInWorkspaceScope(
                    asset,
                    {
                        workspaceId,
                        organizationId,
                    },
                )
                || !asset.media
                || (asset.media.kind !== 'image' && asset.media.kind !== 'video')
            )
                throw new Error(`MEDIA_BRANCH_ASSET_NOT_FOUND:${candidate.assetId}`)

            const mediaKind = asset.media.kind

            if (mediaKind !== workspaceNode.type)
                throw new Error(`MEDIA_BRANCH_MEDIA_KIND_MISMATCH:${candidate.assetId}`)

            const renditionNames = mediaKind === 'image'
                ? ['preview', 'original'] as const
                : ['representativeFrame', 'poster', 'thumbnail'] as const
            const rendition = renditionNames.map(name => asset.media!.renditions[name]).find(item => item?.status === 'ready' && item.blobHash)

            if (
                rendition?.status !== 'ready'
                || !rendition.blobHash
            )
                throw new Error(`MEDIA_BRANCH_ASSET_NOT_READY:${candidate.assetId}`)

            const blob = await BlobModel.get({
                organizationId,
                blobHash: rendition.blobHash,
            })

            if (!blob)
                throw new Error(`MEDIA_BRANCH_BLOB_NOT_FOUND:${candidate.assetId}`)

            const generatedBy = workspaceNode.generatedBy
            const hasActiveLineage = hasActiveGeneratedOutputLineage(
                workspaceNode,
                workspaceNodes,
                workspaceEdges,
            )
            const childExists = hasActiveLineage && workspaceNodes.some(
                node =>
                    (node.type === 'image' || node.type === 'video')
                    && node.generatedBy?.parentMediaNodeId === workspaceNode.nodeId
                    && hasActiveGeneratedOutputLineage(
                        node,
                        workspaceNodes,
                        workspaceEdges,
                    ),
            )
            const roleHints = new Set<MediaBranchCandidateRoleHint>(['base-context'])

            if (hasActiveLineage) {
                roleHints.add('generated-variant')
                roleHints.add(childExists ? 'branch-ancestor' : 'branch-leaf')
            }

            if (activeTargetCandidateId === candidate.candidateId)
                roleHints.add('active-target')

            const ancestorNodeIds = [workspaceNode.nodeId]
            let parentNodeId = generatedBy?.parentMediaNodeId

            while (
                parentNodeId
                && !ancestorNodeIds.includes(parentNodeId)
            ) {
                const parent = workspaceNodeById.get(parentNodeId)

                if (
                    !parent
                    || (parent.type !== 'image' && parent.type !== 'video')
                )
                    break

                ancestorNodeIds.push(parentNodeId)
                parentNodeId = parent.generatedBy?.parentMediaNodeId
            }

            return {
                candidateId: candidate.candidateId,
                nodeId: workspaceNode.nodeId,
                assetId: workspaceNode.assetId,
                imageUrl: `nats-obj://${blob.bucketName}/${blob.objectKey}`,
                mediaKind,
                roleHints: [...roleHints],
                ...(hasActiveLineage
                    && generatedBy?.branchId
                    ? { branchId: generatedBy.branchId }
                    : {}),
                ...(hasActiveLineage
                    && generatedBy?.parentMediaNodeId
                    ? { parentMediaNodeId: generatedBy.parentMediaNodeId }
                    : {}),
                ...(hasActiveLineage
                    && generatedBy?.parentImageNodeId
                    ? { parentImageNodeId: generatedBy.parentImageNodeId }
                    : {}),
                ancestorNodeIds,
                // Selecting one generated output does not implicitly select every
                // historical source that produced it. Context identity is exactly
                // the canvas node the user attached for this turn.
                sourceContextNodeIds: [workspaceNode.nodeId],
                ...(generatedBy?.promptText ? { promptText: generatedBy.promptText } : {}),
                ...(asset.descriptor?.summary
                    ? {
                        visualEntitySummary: asset.descriptor.summary,
                        visualStyleSummary: asset.descriptor.summary,
                    }
                    : {}),
                entityTags: asset.descriptor?.entityTags ?? [],
                styleTags: asset.descriptor?.styleTags ?? [],
                ...(generatedBy?.createdAt ? { createdAt: generatedBy.createdAt } : {}),
            }
        }),
    )
    const promptText = typeof snapshot.promptText === 'string' ? snapshot.promptText : ''

    return deduplicateMediaBranchSnapshotCandidatesByAsset({
        resolverVersion: 'image-branch-vlm-v1',
        conversationAssetId,
        regionNodeId: snapshot.regionNodeId,
        ...(activeTargetCandidateId ? { activeTargetCandidateId } : {}),
        ...(candidates.length > 0
            ? {
                explicitReferenceCandidateIds: candidates.map(candidate => candidate.candidateId),
            }
            : {}),
        promptText,
        promptFingerprint: createHash('sha256').update(promptText).digest('hex'),
        candidates,
        transcriptContext: buildCandidateTranscriptContext(
            candidates,
            promptText,
            activeTargetCandidateId,
        ),
    })
}

type AuthorizedWorkspaceContextCanvasNode = Extract<CanvasNode, {
    type: 'document' | 'image' | 'video' | 'capabilityArtifact'
}>

const isAuthorizedWorkspaceContextCanvasNode = (node: CanvasNode | undefined): node is AuthorizedWorkspaceContextCanvasNode => node?.type === 'document'
    || node?.type === 'image'
    || node?.type === 'video'
    || node?.type === 'capabilityArtifact'

const resolveAuthorizedWorkspaceContextSnapshot = ({
    snapshot,
    workspaceId,
    conversationAssetId,
    workspaceNodes,
    workspaceEdges,
}: {
    snapshot: WorkspaceContextSnapshot | undefined
    workspaceId: string
    conversationAssetId: string
    workspaceNodes: CanvasNode[]
    workspaceEdges: WorkspaceEdge[]
}): WorkspaceContextSnapshot | undefined => {
    if (!snapshot)
        return undefined

    if (snapshot.workspaceId !== workspaceId)
        throw new Error('WORKSPACE_CONTEXT_WORKSPACE_MISMATCH')

    if (snapshot.conversationAssetId !== conversationAssetId)
        throw new Error('WORKSPACE_CONTEXT_CONVERSATION_MISMATCH')

    if (!Array.isArray(snapshot.nodes))
        throw new Error('INVALID_WORKSPACE_CONTEXT_NODES')

    const workspaceNodeById = new Map(
        workspaceNodes.map(node => [node.nodeId, node]),
    )

    if (workspaceNodeById.size !== workspaceNodes.length)
        throw new Error('WORKSPACE_NODE_ID_CONFLICT')

    const seen = new Set<string>()
    const nodes = snapshot.nodes.filter(node => node.isExplicitChip === true).map(node => {
        if (seen.has(node.nodeId))
            throw new Error(`DUPLICATE_WORKSPACE_CONTEXT_NODE:${node.nodeId}`)

        seen.add(node.nodeId)
        const workspaceNode = workspaceNodeById.get(node.nodeId)

        if (
            !isAuthorizedWorkspaceContextCanvasNode(workspaceNode)
            || workspaceNode.type !== node.type
            || workspaceNode.assetId !== node.assetId
        )
            throw new Error(`WORKSPACE_CONTEXT_NODE_NOT_IN_WORKSPACE:${node.nodeId}`)

        const generatedBy = workspaceNode.type === 'image'
            || workspaceNode.type === 'video'
            || workspaceNode.type === 'capabilityArtifact'
            ? workspaceNode.generatedBy
            : undefined
        const hasActiveLineage = hasActiveGeneratedOutputLineage(
            workspaceNode,
            workspaceNodes,
            workspaceEdges,
        )

        return {
            nodeId: workspaceNode.nodeId,
            type: workspaceNode.type,
            assetId: workspaceNode.assetId,
            ...(workspaceNode.type === 'capabilityArtifact'
                    ? {
                        artifactTypeId: workspaceNode.artifactTypeId,
                    }
                    : {}),
            ...(node.descriptorStatus ? { descriptorStatus: node.descriptorStatus } : {}),
            ...(node.title ? { title: node.title } : {}),
            ...(node.descriptorSummary ? { descriptorSummary: node.descriptorSummary } : {}),
            ...(node.entityTags ? { entityTags: node.entityTags } : {}),
            ...(node.styleTags ? { styleTags: node.styleTags } : {}),
            ...(hasActiveLineage
                && generatedBy?.branchId
                ? { branchId: generatedBy.branchId }
                : {}),
            ...(generatedBy?.conversationAssetId ? { sourceConversationAssetId: generatedBy.conversationAssetId } : {}),
            ...(generatedBy?.conversationAssetId === conversationAssetId ? { isCurrentConversationGenerated: true } : {}),
            isExplicitChip: true,
            isEdgeForced: false,
        }
    })

    return {
        resolverVersion: 'workspace-context-v1',
        workspaceId,
        conversationAssetId,
        promptText: typeof snapshot.promptText === 'string' ? snapshot.promptText : '',
        nodes,
    }
}

const mergePromptReferenceMediaCandidates = ({
    snapshot,
    candidates,
    conversationAssetId,
    promptText,
}: {
    snapshot: MediaBranchCandidateSnapshot | undefined
    candidates: MediaBranchCandidateSnapshot['candidates']
    conversationAssetId: string
    promptText: string
}): MediaBranchCandidateSnapshot | undefined => {
    if (
        !snapshot
        && candidates.length === 0
    )
        return undefined

    const candidatesById = new Map<string, MediaBranchCandidateSnapshot['candidates'][number]>()

    for (const candidate of snapshot?.candidates ?? [])
        candidatesById.set(candidate.candidateId, candidate)

    for (const candidate of candidates) {
        const existing = candidatesById.get(candidate.candidateId)
        candidatesById.set(
            candidate.candidateId,
            existing
                ? {
                    ...existing,
                    ...candidate,
                    roleHints: [...new Set([
                        ...existing.roleHints,
                        ...candidate.roleHints,
                    ])],
                    ancestorNodeIds: [...new Set([
                        ...existing.ancestorNodeIds,
                        ...candidate.ancestorNodeIds,
                    ])],
                    sourceContextNodeIds: [...new Set([
                        ...existing.sourceContextNodeIds,
                        ...candidate.sourceContextNodeIds,
                    ])],
                }
                : candidate,
        )
    }

    const mergedCandidates = [...candidatesById.values()]
    const explicitReferenceCandidateIds = [
        ...new Set([
            ...(snapshot?.explicitReferenceCandidateIds ?? []),
            ...candidates.map(candidate => candidate.candidateId),
        ]),
    ]
    const activeTargetCandidateId = snapshot?.activeTargetCandidateId
    const resolvedTargetCandidateId = snapshot?.resolvedTargetCandidateId

    return deduplicateMediaBranchSnapshotCandidatesByAsset({
        resolverVersion: 'image-branch-vlm-v1',
        conversationAssetId,
        regionNodeId: snapshot?.regionNodeId ?? `standalone:${conversationAssetId}`,
        ...(activeTargetCandidateId ? { activeTargetCandidateId } : {}),
        ...(resolvedTargetCandidateId ? { resolvedTargetCandidateId } : {}),
        ...(explicitReferenceCandidateIds.length > 0 ? { explicitReferenceCandidateIds } : {}),
        promptText,
        promptFingerprint: createHash('sha256').update(promptText).digest('hex'),
        candidates: mergedCandidates,
        transcriptContext: buildCandidateTranscriptContext(
            mergedCandidates,
            promptText,
            activeTargetCandidateId,
        ),
    })
}

type FrozenRegenerationInput = {
    prompt: object
    sourceNodeIds: string[]
    admit?: <T>(write: () => Promise<T>) => Promise<T>
}
const frozenRegenerationInputs = new WeakMap<object, FrozenRegenerationInput>()

export const aiInteractionSubjects = createNatsSubscriptions(
    'ai-interaction',
    {
        [getNatsSubjectPath(subjects => subjects.AI_INTERACTION_SUBJECTS.CHAT_SEND_MESSAGE)]: async (data: any, _msg: any) => {
            const {
                user: { userId },
                aiReasoningModels,
                aiImageModels,
                aiVideoModels,
                workspaceId,
                conversationAssetId,
                enableImageGeneration,
                imageSize,
                videoAspectRatio,
                videoResolution,
                videoDuration,
                videoSourceForExtension,
                mediaBranchCandidateSnapshot,
                workspaceContextSnapshot,
                canvasVisibleArea: submittedCanvasVisibleArea,
                mediaGenerationRequest,
                placementCanvasId: submittedPlacementCanvasId,
                generationRequestId: submittedGenerationRequestId,
                sourceGenerationRequestId,
                resumeGenerationRequestId,
                resolvedBranchTargetAssetId,
            } = data as {
                user: {
                    userId: string
                }
                workspaceId: string
                conversationAssetId: string
                organizationId?: string
                enableImageGeneration?: boolean
                imageSize?: string
                aiReasoningModels: AiModelId[]
                aiImageModels?: AiModelId[]
                aiVideoModels?: AiModelId[]
                videoAspectRatio?: string
                videoResolution?: string
                videoDuration?: number | string
                videoSourceForExtension?: string
                resumeGenerationRequestId?: string
                resolvedBranchTargetAssetId?: string
            } & AiInteractionChatSendMessagePayload

            // The selection is an ordered model-id array; the scalar provider
            // path below operates on the first model of each section.
            const aiModel = aiReasoningModels?.[0]
            const aiImageModel = aiImageModels?.[0]
            const aiVideoModel = aiVideoModels?.[0]

            let frozenRegeneration = frozenRegenerationInputs.get(data)
            const natsService = await NATS_Service.getInstance()
            const requesterResponseSubject = getAiInteractionResponseSubject(
                userId,
                typeof data.organizationId === 'string'
                    && data.organizationId
                    ? data.organizationId
                    : workspaceId,
                conversationAssetId,
            )
            const rejectSend = (failure: { error: string } | string): undefined => {
                natsService?.publish(requesterResponseSubject, typeof failure === 'string' ? { error: failure } : failure)

                return undefined
            }
            let releaseLease = async (): Promise<void> => {}

            try {
                if (
                    !mediaGenerationRequest
                    && (typeof aiModel !== 'string' || !aiModel.includes(':'))
                )
                    return rejectSend('AI_MODEL_REQUIRED')

                const persistedRequest = resumeGenerationRequestId
                    ? await MediaGenerationRequestModel.getAuthorized({
                        generationRequestId: resumeGenerationRequestId,
                        workspaceId,
                        userId,
                    })
                    : undefined

                if (
                    persistedRequest
                    && 'error' in persistedRequest
                )
                    return rejectSend(persistedRequest)

                if (
                    persistedRequest
                    && (persistedRequest.status !== 'submitted' || persistedRequest.conversationAssetId !== conversationAssetId)
                )
                    return rejectSend('MEDIA_REQUEST_NOT_RESUMABLE')

                const placementCanvasId = persistedRequest ? persistedRequest.placementCanvasId : submittedPlacementCanvasId

                if (
                    placementCanvasId !== undefined
                    && (typeof placementCanvasId !== 'string' || !/^[A-Za-z0-9_.:-]{1,192}$/.test(placementCanvasId))
                )
                    return rejectSend('INVALID_CANVAS_ID')

                const contextCanvasId = currentCanvasId(workspaceId)
                const canvasVisibleArea = placementCanvasId === contextCanvasId ? submittedCanvasVisibleArea : undefined
                const workspace = await runWithWorkspaceCanvas(
                    workspaceId,
                    placementCanvasId ?? contextCanvasId,
                    () => Workspace.getWorkspace({
                        workspaceId,
                        userId,
                    }),
                )

                if ('error' in workspace)
                    return rejectSend(workspace)

                if (workspace.deletingAt)
                    return rejectSend('WORKSPACE_DELETING')

                if (!canEditWorkspace(workspace.accessLevel))
                    return rejectSend('PERMISSION_DENIED')

                const organization = await Organization.getOrganization({
                    organizationId: workspace.organizationId,
                    userId,
                })

                if ('error' in organization)
                    return rejectSend('ORGANIZATION_ACCESS_DENIED')

                const requester = createAssetRequesterForWorkspaceUser(
                    workspace,
                    userId,
                    true,
                )
                const conversationAsset = await AssetModel.get({
                    assetId: conversationAssetId,
                    requester,
                })

                if (
                    'error' in conversationAsset
                    || !conversationAsset.documents.conversation
                    || !isAssetAvailableInWorkspaceScope(conversationAsset, workspace)
                )
                    return rejectSend('CONVERSATION_ASSET_NOT_FOUND')

                if (conversationAsset.conversationRuntime !== undefined)
                    return rejectSend('CONVERSATION_TRANSCRIPT_IS_SERVER_MANAGED')

                const organizationId = workspace.organizationId
                const aiChatThreadId = conversationAssetId
                const workspaceNodes = workspace.canvasState?.nodes ?? []
                const workspaceEdges = workspace.canvasState?.edges ?? []
                const regeneration = mediaGenerationRequest?.regeneration
                let resolvedRegeneration = regeneration

                if (
                    sourceGenerationRequestId !== undefined
                    && !frozenRegeneration
                ) {
                    if (
                        typeof sourceGenerationRequestId !== 'string'
                        || !regeneration
                    )
                        return rejectSend('REGENERATION_SOURCE_NOT_FOUND')

                    const sourceRequest = await MediaGenerationRequestModel.getAuthorized({
                        workspaceId,
                        userId,
                        generationRequestId: sourceGenerationRequestId,
                    })

                    if (
                        'error' in sourceRequest
                        || sourceRequest.conversationAssetId !== conversationAssetId
                        || sourceRequest.userId !== userId
                        || sourceRequest.organizationId !== organizationId
                        || !['completed', 'completed-with-errors'].includes(sourceRequest.status)
                    )
                        return rejectSend('REGENERATION_SOURCE_NOT_FOUND')

                    const sourceCheckpoint = await new MediaGenerationRequestService().getCheckpoint(sourceRequest)
                    const sourcePrompt = parseProseMirrorJsonContent(sourceCheckpoint.promptDocument)

                    if (sourcePrompt?.type !== aiUserMessageNodeType)
                        return rejectSend('REGENERATION_ORIGINAL_INSTRUCTION_UNAVAILABLE')

                    frozenRegeneration = {
                        prompt: sourcePrompt,
                        sourceNodeIds: [],
                    }
                }

                if (
                    regeneration
                    && regeneration.mode !== 'existing-prompt'
                    && regeneration.mode !== 'regenerate-prompt'
                )
                    return rejectSend('INVALID_REGENERATION_MODE')

                if (
                    regeneration?.mode === 'regenerate-prompt'
                    && regeneration.forceFreshLineage !== true
                )
                    return rejectSend('INVALID_REGENERATION_MODE')

                if (regeneration?.mode === 'existing-prompt') {
                    const canonicalReplayPrompts: typeof regeneration.replayPrompts = []
                    const lineageNode = workspaceNodes.find(node => node.nodeId === regeneration.lineageParentNodeId)
                    const sourceNode = regeneration.sourceNodeId
                        ? workspaceNodes.find(node => node.nodeId === regeneration.sourceNodeId)
                        : undefined

                    if (
                        !lineageNode
                        || !['branchOrigin', 'branchFork', 'branchLine'].includes(lineageNode.type)
                        || lineageNode.type !== regeneration.lineageParentType
                        || !('branchId' in lineageNode)
                        || lineageNode.branchId !== regeneration.branchId
                    )
                        return rejectSend('REGENERATION_LINEAGE_NOT_FOUND')

                    if (
                        regeneration.sourceNodeId
                        && (!sourceNode
                            || (sourceNode.type !== 'image' && sourceNode.type !== 'video')
                            || sourceNode.generatedBy?.branchId !== regeneration.branchId
                            || regeneration.replayPrompts.length !== 1
                            || sourceNode.assetId !== regeneration.replayPrompts[0]?.sourceAssetId)
                    )
                        return rejectSend('REGENERATION_SOURCE_NOT_FOUND')

                    if (
                        !regeneration.replayPrompts.length
                        || regeneration.replayPrompts.some(
                            prompt =>
                                !prompt.sourceAssetId
                                || !mediaGenerationRequest.reasoningModelIds.includes(prompt.reasoningModelId)
                                || (prompt.mediaType === 'image'
                                    ? !mediaGenerationRequest.imageModelIds.includes(prompt.mediaModelId)
                                    : !mediaGenerationRequest.videoModelIds.includes(prompt.mediaModelId)),
                        )
                    )
                        return rejectSend('INVALID_REGENERATION_PROMPTS')

                    for (const replayPrompt of regeneration.replayPrompts) {
                        const sourceAsset = await AssetModel.get({
                            assetId: replayPrompt.sourceAssetId,
                            requester,
                        })

                        if (
                            'error' in sourceAsset
                            || !isAssetAvailableInWorkspaceScope(sourceAsset, workspace)
                            || (!sourceNode && !frozenRegeneration?.sourceNodeIds.some(
                                nodeId => workspaceNodes.some(
                                    node =>
                                        node.nodeId === nodeId && (node.type === 'image' || node.type === 'video') && node.assetId === sourceAsset.assetId && node.generatedBy?.branchId === regeneration.branchId,
                                ),
                            ) && (sourceAsset.generatedOutputReview?.status !== 'superseded'
                                || sourceAsset.generatedOutputReview?.regenerationMode !== 'existing-prompt'))
                            || sourceAsset.states.provenance !== 'sealed'
                            || sourceAsset.lineage?.reasoningModelId !== replayPrompt.reasoningModelId
                            || sourceAsset.lineage?.mediaModelId !== replayPrompt.mediaModelId
                        )
                            return rejectSend('REGENERATION_SOURCE_NOT_FOUND')

                        const provenance = await AssetDocumentService.loadCurrentSnapshot(sourceAsset, 'provenance')
                        const trace = provenance
                            ? findSealedMediaReplayTrace(
                                provenance.doc,
                                {
                                    reasoningRunId: sourceAsset.lineage?.reasoningRunId,
                                    mediaRunId: sourceAsset.lineage?.mediaRunId,
                                    reasoningModelId: replayPrompt.reasoningModelId,
                                    mediaModelId: replayPrompt.mediaModelId,
                                    mediaType: replayPrompt.mediaType,
                                },
                            )
                            : undefined

                        if (
                            !trace
                            || !trace.finalPrompt.trim()
                            || trace.finalPrompt.length > 20000
                        )
                            return rejectSend('REGENERATION_PROVENANCE_MISMATCH')

                        if (replayPrompt.mediaType === 'image') {
                            const requestedSize = mediaGenerationRequest.imageOptions?.configGroups
                                ?.find(group => group.modelIds.includes(replayPrompt.mediaModelId))
                                ?.values.imageSize
                                ?? mediaGenerationRequest.imageOptions?.imageSize

                            if (requestedSize !== trace.imageSize)
                                return rejectSend('REGENERATION_PARAMETERS_MISMATCH')
                        } else {
                            const config = mediaGenerationRequest.videoOptions?.configGroups
                                ?.find(group => group.modelIds.includes(replayPrompt.mediaModelId))
                            const requestedAspectRatio = config?.values.aspectRatio ?? mediaGenerationRequest.videoOptions?.aspectRatio
                            const requestedResolution = config?.values.resolution ?? mediaGenerationRequest.videoOptions?.resolution
                            const requestedDuration = config?.values.duration ?? mediaGenerationRequest.videoOptions?.duration

                            if (
                                requestedAspectRatio !== trace.aspectRatio
                                || requestedResolution !== trace.resolution
                                || String(requestedDuration ?? '') !== String(trace.durationSeconds ?? '')
                            )
                                return rejectSend('REGENERATION_PARAMETERS_MISMATCH')
                        }

                        canonicalReplayPrompts.push({
                            ...replayPrompt,
                            finalPrompt: trace.finalPrompt,
                        })
                    }

                    resolvedRegeneration = {
                        ...regeneration,
                        replayPrompts: canonicalReplayPrompts,
                    }
                }

                let resolvedMediaBranchCandidateSnapshot = await resolveAuthorizedCandidateSnapshot({
                    snapshot: mediaBranchCandidateSnapshot,
                    requester,
                    workspaceId,
                    organizationId,
                    conversationAssetId,
                    workspaceNodes,
                    workspaceEdges,
                })

                if (
                    resolvedBranchTargetAssetId
                    && resolvedMediaBranchCandidateSnapshot
                ) {
                    const target = resolvedMediaBranchCandidateSnapshot.candidates.find(
                        candidate => candidate.assetId === resolvedBranchTargetAssetId,
                    )

                    if (!target)
                        return rejectSend('MEDIA_BRANCH_RESOLUTION_TARGET_NOT_FOUND')

                    resolvedMediaBranchCandidateSnapshot = {
                        ...resolvedMediaBranchCandidateSnapshot,
                        activeTargetCandidateId: target.candidateId,
                        resolvedTargetCandidateId: target.candidateId,
                        explicitReferenceCandidateIds: [
                            ...new Set([
                                ...(resolvedMediaBranchCandidateSnapshot.explicitReferenceCandidateIds ?? []),
                                target.candidateId,
                            ]),
                        ],
                    }
                }

                let resolvedWorkspaceContextSnapshot = resolveAuthorizedWorkspaceContextSnapshot({
                    snapshot: workspaceContextSnapshot,
                    workspaceId,
                    conversationAssetId,
                    workspaceNodes,
                    workspaceEdges,
                })
                ensureAiInteractionEventRelay({
                    userId,
                    scopeId: organizationId,
                    pipelineId: aiChatThreadId,
                    workspaceId,
                })
                const canonicalResponseSubject = getAiInteractionCanonicalResponseSubject(organizationId, aiChatThreadId)
                const sourceAssetId = mediaGenerationRequest?.videoOptions?.sourceForExtension ?? videoSourceForExtension
                let resolvedVideoSourceForExtension: string | undefined
                // Token-metered video vendors charge for input duration too, and price
                // a run with video input differently from one without, so the source
                // clip's length is captured here where its Asset is already loaded.
                // Downstream it is only ever a URI, which carries no duration.
                let resolvedVideoSourceDurationSeconds: number | undefined

                if (sourceAssetId) {
                    const sourceAsset = await AssetModel.get({
                        assetId: sourceAssetId,
                        requester,
                    })

                    if (
                        'error' in sourceAsset
                        || !isAssetAvailableInWorkspaceScope(sourceAsset, workspace)
                        || sourceAsset.media?.kind !== 'video'
                    )
                        return rejectSend('VIDEO_SOURCE_ASSET_NOT_FOUND')

                    const sourceRendition = sourceAsset.media.renditions.canonical?.status === 'ready'
                        ? sourceAsset.media.renditions.canonical
                        : sourceAsset.media.renditions.original

                    if (
                        sourceRendition?.status !== 'ready'
                        || !sourceRendition.blobHash
                    )
                        return rejectSend('VIDEO_SOURCE_NOT_READY')

                    const sourceBlob = await BlobModel.get({
                        organizationId: sourceAsset.organizationId,
                        blobHash: sourceRendition.blobHash,
                    })

                    if (!sourceBlob)
                        return rejectSend('VIDEO_SOURCE_BLOB_NOT_FOUND')

                    resolvedVideoSourceForExtension = `nats-obj://${sourceBlob.bucketName}/${sourceBlob.objectKey}`
                    const measuredDuration = sourceRendition.durationSeconds ?? sourceAsset.media.durationSeconds

                    if (
                        typeof measuredDuration === 'number'
                        && measuredDuration > 0
                    )
                        resolvedVideoSourceDurationSeconds = measuredDuration
                }

                const leaseHolderId = `ai-run:${uuid()}`
                const lease = await AssetModel.acquireLease({
                    assetId: conversationAssetId,
                    workspaceId,
                    holderId: leaseHolderId,
                    requester,
                    legacyConversation: true,
                })

                if ('error' in lease)
                    return rejectSend(lease)

                let leaseReleased = false
                releaseLease = AccountRequestContext.prepareCleanup(async (): Promise<void> => {
                    if (leaseReleased)
                        return

                    leaseReleased = true
                    await AssetModel.releaseLease({
                        assetId: conversationAssetId,
                        workspaceId,
                        leaseId: lease.leaseId,
                        holderId: leaseHolderId,
                    }).catch(() => undefined)
                })
                const conversationSnapshot = await AssetDocumentService.loadCurrentSnapshot(conversationAsset, 'conversation')

                if (!conversationSnapshot) {
                    await releaseLease()

                    return rejectSend('CONVERSATION_SNAPSHOT_NOT_FOUND')
                }

                const authoritativeProseMirrorInitialDoc = conversationSnapshot.doc
                const authoritativeProseMirrorBaseVersion = conversationSnapshot.version
                const promptDocument = frozenRegeneration ? {
                    type: 'doc',
                    content: [{
                        type: aiChatThreadNodeType,
                        attrs: { threadId: conversationAssetId },
                        content: [frozenRegeneration.prompt],
                    }],
                } : authoritativeProseMirrorInitialDoc
                const authoritativeMessages = buildAuthoritativeConversationMessages(promptDocument, conversationAssetId)
                const submittedPromptReferences = extractLatestUserPromptReferences(promptDocument, conversationAssetId)
                const latestAuthoritativeUserMessage = [...authoritativeMessages]
                    .reverse().find(message => message.role === 'user')

                if (!latestAuthoritativeUserMessage)
                    throw new Error('CONVERSATION_USER_MESSAGE_NOT_FOUND')

                const authoritativePromptText = latestAuthoritativeUserMessage.content
                const capabilityInputs = readAuthoritativeCapabilityInputs(promptDocument, conversationAssetId)
                const moduleCatalog = getLlmModule().capabilityModuleCatalog
                const authorizedPromptReferences = await authorizePromptReferences({
                    references: submittedPromptReferences,
                    requester,
                    workspace,
                    moduleCatalog,
                })

                if (
                    !latestAuthoritativeUserMessage.content.trim()
                    && authorizedPromptReferences.references.length > 0
                )
                    latestAuthoritativeUserMessage.content = 'Use the selected prompt references.'

                if (authorizedPromptReferences.documentContext.length > 0) {
                    latestAuthoritativeUserMessage.content = [
                        latestAuthoritativeUserMessage.content,
                        ...authorizedPromptReferences.documentContext,
                    ].filter(Boolean).join('\n\n')
                }

                await validateCapabilityInputs({
                    inputs: capabilityInputs,
                    references: authorizedPromptReferences.capabilityReferences,
                    requester,
                    workspaceId,
                    organizationId: workspace.organizationId,
                })
                const routedMediaGenerationRequest = mediaGenerationRequest
                    ? {
                        ...mediaGenerationRequest,
                        ...(resolvedRegeneration ? { regeneration: resolvedRegeneration } : {}),
                    }
                    : undefined
                const scalarMediaModelSelection = routedMediaGenerationRequest
                    ? {
                        imageModelId: undefined,
                        videoModelId: undefined,
                    }
                    : resolveScalarMediaModelSelection({
                        prompt: authoritativePromptText,
                        imageModelId: aiImageModel,
                        videoModelId: aiVideoModel,
                        hasVideoSource: Boolean(resolvedVideoSourceForExtension),
                    })
                const routedAiImageModel = scalarMediaModelSelection.imageModelId
                const routedAiVideoModel = scalarMediaModelSelection.videoModelId
                const hasMediaModelSelection = Boolean(
                    routedMediaGenerationRequest
                        || routedAiImageModel
                        || routedAiVideoModel,
                )
                let providerSafeMediaIntent: ProviderSafeMediaIntent | undefined
                let durableMediaRequest: MediaGenerationRequest | undefined
                let initialMediaCanvasGeometry: CanvasGeometryUpdate | undefined

                if (hasMediaModelSelection) {
                    const referencedMedia = submittedPromptReferences.filter(reference => reference.referenceType === 'media')
                    const contextMediaReferences = resolvedWorkspaceContextSnapshot?.nodes.flatMap(
                        node => (
                            (node.type === 'image' || node.type === 'video')
                                && node.assetId
                                ? [{
                                    assetId: node.assetId,
                                    nodeId: node.nodeId,
                                }]
                                : []
                        ),
                    ) ?? []
                    const selectedMediaReferences = [...new Map([
                        ...contextMediaReferences.map(reference => [reference.assetId, reference] as const),
                        ...referencedMedia.map(
                            reference =>
                                [reference.assetId, {
                                    assetId: reference.assetId,
                                    nodeId: reference.nodeId,
                                }] as const,
                        ),
                        ...authorizedPromptReferences.mediaCandidates.map(
                            candidate =>
                                [candidate.assetId, {
                                    assetId: candidate.assetId,
                                    nodeId: candidate.nodeId,
                                }] as const,
                        ),
                    ]).values()]
                    const referencedAssets = (await Promise.all(
                        selectedMediaReferences.map(async reference => {
                            const asset = await AssetModel.get({
                                assetId: reference.assetId,
                                requester,
                            })

                            if ('error' in asset)
                                throw new Error(`PROMPT_REFERENCE_ASSET_UNAVAILABLE:${reference.assetId}`)

                            return asset
                        }),
                    )) as Asset[]
                    const selectedNodeIds = Object.fromEntries(
                        selectedMediaReferences.map(reference => [reference.assetId, reference.nodeId]),
                    )
                    const mediaReferenceBindings = persistedRequest
                        ? persistedRequest.bindings
                        : createMediaReferenceBindings({
                            assets: referencedAssets,
                            selectedNodeIds,
                        })
                    const latestUserMessageNode = getLatestAuthoritativeUserMessageNode(promptDocument, conversationAssetId)
                    const compiled = compileMediaReferenceIntent({
                        prompt: latestUserMessageNode,
                        bindings: mediaReferenceBindings,
                        resolvedReferences: persistedRequest?.resolvedReferences,
                    })
                    providerSafeMediaIntent = compiled.intent
                    latestAuthoritativeUserMessage.content = [
                        compiled.intent.safePrompt || 'Use the selected prompt references.',
                        formatProviderSafeReferenceContext(mediaReferenceBindings),
                        ...authorizedPromptReferences.documentContext.map(context => sanitizeMediaReferenceText(context, mediaReferenceBindings)),
                    ].filter(Boolean).join('\n\n')
                    const generationRequestId = persistedRequest?.generationRequestId
                        ?? routedMediaGenerationRequest?.generationRequestId
                        ?? submittedGenerationRequestId
                        ?? `media-${uuid()}`
                    const imageModelIds = routedMediaGenerationRequest?.imageModelIds
                        ?? [routedAiImageModel].filter((value): value is string => Boolean(value))
                    const videoModelIds = routedMediaGenerationRequest?.videoModelIds
                        ?? [routedAiVideoModel].filter((value): value is string => Boolean(value))
                    const videoRunModelIds = await expandVideoModelIdsForOutputCount(videoModelIds, routedMediaGenerationRequest)
                    const mediaModelIds = [...imageModelIds, ...videoModelIds]
                    const reasoningModelIds = routedMediaGenerationRequest?.reasoningModelIds ?? aiReasoningModels
                    const durableMediaRuns = createDurableMediaRuns({
                        generationRequestId,
                        reasoningModelIds,
                        imageModelIds,
                        videoModelIds: videoRunModelIds,
                    })
                    const provisionalPromptText = compiled.intent.safePrompt || authoritativePromptText
                    const initialLineagePlan = new MediaBranchLineagePlanner().buildPlan({
                        generationRequestId,
                        reasoningModelIds: reasoningModelIds as `${string}:${string}`[],
                        preassignedMediaRuns: durableMediaRuns.map(
                            run => ({
                                assetId: run.outputAssetId!,
                                reasoningModelId: run.reasoningModelId,
                                reasoningRunId: run.reasoningRunId!,
                                reasoningIndex: run.reasoningIndex,
                                mediaModelId: run.modelId,
                                mediaType: run.mediaType!,
                                mediaIndex: run.mediaIndex!,
                                mediaRunId: run.mediaRunId!,
                            }),
                        ),
                        ...(resolvedMediaBranchCandidateSnapshot
                            ? {
                                mediaBranchCandidateSnapshot: {
                                    ...resolvedMediaBranchCandidateSnapshot,
                                    promptText: provisionalPromptText,
                                },
                            }
                            : {}),
                        referenceAssetIds: mediaReferenceBindings.map(binding => binding.assetId),
                        ...(resolvedWorkspaceContextSnapshot
                            ? {
                                workspaceContextSnapshot: {
                                    ...resolvedWorkspaceContextSnapshot,
                                    promptText: provisionalPromptText,
                                },
                            }
                            : {}),
                        createdAt: Date.now(),
                    })
                    const {
                        user: _authenticatedUser,
                        token: _token,
                        resumeGenerationRequestId: _resumeId,
                        ...submittedResumePayload
                    } = data
                    const resumePayload = {
                        ...submittedResumePayload,
                        mediaBranchCandidateSnapshot: resolvedMediaBranchCandidateSnapshot,
                        workspaceContextSnapshot: resolvedWorkspaceContextSnapshot,
                    }

                    if (persistedRequest)
                        durableMediaRequest = persistedRequest
                    else {
                        const createRequest = async () => await new MediaGenerationRequestService().create({
                            generationRequestId,
                            workspaceId,
                            placementCanvasId,
                            organizationId,
                            userId,
                            conversationAssetId,
                            legacyConversationLeaseId: lease.leaseId,
                            checkpoint: {
                                promptDocument: latestUserMessageNode,
                                selectedReferences: selectedMediaReferences.map(
                                    reference => ({
                                        assetId: reference.assetId,
                                        ...(reference.nodeId ? { nodeId: reference.nodeId } : {}),
                                    }),
                                ),
                                modelSelection: {
                                    reasoningModelIds,
                                    mediaModelIds,
                                },
                                configuration: {
                                    generation: routedMediaGenerationRequest ?? {
                                        imageSize,
                                        videoAspectRatio,
                                        videoResolution,
                                        videoDuration,
                                    },
                                    resumePayload,
                                    ...(frozenRegeneration ? { serverRegenerationSourceNodeIds: frozenRegeneration.sourceNodeIds } : {}),
                                },
                            },
                            bindings: mediaReferenceBindings,
                            unresolvedBindings: compiled.unresolvedBindings,
                            runs: durableMediaRuns,
                            initialLineagePlan,
                            ...(canvasVisibleArea ? { canvasVisibleArea } : {}),
                            onCanvasGeometryProjected: canvasGeometry => void (initialMediaCanvasGeometry = canvasGeometry),
                        })
                        durableMediaRequest = frozenRegeneration?.admit ? await frozenRegeneration.admit(createRequest) : await createRequest()
                    }

                    if (
                        persistedRequest
                        && compiled.unresolvedBindings.length > 0
                    )
                        throw new Error('MEDIA_REFERENCE_RESOLUTION_DID_NOT_COMPILE')

                    if (!persistedRequest) {
                        const mediaRequestSubjects = AI_INTERACTION_SUBJECTS.MEDIA_GENERATION_REQUEST
                        natsService!.publish(
                            canonicalResponseSubject,
                            {
                                generationRequestId,
                                status: durableMediaRequest.status,
                                requestRevision: durableMediaRequest.revision,
                                ...(initialMediaCanvasGeometry ? { canvasGeometry: initialMediaCanvasGeometry } : {}),
                                mediaEventSubject: [
                                    getMediaGenerationUserEventSubject(userId, mediaRequestSubjects.STATUS),
                                    workspaceId.replace(/[^A-Za-z0-9_-]/gu, '_'),
                                    generationRequestId.replace(/[^A-Za-z0-9_-]/gu, '_'),
                                ].join('.'),
                            },
                        )
                    }

                    if (compiled.unresolvedBindings.length > 0) {
                        await releaseLease()

                        return
                    }

                    assertProviderSafeMediaIntent(compiled.intent)

                    for (const message of authoritativeMessages) {
                        message.content = sanitizeMediaReferenceText(message.content, mediaReferenceBindings)
                    }
                }

                const providerMessagesWithoutAudio = hasMediaModelSelection
                    ? authoritativeMessages
                    : addPromptReferenceMediaToLatestUserMessage(authoritativeMessages, authorizedPromptReferences.mediaCandidates)
                const providerMessages = addPromptReferenceAudioToLatestUserMessage(
                    providerMessagesWithoutAudio,
                    authorizedPromptReferences.modelInputs,
                )

                const providerPromptText = providerSafeMediaIntent?.safePrompt ?? authoritativePromptText
                resolvedMediaBranchCandidateSnapshot = mergePromptReferenceMediaCandidates({
                    snapshot: resolvedMediaBranchCandidateSnapshot,
                    candidates: authorizedPromptReferences.mediaCandidates,
                    conversationAssetId,
                    promptText: providerPromptText,
                })

                if (
                    providerSafeMediaIntent
                    && resolvedMediaBranchCandidateSnapshot
                ) {
                    resolvedMediaBranchCandidateSnapshot = {
                        ...resolvedMediaBranchCandidateSnapshot,
                        promptText: providerPromptText,
                        transcriptContext: sanitizeMediaReferenceText(
                            resolvedMediaBranchCandidateSnapshot.transcriptContext,
                            providerSafeMediaIntent.bindings,
                        ),
                        candidates: resolvedMediaBranchCandidateSnapshot.candidates.map(
                            candidate => ({
                                ...candidate,
                                ...(candidate.promptText
                                    ? {
                                        promptText: sanitizeMediaReferenceText(candidate.promptText, providerSafeMediaIntent!.bindings),
                                    }
                                    : {}),
                                ...(candidate.visualEntitySummary
                                    ? {
                                        visualEntitySummary: sanitizeMediaReferenceText(
                                            candidate.visualEntitySummary,
                                            providerSafeMediaIntent!.bindings,
                                        ),
                                    }
                                    : {}),
                                ...(candidate.visualStyleSummary
                                    ? {
                                        visualStyleSummary: sanitizeMediaReferenceText(
                                            candidate.visualStyleSummary,
                                            providerSafeMediaIntent!.bindings,
                                        ),
                                    }
                                    : {}),
                                ...(candidate.entityTags
                                    ? {
                                        entityTags: candidate.entityTags.map(
                                            tag => sanitizeMediaReferenceText(tag, providerSafeMediaIntent!.bindings),
                                        ),
                                    }
                                    : {}),
                                ...(candidate.styleTags
                                    ? {
                                        styleTags: candidate.styleTags.map(tag => sanitizeMediaReferenceText(tag, providerSafeMediaIntent!.bindings)),
                                    }
                                    : {}),
                            }),
                        ),
                    }
                }

                if (resolvedWorkspaceContextSnapshot) {
                    resolvedWorkspaceContextSnapshot = {
                        ...resolvedWorkspaceContextSnapshot,
                        promptText: providerPromptText,
                        nodes: resolvedWorkspaceContextSnapshot.nodes.map(node => {
                            const binding = providerSafeMediaIntent?.bindings.find(candidate => candidate.assetId === node.assetId)

                            return binding
                                ? {
                                    ...node,
                                    title: binding.alias,
                                    ...(node.descriptorSummary
                                        ? {
                                            descriptorSummary: sanitizeMediaReferenceText(node.descriptorSummary, providerSafeMediaIntent!.bindings),
                                        }
                                        : {}),
                                    ...(node.entityTags
                                        ? {
                                            entityTags: node.entityTags.map(tag => sanitizeMediaReferenceText(tag, providerSafeMediaIntent!.bindings)),
                                        }
                                        : {}),
                                    ...(node.styleTags
                                        ? {
                                            styleTags: node.styleTags.map(tag => sanitizeMediaReferenceText(tag, providerSafeMediaIntent!.bindings)),
                                        }
                                        : {}),
                                }
                                : node
                        }),
                    }
                }

                const pauseForBranchAmbiguity = async (error: unknown): Promise<boolean> => {
                    if (
                        !(error instanceof MediaBranchAmbiguityError)
                        || !durableMediaRequest
                    )
                        return false

                    const boundAssetIds = new Set(
                        durableMediaRequest.bindings.map(binding => binding.assetId),
                    )
                    const candidateAssetIds = [...new Set(error.candidateAssetIds)].filter(assetId => boundAssetIds.has(assetId))

                    if (candidateAssetIds.length < 2)
                        return false

                    durableMediaRequest = await new MediaGenerationRequestService().pauseForBranchResolution({
                        request: durableMediaRequest,
                        candidateAssetIds,
                        userId,
                    })
                    await AssetModel.updateConversationStateSystem({
                        assetId: conversationAssetId,
                        organizationId,
                        conversation: 'paused',
                        expectedConversation: 'receiving',
                    }).catch(() => undefined)
                    natsService!.publish(
                        canonicalResponseSubject,
                        {
                            generationRequestId: durableMediaRequest.generationRequestId,
                            status: durableMediaRequest.status,
                            requestRevision: durableMediaRequest.revision,
                        },
                    )

                    return true
                }
                const runWithLease = async (run: () => Promise<void>): Promise<void> => {
                    const scope = AccountRequestContext.current()
                    const renewal = setInterval(
                        async () => {
                            try {
                                scope?.assertActive()
                                const renewed = await AssetModel.renewLease({
                                    assetId: conversationAssetId,
                                    workspaceId,
                                    leaseId: lease.leaseId,
                                    holderId: leaseHolderId,
                                    legacyConversation: true,
                                })

                                if (
                                    renewed
                                    && 'error' in renewed
                                )
                                    throw new Error(renewed.error)
                            } catch (error) {
                                clearInterval(renewal)
                                scope?.cancel()
                                err('Conversation lease renewal stopped:', error)
                            }
                        },
                        10000,
                    )
                    const stopRenewal = (): void => void clearInterval(renewal)
                    scope?.signal.addEventListener(
                        'abort',
                        stopRenewal,
                        { once: true },
                    )

                    try {
                        scope?.assertActive()
                        await run()
                    } finally {
                        clearInterval(renewal)
                        scope?.signal.removeEventListener('abort', stopRenewal)
                        await releaseLease()
                    }
                }
                const failCancelledConversation = AccountRequestContext.prepareCleanup(async () => {
                    await AssetModel.updateConversationStateSystem({
                        assetId: conversationAssetId,
                        organizationId,
                        conversation: 'failed',
                        expectedConversation: 'receiving',
                    })
                })
                const claimConversation = async (): Promise<boolean> => {
                    try {
                        const claimed = await AssetModel.claimConversationReceivingSystem({
                            assetId: conversationAssetId,
                            organizationId,
                        })

                        if (!('error' in claimed))
                            return true

                        natsService!.publish(canonicalResponseSubject, { error: claimed.error })
                        await releaseLease()

                        return false
                    } catch (error) {
                        await releaseLease()

                        throw error
                    }
                }
                const recordAcceptedReferences = async (): Promise<void> => {
                    if (authorizedPromptReferences.references.length === 0)
                        return

                    await PromptReferenceRecentModel.recordAccepted({
                        userId,
                        references: authorizedPromptReferences.references,
                    }).catch(error => warn('Failed to record accepted prompt-reference recents', error))
                }

                if (routedMediaGenerationRequest) {
                    if (!await claimConversation())
                        return

                    await recordAcceptedReferences()
                    infoStr([
                        chalk.cyan('🧬 [AI_INTERACTION]'),
                        ' :: Invoking media generation matrix',
                        ' :: generationRequestId:',
                        chalk.yellow(routedMediaGenerationRequest.generationRequestId),
                        ' :: reasoningCount:',
                        chalk.green(
                            String(routedMediaGenerationRequest.reasoningModelIds.length),
                        ),
                    ])

                    const runMediaGenerationMatrix = async (): Promise<void> => {
                        try {
                            await runWithLease(
                                async () =>
                                    await getLlmModule().processMediaGenerationMatrix({
                                        aiReasoningModels,
                                        aiImageModels,
                                        aiVideoModels,
                                        enableImageGeneration,
                                        imageSize,
                                        videoAspectRatio,
                                        videoResolution,
                                        videoDuration,
                                        canvasVisibleArea,
                                        messages: providerMessages,
                                        capabilityReferences: authorizedPromptReferences.capabilityReferences,
                                        capabilityInputs,
                                        promptReferenceAssetIds: authorizedPromptReferences.assetIds,
                                        mediaBranchCandidateSnapshot: resolvedMediaBranchCandidateSnapshot,
                                        workspaceContextSnapshot: resolvedWorkspaceContextSnapshot,
                                        workspaceId,
                                        placementCanvasId: durableMediaRequest?.placementCanvasId,
                                        aiChatThreadId,
                                        organizationId,
                                        assetLeaseId: lease.leaseId,
                                        assetLeaseHolderId: leaseHolderId,
                                        proseMirrorInitialDoc: authoritativeProseMirrorInitialDoc,
                                        proseMirrorBaseVersion: authoritativeProseMirrorBaseVersion,
                                        videoSourceForExtension: resolvedVideoSourceForExtension,
                                        videoSourceDurationSeconds: resolvedVideoSourceDurationSeconds,
                                        mediaGenerationRequest: {
                                            ...routedMediaGenerationRequest,
                                            ...(routedMediaGenerationRequest.videoOptions
                                                ? {
                                                    videoOptions: {
                                                        ...routedMediaGenerationRequest.videoOptions,
                                                        ...(resolvedVideoSourceForExtension ? { sourceForExtension: resolvedVideoSourceForExtension } : {}),
                                                    },
                                                }
                                                : {}),
                                        },
                                        eventMeta: {
                                            userId,
                                            organizationId,
                                            workspaceId,
                                            aiChatThreadId,
                                            generationRequestId: durableMediaRequest?.generationRequestId
                                                ?? routedMediaGenerationRequest.generationRequestId,
                                        },
                                        ...(providerSafeMediaIntent
                                            ? {
                                                durableGenerationRequestId: durableMediaRequest?.generationRequestId,
                                                durableMediaRuns: durableMediaRequest?.runs,
                                                providerSafeMediaIntent,
                                                mediaReferenceBindings: providerSafeMediaIntent.bindings,
                                            }
                                            : {}),
                                    }),
                            )
                            await AssetModel.updateConversationStateSystem({
                                assetId: conversationAssetId,
                                organizationId,
                                conversation: 'completed',
                                expectedConversation: 'receiving',
                            })
                        } catch (e) {
                            if (AccountRequestContext.current()?.signal.aborted) {
                                await failCancelledConversation()

                                throw e
                            }

                            if (await pauseForBranchAmbiguity(e))
                                return

                            await AssetModel.updateConversationStateSystem({
                                assetId: conversationAssetId,
                                organizationId,
                                conversation: 'failed',
                                expectedConversation: 'receiving',
                            }).catch(() => undefined)
                            await releaseLease()
                            err(`Media generation matrix failed for ${workspaceId}:${aiChatThreadId}:`, e)
                            natsService!.publish(canonicalResponseSubject, { error: e instanceof Error ? e.message : String(e) })
                        }
                    }
                    AccountRequestContext.startDetached(runMediaGenerationMatrix, async error => {
                        await releaseLease()
                        err('Media request admission cancelled:', error)
                    })

                    return
                }

                const [provider, model] = (aiModel as string).split(':')

                try {
                    const aiModelMetaInfo = await AiModel.getAiModel({
                        provider: provider!,
                        model: model!,
                        omitPricing: false,
                    })

                    if (
                        !aiModelMetaInfo
                        || !aiModelMetaInfo.modelVersion
                    ) {
                        err('AI model meta info not found in the database', { aiModel })
                        natsService!.publish(canonicalResponseSubject, { error: `AI model not found: ${aiModel}` })
                        await releaseLease()

                        return
                    }

                    let imageModelMetaInfo: any = null

                    if (routedAiImageModel) {
                        const [imageProvider, imageModel] = (routedAiImageModel as string).split(':')
                        imageModelMetaInfo = await AiModel.getAiModel({
                            provider: imageProvider!,
                            model: imageModel!,
                            omitPricing: false,
                        })

                        if (imageModelMetaInfo)
                            info(`Image model resolved: ${imageProvider}:${imageModel}`)
                        else
                            warn(`Image model not found: ${routedAiImageModel}, proceeding without image routing`)
                    }

                    let videoModelMetaInfo: any = null

                    if (routedAiVideoModel) {
                        const [videoProvider, videoModel] = (routedAiVideoModel as string).split(':')
                        videoModelMetaInfo = await AiModel.getAiModel({
                            provider: videoProvider!,
                            model: videoModel!,
                            omitPricing: false,
                        })

                        if (videoModelMetaInfo)
                            info(`Video model resolved: ${videoProvider}:${videoModel}`)
                        else
                            warn(`Video model not found: ${routedAiVideoModel}, proceeding without video routing`)
                    }

                    const normalizedVideoAspectRatio = normalizeModelOption(videoAspectRatio, videoModelMetaInfo?.videoAspectRatios)
                    const normalizedVideoResolution = normalizeModelOption(videoResolution, videoModelMetaInfo?.videoResolutions)
                    const normalizedVideoDuration = normalizeModelOption(videoDuration, videoModelMetaInfo?.videoDurations)

                    if (!await claimConversation())
                        return

                    await recordAcceptedReferences()

                    const instanceKey = `${workspaceId}:${aiChatThreadId}`

                    infoStr([
                        chalk.cyan('🚀 [AI_INTERACTION]'),
                        ' :: Invoking LLM module in-process',
                        ' :: instanceKey:',
                        chalk.yellow(instanceKey),
                        ' :: provider:',
                        chalk.green(provider!),
                    ])

                    // Fire-and-forget: the LLM module publishes streaming events
                    // directly to NATS as it runs. We do not await here because
                    // NATS message handlers should return quickly so the queue
                    // worker can pick up the next request.
                    const runLlmProcess = async (): Promise<void> => {
                        try {
                            await runWithLease(
                                async () =>
                                    await getLlmModule().process(
                                        instanceKey,
                                        provider as ProviderName,
                                        {
                                            messages: providerMessages,
                                            aiModelMetaInfo,
                                            imageModelMetaInfo,
                                            videoModelMetaInfo,
                                            workspaceId,
                                            aiChatThreadId,
                                            organizationId,
                                            assetLeaseId: lease.leaseId,
                                            assetLeaseHolderId: leaseHolderId,
                                            enableImageGeneration,
                                            imageSize,
                                            videoAspectRatio: routedAiVideoModel ? normalizedVideoAspectRatio : undefined,
                                            videoResolution: routedAiVideoModel ? normalizedVideoResolution : undefined,
                                            videoDurationSeconds: routedAiVideoModel
                                                && normalizedVideoDuration
                                                ? Number(normalizedVideoDuration)
                                                : undefined,
                                            videoSourceForExtension: routedAiVideoModel
                                                ? resolvedVideoSourceForExtension
                                                : undefined,
                                            videoSourceDurationSeconds: routedAiVideoModel
                                                ? resolvedVideoSourceDurationSeconds
                                                : undefined,
                                            capabilityReferences: authorizedPromptReferences.capabilityReferences,
                                            capabilityInputs,
                                            promptReferenceAssetIds: authorizedPromptReferences.assetIds,
                                            mediaBranchCandidateSnapshot: resolvedMediaBranchCandidateSnapshot,
                                            workspaceContextSnapshot: resolvedWorkspaceContextSnapshot,
                                            canvasVisibleArea,
                                            placementCanvasId: durableMediaRequest?.placementCanvasId,
                                            proseMirrorInitialDoc: authoritativeProseMirrorInitialDoc,
                                            proseMirrorBaseVersion: authoritativeProseMirrorBaseVersion,
                                            eventMeta: {
                                                userId,
                                                organizationId,
                                                workspaceId,
                                                aiChatThreadId,
                                                ...(durableMediaRequest ? { generationRequestId: durableMediaRequest.generationRequestId } : {}),
                                            },
                                            ...(providerSafeMediaIntent
                                                ? {
                                                    durableGenerationRequestId: durableMediaRequest?.generationRequestId,
                                                    durableMediaRuns: durableMediaRequest?.runs,
                                                    providerSafeMediaIntent,
                                                    mediaReferenceBindings: providerSafeMediaIntent.bindings,
                                                }
                                                : {}),
                                        },
                                    ),
                            )
                            await AssetModel.updateConversationStateSystem({
                                assetId: conversationAssetId,
                                organizationId,
                                conversation: 'completed',
                                expectedConversation: 'receiving',
                            })
                        } catch (e) {
                            if (AccountRequestContext.current()?.signal.aborted) {
                                await failCancelledConversation()

                                throw e
                            }

                            if (await pauseForBranchAmbiguity(e))
                                return

                            await AssetModel.updateConversationStateSystem({
                                assetId: conversationAssetId,
                                organizationId,
                                conversation: 'failed',
                                expectedConversation: 'receiving',
                            }).catch(() => undefined)
                            await releaseLease()
                            err(`LLM module process failed for ${instanceKey}:`, e)
                            natsService!.publish(canonicalResponseSubject, { error: e instanceof Error ? e.message : String(e) })
                        }
                    }
                    AccountRequestContext.startDetached(runLlmProcess, async error => {
                        await releaseLease()
                        err('Conversation request admission cancelled:', error)
                    })
                } catch (error) {
                    await releaseLease()
                    err('❌ [AI_INTERACTION] handler error:', error)
                    natsService!.publish(canonicalResponseSubject, { error: error instanceof Error ? error.message : String(error) })
                }
            } catch (error) {
                await releaseLease()
                err('❌ [AI_INTERACTION] preflight error:', error)
                rejectSend(error instanceof Error ? error.message : String(error))
            }
        },
        [getNatsSubjectPath(subjects => subjects.AI_INTERACTION_SUBJECTS.CHAT_PIPELINE_RESUME)]: async (data: PipelineResumePayload, _msg: any) => {
            const { workspaceId } = data
            const userId = data.user.userId

            if (
                data.conversationAssetId
                && data.pipelineId
                && data.pipelineId !== data.conversationAssetId
            )
                return { error: 'PIPELINE_CONVERSATION_MISMATCH' }

            const pipelineId = data.conversationAssetId ?? data.pipelineId

            if (!pipelineId)
                return { error: 'PIPELINE_ID_REQUIRED' }

            const workspace = await Workspace.getWorkspace({
                userId,
                workspaceId,
            })

            if (
                !workspace
                || 'error' in workspace
            )
                return { error: workspace?.error || 'WORKSPACE_NOT_FOUND' }

            let responseScopeId = workspaceId

            if (data.conversationAssetId) {
                const organization = await Organization.getOrganization({
                    organizationId: workspace.organizationId,
                    userId,
                })

                if ('error' in organization)
                    return { error: 'ORGANIZATION_ACCESS_DENIED' }

                const requester = createAssetRequesterForWorkspaceUser(
                    workspace,
                    userId,
                    true,
                )
                const conversation = await AssetModel.get({
                    assetId: data.conversationAssetId,
                    requester,
                })

                if (
                    'error' in conversation
                    || !conversation.documents.conversation
                    || !isAssetAvailableInWorkspaceScope(conversation, workspace)
                )
                    return { error: 'CONVERSATION_ASSET_NOT_FOUND' }

                if (conversation.conversationRuntime !== undefined)
                    return { error: 'CONVERSATION_TRANSCRIPT_IS_SERVER_MANAGED' }

                responseScopeId = conversation.organizationId
            }

            const liveSubject = ensureAiInteractionEventRelay({
                userId,
                scopeId: responseScopeId,
                pipelineId,
                workspaceId,
            })

            const localStreamSeq = Number.isSafeInteger(data.localStreamSeq)
                && data.localStreamSeq! >= 0
                ? data.localStreamSeq!
                : 0
            const maxMessages = Number.isSafeInteger(data.maxMessages)
                && data.maxMessages! > 0
                ? Math.min(data.maxMessages!, 10000)
                : 1000
            const result = await PipelineEventLog.fromSingleton().replayPipelineEvents({
                workspaceId,
                pipelineId,
                startStreamSeq: Math.max(1, localStreamSeq + 1),
                maxMessages,
            })

            return {
                ...result,
                liveSubject,
                events: result.events.filter(event => event.streamSequence > localStreamSeq),
            }
        },
        [getNatsSubjectPath(subjects => subjects.AI_INTERACTION_SUBJECTS.CHAT_STOP_MESSAGE)]: async (data: any, _msg: any) => {
            const {
                workspaceId,
                conversationAssetId,
                generationRequestId,
            } = data as {
                user: { userId: string }
                workspaceId: string
                conversationAssetId: string
                generationRequestId?: string
            }

            const workspace = await Workspace.getWorkspace({
                workspaceId,
                userId: data.user.userId,
            })

            if ('error' in workspace)
                return workspace

            if (!canEditWorkspace(workspace.accessLevel))
                return { error: 'PERMISSION_DENIED' }

            const organization = await Organization.getOrganization({
                organizationId: workspace.organizationId,
                userId: data.user.userId,
            })

            if ('error' in organization)
                return { error: 'ORGANIZATION_ACCESS_DENIED' }

            const requester = createAssetRequesterForWorkspaceUser(
                workspace,
                data.user.userId,
                true,
            )
            const conversation = await AssetModel.get({
                assetId: conversationAssetId,
                requester,
            })

            if (
                'error' in conversation
                || !conversation.documents.conversation
                || !isAssetAvailableInWorkspaceScope(conversation, workspace)
            )
                return { error: 'CONVERSATION_ASSET_NOT_FOUND' }

            if (conversation.conversationRuntime !== undefined)
                return { error: 'CONVERSATION_TRANSCRIPT_IS_SERVER_MANAGED' }

            const holderId = `ai-stop:${uuid()}`
            const lease = await AssetModel.acquireLease({
                assetId: conversationAssetId,
                workspaceId,
                holderId,
                requester,
                legacyConversation: true,
            })

            if ('error' in lease)
                return lease

            const release = AccountRequestContext.prepareCleanup(async () => {
                await AssetModel.releaseLease({
                    assetId: conversationAssetId,
                    workspaceId,
                    holderId,
                    leaseId: lease.leaseId,
                }).catch(() => undefined)
            })
            const instanceKey = `${workspaceId}:${conversationAssetId}`

            infoStr([
                chalk.yellow('🛑 [AI_INTERACTION]'),
                ' :: Stopping LLM workflow',
                ' :: instanceKey:',
                chalk.red(instanceKey),
            ])

            try {
                if (generationRequestId) {
                    const request = await MediaGenerationRequestModel.getAuthorized({
                        generationRequestId,
                        workspaceId,
                        userId: data.user.userId,
                    })

                    if (
                        'error' in request
                        && request.error !== 'NOT_FOUND'
                    )
                        return request

                    const activeRequest = 'error' in request ? undefined : request

                    if (
                        activeRequest
                        && activeRequest.conversationAssetId !== conversationAssetId
                    )
                        return { error: 'MEDIA_REQUEST_NOT_FOUND' }

                    const llmModule = getLlmModule()
                    const [matrixStopResult, workflowStopResult, durableCancellationResult] = await Promise.allSettled([
                        llmModule.stopMediaGenerationMatrix({
                            workspaceId,
                            aiChatThreadId: conversationAssetId,
                            generationRequestId,
                            ...(activeRequest?.placementCanvasId ? { placementCanvasId: activeRequest.placementCanvasId } : {}),
                        }),
                        llmModule.stop(instanceKey),
                        activeRequest ? new MediaGenerationRequestService().cancelCurrent({
                            generationRequestId,
                            workspaceId,
                            userId: data.user.userId,
                        }) : undefined,
                    ])

                    if (matrixStopResult.status === 'rejected')
                        err(`Failed to stop media generation request ${generationRequestId}:`, matrixStopResult.reason)

                    if (workflowStopResult.status === 'rejected')
                        err(`Failed to stop conversation workflow ${instanceKey}:`, workflowStopResult.reason)

                    if (durableCancellationResult.status === 'rejected')
                        warn(
                            `Failed to persist cancellation for media generation request ${generationRequestId}: ${String(durableCancellationResult.reason)}`,
                        )

                    try {
                        const cancelled = durableCancellationResult.status === 'fulfilled' ? durableCancellationResult.value : undefined
                        const canvasGeometry = cancelled?.conversationAssetId === conversationAssetId
                            ? await withMediaGenerationCanvas(
                                cancelled,
                                () => removeMediaGenerationRequestFromCanvas({
                                    workspaceId,
                                    generationRequestId,
                                    conversationAssetId,
                                    requester,
                                }),
                            )
                            : undefined

                        try {
                            await AssetModel.updateConversationStateSystem({
                                assetId: conversationAssetId,
                                organizationId: conversation.organizationId,
                                conversation: 'paused',
                            })
                        } catch (error) {
                            err(`Failed to pause stopped conversation ${conversationAssetId}:`, error)
                        }

                        return {
                            status: 'stopped',
                            generationRequestId,
                            ...(canvasGeometry ? { canvasGeometry } : {}),
                        }
                    } catch (error) {
                        err(`Failed to remove stopped generation request ${generationRequestId}:`, error)

                        return { error: error instanceof Error ? error.message : String(error) }
                    }
                }

                try {
                    await getLlmModule().stop(instanceKey)
                    await getLlmModule().stopMediaGenerationMatrix({
                        workspaceId,
                        aiChatThreadId: conversationAssetId,
                    })
                    await AssetModel.updateConversationStateSystem({
                        assetId: conversationAssetId,
                        organizationId: conversation.organizationId,
                        conversation: 'paused',
                    })

                    return { status: 'stopped' }
                } catch (error) {
                    err(`Failed to stop ${instanceKey}:`, error)

                    return { error: error instanceof Error ? error.message : String(error) }
                }
            } finally {
                await release()
            }
        }
    },
)

export const startAiInteractionCanvasRegeneration = async ({
    original,
    generation,
    prompt,
    sourceNodeIds,
    resumePayload,
    admit,
}: {
    original: MediaGenerationRequest
    generation: AiInteractionMediaGenerationRequest
    prompt: unknown
    sourceNodeIds: string[]
    resumePayload: Record<string, unknown>
    admit: <T>(write: () => Promise<T>) => Promise<T>
}): Promise<MediaGenerationRequest> => {
    const parsed = parseProseMirrorJsonContent(prompt)

    if (parsed?.type !== aiUserMessageNodeType)
        throw new Error('CANVAS_REGENERATION_ORIGINAL_PROMPT_UNAVAILABLE')

    const handler = aiInteractionSubjects.find(item => item.subject === AI_INTERACTION_SUBJECTS.CHAT_SEND_MESSAGE)

    if (!handler)
        throw new Error('CANVAS_REGENERATION_UNAVAILABLE')

    const canvasId = currentCanvasId(original.workspaceId)

    if (!canvasId)
        throw new Error('CANVAS_REQUIRED')

    const payload = {
        ...resumePayload,
        user: { userId: original.userId },
        workspaceId: original.workspaceId,
        canvasId,
        placementCanvasId: canvasId,
        organizationId: original.organizationId,
        conversationAssetId: original.conversationAssetId,
        generationRequestId: generation.generationRequestId,
        aiReasoningModels: generation.reasoningModelIds,
        aiImageModels: generation.imageModelIds,
        aiVideoModels: generation.videoModelIds,
        mediaGenerationRequest: generation,
    }
    frozenRegenerationInputs.set(
        payload,
        {
            prompt: parsed,
            sourceNodeIds,
            admit,
        },
    )

    try {
        await handler.handler(payload, undefined)
    } finally {
        frozenRegenerationInputs.delete(payload)
    }

    const result = await MediaGenerationRequestModel.getAuthorized({
        generationRequestId: generation.generationRequestId,
        workspaceId: original.workspaceId,
        userId: original.userId,
    })

    if ('error' in result)
        throw new Error('CANVAS_REGENERATION_ADMISSION_FAILED')

    return result
}

export const resumeAiInteractionMediaGenerationRequest = async ({
    request,
    user,
}: {
    request: MediaGenerationRequest
    user: {
        userId: string
    }
}): Promise<void> => {
    if (
        request.status !== 'submitted'
        || request.unresolvedBindings.length > 0
    )
        throw new Error('MEDIA_REQUEST_NOT_RESUMABLE')

    const checkpoint = await new MediaGenerationRequestService().getCheckpoint(request)
    const configuration = checkpoint.configuration as {
        resumePayload?: Record<string, unknown>
        serverRegenerationSourceNodeIds?: string[]
    }

    if (!configuration.resumePayload)
        throw new Error('MEDIA_REQUEST_RESUME_PAYLOAD_MISSING')

    const subscription = aiInteractionSubjects.find(candidate => candidate.subject === AI_INTERACTION_SUBJECTS.CHAT_SEND_MESSAGE)

    if (!subscription)
        throw new Error('MEDIA_REQUEST_RESUME_HANDLER_MISSING')

    const payload = {
        ...configuration.resumePayload,
        organizationId: request.organizationId,
        workspaceId: request.workspaceId,
        canvasId: request.placementCanvasId ?? configuration.resumePayload.canvasId,
        placementCanvasId: request.placementCanvasId,
        conversationAssetId: request.conversationAssetId,
        user: {
            userId: user.userId,
        },
        resumeGenerationRequestId: request.generationRequestId,
        ...(request.resolvedReferences.find(resolution => resolution.bindingId.startsWith('branch-target-'))
                ? {
                    resolvedBranchTargetAssetId: request.resolvedReferences.find(resolution => resolution.bindingId.startsWith('branch-target-'))!.assetId,
                }
                : {}),
    }
    const prompt = parseProseMirrorJsonContent(checkpoint.promptDocument)

    if (prompt?.type === aiUserMessageNodeType)
        frozenRegenerationInputs.set(
            payload,
            {
                prompt,
                sourceNodeIds: configuration.serverRegenerationSourceNodeIds ?? [],
            },
        )

    try {
        await subscription.handler(payload, undefined)
    } finally {
        frozenRegenerationInputs.delete(payload)
    }
}
