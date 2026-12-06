import { warn as debugWarn } from '@lixpi/debug-tools'
import {
    type CapabilityMediaModelMeta,
    type CharacterCreatorRuntimePorts,
} from '@lixpi/capability-system/backend'
import {
    type MediaCapabilityView,
} from './application.ts'
import {
    type ProviderRegistry,
} from './providers/provider-registry.ts'
import {
    type AiModelMetaInfo,
} from './graph/state.ts'
import {
    type ImageGenerationReference,
} from './image-generation-references.ts'
import { throwIfProviderCancelled } from './providers/provider-cancellation.ts'

export const createCaptureOnlyImageGeneration = (
    registry: Pick<ProviderRegistry, 'createTransient' | 'remove' | 'stop'>,
    capability: MediaCapabilityView,
): CharacterCreatorRuntimePorts['imageGeneration'] => ({
    generate: async args => {
        args.signal?.throwIfAborted()

        if (
            !capability?.handle
            || capability.mediaKind !== args.plan.kind
        )
            throw new Error('CAPTURE_ONLY_IMAGE_CAPABILITY_REQUIRED')

        const providerName = args.context.imageModel.provider
        const modelVersion = args.context.imageModel.modelVersion
        const modelMeta = args.context.imageModel.meta
        const instanceKey = [
            args.context.workspaceId,
            args.context.conversationAssetId,
            args.operationKey,
        ].join(':')
        const provider = registry.createTransient(instanceKey, providerName)
        const stopForAbort = (): void => void registry.stop(instanceKey)
        args.signal?.addEventListener(
            'abort',
            stopForAbort,
            { once: true },
        )
        const resolvedImageSize = resolvePanelImageSize(args.context.imageModel.requestedSize, modelMeta)
        const references: ImageGenerationReference[] = args.references.map(
            reference => ({
                ...reference,
                fileName: reference.fileName ?? `${reference.role}.png`,
            }),
        )

        try {
            const result = await provider.process({
                messages: [{
                    role: 'user',
                    content: args.prompt,
                }],
                aiModelMetaInfo: {
                    ...modelMeta,
                    modelVersion,
                } as AiModelMetaInfo,
                organizationId: args.context.organizationId,
                workspaceId: args.context.workspaceId,
                aiChatThreadId: args.context.conversationAssetId,
                enableImageGeneration: true,
                preflightResolved: true,
                imageSize: resolvedImageSize,
                imageGenerationReferences: references,
                mediaCapability: capability,
                capabilityUsageMode: args.usageMode,
                captureOnlyImageGeneration: true,
                captureOnlyImagePartialHandler: async (imageBase64: string, providerPartialIndex: number): Promise<void> => {
                    try {
                        await args.onImagePartial?.(imageBase64, providerPartialIndex)
                    } catch (error) {
                        debugWarn(
                            '[CharacterCreatorPartial] provider partial could not be projected',
                            {
                                operationKey: args.operationKey,
                                providerPartialIndex,
                                error: error instanceof Error ? error.message : String(error),
                            },
                        )
                    }
                },
                abortSignal: args.signal,
                eventMeta: args.context.eventMeta,
                generationRun: args.context.generationRun,
                providerRequestAuthorized: false,
                workflowId: args.context.workflowId,
                requestAuthorizationId: undefined,
            })
            throwIfProviderCancelled(result, args.signal)

            if (result.error)
                throw new Error(result.error)

            const image = result.generatedImages?.[0]

            if (!image)
                throw new Error('CAPABILITY_IMAGE_PROVIDER_OUTPUT_MISSING')

            return {
                image,
                providerOperationId: result.aiVendorRequestId ?? result.responseId,
                resolvedImageSize,
                includedReferenceRoles: result.imageReferenceAdaptation?.included.map(reference => reference.role)
                    ?? references.map(reference => reference.role),
                omittedReferenceRoles: result.imageReferenceAdaptation?.omitted.map(reference => reference.role) ?? [],
            }
        } finally {
            args.signal?.removeEventListener('abort', stopForAbort)
            registry.remove(instanceKey)
        }
    },
})

const resolvePanelImageSize = (
    requested: string | undefined,
    modelMeta: CapabilityMediaModelMeta,
): string => {
    const resolutionForRatio: Readonly<Record<string, string>> = {
        '1:1': '1024x1024',
        '3:2': '1536x1024',
        '2:3': '1024x1536',
    }
    const ratioForResolution = Object.fromEntries(
        Object.entries(resolutionForRatio).map(([ratio, resolution]) => [resolution, ratio]),
    )

    if (modelMeta.imageSizeMode === 'resolution') {
        const supported = modelMeta.imageSizes?.flatMap(option => (typeof option.value === 'string' ? [option.value] : [])) ?? []
        const normalized = requested ? (resolutionForRatio[requested] ?? requested) : undefined

        if (
            normalized
            && normalized !== 'auto'
            && supported.includes(normalized)
        )
            return normalized

        return supported.includes('1024x1024') ? '1024x1024' : (supported[0] ?? 'auto')
    }

    const supported = modelMeta.imageReferenceCapabilities?.supportedAspectRatios ?? []
    const normalized = requested ? (ratioForResolution[requested] ?? requested) : undefined

    if (
        normalized
        && normalized !== 'auto'
        && supported.includes(normalized)
    )
        return normalized

    return supported.includes('1:1') ? '1:1' : (supported[0] ?? 'auto')
}
