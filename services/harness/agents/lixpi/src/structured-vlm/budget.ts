import {
    type AiModelInferenceCapabilities,
} from '@lixpi/constants'

// Every provider charges hidden reasoning tokens against the SAME output cap as
// the answer: Anthropic `max_tokens` covers thinking blocks, Google
// `maxOutputTokens` covers thinking parts (Gemini 2.5 thinkingBudget and 3.x
// thinkingLevel alike), OpenAI `max_output_tokens` covers reasoning items. So a
// caller that asks for N tokens of JSON and also asks for thinking gets its JSON
// truncated mid-object, reported as finishReason=MAX_TOKENS, stop_reason
// max_tokens, or response.incomplete, well below the model's real output limit.
//
// `maxTokens` on VlmCallArgs therefore means "tokens for the ANSWER". This layer
// adds the thinking headroom on top, identically for every provider, so no
// caller and no capability has to know provider-specific reasoning accounting.
const DEFAULT_ANSWER_TOKENS = 4096
const DEFAULT_THINKING_TOKENS = 8192

export type OutputBudget = {
    answerTokens: number
    thinkingTokens: number
    // What actually goes on the wire as the provider's output cap.
    wireMaxTokens: number
}

type OutputBudgetRequest = {
    maxTokens?: number
    thinkingBudgetTokens?: number
    enableThinking?: boolean
    // The model's own hard output ceiling (maxCompletionSize). The wire cap stays
    // at or below it, since models with small caps reject anything larger.
    maxOutputTokensCeiling?: number
}

export const resolveOutputBudget = (
    args: OutputBudgetRequest,
    caps: AiModelInferenceCapabilities,
): OutputBudget => {
    const requestedAnswer = Math.max(256, args.maxTokens ?? DEFAULT_ANSWER_TOKENS)
    const thinks = args.enableThinking === true && caps.thinkingMode !== 'none'
    // Reasoning scales with task size, so the reserve never drops below the
    // answer itself. A bigger batch thinks proportionally longer.
    const requestedThinking = thinks
        ? Math.max(args.thinkingBudgetTokens ?? DEFAULT_THINKING_TOKENS, requestedAnswer)
        : 0

    const ceiling = args.maxOutputTokensCeiling
    const hasCeiling = typeof ceiling === 'number'
        && Number.isFinite(ceiling)
        && ceiling > 0
    const requestedWire = requestedAnswer + requestedThinking

    if (
        !hasCeiling
        || requestedWire <= ceiling
    )
        return {
            answerTokens: requestedAnswer,
            thinkingTokens: requestedThinking,
            wireMaxTokens: requestedWire,
        }

    // The model's ceiling binds. Split it so the answer always keeps at least
    // half, and thinking takes the rest up to what it asked for.
    const thinkingTokens = Math.min(
        requestedThinking,
        Math.floor(ceiling / 2),
    )

    return {
        answerTokens: ceiling - thinkingTokens,
        thinkingTokens,
        wireMaxTokens: ceiling,
    }
}

// The completion tokens a caller must reserve in the context window for an answer
// budget of `maxTokens`: the answer plus the provider-normalized thinking reserve.
// Callers that do their own context-window math use this so their reservation
// matches what the runner sends.
export const reservedCompletionTokensForStructuredCall = (request: {
    inferenceCapabilities: AiModelInferenceCapabilities
    maxTokens?: number
    thinkingBudgetTokens?: number
    enableThinking?: boolean
    maxOutputTokensCeiling?: number
}): number => resolveOutputBudget(request, request.inferenceCapabilities).wireMaxTokens
