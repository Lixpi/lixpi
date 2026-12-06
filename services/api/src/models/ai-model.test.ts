import {
    beforeEach,
    describe,
    expect,
    it,
    vi,
} from 'vitest'

import AiModelModel from './ai-model.ts'

const defaultFixtures = {
    reasoning: {
        provider: 'Anthropic',
        model: 'fixture-reasoning',
        modelVersion: 'fixture-reasoning',
        sortingPosition: 100,
        modalities: [{ modality: 'text' }],
        isDefaultFor: ['reasoning'],
    },
    image: {
        provider: 'Google',
        model: 'fixture-image',
        modelVersion: 'fixture-image',
        sortingPosition: 101,
        modalities: [{ modality: 'image_generation' }],
        isDefaultFor: ['image'],
    },
    video: {
        provider: 'Google',
        model: 'fixture-video',
        modelVersion: 'fixture-video',
        sortingPosition: 102,
        modalities: [{ modality: 'video_generation' }],
        isDefaultFor: ['video'],
    },
}

const dynamoDBService = {
    scanItems: vi.fn(),
    queryItems: vi.fn(),
    getItem: vi.fn(),
    putItem: vi.fn(),
    updateItem: vi.fn(),
    deleteItems: vi.fn(),
}

beforeEach(() => {
    vi.clearAllMocks()
    ;(globalThis as any).dynamoDBService = dynamoDBService
    process.env.ORG_NAME = 'acme'
    process.env.STAGE = 'test'
})

describe('AiModel.getAvailableAiModels', () => {
    it('sorts models by sortingPosition and removes per-endpoint pricing before returning catalog data', async () => {
        dynamoDBService.scanItems.mockResolvedValue({
            items: [
                {
                    provider: 'Anthropic',
                    model: 'claude-3-opus-20240229',
                    modelVersion: 'claude-3-opus-20240229',
                    providerTitle: 'Anthropic',
                    sortingPosition: 2,
                    modalities: [{ modality: 'text' }],
                    isDefaultFor: ['reasoning'],
                    reasoningGenerationControls: [{
                        key: 'reasoningEffort',
                        label: 'Reasoning effort',
                        kind: 'segmented',
                        options: [{
                            value: 'high',
                            label: 'High',
                        }],
                        defaultValue: 'high',
                    }],
                    inferenceProviderCalledByThePlatform: 'anthropic',
                    inferenceProviders: { anthropic: {
                        isCalledByThePlatform: true,
                        pricing: {
                            currency: 'USD',
                            input: 99,
                        },
                    } },
                },
                {
                    provider: 'Google',
                    model: 'gemini-image-1',
                    modelVersion: 'gemini-image-1',
                    providerTitle: 'Google',
                    sortingPosition: 1,
                    modalities: [{ modality: 'image_generation' }],
                    isDefaultFor: ['image'],
                    imageSizeMode: 'resolution',
                    imageSizes: [{ value: '768x768' }],
                    inferenceProviderCalledByThePlatform: 'google',
                    inferenceProviders: { google: {
                        isCalledByThePlatform: true,
                        pricing: {
                            currency: 'USD',
                            input: 1,
                        },
                    } },
                },
                {
                    provider: 'Google',
                    model: 'veo-3.1-generate-preview',
                    modelVersion: 'veo-3.1-generate-preview',
                    providerTitle: 'Google',
                    sortingPosition: 3,
                    modalities: [{ modality: 'video_generation' }],
                    isDefaultFor: ['video'],
                    videoGenerationControls: [
                        {
                            key: 'aspectRatio',
                            label: 'Aspect ratio',
                            kind: 'aspect-ratio',
                            options: [{
                                value: '16:9',
                                label: '16:9',
                            }],
                            defaultValue: '16:9',
                        },
                        {
                            key: 'resolution',
                            label: 'Resolution',
                            kind: 'segmented',
                            options: [{
                                value: '720p',
                                label: '720p',
                            }],
                            defaultValue: '720p',
                        },
                        {
                            key: 'duration',
                            label: 'Duration',
                            kind: 'segmented',
                            options: [{
                                value: '8',
                                label: '8',
                            }],
                            defaultValue: '8',
                        },
                    ],
                    inferenceProviderCalledByThePlatform: 'google',
                    inferenceProviders: { google: {
                        isCalledByThePlatform: true,
                        pricing: {
                            currency: 'USD',
                            input: 2,
                        },
                    } },
                },
            ],
        })

        const result = await AiModelModel.getAvailableAiModels()

        expect(dynamoDBService.scanItems).toHaveBeenCalledWith(expect.objectContaining({
            tableName: expect.any(String),
            limit: 25,
            fetchAllItems: true,
            origin: 'model::AiModel->getAvailableAiModels()',
        }))
        expect(result.models.map((model) => `${model.provider}:${model.model}`)).toEqual([
            'Google:gemini-image-1',
            'Anthropic:claude-3-opus-20240229',
            'Google:veo-3.1-generate-preview',
        ])
        expect(result.models[0].inferenceProviders?.google).not.toHaveProperty('pricing')
        expect(result.models[2].inferenceProviders?.google).not.toHaveProperty('pricing')

        const imageGroup = result.mediaGenerationConfigMatrix.groups.find((group) => group.mediaType === 'image')
        const reasoningGroup = result.mediaGenerationConfigMatrix.groups.find((group) => group.mediaType === 'reasoning')
        const videoGroup = result.mediaGenerationConfigMatrix.groups.find((group) => group.mediaType === 'video')

        expect(reasoningGroup).toMatchObject({
            modelIds: ['Anthropic:claude-3-opus-20240229'],
            controls: [{
                key: 'reasoningEffort',
                defaultValue: 'high',
                options: [{
                    value: 'high',
                    label: 'High',
                }],
            }],
        })

        expect(imageGroup?.groupId).toMatch(/^image:Google:[a-f0-9]{64}$/)
        expect(imageGroup?.title).toBe('Google')
        expect(imageGroup?.controls).toEqual([{
            key: 'imageSize',
            label: 'Resolution',
            kind: 'segmented',
            options: [{
                value: '768x768',
                label: '768x768',
            }],
            defaultValue: '768x768',
        }])
        expect(result.defaultModels).toEqual({
            reasoning: 'Anthropic:claude-3-opus-20240229',
            image: 'Google:gemini-image-1',
            video: 'Google:veo-3.1-generate-preview',
        })

        expect(videoGroup?.groupId).toMatch(/^video:Google:[a-f0-9]{64}$/)
        expect(videoGroup?.title).toBe('Google')
        expect(videoGroup?.controls).toEqual(expect.arrayContaining([
            expect.objectContaining({
                key: 'aspectRatio',
                label: 'Aspect ratio',
                defaultValue: '16:9',
                options: [{
                    value: '16:9',
                    label: '16:9',
                }],
            }),
            expect.objectContaining({
                key: 'resolution',
                label: 'Resolution',
                defaultValue: '720p',
                options: [{
                    value: '720p',
                    label: '720p',
                }],
            }),
            expect.objectContaining({
                key: 'duration',
                label: 'Duration',
                defaultValue: '8',
                options: [{
                    value: '8',
                    label: '8',
                }],
            }),
        ]))
    })

    it('publishes synchronized image controls instead of deriving only an image-size control', async () => {
        dynamoDBService.scanItems.mockResolvedValue({
            items: [defaultFixtures.reasoning, defaultFixtures.video, {
                provider: 'OpenAI',
                providerTitle: 'OpenAI',
                model: 'gpt-image-2',
                modelVersion: 'gpt-image-2',
                sortingPosition: 1,
                modalities: [{ modality: 'image_generation' }],
                isDefaultFor: ['image'],
                imageSizes: [{
                    value: '1024x1024',
                    label: '1:1',
                }],
                imageGenerationControls: [
                    {
                        key: 'imageSize',
                        label: 'Resolution',
                        kind: 'segmented',
                        options: [{
                            value: '1024x1024',
                            label: '1:1',
                        }],
                        defaultValue: '1024x1024',
                    },
                    {
                        key: 'quality',
                        label: 'Quality',
                        kind: 'segmented',
                        options: [{
                            value: 'auto',
                            label: 'Auto',
                        }, {
                            value: 'high',
                            label: 'High',
                        }],
                        defaultValue: 'auto',
                    },
                    {
                        key: 'background',
                        label: 'Background',
                        kind: 'segmented',
                        options: [{
                            value: 'auto',
                            label: 'Auto',
                        }, {
                            value: 'transparent',
                            label: 'Transparent',
                        }],
                        defaultValue: 'auto',
                    },
                ],
            }],
        })

        const result = await AiModelModel.getAvailableAiModels()
        const imageGroup = result.mediaGenerationConfigMatrix.groups.find(group => group.mediaType === 'image')

        expect(imageGroup?.controls.map(control => control.key)).toEqual(['imageSize', 'quality', 'background'])
    })

    it('groups provider models with matching options and splits different option sets', async () => {
        const matchingImageSizes = [
            {
                value: '1024x1024',
                label: '1:1',
            },
            {
                value: '1536x1024',
                label: '3:2',
            },
        ]
        dynamoDBService.scanItems.mockResolvedValue({
            items: [
                defaultFixtures.reasoning,
                defaultFixtures.video,
                {
                    provider: 'OpenAI',
                    providerTitle: 'OpenAI',
                    model: 'gpt-image-equivalent-fixture',
                    modelVersion: 'gpt-image-equivalent-fixture',
                    sortingPosition: 1,
                    modalities: [{ modality: 'image_generation' }],
                    isDefaultFor: ['image'],
                    imageSizeMode: 'resolution',
                    imageSizes: matchingImageSizes,
                },
                {
                    provider: 'OpenAI',
                    providerTitle: 'OpenAI',
                    model: 'gpt-image-2',
                    modelVersion: 'gpt-image-2',
                    sortingPosition: 2,
                    modalities: [{ modality: 'image_generation' }],
                    imageSizeMode: 'resolution',
                    imageSizes: matchingImageSizes,
                },
                {
                    provider: 'OpenAI',
                    providerTitle: 'OpenAI',
                    model: 'gpt-image-mini',
                    modelVersion: 'gpt-image-mini',
                    sortingPosition: 3,
                    modalities: [{ modality: 'image_generation' }],
                    imageSizeMode: 'resolution',
                    imageSizes: [{
                        value: '1024x1024',
                        label: '1:1',
                    }],
                },
            ],
        })

        const result = await AiModelModel.getAvailableAiModels()
        const imageGroups = result.mediaGenerationConfigMatrix.groups.filter(group => group.mediaType === 'image')
        const sharedOptionsGroup = imageGroups.find(group => group.modelIds.includes('OpenAI:gpt-image-equivalent-fixture'))
        const differentOptionsGroup = imageGroups.find(group => group.modelIds.includes('OpenAI:gpt-image-mini'))

        expect(imageGroups).toHaveLength(2)
        expect(sharedOptionsGroup?.title).toBe('OpenAI')
        expect(sharedOptionsGroup?.modelIds).toEqual([
            'OpenAI:gpt-image-equivalent-fixture',
            'OpenAI:gpt-image-2',
        ])
        expect(differentOptionsGroup?.title).toBe('OpenAI')
        expect(differentOptionsGroup?.modelIds).toEqual(['OpenAI:gpt-image-mini'])
        expect(differentOptionsGroup?.groupId).not.toBe(sharedOptionsGroup?.groupId)
    })

    it('keeps option help in the catalog, filters removed video controls, and splits groups with different help text', async () => {
        const videoModel = (model: string, optionDescription: string) => ({
            provider: 'Google',
            providerTitle: 'Google',
            model,
            modelVersion: model,
            sortingPosition: 1,
            modalities: [{ modality: 'video_generation' }],
            videoGenerationControls: [
                {
                    key: 'resolution',
                    label: 'Resolution',
                    kind: 'segmented',
                    defaultValue: '1080p',
                    options: [{
                        value: '1080p',
                        label: '1080p',
                        description: optionDescription,
                    }],
                },
                {
                    key: 'serviceTier',
                    label: 'Service tier',
                    kind: 'segmented',
                    options: [{
                        value: 'default',
                        label: 'Default',
                    }],
                },
                {
                    key: 'priority',
                    label: 'Task priority',
                    kind: 'segmented',
                    options: [],
                },
            ],
        })
        dynamoDBService.scanItems.mockResolvedValue({
            items: [
                defaultFixtures.reasoning,
                defaultFixtures.image,
                {
                    ...videoModel('veo-a', '1080p requires an 8 second duration.'),
                    isDefaultFor: ['video'],
                },
                videoModel('veo-b', 'This model has a different 1080p constraint.'),
            ],
        })

        const result = await AiModelModel.getAvailableAiModels()
        const videoGroups = result.mediaGenerationConfigMatrix.groups.filter(group => group.mediaType === 'video')

        expect(videoGroups).toHaveLength(2)
        expect(videoGroups.map(group => group.controls)).toEqual([
            [{
                key: 'resolution',
                label: 'Resolution',
                kind: 'segmented',
                defaultValue: '1080p',
                options: [{
                    value: '1080p',
                    label: '1080p',
                    description: '1080p requires an 8 second duration.',
                }],
            }],
            [{
                key: 'resolution',
                label: 'Resolution',
                kind: 'segmented',
                defaultValue: '1080p',
                options: [{
                    value: '1080p',
                    label: '1080p',
                    description: 'This model has a different 1080p constraint.',
                }],
            }],
        ])
    })

    it('splits matrix groups when matching controls have different defaults', async () => {
        const videoModel = (model: string, defaultValue: string) => ({
            provider: 'BytePlus',
            providerTitle: 'ByteDance',
            model,
            modelVersion: model,
            sortingPosition: 1,
            modalities: [{ modality: 'video_generation' }],
            videoGenerationControls: [{
                key: 'outputFormat',
                label: 'Output format',
                kind: 'segmented',
                defaultValue,
                options: [
                    {
                        value: 'mp4',
                        label: 'MP4',
                    },
                    {
                        value: 'mov',
                        label: 'MOV',
                    },
                ],
            }],
        })
        dynamoDBService.scanItems.mockResolvedValue({
            items: [
                defaultFixtures.reasoning,
                defaultFixtures.image,
                {
                    ...videoModel('seedance-default-mp4', 'mp4'),
                    isDefaultFor: ['video'],
                },
                videoModel('seedance-default-mov', 'mov'),
            ],
        })

        const result = await AiModelModel.getAvailableAiModels()
        const videoGroups = result.mediaGenerationConfigMatrix.groups.filter(group => group.mediaType === 'video')

        expect(videoGroups).toHaveLength(2)
        expect(videoGroups.map(group => group.controls[0]?.defaultValue).sort()).toEqual(['mov', 'mp4'])
    })

    it('derives defaultModels from the isDefaultFor flag regardless of sort order', async () => {
        dynamoDBService.scanItems.mockResolvedValue({
            items: [
                {
                    provider: 'Anthropic',
                    model: 'claude-sonnet',
                    modelVersion: 'claude-sonnet',
                    sortingPosition: 1,
                    modalities: [{ modality: 'text' }],
                    isDefaultFor: ['reasoning'],
                },
                {
                    provider: 'Anthropic',
                    model: 'claude-haiku-4-5',
                    modelVersion: 'claude-haiku-4-5',
                    sortingPosition: 2,
                    modalities: [{ modality: 'text' }],
                },
                {
                    provider: 'Stability',
                    model: 'sd3.5-large',
                    modelVersion: 'sd3.5-large',
                    sortingPosition: 2,
                    modalities: [{ modality: 'image_generation' }],
                },
                {
                    provider: 'Google',
                    model: 'gemini-3.1-flash-image',
                    modelVersion: 'gemini-3.1-flash-image',
                    sortingPosition: 3,
                    modalities: [{ modality: 'image_generation' }],
                    isDefaultFor: ['image'],
                },
                {
                    provider: 'Google',
                    model: 'veo-3.1-lite-generate-preview',
                    modelVersion: 'veo-3.1-lite-generate-preview',
                    sortingPosition: 4,
                    modalities: [{ modality: 'video_generation' }],
                    isDefaultFor: ['video'],
                },
            ],
        })

        const result = await AiModelModel.getAvailableAiModels()

        expect(result.defaultModels).toEqual({
            reasoning: 'Anthropic:claude-sonnet',
            image: 'Google:gemini-3.1-flash-image',
            video: 'Google:veo-3.1-lite-generate-preview',
        })
    })
})

describe('AiModel.getDefaultAiModel', () => {
    it('resolves the descriptor role independently of the reasoning default', async () => {
        const descriptor = {
            ...defaultFixtures.reasoning,
            model: 'fixture-descriptor',
            modelVersion: 'fixture-descriptor-20261101',
            isDefaultFor: ['media-descriptor'],
            inferenceCapabilities: { supportedInputKinds: ['image'] },
        }
        dynamoDBService.scanItems.mockResolvedValue({ items: [defaultFixtures.reasoning, descriptor] })

        await expect(AiModelModel.getDefaultAiModel('media-descriptor')).resolves.toMatchObject(descriptor)
    })

    it.each([
        ['MISSING', [{
            ...defaultFixtures.reasoning,
            isDefaultFor: [],
        }]],
        ['AMBIGUOUS', [defaultFixtures.reasoning, {
            ...defaultFixtures.reasoning,
            model: 'second-reasoning-default',
        }]],
        ['INCOMPATIBLE', [{
            ...defaultFixtures.image,
            isDefaultFor: ['reasoning'],
        }]],
    ])('reports a %s reasoning default without substituting another model', async (reason, items) => {
        dynamoDBService.scanItems.mockResolvedValue({ items })

        await expect(AiModelModel.getDefaultAiModel('reasoning')).rejects.toThrow(`AI_MODEL_CATALOG_DEFAULT_${reason}:reasoning`)
    })
})

describe('AiModel.getAiModelByVersion', () => {
    it('reads the exact version rather than the canonical family key', async () => {
        const exact = {
            provider: 'OpenAI',
            model: 'fixture-model',
            modelVersion: 'fixture-model-20261101',
            inferenceProviderCalledByThePlatform: 'aws-bedrock',
        }
        dynamoDBService.queryItems.mockResolvedValue({ items: [exact, {
            ...exact,
            modelVersion: 'fixture-model-20261001',
        }] })

        await expect(AiModelModel.getAiModelByVersion({
            provider: 'OpenAI',
            modelVersion: exact.modelVersion,
        })).resolves.toMatchObject(exact)
        expect(dynamoDBService.queryItems).toHaveBeenCalledWith(expect.objectContaining({
            keyConditions: { provider: 'OpenAI' },
            consistentRead: true,
            fetchAllItems: true,
        }))
    })
})

describe('AiModel.getAiModel', () => {
    it('omits pricing metadata by default and preserves request contract fields', async () => {
        const modelRecord = {
            provider: 'Google',
            model: 'gemini-3.1-flash-image',
            modelVersion: 'gemini-3.1-flash-image',
            providerTitle: 'Google',
            imageSizeMode: 'resolution',
            imageSizes: [{ value: '1024x1024' }],
            imageReferenceCapabilities: {
                maxReferenceImages: 14,
                maxIdentityReferenceImages: 5,
                conditioningModes: ['edit', 'identity', 'style'],
                inputFidelity: 'provider-managed',
                supportsIterativeEdit: true,
                supportsMask: false,
                supportsStructureControl: true,
                supportsPoseControl: true,
                supportsDeterministicSeed: false,
                maxOutputPixels: 4194304,
                supportedAspectRatios: ['1:1'],
            },
            modalities: [{ modality: 'image_generation' }],
            inferenceProviderCalledByThePlatform: 'google',
            inferenceProviders: {
                google: {
                    inferenceProviderTitle: 'Google',
                    isCalledByThePlatform: true,
                    reportedBySources: [],
                    modelKeyAtSource: {},
                    pricing: {
                        currency: 'USD',
                        input: 0.1,
                        output: 0.2,
                    },
                },
            },
        }
        dynamoDBService.getItem.mockImplementation(async () => ({ ...modelRecord }))

        const model = await AiModelModel.getAiModel({
            provider: 'Google',
            model: 'gemini-3.1-flash-image',
        })

        expect(dynamoDBService.getItem).toHaveBeenCalledWith(expect.objectContaining({
            key: {
                provider: 'Google',
                model: 'gemini-3.1-flash-image',
            },
            origin: 'model::AiModel->getAiModel()',
        }))
        expect(model).toMatchObject({
            provider: 'Google',
            model: 'gemini-3.1-flash-image',
            providerTitle: 'Google',
            imageSizeMode: 'resolution',
            imageSizes: [{ value: '1024x1024' }],
            imageReferenceCapabilities: expect.objectContaining({
                maxReferenceImages: 14,
                inputFidelity: 'provider-managed',
            }),
        })
        expect(model?.inferenceProviders?.google).not.toHaveProperty('pricing')
    })

    it('returns pricing metadata when omitPricing is false', async () => {
        dynamoDBService.getItem.mockImplementation(async () => ({
            provider: 'Google',
            model: 'gemini-3.1-flash-image',
            modelVersion: 'gemini-3.1-flash-image',
            inferenceProviderCalledByThePlatform: 'google',
            inferenceProviders: {
                google: {
                    isCalledByThePlatform: true,
                    pricing: {
                        currency: 'USD',
                        input: 0.1,
                        output: 0.2,
                    },
                },
            },
        }))

        const model = await AiModelModel.getAiModel({
            provider: 'Google',
            model: 'gemini-3.1-flash-image',
            omitPricing: false,
        })

        expect(model?.inferenceProviders?.google.pricing).toEqual({
            currency: 'USD',
            input: 0.1,
            output: 0.2,
        })
    })
})
