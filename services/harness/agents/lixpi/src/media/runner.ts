import {
    CapabilityMediaStrategyRegistry,
    type CapabilityModuleCatalog,
} from '@lixpi/capability-system/backend'
import {
    type RunnerInferenceRoute,
} from '../wire.ts'
import { bedrockInference } from '../bedrock-inference.ts'
import { MediaApplication } from './application.ts'
import {
    MEDIA_WORKFLOW_ROUTE,
    isMediaWorkflowInput,
    type MediaWorkflowOutcome,
} from './contract.ts'
import { MediaBranchAmbiguityError } from './graph/media-branch-resolver.ts'
import { MediaGenerationMatrixOrchestrator } from './orchestration/media-generation-matrix.ts'
import { CURRENT_MEDIA_PROVIDER_DEFINITIONS } from './providers/current-media-provider-definitions.ts'
import { ProviderRegistry } from './providers/provider-registry.ts'
import { ImageRouter } from './tools/image-router.ts'
import { VideoRouter } from './tools/video-router.ts'

export const createMediaInferenceRoutes = (
    options: {
        modules?: CapabilityModuleCatalog
        scratchDirectory?: string
    } = {},
): Map<string, RunnerInferenceRoute> => {
    const configured = bedrockInference.isEnabledFor('anthropic')
        || bedrockInference.isEnabledFor('stability')
        || process.env.ANTHROPIC_API_KEY
        || process.env.OPENAI_API_KEY
        || process.env.GOOGLE_API_KEY
        || process.env.STABLE_DIFFUSION_API_KEY
        || process.env.BYTEPLUS_ARK_API_KEY
        || process.env.ARK_API_KEY

    if (!configured)
        return new Map()

    const strategies = new CapabilityMediaStrategyRegistry()
    options.modules?.registerMediaStrategies(strategies)

    return new Map([[MEDIA_WORKFLOW_ROUTE, async (
        request,
        call,
        signal,
    ) => {
        if (
            request.operation !== 'media-workflow'
            || !isMediaWorkflowInput(request.input)
        )
            throw new Error('INFERENCE_OPERATION_SCOPE_DENIED')

        const input = request.input
        const application = new MediaApplication(
            call,
            signal,
            { enabled: input.data.billing?.enabled === true },
            options.scratchDirectory,
        )
        const registry = new ProviderRegistry(application, CURRENT_MEDIA_PROVIDER_DEFINITIONS)
        const images = new ImageRouter(
            registry,
            application,
            strategies,
        )
        const videos = new VideoRouter(registry, application)
        registry.setImageRouter(
            images.execute.bind(images),
        )
        registry.setVideoRouter(
            videos.execute.bind(videos),
        )
        let value: MediaWorkflowOutcome = { status: 'completed' }

        try {
            if (input.kind === 'matrix')
                await new MediaGenerationMatrixOrchestrator(registry, application).process(input.data)
            else
                await registry.process(
                    input.instanceKey,
                    input.provider,
                    input.data,
                )
        } catch (error) {
            if (!(error instanceof MediaBranchAmbiguityError))
                throw error

            value = {
                status: 'branch-ambiguous',
                candidateAssetIds: error.candidateAssetIds,
                rationale: error.rationale,
            }
        }

        return {
            operation: 'media-workflow',
            value,
        }
    }]])
}
