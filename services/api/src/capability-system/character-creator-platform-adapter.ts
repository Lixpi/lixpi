import {
    warn as debugWarn,
    info as debugInfo,
} from '@lixpi/debug-tools'
import {
    type default as NatsService,
} from '@lixpi/nats-service'
import { AccountRequestContext } from '../services/account-request-context.ts'
import {
    NATS_SUBJECTS,
    type CharacterFidelityAssessmentRequest,
    type CharacterFidelityAssessmentResponse,
} from '@lixpi/constants'
import {
    type CharacterCreatorRuntimePorts,
    type CharacterReferenceRendition,
} from '@lixpi/capability-system/backend'

import { callStructuredVlm } from '../llm/structured-vlm/structured-vlm-client.ts'
import AssetModel from '../models/asset.ts'
import { getContentAddressedBlob } from '../services/blob-storage.ts'
import { TransientMediaStore } from '../services/transient-media-store.ts'

const DEFAULT_FIDELITY_TIMEOUT_MS = 15_000

export const createCharacterCreatorRuntimePorts = (args: {
    imageGeneration: CharacterCreatorRuntimePorts['imageGeneration']
    natsService: NatsService
}): CharacterCreatorRuntimePorts => {
    return {
        referenceAssets: {
            getAuthorizedAsset: async request => {
                const asset = await AssetModel.get({
                    assetId: request.assetId,
                    requester: {
                        userId: request.userId,
                        workspaceIds: [request.workspaceId],
                        editableWorkspaceIds: [request.workspaceId],
                        organizationIds: [request.organizationId],
                    },
                })

                if ('error' in asset)
                    throw new Error(`CHARACTER_REFERENCE_${asset.error}:${request.assetId}`)

                return {
                    assetId: asset.assetId,
                    organizationId: asset.organizationId,
                    ...(asset.composition ? { composition: structuredClone(asset.composition) } : {}),
                    ...(asset.media
                        ? {
                            media: {
                                renditions: {
                                    canonical: projectRendition(asset.media.renditions.canonical),
                                    original: projectRendition(asset.media.renditions.original),
                                },
                            },
                        }
                        : {}),
                }
            },
            readBlob: async request => await getContentAddressedBlob(request),
        },
        transientMedia: {
            create: context => {
                const store = new TransientMediaStore(
                    args.natsService,
                    {
                        organizationId: context.organizationId,
                        workspaceId: context.workspaceId,
                        conversationAssetId: context.conversationAssetId,
                        generationRequestId: context.generationRequestId,
                        mediaRunId: context.mediaRunId,
                    },
                )

                return {
                    putWithCoordinate: async input => {
                        const stored = await store.putWithCoordinate(input)

                        return {
                            coordinate: {
                                ...stored.coordinate,
                                mimeType: 'image/png',
                            },
                        }
                    },
                    clear: async () => await store.clear(),
                }
            },
        },
        imageGeneration: args.imageGeneration,
        structuredVlm: {
            call: async request =>
                await callStructuredVlm({
                    ...request,
                    natsService: args.natsService,
                }),
        },
        fidelity: {
            assess: async (request, signal) =>
                await assessCharacterFidelity(
                    args.natsService,
                    request,
                    signal,
                ),
        },
    }
}

const projectRendition = (
    rendition: {
        status?: string
        blobHash?: string
        mimeType?: string
    } | undefined,
): CharacterReferenceRendition | undefined =>
    rendition
        ? {
            status: rendition.status,
            blobHash: rendition.blobHash,
            mimeType: rendition.mimeType,
        }
        : undefined

const assessCharacterFidelity = async (
    natsService: NatsService,
    request: CharacterFidelityAssessmentRequest,
    signal?: AbortSignal,
): Promise<CharacterFidelityAssessmentResponse> => {
    if (signal?.aborted)
        throw signal.reason ?? new DOMException('Aborted', 'AbortError')

    const startedAt = Date.now()
    debugInfo(
        '[CharacterFidelity] dispatch',
        {
            jobId: request.jobId,
            panelId: request.panelId,
            attemptId: request.attemptId,
            sourceCount: request.sources.length,
            sourceMedium: request.sourceMedium,
            expectedFaceVisibility: request.expectedFaceVisibility,
            candidateObjectKey: request.candidate.objectKey,
            candidateByteLength: request.candidate.byteLength,
            timeoutMs: DEFAULT_FIDELITY_TIMEOUT_MS,
        },
    )
    const pending = natsService.request<CharacterFidelityAssessmentRequest, CharacterFidelityAssessmentResponse>(
        NATS_SUBJECTS.CHARACTER_FIDELITY_SUBJECTS.ASSESS_PANEL,
        {
            ...request,
            accountContext: AccountRequestContext.workContext(),
        },
        DEFAULT_FIDELITY_TIMEOUT_MS,
    )

    try {
        let response: CharacterFidelityAssessmentResponse

        if (!signal)
            response = await pending
        else {
            let abort: (() => void) | undefined
            const cancelled = new Promise<CharacterFidelityAssessmentResponse>((_resolve, reject) => {
                abort = () => reject(signal.reason ?? new DOMException('Aborted', 'AbortError'))
                signal.addEventListener(
                    'abort',
                    abort,
                    { once: true },
                )

                if (signal.aborted)
                    abort?.()
            })

            try {
                response = await Promise.race([pending, cancelled])
            } finally {
                if (abort)
                    signal.removeEventListener('abort', abort)
            }
        }

        debugInfo(
            '[CharacterFidelity] result',
            {
                jobId: request.jobId,
                panelId: request.panelId,
                attemptId: request.attemptId,
                durationMs: Date.now() - startedAt,
                available: response.metric.available,
                unavailableReason: response.metric.unavailableReason,
                cosineSimilarity: response.metric.cosineSimilarity,
                sourceDetectionCount: response.sourceDetections.length,
                candidateDetectionCount: response.candidateDetections.length,
                errorCode: response.error?.code,
                detectorArtifactId: response.detector.artifactId,
                recognizerArtifactId: response.recognizer.artifactId,
            },
        )

        return response
    } catch (error) {
        debugWarn(
            '[CharacterFidelity] request failed',
            {
                jobId: request.jobId,
                panelId: request.panelId,
                attemptId: request.attemptId,
                durationMs: Date.now() - startedAt,
                error: error instanceof Error ? error.message : String(error),
            },
        )

        throw error
    }
}
