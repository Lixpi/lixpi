import { createHash } from 'node:crypto'
import * as process from 'process'

import {
    getDynamoDbTableStageName,
    type AiModel,
    type AiModelId,
    type AiModelsCatalogResponse,
    type DefaultAiModelCapability,
    type DefaultAiModelSelection,
    type ImageSizeOption,
    type MediaGenerationConfigControl,
    type MediaGenerationConfigControlKey,
    type MediaGenerationConfigGroup,
    type MediaGenerationConfigMatrix,
} from '@lixpi/constants'
import {
    withoutInferenceProviderPricing,
    type PricedAiModel,
} from '@lixpi/usage-reporter'

const {
    ORG_NAME,
    STAGE,
} = process.env

const modelHasGenerationModality = (
    model: AiModel,
    modality: 'image_generation' | 'video_generation',
): boolean => model.modalities?.some(entry => entry.modality === modality) ?? false

const modelIdFor = (model: Pick<AiModel, 'provider' | 'model'>): AiModelId => `${model.provider}:${model.model}` as AiModelId

const normalizeOptions = (
    options: ImageSizeOption[] | undefined,
    fallback: ImageSizeOption[],
): ImageSizeOption[] => {
    const normalized = (options ?? []).filter(option => typeof option.value === 'string' && option.value.length > 0).map(
        option => ({
            value: option.value,
            label: option.label || option.value,
            ...(option.description ? { description: option.description } : {}),
        }),
    )

    return normalized.length > 0 ? normalized : fallback
}

const isResolutionValue = (value: string): boolean => /^\d+x\d+$/i.test(value)

const isAspectRatioValue = (value: string): boolean => /^\d+:\d+$/.test(value)

const getImageSizeControlLabel = (model: AiModel): string => {
    if (model.imageSizeMode === 'resolution')
        return 'Resolution'

    if (model.imageSizeMode === 'aspectRatio')
        return 'Aspect ratio'

    const values = (model.imageSizes ?? []).map(option => option.value).filter(value => value !== 'auto')

    if (values.some(isResolutionValue))
        return 'Resolution'

    if (values.some(isAspectRatioValue))
        return 'Aspect ratio'

    return 'Image option'
}

const buildImageControls = (model: AiModel): MediaGenerationConfigControl[] => {
    if (model.imageGenerationControls?.length) {
        return model.imageGenerationControls.map(
            control => ({
                ...control,
                options: control.options.map(option => ({ ...option })),
            }),
        )
    }

    const options = normalizeOptions(
        model.imageSizes,
        [{
            value: 'auto',
            label: 'Auto',
        }],
    )
    const concreteValues = options.map(option => option.value).filter(value => value !== 'auto')
    const usesAspectRatios = model.imageSizeMode === 'aspectRatio'
        || (model.imageSizeMode === undefined
            && concreteValues.length > 0
            && concreteValues.every(isAspectRatioValue))

    return [{
        key: 'imageSize',
        label: getImageSizeControlLabel(model),
        kind: usesAspectRatios ? 'aspect-ratio' : 'segmented',
        options,
        defaultValue: options[0]?.value ?? 'auto',
    }]
}

const SUPPORTED_MEDIA_GENERATION_CONTROL_KEYS = new Set<MediaGenerationConfigControlKey>([
    'imageSize',
    'aspectRatio',
    'resolution',
    'duration',
    'outputFormat',
    'outputCount',
    'generateAudio',
    'negativePrompt',
    'personGeneration',
    'watermark',
    'returnLastFrame',
    'background',
    'quality',
    'reasoningEffort',
    'reasoningMode',
    'reasoningVerbosity',
    'thinkingLevel',
])

const buildReasoningControls = (model: AiModel): MediaGenerationConfigControl[] =>
    (model.reasoningGenerationControls ?? []).filter(control => SUPPORTED_MEDIA_GENERATION_CONTROL_KEYS.has(control.key)).map(
        control => ({
            ...control,
            options: control.options.map(option => ({ ...option })),
        }),
    )

const buildVideoControls = (model: AiModel): MediaGenerationConfigControl[] => {
    return (model.videoGenerationControls ?? []).filter(control => SUPPORTED_MEDIA_GENERATION_CONTROL_KEYS.has(control.key)).map(
        control => ({
            ...control,
            options: control.options.map(option => ({ ...option })),
        }),
    )
}

const getControlOptionsSignature = (controls: MediaGenerationConfigControl[]): string => {
    return JSON.stringify(
        controls.map(
            control => [
                control.key,
                control.label,
                control.kind,
                control.defaultValue ?? null,
                control.description ?? null,
                control.readOnly ?? false,
                control.options.map(option => [option.value, option.label, option.description ?? null]),
            ],
        ),
    )
}

const getMatrixGroupKey = (
    model: AiModel,
    mediaType: 'reasoning' | 'image' | 'video',
    controls: MediaGenerationConfigControl[],
): string => {
    const optionsHash = createHash('sha256')
        .update(
            getControlOptionsSignature(controls),
        )
        .digest('hex')

    return `${mediaType}:${model.provider}:${optionsHash}`
}

const appendMatrixGroup = (
    groupsByKey: Map<string, MediaGenerationConfigGroup>,
    model: AiModel,
    mediaType: 'reasoning' | 'image' | 'video',
    controls: MediaGenerationConfigControl[],
): void => {
    const modelId = modelIdFor(model)
    const key = getMatrixGroupKey(
        model,
        mediaType,
        controls,
    )
    const existingGroup = groupsByKey.get(key)

    if (existingGroup) {
        if (!existingGroup.modelIds.includes(modelId))
            existingGroup.modelIds.push(modelId)

        if (
            !existingGroup.providerTitle
            && model.providerTitle
        ) {
            existingGroup.providerTitle = model.providerTitle
            existingGroup.title = model.providerTitle
        }

        return
    }

    groupsByKey.set(
        key,
        {
            groupId: key,
            mediaType,
            provider: model.provider,
            ...(model.providerTitle ? { providerTitle: model.providerTitle } : {}),
            title: model.providerTitle || model.provider,
            modelIds: [modelId],
            controls,
        },
    )
}

const defaultModelMatchesCapability: Record<DefaultAiModelCapability, (model: AiModel) => boolean> = {
    reasoning: model => Boolean(model.modalities?.some(entry => entry.modality === 'text'))
        && !modelHasGenerationModality(model, 'image_generation')
        && !modelHasGenerationModality(model, 'video_generation'),
    image: model => modelHasGenerationModality(model, 'image_generation'),
    video: model => modelHasGenerationModality(model, 'video_generation'),
    'media-descriptor': model => Boolean(model.inferenceCapabilities?.supportedInputKinds.includes('image')),
}

const resolveDefaultModel = (
    models: readonly AiModel[],
    capability: DefaultAiModelCapability,
): AiModel => {
    const flagged = models.filter(model => model.isDefaultFor?.includes(capability))
    const [model] = flagged

    if (!model)
        throw new Error(`AI_MODEL_CATALOG_DEFAULT_MISSING:${capability}`)

    if (flagged.length > 1)
        throw new Error(`AI_MODEL_CATALOG_DEFAULT_AMBIGUOUS:${capability}`)

    if (!defaultModelMatchesCapability[capability](model))
        throw new Error(`AI_MODEL_CATALOG_DEFAULT_INCOMPATIBLE:${capability}`)

    return model
}

const resolveDefaultModels = (models: readonly AiModel[]): DefaultAiModelSelection => ({
    reasoning: modelIdFor(
        resolveDefaultModel(models, 'reasoning'),
    ),
    image: modelIdFor(
        resolveDefaultModel(models, 'image'),
    ),
    video: modelIdFor(
        resolveDefaultModel(models, 'video'),
    ),
})

const buildMediaGenerationConfigMatrix = (models: Array<AiModel>): MediaGenerationConfigMatrix => {
    const groupsByKey = new Map<string, MediaGenerationConfigGroup>()

    for (const model of models) {
        const isMediaGenerationModel = modelHasGenerationModality(model, 'image_generation')
            || modelHasGenerationModality(model, 'video_generation')

        if (!isMediaGenerationModel)
            appendMatrixGroup(
                groupsByKey,
                model,
                'reasoning',
                buildReasoningControls(model),
            )

        if (modelHasGenerationModality(model, 'image_generation'))
            appendMatrixGroup(
                groupsByKey,
                model,
                'image',
                buildImageControls(model),
            )

        if (modelHasGenerationModality(model, 'video_generation'))
            appendMatrixGroup(
                groupsByKey,
                model,
                'video',
                buildVideoControls(model),
            )
    }

    return {
        version: 'media-generation-config-matrix-v1',
        groups: Array.from(
            groupsByKey.values(),
        ),
    }
}

const readCatalogModels = async (origin: string): Promise<AiModel[]> => {
    const availableAiModels = await dynamoDBService.scanItems({
        tableName: getDynamoDbTableStageName(
            'AI_MODELS_LIST',
            ORG_NAME,
            STAGE,
        ),
        limit: 25,
        fetchAllItems: true,
        origin,
    })

    return availableAiModels.items.map(item => withoutInferenceProviderPricing(item as PricedAiModel))
}

export default {
    getAvailableAiModels: async (): Promise<AiModelsCatalogResponse> => {
        const models = (await readCatalogModels('model::AiModel->getAvailableAiModels()'))
            .sort((a, b) => a.sortingPosition - b.sortingPosition)

        return {
            models,
            mediaGenerationConfigMatrix: buildMediaGenerationConfigMatrix(models),
            defaultModels: resolveDefaultModels(models),
        }
    },
    listAiModels: async (): Promise<AiModel[]> => await readCatalogModels('model::AiModel->listAiModels()'),
    getDefaultAiModel: async (capability: DefaultAiModelCapability): Promise<AiModel> => resolveDefaultModel(
        await readCatalogModels('model::AiModel->getDefaultAiModel()'),
        capability,
    ),
    getAiModelByVersion: async ({
        provider,
        modelVersion,
    }: Pick<AiModel, 'provider' | 'modelVersion'>): Promise<AiModel | undefined> => {
        const result = await dynamoDBService.queryItems({
            tableName: getDynamoDbTableStageName(
                'AI_MODELS_LIST',
                ORG_NAME,
                STAGE,
            ),
            keyConditions: { provider },
            limit: 100,
            fetchAllItems: true,
            consistentRead: true,
            origin: 'model::AiModel->getAiModelByVersion()',
        })
        const matches = (result?.items ?? []).filter(item => item.provider === provider && item.modelVersion === modelVersion)

        if (matches.length !== 1)
            return undefined

        return withoutInferenceProviderPricing(matches[0] as PricedAiModel)
    },
    getAiModel: async ({
        provider,
        model,
        omitPricing = true,
    }: Pick<AiModel, 'provider' | 'model'> & { omitPricing?: boolean }): Promise<AiModel | PricedAiModel | undefined> => {
        const aiModel = await dynamoDBService.getItem({
            tableName: getDynamoDbTableStageName(
                'AI_MODELS_LIST',
                ORG_NAME,
                STAGE,
            ),
            key: {
                provider,
                model,
            },
            origin: 'model::AiModel->getAiModel()',
        })

        if (!aiModel)
            return undefined

        if (omitPricing)
            return withoutInferenceProviderPricing(aiModel as PricedAiModel)

        return aiModel
    },
}
