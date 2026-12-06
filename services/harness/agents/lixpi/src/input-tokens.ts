// House token heuristic. Deliberately coarse and deliberately generous: it sizes
// context-window guards and pre-call spend estimates, so over-counting is safe
// and under-counting is not. No tokenizer dependency by design.
const TEXT_CHARACTERS_PER_TOKEN = 3
const AUDIO_BYTES_PER_TOKEN = 24
const IMAGE_INPUT_TOKENS = 1600

export type ProviderInputTokenEstimate = {
    textTokens: number
    mediaTokens: number
    inputTokens: number
}

// estimateInputTokens counts any request-shaped payload with the house heuristic.
// Embedded binary — data URLs, Uint8Array, and base64 blobs carried alongside a
// mime type — is swapped for a short placeholder before the text pass, so a
// megabyte of base64 is charged once as media rather than twice as text.
// This is the single implementation of the heuristic; every gate that needs a
// token count calls it rather than re-deriving the ratios.
export const estimateInputTokens = (request: unknown): ProviderInputTokenEstimate => {
    let mediaTokens = 0
    const serialized = JSON.stringify(request, (_key, value: unknown) => {
        if (
            typeof value === 'string'
            && value.startsWith('data:')
        ) {
            const assessment = assessDataUrl(value)

            if (!assessment)
                return value

            mediaTokens += assessment.tokens

            return `<${assessment.mimeType} input:${assessment.byteLength} bytes>`
        }

        if (value instanceof Uint8Array) {
            mediaTokens += Math.ceil(value.byteLength / AUDIO_BYTES_PER_TOKEN)

            return `<binary input:${value.byteLength} bytes>`
        }

        const record = asRecord(value)
        const mediaType = typeof record?.mimeType === 'string'
            ? record.mimeType
            : typeof record?.media_type === 'string'
                ? record.media_type
                : undefined

        if (
            mediaType
            && typeof record?.data === 'string'
            && isBase64(record.data)
        ) {
            const byteLength = base64ByteLength(record.data)
            mediaTokens += mediaType.startsWith('audio/')
                ? Math.ceil(byteLength / AUDIO_BYTES_PER_TOKEN)
                : IMAGE_INPUT_TOKENS

            return {
                ...record,
                data: `<${mediaType} input:${byteLength} bytes>`,
            }
        }

        return value
    }) ?? ''
    const textTokens = Math.ceil(serialized.length / TEXT_CHARACTERS_PER_TOKEN)

    return {
        textTokens,
        mediaTokens,
        inputTokens: textTokens + mediaTokens,
    }
}

const assessDataUrl = (value: string): {
    mimeType: string
    byteLength: number
    tokens: number
} | undefined => {
    const match = /^data:([^;,]+)(?:;[^,]*)?;base64,(.*)$/su.exec(value)

    if (!match)
        return undefined

    const mimeType = match[1]!
    const byteLength = base64ByteLength(match[2]!)

    return {
        mimeType,
        byteLength,
        tokens: mimeType.startsWith('audio/')
            ? Math.ceil(byteLength / AUDIO_BYTES_PER_TOKEN)
            : IMAGE_INPUT_TOKENS,
    }
}

const base64ByteLength = (value: string): number => {
    const padding = value.endsWith('==')
        ? 2
        : value.endsWith('=')
            ? 1
            : 0

    return Math.max(0, Math.floor((value.length * 3) / 4) - padding)
}

const isBase64 = (value: string): boolean => value.length > 0 && value.length % 4 === 0 && /^[A-Za-z0-9+/]*={0,2}$/u.test(value)

const asRecord = (value: unknown): Record<string, unknown> | undefined => {
    return value
        && typeof value === 'object'
        && !Array.isArray(value)
        ? value as Record<string, unknown>
        : undefined
}
