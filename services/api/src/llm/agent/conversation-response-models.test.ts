import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
    type AiModel,
} from '@lixpi/constants'
import {
    catalogResponseModel,
    nativeResponseMetadata,
} from './conversation-response-models.ts'

const catalogModel = (overrides: Partial<AiModel>): AiModel => ({
    provider: 'Anthropic',
    model: 'claude-opus-5',
    modelVersion: 'claude-opus-5-5',
    title: 'Claude Opus 5',
    shortTitle: 'Opus 5',
    iconName: 'claudeIcon',
    colorIconName: 'claudeColorIcon',
    ...overrides,
} as AiModel)

const runnerProfile = {
    runnerId: 'runner',
    profileId: 'profile',
}

// =============================================================================
// CATALOG LOOKUP
// =============================================================================

describe('catalogResponseModel', () => {
    let warnSpy: ReturnType<typeof vi.spyOn> | null = null

    beforeEach(() => void (warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined)))

    afterEach(() => {
        warnSpy?.mockRestore()
        warnSpy = null
    })

    it('takes provider, titles and icon from the one catalog row naming the verified ID', async () => {
        expect(await catalogResponseModel('claude-opus-5-5', async () => [catalogModel({})])).toEqual({
            provider: 'Anthropic',
            modelId: 'claude-opus-5-5',
            modelTitle: 'Claude Opus 5',
            modelShortTitle: 'Opus 5',
            iconName: 'claudeColorIcon',
        })
    })

    it('keeps the reported ID when the catalog matches the family name', async () => {
        expect(await catalogResponseModel('claude-opus-5', async () => [catalogModel({})])).toMatchObject({
            provider: 'Anthropic',
            modelId: 'claude-opus-5',
        })
    })

    it.each([
        {
            name: 'no row',
            models: [catalogModel({ modelVersion: 'other' })],
        },
        {
            name: 'two rows',
            models: [
                catalogModel({}),
                catalogModel({ provider: 'OpenAI' }),
            ],
        },
    ])('records only the ID when $name names it', async ({ models }) =>
        expect(await catalogResponseModel('claude-opus-5-5', async () => models)).toEqual({ modelId: 'claude-opus-5-5' }))

    it('records only the ID when the catalog cannot be read', async () => {
        expect(await catalogResponseModel('claude-opus-5-5', async () => {
            throw new Error('CATALOG_UNAVAILABLE')
        })).toEqual({ modelId: 'claude-opus-5-5' })
    })
})

// =============================================================================
// NATIVE BINDING METADATA
// =============================================================================

describe('nativeResponseMetadata', () => {
    it('attributes a verified Claude Code model through the catalog with its verified effort', async () => {
        const readModel = vi.fn(async (modelId: string) => ({
            provider: 'Anthropic',
            modelId,
            modelShortTitle: 'Opus 5',
        }))

        expect(await nativeResponseMetadata(
            { runnerProfile },
            { harness: 'claude-code' },
            {
                ...runnerProfile,
                harness: 'claude-code',
                modelId: 'claude-opus-5-5',
                reasoningEffort: 'high',
            },
            readModel,
        )).toEqual({
            harness: 'claude-code',
            provider: 'Anthropic',
            modelId: 'claude-opus-5-5',
            modelShortTitle: 'Opus 5',
            reasoningEffort: 'high',
        })
        expect(readModel).toHaveBeenCalledWith('claude-opus-5-5')
    })

    it('records no effort when a Codex binding did not verify one', async () => {
        expect(await nativeResponseMetadata(
            { runnerProfile },
            { harness: 'codex' },
            {
                ...runnerProfile,
                harness: 'codex',
                modelId: 'gpt-6.2-sol',
            },
        )).toEqual({
            harness: 'codex',
            modelId: 'gpt-6.2-sol',
        })
    })

    it('keeps a custom adapter model ID as reported without catalog attribution', async () => {
        const readModel = vi.fn()

        expect(await nativeResponseMetadata(
            { runnerProfile },
            { harness: 'custom' },
            {
                ...runnerProfile,
                harness: 'custom',
                modelId: 'claude-opus-5-5',
            },
            readModel,
        )).toEqual({
            harness: 'custom',
            modelId: 'claude-opus-5-5',
        })
        expect(readModel).not.toHaveBeenCalled()
    })

    it('ignores a binding for another runner profile and keeps the participant harness', async () => {
        expect(await nativeResponseMetadata(
            { runnerProfile },
            { harness: 'codex' },
            {
                runnerId: 'runner',
                profileId: 'other-profile',
                harness: 'codex',
                modelId: 'gpt-6.2-sol',
            },
            async () => ({ provider: 'OpenAI' }),
        )).toEqual({ harness: 'codex' })
    })

    it('records nothing without a known harness', async () => {
        expect(await nativeResponseMetadata(
            {},
            undefined,
            undefined,
        )).toBeUndefined()
    })
})
