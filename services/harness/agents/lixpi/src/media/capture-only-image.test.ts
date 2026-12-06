import {
    describe,
    expect,
    it,
    vi,
} from 'vitest'
import {
    buildCharacterSheetRenderPlan,
    type CapabilityMediaExecutionContext,
} from '@lixpi/capability-system/backend'
import { createCaptureOnlyImageGeneration } from './capture-only-image.ts'

const imageReferenceCapabilities = {
    maxReferenceImages: 16,
    maxIdentityReferenceImages: 5,
    conditioningModes: ['edit', 'identity', 'style'] as const,
    inputFidelity: 'high' as const,
    supportsIterativeEdit: true,
    supportsMask: true,
    supportsStructureControl: false,
    supportsPoseControl: false,
    supportsDeterministicSeed: false,
    maxOutputPixels: 1_572_864,
    supportedAspectRatios: ['1:1', '3:2'],
}

const createContext = (): CapabilityMediaExecutionContext => ({
    organizationId: 'org-1',
    userId: 'user-1',
    workspaceId: 'workspace-1',
    conversationAssetId: 'thread-1',
    generationRequestId: 'request-1',
    mediaRunId: 'media-1',
    reasoningModel: {
        provider: 'OpenAI',
        modelVersion: 'reasoning-1',
    },
    imageModel: {
        provider: 'OpenAI',
        modelVersion: 'gpt-image-1.5',
        requestedSize: '3:2',
        meta: {
            provider: 'OpenAI',
            model: 'gpt-image-1.5',
            modelVersion: 'gpt-image-1.5',
            imageSizeMode: 'resolution',
            imageSizes: [{ value: '1024x1024' }, { value: '1536x1024' }],
            imageReferenceCapabilities,
        },
    },
    sharedState: {
        authoritativePrompt: 'Create a courier.',
        mediaReferenceAliases: [],
        sourceSubjectIdentityClassifications: [],
        capabilityInstructions: [],
        capabilityReferences: [],
        capabilityOutputs: [],
    },
    eventMeta: {
        userId: 'user-1',
        organizationId: 'org-1',
    },
})

const capability = {
    handle: 'admitted-character-sheet',
    mediaKind: 'character-sheet',
    toolDefinitions: [],
    requiredOnlyOutputIds: [],
}

describe('Capture-only image generation', () => {
    it('renders through the selected provider and model without catalog defaults', async () => {
        const process = vi.fn(async (request: {
            captureOnlyImagePartialHandler?: (
                imageBase64: string,
                providerPartialIndex: number,
            ) => Promise<void>
        }) => {
            await request.captureOnlyImagePartialHandler?.('BA==', 1)

            return {
                generatedImages: [Buffer.from([1, 2, 3]).toString('base64')],
                imageReferenceAdaptation: {
                    included: [{ role: 'original-source' }],
                    omitted: [{ role: 'pose-reference' }],
                },
            }
        })
        const remove = vi.fn()
        const onImagePartial = vi.fn(async () => undefined)
        const registry = {
            createTransient: vi.fn(() => ({ process })),
            remove,
            stop: vi.fn(),
        }
        const generation = createCaptureOnlyImageGeneration(registry as never, capability)
        const plan = buildCharacterSheetRenderPlan({
            capabilityRunId: 'run-1',
            sourceAssetIds: ['asset-1'],
            userPrompt: 'Desert courier',
        })
        const panel = plan.panels[0]!
        const result = await generation.generate({
            context: createContext(),
            plan,
            operationKey: `${plan.capabilityRunId}:${panel.panelId}:1`,
            usageMode: 'character-creator',
            prompt: 'one panel',
            references: [{
                url: 'data:image/png;base64,AQID',
                role: 'original-source',
                fileName: 'source.png',
            }],
            onImagePartial,
        })

        expect(registry.createTransient).toHaveBeenCalledWith(
            expect.stringContaining(`${plan.capabilityRunId}:${panel.panelId}:1`),
            'OpenAI',
        )
        expect(process).toHaveBeenCalledWith(expect.objectContaining({
            aiModelMetaInfo: expect.objectContaining({ modelVersion: 'gpt-image-1.5' }),
            imageSize: '1536x1024',
            mediaCapability: capability,
            preflightResolved: true,
            providerRequestAuthorized: false,
            captureOnlyImageGeneration: true,
            captureOnlyImagePartialHandler: expect.any(Function),
        }))
        expect(onImagePartial).toHaveBeenCalledWith('BA==', 1)
        expect(result.image).toBe(Buffer.from([1, 2, 3]).toString('base64'))
        expect(result.includedReferenceRoles).toEqual(['original-source'])
        expect(result.omittedReferenceRoles).toEqual(['pose-reference'])
        expect(remove).toHaveBeenCalledOnce()
    })

    it('propagates a stopped nested provider as cancellation instead of missing output', async () => {
        const process = vi.fn(async () => ({ cancelledByUser: true }))
        const remove = vi.fn()
        const registry = {
            createTransient: vi.fn(() => ({ process })),
            remove,
            stop: vi.fn(),
        }
        const generation = createCaptureOnlyImageGeneration(registry as never, capability)
        const plan = buildCharacterSheetRenderPlan({
            capabilityRunId: 'run-1',
            sourceAssetIds: ['asset-1'],
            userPrompt: 'Character study',
        })
        const panel = plan.panels[0]!

        await expect(generation.generate({
            context: createContext(),
            plan,
            operationKey: `${plan.capabilityRunId}:${panel.panelId}:1`,
            usageMode: 'character-creator',
            prompt: 'one panel',
            references: [],
        })).rejects.toMatchObject({ name: 'AbortError' })

        expect(remove).toHaveBeenCalledOnce()
    })

    it('forwards module-owned canonical and adjacent references unchanged', async () => {
        const process = vi.fn(async () => ({ generatedImages: ['AQID'] }))
        const registry = {
            createTransient: () => ({ process }),
            remove: vi.fn(),
            stop: vi.fn(),
        }
        const generation = createCaptureOnlyImageGeneration(registry as never, capability)
        const plan = buildCharacterSheetRenderPlan({
            capabilityRunId: 'run-1',
            sourceAssetIds: [],
            userPrompt: 'Character',
        })
        await generation.generate({
            context: createContext(),
            plan,
            operationKey: `${plan.capabilityRunId}:action-run:1`,
            usageMode: 'character-creator',
            prompt: 'run',
            references: [
                {
                    url: 'data:image/png;base64,BA==',
                    role: 'edit-target',
                    fileName: 'EDIT_TARGET_body-back.png',
                },
                {
                    url: 'data:image/png;base64,BQ==',
                    role: 'edit-target-identity',
                    fileName: 'EDIT_TARGET_IDENTITY_FACE.png',
                },
                {
                    url: 'data:image/png;base64,AQ==',
                    role: 'canonical-anchor',
                    fileName: 'body-front.png',
                },
                {
                    url: 'data:image/png;base64,Ag==',
                    role: 'adjacent-angle',
                    fileName: 'head-front.png',
                },
                {
                    url: 'data:image/png;base64,Aw==',
                    role: 'opposite-angle',
                    fileName: 'body-back.png',
                },
            ],
        })

        expect(process).toHaveBeenCalledWith(expect.objectContaining({
            imageGenerationReferences: expect.arrayContaining([
                expect.objectContaining({
                    role: 'edit-target',
                    fileName: 'EDIT_TARGET_body-back.png',
                }),
                expect.objectContaining({
                    role: 'edit-target-identity',
                    fileName: 'EDIT_TARGET_IDENTITY_FACE.png',
                }),
                expect.objectContaining({
                    role: 'canonical-anchor',
                    fileName: 'body-front.png',
                }),
                expect.objectContaining({
                    role: 'adjacent-angle',
                    fileName: 'head-front.png',
                }),
                expect.objectContaining({
                    role: 'opposite-angle',
                    fileName: 'body-back.png',
                }),
            ]),
        }))
    })

    it('requires an admitted capability view before creating a provider', async () => {
        const registry = {
            createTransient: vi.fn(),
            remove: vi.fn(),
            stop: vi.fn(),
        }
        const generation = createCaptureOnlyImageGeneration(registry as never, undefined as never)

        await expect(generation.generate({
            context: createContext(),
            plan: buildCharacterSheetRenderPlan({
                capabilityRunId: 'run-1',
                sourceAssetIds: ['asset-1'],
                userPrompt: 'Character study',
            }),
            operationKey: 'run-1:head-front:1',
            usageMode: 'character-creator',
            prompt: 'one panel',
            references: [],
        })).rejects.toThrow('CAPTURE_ONLY_IMAGE_CAPABILITY_REQUIRED')

        expect(registry.createTransient).not.toHaveBeenCalled()
    })
})
