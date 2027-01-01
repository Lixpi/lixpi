import {
    createHash,
    randomUUID,
    type Hash,
} from 'node:crypto'
import {
    stateForApplication,
    type MediaCapabilityView,
    type MediaLineagePlanInput,
    type MediaStateInput,
} from '@lixpi/agent-runtime/media/application'
import {
    type MediaWorkflowData,
} from '@lixpi/agent-runtime/media/contract'
import {
    type AiModelMetaInfo,
    type ProviderState,
} from '@lixpi/agent-runtime/media/graph/state'
import {
    MEDIA_TRANSFER_CHUNK_BYTES,
    MEDIA_TRANSFER_MAX_BYTES,
    type MediaPublisherCallback,
} from '@lixpi/agent-runtime/media/publishing'
import {
    type RunnerInferenceCallback,
} from '@lixpi/agent-runtime/wire'
import {
    getAttachedCapabilityModelTools,
    getStandingCapabilityModelTools,
} from '@lixpi/capability-system/backend'
import {
    PROVIDER_NAMES,
    type AiModel,
    type AiModelId,
    type CapabilityGenerationTrace,
    type MediaBranchLineagePlan,
    type MediaGenerationRunMeta,
    type ProviderName,
} from '@lixpi/constants'
import {
    type default as NatsService,
} from '@lixpi/nats-service'
import {
    type MeteredModality,
    type ProviderUsageClient,
} from '@lixpi/usage-reporter'
import { AccountRequestContext } from '../services/account-request-context.ts'
import { MediaGenerationRequestService } from '../services/media-generation-request-service.ts'
import {
    ensurePendingGeneratedAssets,
    resolveInheritedGenerationSeed,
    settleGeneratedAssetComposition,
    type GeneratedAssetPublicationCheck,
} from '../services/generated-asset-storage.ts'
import { getCapabilityDispatcher } from '../capability-system/capability-runtime.ts'
import {
    CapabilityModelToolExecutor,
    shouldExposeCapabilityModelTools,
} from '../capability-system/capability-model-tool-executor.ts'
import {
    executeRequiredCapabilitiesForState,
    resolveCapabilitiesForState,
} from '../capability-system/capability-state-resolver.ts'
import {
    discardPendingCapabilityOutputsForState,
    finalizePendingCapabilityOutputsForState,
} from '../capability-system/capability-output-finalizer.ts'
import AiModelModel from '../models/ai-model.ts'
import MediaGenerationRequestModel, { buildMediaGenerationPublicationFence } from '../models/media-generation-request.ts'
import { conversationPayloadHash } from './agent/conversation-protocol.ts'
import {
    type ConversationRunScope,
} from './agent/conversation-graph-driver.ts'
import { resolveWorkspaceContext } from './graph/workspace-context-resolver.ts'
import {
    resolveCapabilityOutputMediaRuns,
    resolveDurableMediaRuns,
} from './lineage/capability-output-media-runs.ts'
import { MediaBranchLineagePlanner } from './lineage/media-branch-lineage-planner.ts'
import { MediaPublishingAuthority } from './media-publishing-authority.ts'
import { MediaUsageAuthority } from './media-usage-authority.ts'
import { callStructuredVlm } from './structured-vlm/structured-vlm-client.ts'
import { resolveImageUrls } from './utils/attachments.ts'
import { runWithRunnerInferenceAuthority } from './agent/runner-inference-dispatch.ts'
import { workspaceAccessResolver } from '../services/workspace-tree.ts'
import { canEditWorkspace } from '../services/workspace-navigation/access.ts'

type Scope = {
    accepted: MediaWorkflowData
    userId: string
    placementCanvasId?: string
    assetLeaseId?: string
    assetLeaseHolderId?: string
    proseMirrorInitialDoc?: object
    proseMirrorBaseVersion?: number
    inference: ConversationRunScope
}

type CapabilityHandles = Pick<ProviderState,
    | 'resolvedCapabilityPlan'
    | 'capabilityMediaExecutionPlan'
    | 'pendingCapabilityOutputFinalizations'
    | 'capabilityOutputAssetIds'
    | 'capabilityOutputMediaAssetIds'
    | 'capabilityReferenceImages'
    | 'capabilityToolResults'
>

type ExtensionTransfer = {
    transferId: string
    byteLength: number
    offset: number
    reading: boolean
    remaining?: Uint8Array
    reader: ReadableStreamDefaultReader<Uint8Array>
    hash: Hash
    digest: string
}

const scopeDenied = () => new Error('MEDIA_WORKFLOW_APPLICATION_SCOPE_DENIED')
const modelId = (model: {
    provider: string
    model: string
}): AiModelId => `${model.provider}:${model.model}` as AiModelId

const selectedModels = (data: MediaWorkflowData): Record<MeteredModality, AiModelId[]> => {
    const request = data.mediaGenerationRequest
    const axis = (
        selected: AiModelId[] | undefined,
        resolved: AiModelId[] | undefined,
        profile: AiModelMetaInfo | undefined,
    ): AiModelId[] => [...new Set([
        ...selected ?? [],
        ...resolved ?? [],
        ...(profile?.provider
            && profile.model
            ? [modelId(profile)]
            : []),
    ])]

    return {
        tokens: axis(
            data.aiReasoningModels,
            request?.reasoningModelIds,
            data.aiModelMetaInfo,
        ),
        image: axis(
            data.aiImageModels,
            request?.imageModelIds,
            data.imageModelMetaInfo,
        ),
        video: axis(
            data.aiVideoModels,
            request?.videoModelIds,
            data.videoModelMetaInfo,
        ),
    }
}

// Captures one accepted media request. The runner can change inference output,
// but application identity, source grants and executable Capability handles
// originate here and never come from worker-supplied state.
export class MediaWorkflowAuthority {
    private readonly allowedModels: Set<AiModelId>
    private readonly modelAxes: Record<MeteredModality, AiModelId[]>
    private readonly profiles = new Map<AiModelId, AiModelMetaInfo>()
    private readonly catalog = new Map<AiModelId, AiModel>()
    private readonly assets = new Set<string>()
    private readonly generatedAssets = new Set<string>()
    private readonly capabilityMediaAssets = new Set<string>()
    private readonly imageUrls = new Set<string>()
    private readonly requests = new Set<string>()
    private readonly lineages = new Map<string, MediaBranchLineagePlan>()
    private readonly plans = new Map<string, CapabilityHandles>()
    private readonly strategyGrants = new Set<string>()
    private readonly finishedOutputs = new Set<string>()
    private readonly publishers: MediaPublishingAuthority
    private readonly usage: MediaUsageAuthority
    private readonly requestService = new MediaGenerationRequestService()
    private readonly planner = new MediaBranchLineagePlanner()
    private readonly cleanup: () => Promise<void>
    private extension?: ExtensionTransfer
    private extensionOpening = false
    private candidateSnapshot: ProviderState['mediaBranchCandidateSnapshot']
    private workspaceSnapshot: ProviderState['workspaceContextSnapshot']

    constructor(
        private readonly nats: NatsService,
        private readonly scope: Scope,
        providerUsage?: ProviderUsageClient,
    ) {
        const data = scope.accepted
        this.modelAxes = selectedModels(data)
        this.allowedModels = new Set(
            Object.values(this.modelAxes).flat(),
        )
        this.candidateSnapshot = data.mediaBranchCandidateSnapshot
        this.workspaceSnapshot = data.workspaceContextSnapshot

        for (const model of [data.aiModelMetaInfo, data.imageModelMetaInfo, data.videoModelMetaInfo])
            if (model?.modelVersion)
                this.profiles.set(
                    modelId(model),
                    model,
                )

        for (const id of [data.mediaGenerationRequest?.generationRequestId, data.durableGenerationRequestId, data.generationRun?.generationRequestId, data.eventMeta?.generationRequestId])
            if (
                typeof id === 'string'
                && id
            )
                this.requests.add(id)

        for (const id of data.promptReferenceAssetIds ?? [])
            this.assets.add(id)

        this.admitReferences(data)
        this.publishers = new MediaPublishingAuthority(
            nats,
            {
                organizationId: data.organizationId,
                workspaceId: data.workspaceId,
                conversationAssetId: data.aiChatThreadId,
                placementCanvasId: scope.placementCanvasId,
                assetLeaseId: scope.assetLeaseId,
                assetLeaseHolderId: scope.assetLeaseHolderId,
                proseMirrorInitialDoc: scope.proseMirrorInitialDoc,
                proseMirrorBaseVersion: scope.proseMirrorBaseVersion,
                assertRun: run => this.assertRun(run),
                assertLineage: plan => this.assertLineage(plan),
                assertRequest: id => this.assertRequest(id),
                assertAsset: id => this.assertAsset(id),
                assertCurrent: this.assertOutputCurrent,
            },
        )
        this.usage = new MediaUsageAuthority(
            providerUsage,
            {
                orgId: data.organizationId,
                userId: scope.userId,
                workspaceId: data.workspaceId,
            },
            (version, modality) => this.modelAxes[modality]?.some(id => this.profiles.get(id)?.modelVersion === version) ?? false,
        )
        this.cleanup = AccountRequestContext.prepareCleanup(async () => {
            await this.closeExtension()
            const pending = new Map(
                [...this.plans.values()].flatMap(
                    handle => (handle.pendingCapabilityOutputFinalizations ?? []).map(output => [output.capabilityRunId, output] as const),
                ),
            )
            await discardPendingCapabilityOutputsForState(
                {
                    ...data,
                    eventMeta: {
                        ...data.eventMeta,
                        userId: scope.userId,
                        organizationId: data.organizationId,
                    },
                    pendingCapabilityOutputFinalizations: [...pending.values()].filter(output => !this.finishedOutputs.has(output.capabilityRunId)),
                } as ProviderState,
            )
            await this.publishers.cleanup()
            await this.usage.releaseUnused()
        })
    }

    readonly assertCurrent = async (): Promise<void> => {
        AccountRequestContext.assertActive()
        this.scope.inference.signal.throwIfAborted()
        const access = await workspaceAccessResolver().resolve({
            userId: this.scope.userId,
            workspaceId: this.scope.accepted.workspaceId,
        })

        if (
            access.status !== 'granted'
            || !canEditWorkspace(access.grant.accessLevel)
            || access.workspace.organizationId !== this.scope.accepted.organizationId
        )
            throw scopeDenied()

        AccountRequestContext.assertActive()
        this.scope.inference.signal.throwIfAborted()
    }

    readonly abandon = async (): Promise<void> => await this.cleanup()

    private readonly assertOutputCurrent: GeneratedAssetPublicationCheck = async () => {
        await this.assertCurrent()
        const data = this.scope.accepted
        const generationRequestId = data.durableGenerationRequestId ?? data.mediaGenerationRequest?.generationRequestId

        if (generationRequestId) {
            const request = await MediaGenerationRequestModel.get({
                generationRequestId,
                workspaceId: data.workspaceId,
            })

            if (
                !request
                || request.organizationId !== data.organizationId
                || request.conversationAssetId !== data.aiChatThreadId
                || request.status === 'cancelled'
            )
                throw scopeDenied()

            this.scope.inference.signal.throwIfAborted()
            AccountRequestContext.assertActive()

            return buildMediaGenerationPublicationFence(request)
        }
    }

    readonly apply = async (callback: RunnerInferenceCallback): Promise<unknown> => {
        switch (callback.operation) {
            case 'media-model':
                return await this.readModel(callback.modelId)
            case 'media-resolve-images':
                this.assertImageContent(callback.content)

                return await resolveImageUrls(callback.content, this.nats)
            case 'media-read-extension':
                return await this.readExtension(callback.reference)
            case 'media-read-extension-part':
                return await this.readExtensionPart(callback.transferId, callback.offset)
            case 'media-branch-vlm': {
                const profile = this.branchProfile(callback.input.provider, callback.input.modelVersion)

                for (const item of callback.input.userMessages)
                    this.assertImageContent(item.content)

                return await runWithRunnerInferenceAuthority(
                    this.scope.inference.authority,
                    async () => await callStructuredVlm({
                        ...callback.input,
                        inferenceCapabilities: profile.inferenceCapabilities,
                        maxTokens: Math.min(profile.maxCompletionSize ?? 4096, 4096),
                        maxOutputTokensCeiling: profile.maxCompletionSize,
                        natsService: this.nats,
                        usageIdentity: {
                            organizationId: this.scope.accepted.organizationId,
                            userId: this.scope.userId,
                            workspaceId: this.scope.accepted.workspaceId,
                        },
                        abortSignal: this.scope.inference.signal,
                    }),
                )
            }
            case 'media-byteplus-subjects':
                return await this.bytePlusSubjects(callback)
            case 'media-state':
                return await this.prepare(callback)
            case 'media-capability-tool': {
                const state = await this.state(callback.state)
                let trace: CapabilityGenerationTrace | undefined
                const tool = new CapabilityModelToolExecutor(
                    state,
                    getCapabilityDispatcher(),
                    { onGenerationTrace: value => void (trace = value) },
                )
                const result = await tool.execute(callback.tool, this.scope.inference.signal)

                return {
                    result: result.result,
                    patch: this.project(state),
                    trace,
                }
            }
            case 'media-capability-strategy-plan': {
                const plan = this.plans.get(callback.handle)?.capabilityMediaExecutionPlan

                if (
                    !plan
                    || !callback.run
                )
                    throw scopeDenied()

                this.assertRun(callback.run)
                this.strategyGrants.add(
                    conversationPayloadHash([callback.handle, callback.run]),
                )

                return plan
            }
            case 'media-capability-composition': {
                this.assertRun(callback.run)
                const handle = this.plans.get(callback.handle)
                const capability = handle?.capabilityToolResults?.find(
                    output => output.runId === handle?.capabilityMediaExecutionPlan?.capabilityRunId,
                )

                if (
                    !callback.run.lineageAssignment?.assetId
                    || !this.strategyGrants.has(
                        conversationPayloadHash([callback.handle, callback.run]),
                    )
                    || capability?.capabilityId !== callback.composition.capabilityId
                )
                    throw scopeDenied()

                for (const id of callback.composition.sourceAssetIds)
                    this.assertAsset(id)

                await this.assertOutputCurrent()
                await settleGeneratedAssetComposition({
                    generationRun: callback.run,
                    composition: callback.composition,
                    assertCurrent: this.assertOutputCurrent,
                })

                return undefined
            }
            case 'media-plan-lineage':
                return await this.planLineage(callback.plan)
            case 'media-bind-lineage':
                return await this.bindLineage(callback.lineage, callback.state)
            case 'media-output-runs':
                for (const id of callback.assetIds)
                    if (!this.capabilityMediaAssets.has(id))
                        throw scopeDenied()

                return await resolveCapabilityOutputMediaRuns(callback.assetIds)
            case 'media-status':
                this.assertRunIdentity(callback.run)

                return await this.requestService.recordRunStatus({
                    ...callback.run,
                    workspaceId: this.scope.accepted.workspaceId,
                })
            case 'media-progress':
                this.assertRunIdentity(callback.run)

                return await this.requestService.recordRunProgress({
                    ...callback.run,
                    workspaceId: this.scope.accepted.workspaceId,
                })
            case 'media-fail-requests':
                this.assertRequest(callback.generationRequestId)

                return await this.requestService.failUnfinishedRuns({
                    generationRequestId: callback.generationRequestId,
                    workspaceId: this.scope.accepted.workspaceId,
                    ...(callback.detail === 'AI generation could not be authorized. Please try again or contact your organization administrator.' && { detail: callback.detail }),
                })
            case 'media-seed':
                this.assertGeneratedAsset(callback.assetId)

                return await resolveInheritedGenerationSeed(callback)
            case 'media-authorize':
                return await this.usage.authorize(callback.request)
            case 'media-submitted':
                return this.usage.submitted(
                    callback.workflowId,
                    callback.model,
                    callback.modality,
                    callback.authorizationId,
                )
            case 'media-record-usage':
                return await this.usage.record(callback.record)
            case 'media-complete-usage':
                return await this.usage.complete(callback.request)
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
                return await this.publishers.apply(callback satisfies MediaPublisherCallback)
            case 'inference-result':
                if (callback.result.operation === 'media-workflow') {
                    if (!['completed', 'branch-ambiguous'].includes(callback.result.value?.status))
                        throw scopeDenied()

                    if (callback.result.value.status === 'branch-ambiguous') for (const id of callback.result.value.candidateAssetIds)
                        this.assertAsset(id)

                    return undefined
                }

                throw scopeDenied()
            default:
                throw scopeDenied()
        }
    }

    private async readModel(id: AiModelId): Promise<AiModel> {
        if (!this.allowedModels.has(id))
            throw scopeDenied()

        const saved = this.catalog.get(id)

        if (saved)
            return saved

        const [provider, ...parts] = id.split(':')
        const model = await AiModelModel.getAiModel({
            provider,
            model: parts.join(':'),
            omitPricing: false,
        })

        if (
            !model?.modelVersion
            || modelId(model) !== id
        )
            throw new Error('MEDIA_WORKFLOW_MODEL_UNAVAILABLE')

        this.profiles.set(id, model)
        this.catalog.set(id, model)

        return model
    }

    private async bytePlusSubjects(callback: Extract<RunnerInferenceCallback, { operation: 'media-byteplus-subjects' }>): Promise<{
        assetUris: string[]
        missingAssetIds: string[]
    }> {
        if (
            !this.modelAxes.video.some(id => id.startsWith('BytePlus:'))
            || (callback.run && !callback.run.mediaModelId.startsWith('BytePlus:'))
        )
            throw scopeDenied()

        const assetUris: string[] = []
        const missingAssetIds: string[] = []
        const accountScope = process.env.BYTEPLUS_ACCOUNT_SCOPE

        for (const binding of this.scope.accepted.providerSafeMediaIntent?.bindings ?? []) {
            if (!['self', 'authorized-real-person'].includes(binding.subjectIdentity.classification))
                continue

            const verification = binding.subjectIdentity.providerVerifications.find(
                value => value.provider === 'BytePlus'
                    && Boolean(accountScope) && value.providerAccountScope === accountScope
                    && value.status === 'valid' && (!value.expiresAt || value.expiresAt > Date.now()),
            )

            if (verification)
                assetUris.push(`asset://${verification.subjectHandle}`)
            else
                missingAssetIds.push(binding.assetId)
        }

        if (
            callback.pauseIfMissing
            && missingAssetIds.length
        ) {
            if (
                !callback.run
                || callback.run.generationRequestId !== this.scope.accepted.durableGenerationRequestId
            )
                throw scopeDenied()

            this.assertRunIdentity(callback.run)
            await this.requestService.requireProviderVerification({
                ...callback.run,
                workspaceId: this.scope.accepted.workspaceId,
                assetIds: missingAssetIds,
            })
        }

        return {
            assetUris,
            missingAssetIds,
        }
    }

    private async readExtension(reference: string): Promise<Pick<ExtensionTransfer, 'transferId' | 'byteLength'> | null> {
        if (
            !reference
            || reference !== this.scope.accepted.videoSourceForExtension
            || this.extension
            || this.extensionOpening
        )
            throw scopeDenied()

        const source = /^nats-obj:\/\/([^/]+)\/(.+)$/u.exec(reference)

        if (!source)
            return null

        this.extensionOpening = true
        const signal = this.scope.inference.signal

        try {
            const info = await this.nats.getObjectInfo(source[1]!, source[2]!)
            signal.throwIfAborted()

            if (
                !info
                || info.deleted
            )
                return null

            if (
                !Number.isSafeInteger(info.size)
                || info.size < 1
                || info.size > MEDIA_TRANSFER_MAX_BYTES
                || typeof info.digest !== 'string'
                || !/^SHA-256=[A-Za-z0-9_+/-]{43}=?$/u.test(info.digest)
            )
                throw scopeDenied()

            const stream = await this.nats.getObjectStream(source[1]!, source[2]!)

            if (!stream)
                return null

            const transferId = randomUUID()
            this.extension = {
                transferId,
                byteLength: info.size,
                offset: 0,
                reading: false,
                reader: stream.getReader(),
                hash: createHash('sha256'),
                digest: Buffer.from(
                    info.digest.slice('SHA-256='.length),
                    'base64url',
                ).toString('hex'),
            }

            if (signal.aborted) {
                await this.closeExtension()
                signal.throwIfAborted()
            }

            signal.addEventListener(
                'abort',
                this.stopExtension,
                { once: true },
            )

            return {
                transferId,
                byteLength: info.size,
            }
        } finally {
            this.extensionOpening = false
        }
    }

    private async readExtensionPart(
        transferId: string,
        offset: number,
    ): Promise<string> {
        const transfer = this.extension

        if (
            transfer?.transferId !== transferId
            || transfer.reading
            || transfer.offset !== offset
        )
            throw scopeDenied()

        transfer.reading = true
        const signal = this.scope.inference.signal
        const length = Math.min(MEDIA_TRANSFER_CHUNK_BYTES, transfer.byteLength - offset)
        const bytes = Buffer.allocUnsafe(length)
        let written = 0

        try {
            while (written < length) {
                signal.throwIfAborted()
                const part = transfer.remaining ?? (await transfer.reader.read()).value

                if (!part)
                    throw scopeDenied()

                const copied = Math.min(length - written, part.byteLength)
                bytes.set(
                    part.subarray(0, copied),
                    written,
                )
                written += copied
                transfer.remaining = copied < part.byteLength ? part.subarray(copied) : undefined
            }

            signal.throwIfAborted()
            transfer.hash.update(bytes)
            transfer.offset += length

            if (transfer.offset === transfer.byteLength) {
                if (
                    transfer.remaining
                    || !(await transfer.reader.read()).done
                    || transfer.hash.digest('hex') !== transfer.digest
                )
                    throw scopeDenied()

                await this.closeExtension()
            }

            return bytes.toString('base64')
        } catch (error) {
            await this.closeExtension()

            throw error
        } finally {
            transfer.reading = false
        }
    }

    private readonly stopExtension = (): void => void this.closeExtension()

    private async closeExtension(): Promise<void> {
        const transfer = this.extension
        this.extension = undefined
        this.scope.inference.signal.removeEventListener('abort', this.stopExtension)

        if (!transfer)
            return

        try {
            await transfer.reader.cancel()
        } catch {
            // An errored native Object Store stream rejects cancellation too.
        } finally {
            transfer.reader.releaseLock()
        }
    }

    private branchProfile(
        provider: string,
        modelVersion: string,
    ): AiModelMetaInfo {
        for (const id of this.modelAxes.tokens) {
            const profile = this.profiles.get(id)

            if (
                profile?.provider === provider
                && profile.modelVersion === modelVersion
            )
                return profile
        }

        throw scopeDenied()
    }

    private assertImageContent(content: unknown): void {
        if (!Array.isArray(content))
            return

        for (const part of content) {
            const url = part?.image_url

            if (
                (part?.type === 'image_url' || part?.type === 'input_image')
                && typeof url !== 'string'
            )
                throw scopeDenied()

            if (
                typeof url === 'string'
                && !url.startsWith('data:image/')
                && !this.imageUrls.has(url)
            )
                throw scopeDenied()
        }
    }

    private admitReferences(state: MediaStateInput): void {
        for (const candidate of state.mediaBranchCandidateSnapshot?.candidates ?? []) {
            this.assets.add(candidate.assetId)
            this.imageUrls.add(candidate.imageUrl)
        }

        for (const item of state.messages ?? [])
            if (Array.isArray(item.content)) for (const content of item.content)
                if (typeof content.image_url === 'string')
                    this.imageUrls.add(content.image_url)

        for (const url of [...(state.capabilityReferenceImages ?? []), ...(state.referenceImages ?? []), ...(state.videoReferenceImages ?? [])])
            this.imageUrls.add(url)

        if (state.videoFirstFrameImage)
            this.imageUrls.add(state.videoFirstFrameImage)
    }

    private async state(input: MediaStateInput): Promise<ProviderState> {
        const data = this.scope.accepted

        for (const message of input.messages ?? [])
            this.assertImageContent(message.content)

        this.assertImageContent(
            [
                ...(input.referenceImages ?? []),
                ...(input.videoReferenceImages ?? []),
                ...(input.capabilityReferenceImages ?? []),
                ...(input.videoFirstFrameImage ? [input.videoFirstFrameImage] : []),
            ].map(
                image_url => ({
                    type: 'image_url',
                    image_url,
                }),
            ),
        )
        const handle = input.mediaCapability && this.plans.get(input.mediaCapability.handle)

        if (
            input.mediaCapability
            && !handle
        )
            throw scopeDenied()

        const run = input.generationRun

        if (run)
            this.assertRun(run)

        const reasoningId = run?.reasoningModelId
            ?? (input.aiModelMetaInfo ? modelId(input.aiModelMetaInfo) : this.modelAxes.tokens[0])

        if (
            reasoningId
            && !this.modelAxes.tokens.includes(reasoningId)
        )
            throw scopeDenied()

        const profile = reasoningId ? (this.profiles.get(reasoningId) ?? (await this.readModel(reasoningId))) : undefined
        const provider = profile?.provider as ProviderName | undefined

        if (
            provider
            && !PROVIDER_NAMES.includes(provider)
        )
            throw scopeDenied()

        const image = await this.optionalProfile(input.imageModelMetaInfo ?? data.imageModelMetaInfo, 'image')
        const video = await this.optionalProfile(input.videoModelMetaInfo ?? data.videoModelMetaInfo, 'video')

        return {
            ...input,
            resolvedCapabilityPlan: handle?.resolvedCapabilityPlan,
            capabilityMediaExecutionPlan: handle?.capabilityMediaExecutionPlan,
            pendingCapabilityOutputFinalizations: handle?.pendingCapabilityOutputFinalizations?.filter(
                output => !this.finishedOutputs.has(output.capabilityRunId),
            ),
            capabilityOutputAssetIds: handle?.capabilityOutputAssetIds,
            capabilityOutputMediaAssetIds: handle?.capabilityOutputMediaAssetIds,
            capabilityReferenceImages: handle?.capabilityReferenceImages ?? data.capabilityReferenceImages,
            capabilityToolResults: handle?.capabilityToolResults,
            resolvedImageGenerationReferences: undefined,
            imageReferenceAdaptation: undefined,
            provider,
            aiModelMetaInfo: profile,
            modelVersion: profile?.modelVersion,
            maxCompletionSize: data.aiModelMetaInfo
                && reasoningId === modelId(data.aiModelMetaInfo)
                ? data.maxCompletionSize ?? profile?.maxCompletionSize
                : profile?.maxCompletionSize,
            temperature: data.temperature ?? profile?.defaultTemperature,
            reasoningGenerationConfig: data.reasoningGenerationConfig,
            imageModelMetaInfo: image,
            imageModelVersion: image?.modelVersion,
            imageProviderName: image?.provider as ProviderName | undefined,
            imageGenerationConfig: data.imageGenerationConfig,
            videoModelMetaInfo: video,
            videoModelVersion: video?.modelVersion,
            videoProviderName: video?.provider as ProviderName | undefined,
            videoGenerationConfig: data.videoGenerationConfig,
            capabilityInvocationDepth: data.capabilityInvocationDepth,
            workspaceId: data.workspaceId,
            aiChatThreadId: data.aiChatThreadId,
            eventMeta: {
                ...data.eventMeta,
                ...(run && {
                    generationRequestId: run.generationRequestId,
                    reasoningIndex: run.reasoningIndex,
                    reasoningRunId: run.reasoningRunId,
                }),
                userId: this.scope.userId,
                organizationId: data.organizationId,
                workspaceId: data.workspaceId,
                aiChatThreadId: data.aiChatThreadId,
            },
            capabilityReferences: data.capabilityReferences,
            capabilityInputs: data.capabilityInputs,
            promptReferenceAssetIds: data.promptReferenceAssetIds,
            durableGenerationRequestId: data.durableGenerationRequestId,
            videoSourceForExtension: data.videoSourceForExtension,
            providerSafeMediaIntent: data.providerSafeMediaIntent,
            mediaReferenceBindings: data.mediaReferenceBindings,
            workspaceContextSnapshot: this.workspaceSnapshot,
            mediaBranchCandidateSnapshot: this.candidateSnapshot,
            durableMediaRuns: data.durableMediaRuns,
        } as ProviderState
    }

    private async optionalProfile(
        profile: AiModelMetaInfo | undefined,
        modality: 'image' | 'video',
    ): Promise<AiModelMetaInfo | undefined> {
        if (!profile)
            return undefined

        const id = modelId(profile)

        if (!this.modelAxes[modality].includes(id))
            throw scopeDenied()

        return this.profiles.get(id) ?? (await this.readModel(id))
    }

    private project(state: Partial<ProviderState>): MediaStateInput {
        const sanitized = stateForApplication(state)
        this.admitReferences(sanitized)

        for (const id of [...(state.capabilityOutputAssetIds ?? []), ...(state.capabilityOutputMediaAssetIds ?? [])])
            this.assets.add(id)

        for (const id of state.capabilityOutputMediaAssetIds ?? [])
            this.capabilityMediaAssets.add(id)

        const plan = state.resolvedCapabilityPlan

        if (
            plan
            || state.capabilityMediaExecutionPlan
            || state.pendingCapabilityOutputFinalizations?.length
        ) {
            const handle = randomUUID()
            const view: MediaCapabilityView = {
                handle,
                toolDefinitions: [...getStandingCapabilityModelTools(), ...getAttachedCapabilityModelTools(plan)],
                requiredOnlyOutputIds: plan?.serializable.rootCapabilityIds.filter(id => {
                    const tool = plan.getManifest(id)?.manifest.tool

                    return tool?.executionPolicy === 'model-required' && tool.modelAxisPolicy?.outputMode === 'capability-only'
                }) ?? [],
                mediaKind: state.capabilityMediaExecutionPlan?.kind,
                exposeModelTools: shouldExposeCapabilityModelTools(
                    {
                        ...this.scope.accepted,
                        ...state,
                        capabilityInvocationDepth: this.scope.accepted.capabilityInvocationDepth,
                    } as ProviderState,
                ),
            }
            this.plans.set(
                handle,
                {
                    resolvedCapabilityPlan: plan,
                    capabilityMediaExecutionPlan: state.capabilityMediaExecutionPlan,
                    pendingCapabilityOutputFinalizations: state.pendingCapabilityOutputFinalizations,
                    capabilityOutputAssetIds: state.capabilityOutputAssetIds,
                    capabilityOutputMediaAssetIds: state.capabilityOutputMediaAssetIds,
                    capabilityReferenceImages: state.capabilityReferenceImages,
                    capabilityToolResults: state.capabilityToolResults,
                },
            )
            sanitized.mediaCapability = view
        }

        return sanitized
    }

    private async prepare(callback: Extract<RunnerInferenceCallback, { operation: 'media-state' }>): Promise<unknown> {
        const state = await this.state(callback.state)
        const signal = this.scope.inference.signal

        switch (callback.phase) {
            case 'workspace-context': {
                if (!callback.streamId)
                    throw scopeDenied()

                const patch = await resolveWorkspaceContext(
                    state,
                    {
                        natsService: this.nats,
                        publisher: this.publishers.projection(callback.streamId),
                        abortSignal: signal,
                    },
                )
                this.candidateSnapshot = patch.mediaBranchCandidateSnapshot ?? this.candidateSnapshot
                this.workspaceSnapshot = patch.workspaceContextSnapshot ?? this.workspaceSnapshot

                return this.project(patch)
            }
            case 'capability-resolve':
                return this.project(await resolveCapabilitiesForState(state, signal))
            case 'capability-required': {
                const patch = await executeRequiredCapabilitiesForState(
                    state,
                    getCapabilityDispatcher(),
                    signal,
                    await Promise.all(
                        this.modelAxes.tokens.map(async (id, reasoningIndex) => {
                            const profile = this.profiles.get(id) ?? await this.readModel(id)

                            return {
                                axis: 'reasoning-model' as const,
                                variantKey: `reasoning:${reasoningIndex}:${id}` as const,
                                reasoningIndex,
                                reasoningModelId: id,
                                provider: profile.provider as ProviderName,
                                modelVersion: profile.modelVersion,
                                contextWindow: Number(profile.contextWindow),
                                maxCompletionSize: profile.maxCompletionSize ?? 0,
                                inferenceCapabilities: profile.inferenceCapabilities,
                            }
                        }),
                    ),
                )

                return this.project({
                    ...patch,
                    ...(state.resolvedCapabilityPlan && {
                        resolvedCapabilityPlan: state.resolvedCapabilityPlan,
                        mediaCapability: state.mediaCapability,
                    }),
                })
            }
            case 'capability-finalize': {
                if (!callback.streamId)
                    throw scopeDenied()

                const publisher = this.publishers.projection(callback.streamId)
                await this.assertOutputCurrent()
                const outputs = await finalizePendingCapabilityOutputsForState(state)

                for (const output of outputs)
                    publisher.canvasGeometryResolved(
                        output.canvasGeometry,
                        output.generationRun,
                        this.assertOutputCurrent,
                    )

                for (const output of state.pendingCapabilityOutputFinalizations ?? [])
                    this.finishedOutputs.add(output.capabilityRunId)

                return { pendingCapabilityOutputFinalizations: [] }
            }
            case 'capability-discard': {
                await discardPendingCapabilityOutputsForState(state)

                for (const output of state.pendingCapabilityOutputFinalizations ?? [])
                    this.finishedOutputs.add(output.capabilityRunId)

                return { pendingCapabilityOutputFinalizations: [] }
            }
            default:
                throw scopeDenied()
        }
    }

    private async planLineage(input: MediaLineagePlanInput): Promise<MediaBranchLineagePlan> {
        const data = this.scope.accepted

        this.assertRequest(input.generationRequestId)

        if (
            !input.reasoningModelIds.length
            || !this.matchesAxis(input.reasoningModelIds, 'tokens')
            || !this.matchesAxis(input.imageModelIds ?? [], 'image')
            || !this.matchesAxis(input.videoModelIds ?? [], 'video')
        )
            throw scopeDenied()

        for (const reference of [...(input.referenceAssetIds ?? []), ...(input.mediaBranchCandidateSnapshot?.candidates.map(
            candidate => candidate.assetId,
        ) ?? [])])
            this.assertAsset(reference)

        const existing = this.lineages.get(input.generationRequestId)

        if (existing)
            return existing

        const durableRuns = resolveDurableMediaRuns(data.durableMediaRuns)
        const requestedOutputs = input.preassignedMediaRuns?.map(run => run.assetId) ?? []
        const capabilityOutputs = requestedOutputs.length > 0 && requestedOutputs.every(id => this.capabilityMediaAssets.has(id))

        if (
            !capabilityOutputs
            && requestedOutputs.some(id => !durableRuns?.some(run => run.assetId === id))
        )
            throw scopeDenied()

        const preassignedMediaRuns = capabilityOutputs
            ? await resolveCapabilityOutputMediaRuns(requestedOutputs)
            : durableRuns
        const plan = this.planner.buildPlan({
            ...input,
            preassignedMediaRuns,
            referenceAssetIds: data.promptReferenceAssetIds,
            workspaceContextSnapshot: this.workspaceSnapshot,
            mediaBranchCandidateSnapshot: this.candidateSnapshot,
            mediaBranchResolution: input.mediaBranchResolution && {
                ...input.mediaBranchResolution,
                sourceContextNodeIds: input.mediaBranchResolution.sourceContextNodeIds.filter(
                    nodeId => this.workspaceSnapshot?.nodes.some(node => node.nodeId === nodeId)
                        || this.candidateSnapshot?.candidates.some(candidate => candidate.nodeId === nodeId),
                ),
            },
            createdAt: data.aiRequestReceivedAt,
            regenerationTarget: this.regenerationTarget(),
            forceFreshLineage: data.mediaGenerationRequest?.regeneration?.mode === 'regenerate-prompt'
                && data.mediaGenerationRequest.regeneration.forceFreshLineage,
        })
        this.lineages.set(plan.generationRequestId, plan)

        for (const assignment of plan.runAssignments)
            if (assignment.assetId) {
                this.generatedAssets.add(assignment.assetId)
                this.assets.add(assignment.assetId)
            }

        return plan
    }

    private async bindLineage(
        plan: MediaBranchLineagePlan,
        _state: MediaStateInput,
    ): Promise<void> {
        this.assertLineage(plan)
        const data = this.scope.accepted
        await ensurePendingGeneratedAssets({
            lineagePlan: plan,
            workspaceId: data.workspaceId,
            conversationAssetId: data.aiChatThreadId,
            organizationId: data.organizationId,
            ownerUserId: this.scope.userId,
            mediaBranchCandidateSnapshot: this.candidateSnapshot,
            workspaceContextSnapshot: this.workspaceSnapshot,
            assertCurrent: this.assertOutputCurrent,
        })

        if (data.durableGenerationRequestId)
            await this.requestService.bindRunsToLineagePlan({
                generationRequestId: data.durableGenerationRequestId,
                workspaceId: data.workspaceId,
                lineagePlan: plan,
                assertCurrent: this.assertOutputCurrent,
            })
    }

    private assertRun(run: MediaGenerationRunMeta): void {
        this.assertRequest(run.generationRequestId)
        const pinned = this.scope.accepted.generationRun
        const expectedReasoningRunId = pinned?.generationRequestId === run.generationRequestId
            && pinned.reasoningIndex === run.reasoningIndex
            ? pinned.reasoningRunId
            : `${run.generationRequestId}:reasoning:${run.reasoningIndex}`

        const assignment = this.lineages.get(run.generationRequestId)?.runAssignments.find(
            candidate =>
                candidate.reasoningRunId === run.reasoningRunId
                && candidate.mediaRunId === run.mediaRunId
                && candidate.mediaModelId === run.mediaModelId
                && candidate.mediaType === run.mediaType,
        ) ?? (pinned?.mediaRunId === run.mediaRunId
            && pinned?.reasoningRunId === run.reasoningRunId
            ? pinned.lineageAssignment
            : undefined)

        if (
            (assignment && (assignment.reasoningIndex !== run.reasoningIndex || assignment.reasoningModelId !== run.reasoningModelId))
            || (!assignment && (this.modelAxes.tokens[run.reasoningIndex] !== run.reasoningModelId || expectedReasoningRunId !== run.reasoningRunId || Boolean(run.mediaModelId)))
        )
            throw scopeDenied()

        if (
            (run.mediaRunId && (!assignment || !run.lineageAssignment))
            || (run.lineageAssignment && (!assignment || conversationPayloadHash(assignment) !== conversationPayloadHash(run.lineageAssignment)))
        )
            throw scopeDenied()
    }

    private matchesAxis(
        ids: readonly AiModelId[],
        modality: MeteredModality,
    ): boolean {
        return new Set(ids).size === ids.length && ids.every(id => this.modelAxes[modality].includes(id))
    }

    private regenerationTarget(): MediaLineagePlanInput['regenerationTarget'] {
        const regeneration = this.scope.accepted.mediaGenerationRequest?.regeneration

        if (regeneration?.mode !== 'existing-prompt')
            return undefined

        return {
            branchId: regeneration.branchId,
            lineageParentNodeId: regeneration.lineageParentNodeId,
            lineageParentType: regeneration.lineageParentType,
            ...(regeneration.sourceNodeId && {
                sourceMediaNodeId: regeneration.sourceNodeId,
                sourceMediaAssetId: regeneration.replayPrompts[0]?.sourceAssetId,
            }),
        }
    }

    private assertRunIdentity(run: {
        generationRequestId: string
        mediaModelId: AiModelId
        mediaRunId?: string
        reasoningIndex: number
    }): void {
        this.assertRequest(run.generationRequestId)

        if (!this.lineages.get(run.generationRequestId)?.runAssignments.some(
            assignment =>
                assignment.mediaModelId === run.mediaModelId && assignment.reasoningIndex === run.reasoningIndex && (!run.mediaRunId || run.mediaRunId === assignment.mediaRunId),
        ))
            throw scopeDenied()
    }

    private assertLineage(plan: MediaBranchLineagePlan): void {
        const accepted = this.lineages.get(plan.generationRequestId)

        if (
            !accepted
            || conversationPayloadHash(accepted) !== conversationPayloadHash(plan)
        )
            throw scopeDenied()
    }

    private assertRequest(id: string): void {
        if (!this.requests.has(id))
            throw scopeDenied()
    }

    private assertAsset(id: string): void {
        if (!this.assets.has(id))
            throw scopeDenied()
    }

    private assertGeneratedAsset(id: string): void {
        if (!this.generatedAssets.has(id))
            throw scopeDenied()
    }
}
