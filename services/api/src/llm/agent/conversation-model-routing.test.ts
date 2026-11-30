import {
    describe,
    expect,
    it,
} from 'vitest'
import {
    activeAgentModelProfile,
    type AgentModelConfigurationProfile,
} from '@lixpi/constants'
import { ConversationModelRouting } from './conversation-model-routing.ts'

const profile: AgentModelConfigurationProfile = {
    id: 'scope',
    name: 'Scope',
    classes: [
        {
            id: 'early',
            label: 'Early',
            minComplexity: 1,
            maxComplexity: 3,
        },
        {
            id: 'middle',
            label: 'Middle',
            minComplexity: 2,
            maxComplexity: 4,
        },
        {
            id: 'wider',
            label: 'Wider',
            minComplexity: 1,
            maxComplexity: 8,
        },
    ],
    models: [
        {
            modelId: 'shared',
            modelClassId: 'early',
            provider: 'verified',
        },
        {
            modelId: 'shared',
            modelClassId: 'middle',
            harness: 'codex',
        },
    ],
    customHarnesses: [{
        runnerId: 'runner',
        profileId: 'fixed',
        modelId: 'shared',
    }],
    priority: [
        {
            kind: 'provider',
            provider: 'verified',
        },
        {
            kind: 'harness',
            harness: 'codex',
        },
        {
            kind: 'model',
            modelId: 'third',
        },
    ],
}

describe(ConversationModelRouting, () => {
    it('admits every class that covers a scalar inside explicit assignment bounds', () => {
        const routing = new ConversationModelRouting(profile)
        const band = routing.normalize({
            minTierId: 'early',
            maxTierId: 'middle',
            complexity: 2,
        })!

        expect(routing.accepts('early', band)).toBe(true)
        expect(routing.accepts('middle', band)).toBe(true)
        expect(routing.accepts('wider', band)).toBe(true)
        expect(routing.normalize({
            minTierId: 'early',
            maxTierId: 'middle',
            complexity: 5,
        })).toBeUndefined()

        const namedBand = routing.normalize({
            minTierId: 'early',
            maxTierId: 'middle',
        })!
        expect(routing.accepts('wider', namedBand)).toBe(false)
    })

    it('keeps overlapping model classes eligible for a point-complexity retry', () => {
        const routing = new ConversationModelRouting(profile)
        const retryBand = routing.normalize({
            minTierId: 'early',
            maxTierId: 'middle',
            complexity: 2,
        })!
        const eligible = profile.classes.filter(modelClass => routing.accepts(modelClass.id, retryBand))

        expect(eligible.map(modelClass => modelClass.id)).toEqual(['early', 'middle', 'wider'])
    })

    it('uses harness overrides and authentic enrolled identities for custom inheritance', () => {
        const routing = new ConversationModelRouting(profile)

        expect(routing.native('shared', 'codex')).toBe('middle')
        expect(routing.native('shared', 'claude-code')).toBe('early')
        expect(routing.custom('runner', 'fixed')).toBe('early')
        expect(routing.custom('runner', 'other')).toBeUndefined()
        expect(routing.rank({
            harness: 'custom',
            runnerId: 'runner',
            profileId: 'fixed',
            modelId: 'reported-id',
        })).toBe(0)
        expect(routing.rank({ harness: 'codex' })).toBe(1)
        expect(routing.rank({
            harness: 'lixpi',
            modelId: 'third',
            provider: 'another',
        })).toBe(2)
        expect(routing.rank({ harness: 'lixpi' })).toBe(3)
    })

    it('preserves the shipped named bounds and prefers an already authorized Claude subscription', () => {
        const routing = new ConversationModelRouting(activeAgentModelProfile())
        const band = routing.normalize({
            minTierId: 'terra',
            maxTierId: 'sol',
        })!

        expect(routing.accepts('luna', band)).toBe(false)
        expect(routing.accepts('terra', band)).toBe(true)
        expect(routing.accepts('sol', band)).toBe(true)
        expect(routing.accepts('astra', band)).toBe(false)
        expect(routing.rank({
            harness: 'claude-code',
            authMode: 'customer-sign-in',
        })).toBeLessThan(
            routing.rank({
                harness: 'claude-code',
                authMode: 'customer-api-key',
            }),
        )
    })
})

