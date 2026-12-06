import {
    describe,
    expect,
    it,
    vi,
} from 'vitest'
import {
    NATS_SUBJECTS,
    type CharacterFidelityAssessmentRequest,
} from '@lixpi/constants'

const mocks = vi.hoisted(() => ({
    assetGet: vi.fn(),
    blobGet: vi.fn(),
}))

vi.mock('../models/asset.ts', () => ({ default: { get: mocks.assetGet } }))
vi.mock('../services/blob-storage.ts', () => ({ getContentAddressedBlob: mocks.blobGet }))

import { createCharacterCreatorRuntimePorts } from './character-creator-platform-adapter.ts'

const imageGeneration = { generate: vi.fn() }

const fidelityRequest: CharacterFidelityAssessmentRequest = {
    jobId: 'job-1',
    organizationId: 'org-1',
    panelId: 'head-front',
    attemptId: 'attempt-1',
    sources: [],
    candidate: {
        organizationId: 'org-1',
        bucketName: 'transient-media-org-1-files',
        objectKey: `partial-${'a'.repeat(64)}.png`,
        mimeType: 'image/png',
        byteLength: 100,
    },
    expectedFaceVisibility: 'required',
    sourceMedium: 'photograph',
}

describe('Character Creator API platform adapter', () => {

    it('reauthorizes Assets and exposes runtime renditions plus durable composition metadata', async () => {
        mocks.assetGet.mockResolvedValue({
            assetId: 'asset-1',
            organizationId: 'org-1',
            composition: {
                schemaVersion: 'asset-media-composition-v1',
                kind: 'character-sheet',
                capabilityId: 'global.character-creator',
                sourceAssetIds: ['source-1'],
                components: [{
                    componentId: 'body-back',
                    role: 'character-sheet-panel',
                    title: 'Back body',
                    blobHash: 'a'.repeat(64),
                    mimeType: 'image/png',
                    byteSize: 100,
                }],
            },
            media: {
                renditions: {
                    canonical: {
                        status: 'ready',
                        blobHash: 'canonical-hash',
                        mimeType: 'image/png',
                    },
                    original: {
                        status: 'ready',
                        blobHash: 'original-hash',
                        mimeType: 'image/jpeg',
                    },
                    preview: {
                        status: 'ready',
                        blobHash: 'preview-hash',
                        mimeType: 'image/webp',
                    },
                },
            },
        })
        const ports = createCharacterCreatorRuntimePorts({
            imageGeneration,
            natsService: {} as never,
        })
        expect(ports.imageGeneration).toBe(imageGeneration)

        const asset = await ports.referenceAssets.getAuthorizedAsset({
            assetId: 'asset-1',
            organizationId: 'org-1',
            workspaceId: 'workspace-1',
            userId: 'user-1',
        })

        expect(mocks.assetGet).toHaveBeenCalledWith({
            assetId: 'asset-1',
            requester: {
                userId: 'user-1',
                workspaceIds: ['workspace-1'],
                editableWorkspaceIds: ['workspace-1'],
                organizationIds: ['org-1'],
            },
        })
        expect(asset.media?.renditions).toEqual({
            canonical: {
                status: 'ready',
                blobHash: 'canonical-hash',
                mimeType: 'image/png',
            },
            original: {
                status: 'ready',
                blobHash: 'original-hash',
                mimeType: 'image/jpeg',
            },
        })
        expect(asset.composition).toEqual(expect.objectContaining({
            sourceAssetIds: ['source-1'],
            components: [expect.objectContaining({ componentId: 'body-back' })],
        }))
    })

    it('uses the internal fidelity subject and stops waiting when cancelled', async () => {
        const response = {
            jobId: 'job-1',
            panelId: 'head-front',
            attemptId: 'attempt-1',
            metric: {
                available: false,
                unavailableReason: 'source-face-not-found' as const,
            },
            sourceDetections: [],
            candidateDetections: [],
            detector: {
                artifactId: 'yunet',
                sha256: 'a',
            },
            recognizer: {
                artifactId: 'sface',
                sha256: 'b',
            },
        }
        const natsService = { request: vi.fn(async () => response) }
        const ports = createCharacterCreatorRuntimePorts({
            imageGeneration,
            natsService: natsService as never,
        })

        await expect(ports.fidelity.assess(fidelityRequest)).resolves.toEqual(response)
        expect(natsService.request).toHaveBeenCalledWith(
            NATS_SUBJECTS.CHARACTER_FIDELITY_SUBJECTS.ASSESS_PANEL,
            fidelityRequest,
            15_000,
        )

        const pendingNats = { request: vi.fn(() => new Promise(() => undefined)) }
        const pendingPorts = createCharacterCreatorRuntimePorts({
            imageGeneration,
            natsService: pendingNats as never,
        })
        const controller = new AbortController()
        const assessment = pendingPorts.fidelity.assess(fidelityRequest, controller.signal)
        controller.abort(new Error('cancelled'))

        await expect(assessment).rejects.toThrow('cancelled')
    })
})
