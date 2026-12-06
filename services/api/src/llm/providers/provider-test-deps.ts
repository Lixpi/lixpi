import { vi } from 'vitest'
import {
    getAttachedCapabilityModelTools,
    getStandingCapabilityModelTools,
    type CapabilityDispatcher,
    type SealedResolvedCapabilityPlan,
} from '@lixpi/capability-system/backend'
import {
    type CapabilityGenerationTrace,
    type ProviderName,
} from '@lixpi/constants'
import { UsageReporter } from '@lixpi/usage-reporter'
import {
    MediaApplication,
    stateForApplication,
    type MediaCapabilityView,
} from '@lixpi/agent-runtime/media/application'
import {
    type BaseProviderDeps,
} from '@lixpi/agent-runtime/media/providers/base-provider'
import { CURRENT_MEDIA_PROVIDER_DEFINITIONS } from '@lixpi/agent-runtime/media/providers/current-media-provider-definitions'
import {
    type ProviderState,
} from '@lixpi/agent-runtime/media/graph/state'
import {
    type AgentGraphCall,
} from '@lixpi/agent-runtime/wire'
import { CapabilityModelToolExecutor } from '../../capability-system/capability-model-tool-executor.ts'

const callWithoutApplication: AgentGraphCall = async callback => {
    if (callback.operation === 'media-resolve-images')
        return callback.content as never

    if (callback.operation === 'media-submitted')
        return undefined as never

    throw new Error(`Unexpected provider test callback ${callback.operation}`)
}

export const providerTestApplication = (call: AgentGraphCall = callWithoutApplication): MediaApplication => new MediaApplication(
    call,
    new AbortController().signal,
    { enabled: false },
)

export const providerTestDeps = (
    provider: keyof typeof CURRENT_MEDIA_PROVIDER_DEFINITIONS & ProviderName,
    application: MediaApplication = providerTestApplication(),
): BaseProviderDeps => ({
    application,
    usageReporter: new UsageReporter(),
    runImageRouter: vi.fn(),
    runVideoRouter: vi.fn(),
    mediaProviderDefinition: CURRENT_MEDIA_PROVIDER_DEFINITIONS[provider],
})

export const capabilityTestView = (plan: SealedResolvedCapabilityPlan): MediaCapabilityView => ({
    handle: 'test-capability-plan',
    toolDefinitions: [
        ...getStandingCapabilityModelTools(),
        ...getAttachedCapabilityModelTools(plan),
    ],
    requiredOnlyOutputIds: plan.serializable.rootCapabilityIds.filter(id => {
        const tool = plan.getManifest(id)?.manifest.tool

        return tool?.executionPolicy === 'model-required' && tool.modelAxisPolicy?.outputMode === 'capability-only'
    }),
})

export const capabilityTestApplication = (
    dispatcher: Pick<CapabilityDispatcher, 'search' | 'use'>,
    plan?: SealedResolvedCapabilityPlan,
): MediaApplication => {
    const call: AgentGraphCall = async callback => {
        if (callback.operation !== 'media-capability-tool')
            return await callWithoutApplication(callback)

        const state = {
            ...callback.state,
            resolvedCapabilityPlan: plan,
        } as ProviderState
        let trace: CapabilityGenerationTrace | undefined
        const tool = new CapabilityModelToolExecutor(
            state,
            dispatcher as CapabilityDispatcher,
            { onGenerationTrace: value => void (trace = value) },
        )
        const { result } = await tool.execute(callback.tool, new AbortController().signal)

        return {
            result,
            patch: stateForApplication(state),
            trace,
        } as never
    }

    return providerTestApplication(call)
}
