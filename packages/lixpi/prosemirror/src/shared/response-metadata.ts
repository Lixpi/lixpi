import {
    conversationResponseMetadata,
    type ConversationResponseMetadata,
} from '@lixpi/constants'

const harnesses = new Set([
    'lixpi',
    'claude-code',
    'codex',
    'custom',
])

export const parseResponseMetadata = (value: unknown): ConversationResponseMetadata | null => {
    if (typeof value === 'string') {
        try {
            value = JSON.parse(value)
        } catch {
            return null
        }
    }

    if (
        !value
        || typeof value !== 'object'
        || !('harness' in value)
        || typeof value.harness !== 'string'
        || !harnesses.has(value.harness)
    )
        return null

    return conversationResponseMetadata(value.harness as ConversationResponseMetadata['harness'], value as ConversationResponseMetadata)
}
