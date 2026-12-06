import {
    type AiModelInferenceCapabilities,
} from '@lixpi/constants'

export type StructuredVlmProvider = 'Anthropic' | 'OpenAI' | 'Google'

export const isStructuredVlmProvider = (value: unknown): value is StructuredVlmProvider =>
    value === 'Anthropic' || value === 'OpenAI' || value === 'Google'

export const structuredVlmRoute = (provider: StructuredVlmProvider): string => `structured-vlm-${provider.toLowerCase()}`

export type VlmJsonSchema = {
    name: string
    description: string
    schema: Record<string, unknown>
    strict?: boolean
}

export type PreparedVlmMessage = {
    role: string
    content: string | Array<Record<string, unknown>>
}

export type PreparedStructuredVlmRequest = {
    provider: StructuredVlmProvider
    modelVersion: string
    inferenceCapabilities: AiModelInferenceCapabilities
    systemPrompt: string
    userMessages: PreparedVlmMessage[]
    schema: VlmJsonSchema
    temperature?: number
    // Answer tokens only. The runner reserves additional thinking headroom.
    maxTokens?: number
    maxOutputTokensCeiling?: number
    enableThinking?: boolean
    singleAttempt?: boolean
    thinkingBudgetTokens?: number
    streamText?: boolean
}

export type VlmCallResult<T = unknown> = {
    parsed: T
    rawText: string
    modelName: string
    promptTokens: number
    completionTokens: number
}
