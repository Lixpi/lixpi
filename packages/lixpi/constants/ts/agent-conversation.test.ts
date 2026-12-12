import { describe, expect, it } from 'vitest'
import {
    conversationResponseCatalogModel,
    conversationResponseMetadata,
} from './agent-conversation.ts'
import {
    type AiModel,
} from './types.ts'

// =============================================================================
// RESPONSE METADATA
// =============================================================================

describe('conversationResponseMetadata', () => {
    it('keeps recorded values in one key order regardless of input order', () => {
        const metadata = conversationResponseMetadata(
            'lixpi',
            {
                reasoningEffort: 'low',
                modelId: 'gpt-5.6-terra',
                provider: 'OpenAI',
            },
        )

        expect(Object.keys(metadata)).toEqual([
            'harness',
            'provider',
            'modelId',
            'reasoningEffort',
        ])
    })

    it('drops blank, oversized and unknown values', () => {
        expect(conversationResponseMetadata(
            'codex',
            {
                provider: '  ',
                modelId: ' gpt-6.2-sol ',
                modelTitle: 'x'.repeat(257),
                unexpected: 'value',
            } as Parameters<typeof conversationResponseMetadata>[1],
        )).toEqual({
            harness: 'codex',
            modelId: 'gpt-6.2-sol',
        })
    })

    it('records only the harness when nothing else is known', () => {
        expect(conversationResponseMetadata('custom')).toEqual({ harness: 'custom' })
    })
})

describe('conversationResponseCatalogModel', () => {
    const model = {
        provider: 'OpenAI',
        modelVersion: 'gpt-5.6-terra',
        title: 'GPT-5.6 Terra',
        shortTitle: 'Terra',
        iconName: 'gptIcon',
    } satisfies Partial<AiModel>

    it('prefers the colored icon and falls back to the plain icon', () => {
        expect(conversationResponseCatalogModel({
            ...model,
            colorIconName: 'gptColorIcon',
        }).iconName).toBe('gptColorIcon')
        expect(conversationResponseCatalogModel(model)).toEqual({
            provider: 'OpenAI',
            modelId: 'gpt-5.6-terra',
            modelTitle: 'GPT-5.6 Terra',
            modelShortTitle: 'Terra',
            iconName: 'gptIcon',
        })
    })
})
