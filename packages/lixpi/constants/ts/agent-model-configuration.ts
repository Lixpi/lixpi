import {
    type AgentOrchestrationAuthMode,
} from './account-preferences.ts'
import {
    AGENT_CAPABILITY_TIERS,
    type ConversationParticipantHarness,
} from './agent-session.ts'

export const AGENT_MODEL_COMPLEXITY_LIMIT = Number.MAX_SAFE_INTEGER

// Task and profile bounds are stored as DynamoDB numbers. The document
// client rejects larger magnitudes, and nonzero values below 1e-130
// are outside DynamoDB's number range.
export const isAgentModelComplexity = (value: unknown): value is number => typeof value === 'number'
    && Number.isFinite(value)
    && Math.abs(value) <= AGENT_MODEL_COMPLEXITY_LIMIT
    && (value === 0 || Math.abs(value) >= 1e-130)

export type AgentModelClass = {
    id: string
    label: string
    minComplexity: number
    maxComplexity: number
}

export type AgentModelClassMapping = {
    modelId: string
    modelClassId: string
    provider?: string
    harness?: Exclude<ConversationParticipantHarness, 'custom'>
}

// The account assigns one underlying model to an enrolled custom runner
// profile. An adapter's self-reported identifier is display metadata.
export type AgentCustomHarnessModelMapping = {
    runnerId: string
    profileId: string
    modelId: string
    modelClassId?: string
}

export type AgentModelRoutingPriority =
    | {
        kind: 'model'
        modelId: string
    }
    | {
        kind: 'harness'
        harness: ConversationParticipantHarness
        authMode?: AgentOrchestrationAuthMode
    }
    | {
        kind: 'provider'
        provider: string
    }

export type AgentModelConfigurationProfile = {
    id: string
    name: string
    classes: AgentModelClass[]
    models: AgentModelClassMapping[]
    customHarnesses: AgentCustomHarnessModelMapping[]
    priority?: AgentModelRoutingPriority[]
}

export type AgentModelConfigurations = {
    activeProfileId: string
    profiles: AgentModelConfigurationProfile[]
}

export const defaultAgentModelConfigurations = (): AgentModelConfigurations => {
    const id = 'lixpi-default'

    return {
        activeProfileId: id,
        profiles: [{
            id,
            name: 'Lixpi default',
            classes: AGENT_CAPABILITY_TIERS.map(
                (tier, index) => ({
                    id: tier.id,
                    label: tier.label,
                    minComplexity: index + 1,
                    maxComplexity: index + 1,
                }),
            ),
            models: AGENT_CAPABILITY_TIERS.flatMap(
                tier => tier.models.map(
                    modelId => ({
                        modelId,
                        modelClassId: tier.id,
                        provider: modelId.startsWith('claude-') ? 'anthropic' : 'openai',
                    }),
                ),
            ),
            customHarnesses: [],
            priority: [{
                kind: 'harness',
                harness: 'claude-code',
                authMode: 'customer-sign-in',
            }],
        }],
    }
}

export const activeAgentModelProfile = (configurations?: AgentModelConfigurations): AgentModelConfigurationProfile => configurations?.profiles.find(
    profile => profile.id === configurations.activeProfileId,
)
    ?? defaultAgentModelConfigurations().profiles[0]

export const configuredAgentModelClass = (
    profile: AgentModelConfigurationProfile,
    identity: {
        harness: ConversationParticipantHarness
        modelId?: string
        runnerId?: string
        profileId?: string
    },
): string | undefined => {
    if (identity.harness === 'custom') {
        const mapping = profile.customHarnesses.find(mapping => mapping.runnerId === identity.runnerId && mapping.profileId === identity.profileId)

        return mapping?.modelClassId ?? profile.models.find(model => model.harness === undefined && model.modelId === mapping?.modelId)?.modelClassId
    }

    return profile.models.find(model => model.harness === identity.harness && model.modelId === identity.modelId)?.modelClassId
        ?? profile.models.find(model => model.harness === undefined && model.modelId === identity.modelId)?.modelClassId
}
