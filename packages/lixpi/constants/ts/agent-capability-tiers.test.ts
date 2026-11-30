import { describe, expect, it } from 'vitest'
import { AGENT_CAPABILITY_TIERS, agentCapabilityTierForModel, isAgentTierInBand } from './agent-session.ts'

describe('agent capability tier membership', () => {
    it('assigns each exact model ID to at most one tier', () => {
        const models = AGENT_CAPABILITY_TIERS.flatMap(tier => [...tier.models])
        expect(new Set(models).size).toBe(models.length)
        expect(new Set(AGENT_CAPABILITY_TIERS.map(tier => tier.id)).size).toBe(AGENT_CAPABILITY_TIERS.length)
    })
    it('groups Sonnet with Terra and Opus with Sol, and leaves an unknown version unclassified', () => {
        expect(agentCapabilityTierForModel('claude-sonnet-5')).toBe(agentCapabilityTierForModel('gpt-6.1-terra'))
        expect(agentCapabilityTierForModel('claude-opus-5-5')).toBe(agentCapabilityTierForModel('gpt-6.2-sol'))
        expect(agentCapabilityTierForModel('gpt-6.2-astra')).toBe('astra')
        expect(agentCapabilityTierForModel('claude-opus-unclassified')).toBeUndefined()
    })
})

describe('agent tier band', () => {
    const band = {
        minTierId: 'terra',
        maxTierId: 'sol',
    }

    it('includes both bounds and rejects other or unverified models', () => {
        expect(isAgentTierInBand('terra', band)).toBe(true)
        expect(isAgentTierInBand('sol', band)).toBe(true)
        expect(isAgentTierInBand('luna', band)).toBe(false)
        expect(isAgentTierInBand('astra', band)).toBe(false)
        expect(isAgentTierInBand(undefined, band)).toBe(false)
    })

    it('rejects unknown and reversed bounds', () => {
        expect(isAgentTierInBand('sol', {
            minTierId: 'invalid',
            maxTierId: 'sol',
        })).toBe(false)
        expect(isAgentTierInBand('sol', {
            minTierId: 'terra',
            maxTierId: 'invalid',
        })).toBe(false)
        expect(isAgentTierInBand('sol', {
            minTierId: 'sol',
            maxTierId: 'terra',
        })).toBe(false)
    })
})
