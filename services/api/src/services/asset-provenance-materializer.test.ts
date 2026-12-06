import {
    afterEach,
    describe,
    expect,
    it,
    vi,
} from 'vitest'

import {
    type Asset,
    type MediaGenerationProgressState,
    type MediaGenerationRunMeta,
} from '@lixpi/constants'

import {
    getReasoningPreambleSummary,
    includeLineageProgressInAssetProvenance,
    materializeAssetProvenance,
} from './asset-provenance-materializer.ts'
import * as assetModel from '../models/asset.ts'
import BlobModel from '../models/blob.ts'
import MediaGenerationRequestModel from '../models/media-generation-request.ts'
import AssetDocumentService from './asset-document-service.ts'

afterEach(() => {
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
})

const makeProgress = (): MediaGenerationProgressState => {
    return {
        generationRequestId: 'request-1',
        mediaRunId: 'media-1',
        status: 'completed',
        message: 'Done.',
        progress: {
            phase: 'composing',
            completedSteps: 2,
            totalSteps: 2,
            message: 'Done.',
            items: [{
                id: 'generation',
                title: 'Generate media',
                status: 'completed',
            }],
        },
        updatedAt: 10,
    }
}

const makeGenerationRun = (overrides: Partial<MediaGenerationRunMeta> = {}): MediaGenerationRunMeta => {
    return {
        generationRequestId: 'request-1',
        reasoningRunId: 'reasoning-1',
        mediaRunId: 'media-1',
        reasoningModelId: 'openai:gpt-5',
        mediaModelId: 'openai:gpt-image-1',
        reasoningIndex: 0,
        ...overrides,
    }
}

it('does not seal provenance after the media request stops during the provenance Blob write', async () => {
    const abort = new AbortController()
    const generationRun = makeGenerationRun()
    const asset = {
        assetId: 'asset-1',
        organizationId: 'org-1',
        documents: {},
        revision: 1,
        states: {
            lifecycle: 'active',
            provenance: 'building',
        },
        lineage: {
            sourceConversationAssetId: 'conversation-1',
            reasoningRunId: generationRun.reasoningRunId,
            mediaRunId: generationRun.mediaRunId,
        },
    } as Asset
    vi.spyOn(assetModel, 'getAssetRecord').mockResolvedValue(asset)
    vi.spyOn(assetModel, 'buildAssetProjectionOperations').mockResolvedValue([])
    const publish = vi.spyOn(assetModel, 'publishAssetEvent').mockImplementation(() => {})
    vi.spyOn(AssetDocumentService, 'loadCurrentSnapshot').mockResolvedValue(null)
    vi.spyOn(MediaGenerationRequestModel, 'get').mockResolvedValue(undefined)
    vi.spyOn(BlobModel, 'getReference').mockResolvedValue(undefined)
    vi.spyOn(BlobModel, 'store').mockImplementationOnce(async () => {
        abort.abort(new Error('MEDIA_OUTPUT_CANCELLED'))

        return {
            blobKey: 'org-1:provenance',
            blobHash: 'a'.repeat(64),
            organizationId: 'org-1',
            status: 'staging',
        } as Awaited<ReturnType<typeof BlobModel.store>>
    })
    const transactWrite = vi.fn()
    vi.stubGlobal('dynamoDBService', { transactWrite })

    await expect(materializeAssetProvenance({
        assetId: asset.assetId,
        workspaceId: 'workspace-1',
        conversationAssetId: 'conversation-1',
        generationRun,
        terminalStatus: 'completed',
        allowMinimalCompletedProjection: true,
        assertCurrent: async () => abort.signal.throwIfAborted(),
    })).rejects.toThrow('MEDIA_OUTPUT_CANCELLED')
    expect(transactWrite).not.toHaveBeenCalled()
    expect(publish).not.toHaveBeenCalled()
})

describe('asset provenance generation progress', () => {
    it('seals the shared lineage prefix before the media-run-specific timeline', () => {
        const result = includeLineageProgressInAssetProvenance({
            generationRequestId: 'request-1',
            mediaRunId: 'media-1',
            status: 'completed',
            message: 'Done.',
            progress: {
                phase: 'composing',
                completedSteps: 2,
                totalSteps: 2,
                message: 'Done.',
                items: [
                    {
                        id: 'provider',
                        title: 'Prepare provider run',
                        status: 'completed',
                    },
                    {
                        id: 'generation',
                        title: 'Generate media',
                        status: 'completed',
                    },
                ],
            },
            updatedAt: 10,
        }, 'I will create the requested character sheet.')

        expect(result.progress.items).toEqual([
            expect.objectContaining({
                id: 'lineage:understand-request',
                summary: 'I will create the requested character sheet.',
            }),
            expect.objectContaining({ id: 'lineage:resolve-capabilities-and-references' }),
            expect.objectContaining({ id: 'lineage:resolve-branch-lineage' }),
            expect.objectContaining({ id: 'provider' }),
            expect.objectContaining({ id: 'generation' }),
        ])
    })

    it('seals only assistant preamble into Understand request, excluding generation prompts', () => {
        const summary = getReasoningPreambleSummary({
            type: 'doc',
            content: [{
                type: 'aiReasoningSection',
                attrs: {
                    generationRequestId: 'request-1',
                    reasoningRunId: 'reasoning-1',
                },
                content: [
                    {
                        type: 'paragraph',
                        content: [{
                            type: 'text',
                            text: 'I will build the requested character.',
                        }],
                    },
                    {
                        type: 'aiCollapsibleBlock',
                        content: [{
                            type: 'paragraph',
                            content: [{
                                type: 'text',
                                text: 'Long media-generation prompt must not leak into the preamble.',
                            }],
                        }],
                    },
                ],
            }],
        }, {
            generationRequestId: 'request-1',
            reasoningRunId: 'reasoning-1',
        })

        expect(summary).toBe('I will build the requested character.')
    })

    it('preserves assistant preamble paragraph boundaries in history', () => {
        const summary = getReasoningPreambleSummary({
            type: 'doc',
            content: [{
                type: 'aiReasoningSection',
                attrs: {
                    generationRequestId: 'request-1',
                    reasoningRunId: 'reasoning-1',
                },
                content: [
                    {
                        type: 'paragraph',
                        content: [
                            {
                                type: 'text',
                                text: 'I inspected the references.',
                            },
                            {
                                type: 'text',
                                text: 'The visual direction is clear.',
                            },
                        ],
                    },
                    {
                        type: 'paragraph',
                        content: [{
                            type: 'text',
                            text: 'I will now generate the media.',
                        }],
                    },
                ],
            }],
        }, {
            generationRequestId: 'request-1',
            reasoningRunId: 'reasoning-1',
        })

        expect(summary).toBe(
            'I inspected the references. The visual direction is clear.\n\nI will now generate the media.',
        )
    })
})

// =============================================================================
// SEALED LINEAGE EXECUTION TRACES
// =============================================================================

describe('asset provenance lineage traces', () => {
    it('seals canonical references onto the reasoning step and model call', () => {
        const items = includeLineageProgressInAssetProvenance(
            makeProgress(),
            'I will create the requested character sheet.',
            makeGenerationRun({
                lineageAssignment: {
                    assetId: 'asset-out',
                    generationRequestId: 'request-1',
                    branchId: 'branch-1',
                    referenceAssetIds: ['asset-ref-1', 'asset-ref-1', 'asset-ref-2'],
                    referenceNodeIds: [],
                    sourceContextNodeIds: [],
                    promptText: 'Create a character out of this reference',
                    createdAt: 1,
                },
            }),
        ).progress.items ?? []

        const understand = items.find(item => item.id === 'lineage:understand-request')
        expect(understand?.trace?.reasoning).toBe('I will create the requested character sheet.')
        expect(understand?.trace?.handles?.map(handle => handle.id)).toEqual([
            'asset-ref-1',
            'asset-ref-2',
        ])
        expect(understand?.trace?.modelCalls?.[0]).toMatchObject({
            role: 'reasoning',
            provider: 'openai',
            modelId: 'openai:gpt-5',
            prompt: 'Create a character out of this reference',
        })
        expect(understand?.trace?.modelCalls?.[0]?.inputHandles?.map(handle => handle.id)).toEqual([
            'asset-ref-1',
            'asset-ref-2',
        ])
    })

    it('seals each referenced Asset once onto the capability resolution step', () => {
        const items = includeLineageProgressInAssetProvenance(
            makeProgress(),
            '',
            makeGenerationRun({
                lineageAssignment: {
                    assetId: 'asset-out',
                    generationRequestId: 'request-1',
                    branchId: 'branch-1',
                    referenceAssetIds: ['asset-ref-1', 'asset-ref-1', 'asset-ref-2'],
                    referenceNodeIds: [],
                    sourceContextNodeIds: [],
                    promptText: 'prompt',
                    createdAt: 1,
                },
            }),
        ).progress.items ?? []

        const resolve = items.find(item => item.id === 'lineage:resolve-capabilities-and-references')
        expect(resolve?.trace?.handles).toEqual([
            {
                kind: 'media',
                id: 'asset-ref-1',
                displayName: 'asset-ref-1',
                mediaKind: 'image',
                role: 'message-reference',
            },
            {
                kind: 'media',
                id: 'asset-ref-2',
                displayName: 'asset-ref-2',
                mediaKind: 'image',
                role: 'message-reference',
            },
        ])
    })

    it('seals run, media, model, and branch identifiers onto the lineage step', () => {
        const items = includeLineageProgressInAssetProvenance(
            makeProgress(),
            '',
            makeGenerationRun({
                lineageAssignment: {
                    assetId: 'asset-out',
                    generationRequestId: 'request-1',
                    branchId: 'branch-1',
                    referenceAssetIds: [],
                    referenceNodeIds: [],
                    sourceContextNodeIds: [],
                    promptText: 'prompt',
                    createdAt: 1,
                },
            }),
        ).progress.items ?? []

        const lineage = items.find(item => item.id === 'lineage:resolve-branch-lineage')
        expect(lineage?.trace?.facts).toEqual([
            {
                label: 'Generation request',
                value: 'request-1',
            },
            {
                label: 'Reasoning run',
                value: 'reasoning-1',
            },
            {
                label: 'Media run',
                value: 'media-1',
            },
            {
                label: 'Media model',
                value: 'openai:gpt-image-1',
            },
            {
                label: 'Branch',
                value: 'branch-1',
            },
        ])
    })

    it('preserves the traces already carried by media-run items', () => {
        const progress = makeProgress()
        progress.progress.items = [{
            id: 'generation',
            title: 'Generate media',
            status: 'completed',
            trace: {
                traceVersion: 'execution-trace-v1',
                modelCalls: [{
                    id: 'render',
                    role: 'media',
                    provider: 'openai',
                    modelId: 'openai:gpt-image-1',
                }],
            },
        }]

        const items = includeLineageProgressInAssetProvenance(progress, '', makeGenerationRun()).progress.items ?? []

        expect(items.at(-1)?.trace?.modelCalls?.[0]?.id).toBe('render')
    })

    it('omits every lineage trace that would carry nothing when no generation run is supplied', () => {
        const items = includeLineageProgressInAssetProvenance(makeProgress(), '').progress.items ?? []

        expect(items.find(item => item.id === 'lineage:understand-request')?.trace).toBeUndefined()
        expect(items.find(item => item.id === 'lineage:resolve-capabilities-and-references')?.trace).toBeUndefined()
        expect(items.find(item => item.id === 'lineage:resolve-branch-lineage')?.trace).toBeUndefined()
    })
})
