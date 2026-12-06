import {
    type AiModelId,
    type MediaGenerationRun,
} from '@lixpi/constants'

export type PreassignedCapabilityMediaRun = {
    assetId: string
    reasoningModelId: AiModelId
    reasoningRunId: string
    reasoningIndex: number
    mediaModelId: AiModelId
    mediaType: 'image' | 'video'
    mediaIndex: number
    mediaRunId: string
}

export const resolveDurableMediaRuns = (runs: readonly MediaGenerationRun[] | undefined): PreassignedCapabilityMediaRun[] | undefined => {
    if (!runs?.length)
        return undefined

    const resolved = runs.flatMap((run): PreassignedCapabilityMediaRun[] => {
        if (
            !run.outputAssetId
            || !run.reasoningRunId
            || !run.mediaRunId
            || !run.mediaType
            || run.mediaIndex === undefined
        )
            return []

        return [{
            assetId: run.outputAssetId,
            reasoningModelId: run.reasoningModelId,
            reasoningRunId: run.reasoningRunId,
            reasoningIndex: run.reasoningIndex,
            mediaModelId: run.modelId,
            mediaType: run.mediaType,
            mediaIndex: run.mediaIndex,
            mediaRunId: run.mediaRunId,
        }]
    })

    return resolved.length === runs.length ? resolved : undefined
}
