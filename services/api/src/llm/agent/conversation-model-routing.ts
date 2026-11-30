import {
    agentCapabilityTierForModel,
    activeAgentModelProfile,
    configuredAgentModelClass,
    isAgentModelComplexity,
    isAgentTierInBand,
    type AgentModelConfigurationProfile,
    type AgentOrchestrationAuthMode,
    type AgentTierBand,
    type ConversationParticipantHarness,
} from '@lixpi/constants'
import {
    type BoundRunnerParticipant,
} from '../../services/agent-runner-bindings.ts'
import {
    type ConversationMeta,
} from './conversation-repository.ts'

export type ConversationModelProfileReader = (meta: ConversationMeta) => Promise<AgentModelConfigurationProfile | undefined>

export class ConversationModelRouting {
    readonly profile?: AgentModelConfigurationProfile

    static async load(
        meta: ConversationMeta,
        read?: ConversationModelProfileReader,
    ): Promise<ConversationModelRouting> {
        return new ConversationModelRouting(await read?.(meta))
    }

    constructor(profile?: AgentModelConfigurationProfile) {
        this.profile = profile
    }

    native(
        modelId: string,
        harness: Exclude<ConversationParticipantHarness, 'custom'> = 'lixpi',
    ): string | undefined {
        return this.profile
            ? configuredAgentModelClass(
                this.profile,
                {
                    modelId,
                    harness,
                },
            )
            : agentCapabilityTierForModel(modelId)
    }

    custom(
        runnerId: string,
        profileId: string,
    ): string | undefined {
        return this.profile ? configuredAgentModelClass(
            this.profile,
            {
                harness: 'custom',
                runnerId,
                profileId,
            },
        ) : undefined
    }

    binding(
        binding?: BoundRunnerParticipant,
        harness?: ConversationParticipantHarness,
    ): string | undefined {
        if (!this.profile)
            return (
                binding?.customProtocolVersion
                || binding?.harness === 'custom'
                || harness === 'custom'
            )
                ? undefined
                : binding?.modelClass

        if (!binding)
            return undefined

        const knownHarness = binding.harness
            ?? harness
            ?? (binding.customProtocolVersion ? 'custom' : undefined)

        return knownHarness ? configuredAgentModelClass(
            this.profile,
            {
                ...binding,
                harness: knownHarness,
            },
        )
            : this.profile.models.find(model => model.harness === undefined && model.modelId === binding.modelId)?.modelClassId
    }

    rank(candidate: {
        harness: ConversationParticipantHarness
        modelId?: string
        provider?: string
        runnerId?: string
        profileId?: string
        authMode?: AgentOrchestrationAuthMode
    }): number {
        const profile = this.profile ?? activeAgentModelProfile()
        const custom = candidate.harness === 'custom' ? profile.customHarnesses.find(
            mapping => mapping.runnerId === candidate.runnerId && mapping.profileId === candidate.profileId,
        ) : undefined
        const modelId = candidate.harness === 'custom' ? custom?.modelId : candidate.modelId
        const mappedProvider = profile.models.find(model => model.harness === candidate.harness && model.modelId === modelId)?.provider
            ?? profile.models.find(model => model.harness === undefined && model.modelId === modelId)?.provider
        const provider = candidate.provider
            ?? mappedProvider
            ?? (candidate.harness === 'codex'
                ? 'openai'
                : candidate.harness === 'claude-code'
                    ? 'anthropic'
                    : undefined)
        const priorities = profile.priority ?? []
        const index = priorities.findIndex(priority => {
            switch (priority.kind) {
                case 'model':
                    return priority.modelId === modelId
                case 'harness':
                    return priority.harness === candidate.harness && (!priority.authMode || priority.authMode === candidate.authMode)
                case 'provider':
                    return priority.provider.toLowerCase() === provider?.toLowerCase()
            }
        })

        return index === -1 ? priorities.length : index
    }

    rankBinding(
        binding: BoundRunnerParticipant,
        harness: ConversationParticipantHarness,
    ): number {
        return this.rank({
            ...binding,
            harness,
            authMode: binding.billing?.authMode,
        })
    }

    range(band: AgentTierBand): AgentTierBand['complexityRange'] | undefined {
        if (band.complexityRange)
            return band.complexityRange

        const defaults = activeAgentModelProfile().classes
        const lower = this.profile?.classes.find(row => row.id === band.minTierId) ?? defaults.find(row => row.id === band.minTierId)
        const upper = this.profile?.classes.find(row => row.id === band.maxTierId) ?? defaults.find(row => row.id === band.maxTierId)

        if (
            !lower
            || !upper
            || lower.minComplexity > upper.maxComplexity
        )
            return undefined

        return {
            min: lower.minComplexity,
            max: upper.maxComplexity,
        }
    }

    accepts(
        modelClass: string | undefined,
        band: AgentTierBand,
    ): boolean {
        if (
            !this.profile
            && !band.complexityRange
        )
            return isAgentTierInBand(modelClass, band)

        const bounds = this.range(band)
        const model = (this.profile ?? activeAgentModelProfile()).classes.find(row => row.id === modelClass)

        if (
            !model
            || !bounds
        )
            return false

        if (
            !band.allowedComplexityRange
            && band.minTierId === band.maxTierId
            && modelClass !== band.minTierId
        )
            return false

        const allowed = band.allowedComplexityRange ?? bounds

        if (band.allowedComplexityRange)
            return allowed.min <= bounds.min && bounds.max <= allowed.max
                && model.minComplexity <= bounds.min && bounds.max <= model.maxComplexity

        return allowed.min <= model.minComplexity && model.maxComplexity <= allowed.max
    }

    normalize(band: AgentTierBand): AgentTierBand | undefined {
        if (
            !this.profile
            && band.complexity === undefined
        )
            return isAgentTierInBand(band.minTierId, band) ? band : undefined

        const classes = (this.profile ?? activeAgentModelProfile()).classes

        if (
            !classes.some(row => row.id === band.minTierId)
            || !classes.some(row => row.id === band.maxTierId)
        )
            return undefined

        const complexityRange = this.range(band)

        if (
            !complexityRange
            || !isAgentModelComplexity(complexityRange.min)
            || !isAgentModelComplexity(complexityRange.max)
        )
            return undefined

        if (band.complexity === undefined)
            return {
                ...band,
                complexityRange,
            }

        if (
            !isAgentModelComplexity(band.complexity)
            || band.complexity < complexityRange.min
            || band.complexity > complexityRange.max
        )
            return undefined

        return {
            minTierId: band.minTierId,
            maxTierId: band.maxTierId,
            complexityRange: {
                min: band.complexity,
                max: band.complexity,
            },
            allowedComplexityRange: complexityRange,
        }
    }
}
