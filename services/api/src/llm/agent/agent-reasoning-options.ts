import {
    type AgentModelProfile,
} from '@lixpi/agent-runtime/wire'
import {
    type AgentLocalModelDescriptor,
    type MediaGenerationConfigSelectionGroup,
} from '@lixpi/constants'

const supportedControls = ['reasoningEffort', 'reasoningMode', 'reasoningVerbosity'] as const
type AgentReasoningOptions = Partial<Record<(typeof supportedControls)[number], string>>

export const resolveAgentReasoningOptions = (
    profile: AgentModelProfile,
    modelId: string,
    groups: MediaGenerationConfigSelectionGroup[] = [],
): AgentReasoningOptions => {
    const selected: AgentReasoningOptions = {}

    for (const group of groups.filter(group => group.modelIds.includes(modelId)))
        for (const [key, value] of Object.entries(group.values)) {
            const controlKey = supportedControls.find(candidate => candidate === key)

            if (!controlKey)
                throw new Error(`AGENT_REASONING_CONTROL_UNSUPPORTED:${key}`)

            if (
                selected[controlKey] !== undefined
                && selected[controlKey] !== value
            )
                throw new Error('AGENT_REASONING_CONTROL_CONFLICT')

            selected[controlKey] = value
        }

    const options: AgentReasoningOptions = {}

    for (const key of supportedControls) {
        const control = profile.reasoningGenerationControls?.find(control => control.key === key)
        const value = selected[key] ?? control?.defaultValue

        if (value === undefined)
            continue

        if (!control?.options.some(option => option.value === value))
            throw new Error(key === 'reasoningEffort' ? 'AGENT_REASONING_EFFORT_UNSUPPORTED' : `AGENT_REASONING_CONTROL_UNSUPPORTED:${key}`)

        options[key] = value
    }

    return options
}

// A runner receives only what it needs to build a request. Catalog fields such
// as pricing stay with the application.
export const runnerModelProfile = (profile: AgentModelProfile): AgentModelProfile => ({
    model: profile.model,
    modelVersion: profile.modelVersion,
    contextWindow: profile.contextWindow,
    maxCompletionSize: profile.maxCompletionSize,
    inferenceCapabilities: profile.inferenceCapabilities,
    reasoningGenerationControls: profile.reasoningGenerationControls,
    inferenceProviderCalledByThePlatform: profile.inferenceProviderCalledByThePlatform,
})

export const localAgentModelProfile = (model: AgentLocalModelDescriptor): AgentModelProfile => ({
    model: model.modelId,
    modelVersion: model.modelId,
    contextWindow: model.contextWindow,
    maxCompletionSize: model.maxCompletionTokens,
    inferenceProviderCalledByThePlatform: 'local',
    inferenceCapabilities: {
        thinkingMode: 'none',
        requiresAutoToolChoiceWithThinking: false,
        supportsTemperature: false,
        supportsSystemPrompt: true,
        requiresClosedJsonSchema: false,
        supportedInputKinds: model.supportsImages ? ['image', 'video-frame'] : [],
    },
})
