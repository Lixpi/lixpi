import {
    type AiModelInferenceCapabilities,
    type AiModelInputKind,
} from '@lixpi/constants'

export type AttachmentFormat = 'OPENAI' | 'ANTHROPIC' | 'GOOGLE'

export const assertMessageInputKindsSupported = (
    provider: string,
    modelVersion: string,
    capabilities: AiModelInferenceCapabilities | undefined,
    messages: Array<{ content?: unknown }>,
): void => {
    if (!capabilities)
        throw new Error(`MODEL_INFERENCE_CAPABILITIES_REQUIRED:${provider}:${modelVersion}`)

    for (const message of messages) {
        if (!Array.isArray(message.content))
            continue

        for (const block of message.content) {
            if (
                !block
                || typeof block !== 'object'
                || Array.isArray(block)
            )
                continue

            const type = (block as Record<string, unknown>).type
            const inputKind: AiModelInputKind | undefined = type === 'input_audio'
                ? 'audio'
                : type === 'input_image'
                    ? 'image'
                    : undefined

            if (
                inputKind
                && !capabilities.supportedInputKinds.includes(inputKind)
            )
                throw new Error(`MODEL_INPUT_KIND_UNSUPPORTED:${provider}:${modelVersion}:${inputKind}`)
        }
    }
}

export const parseDataUrl = (dataUrl: string): {
    mediaType: string
    base64: string
} => {
    const m = /^data:([^;]+);base64,(.+)$/s.exec(dataUrl)

    if (!m)
        throw new Error(`Invalid data URL format: ${dataUrl.slice(0, 50)}...`)

    return {
        mediaType: m[1]!,
        base64: m[2]!,
    }
}

const convertImageBlockToAnthropic = (block: Record<string, any>): Record<string, any> | null => {
    const url: string = block.image_url ?? ''

    if (url.startsWith('data:')) {
        try {
            const {
                mediaType,
                base64,
            } = parseDataUrl(url)

            return {
                type: 'image',
                source: {
                    type: 'base64',
                    media_type: mediaType,
                    data: base64,
                },
            }
        } catch (e) {
            throw new Error('ATTACHMENT_IMAGE_DATA_INVALID:ANTHROPIC', { cause: e })
        }
    }

    return {
        type: 'image',
        source: {
            type: 'url',
            url,
        },
    }
}

const convertContentBlockToAnthropic = (block: Record<string, any>): Record<string, any> | null => {
    const blockType = block.type

    if (blockType === 'input_text')
        return {
            type: 'text',
            text: block.text ?? '',
        }

    if (blockType === 'input_image')
        return convertImageBlockToAnthropic(block)

    if (blockType === 'input_audio')
        throw new Error('ATTACHMENT_INPUT_KIND_UNSUPPORTED:ANTHROPIC:audio')

    if (blockType === 'file') {
        const file = block.file ?? {}
        const url = file.url ?? ''

        if (
            typeof url === 'string'
            && url.startsWith('data:')
        ) {
            try {
                const {
                    mediaType,
                    base64,
                } = parseDataUrl(url)

                return {
                    type: 'document',
                    source: {
                        type: 'base64',
                        media_type: mediaType,
                        data: base64,
                    },
                }
            } catch (e) {
                throw new Error('ATTACHMENT_FILE_DATA_INVALID:ANTHROPIC', { cause: e })
            }
        }

        throw new Error('ATTACHMENT_FILE_URL_UNSUPPORTED:ANTHROPIC')
    }

    throw new Error(`ATTACHMENT_BLOCK_UNSUPPORTED:ANTHROPIC:${String(blockType)}`)
}

const convertContentForAnthropic = (content: string | Array<Record<string, any>>): string | Array<Record<string, any>> => {
    if (typeof content === 'string')
        return content

    if (!Array.isArray(content))
        return content

    const out: Array<Record<string, any>> = []

    for (const block of content) {
        if (
            typeof block !== 'object'
            || block === null
        )
            throw new Error('ATTACHMENT_BLOCK_INVALID:ANTHROPIC')

        const c = convertContentBlockToAnthropic(block)

        if (!c)
            throw new Error('ATTACHMENT_BLOCK_CONVERSION_FAILED:ANTHROPIC')

        out.push(c)
    }

    return out.length > 0 ? out : ''
}

const convertContentForOpenAI = (content: string | Array<Record<string, any>>): string | Array<Record<string, any>> => {
    if (typeof content === 'string')
        return content

    if (!Array.isArray(content))
        return content

    const out: Array<Record<string, any>> = []

    for (const block of content) {
        if (
            typeof block !== 'object'
            || block === null
        )
            throw new Error('ATTACHMENT_BLOCK_INVALID:OPENAI')

        const blockType = block.type

        if (blockType === 'input_text')
            out.push({
                type: 'input_text',
                text: block.text ?? '',
            })
        else if (blockType === 'input_image') {
            out.push({
                type: 'input_image',
                image_url: block.image_url ?? '',
                detail: block.detail ?? 'auto',
            })
        } else if (blockType === 'file')
            out.push(block)
        else if (blockType === 'input_audio')
            out.push(block)
        else
            throw new Error(`ATTACHMENT_BLOCK_UNSUPPORTED:OPENAI:${String(blockType)}`)
    }

    return out.length > 0 ? out : ''
}

const convertContentForGoogle = (content: string | Array<Record<string, any>>): string | Array<Record<string, any>> => {
    if (typeof content === 'string')
        return content

    if (!Array.isArray(content))
        return content

    const out: Array<Record<string, any>> = []

    for (const block of content) {
        if (
            typeof block !== 'object'
            || block === null
        )
            throw new Error('ATTACHMENT_BLOCK_INVALID:GOOGLE')

        const blockType = block.type

        if (blockType === 'input_text')
            out.push({ text: block.text ?? '' })
        else if (blockType === 'input_image') {
            const url: string = block.image_url ?? ''

            if (url.startsWith('data:')) {
                try {
                    const {
                        mediaType,
                        base64,
                    } = parseDataUrl(url)
                    out.push({ inlineData: {
                        mimeType: mediaType,
                        data: base64,
                    } })
                } catch (e) {
                    throw new Error('ATTACHMENT_IMAGE_DATA_INVALID:GOOGLE', { cause: e })
                }
            } else
                throw new Error('ATTACHMENT_IMAGE_URL_UNSUPPORTED:GOOGLE')
        } else if (blockType === 'input_audio') {
            const dataUrl = block.input_audio?.data

            if (
                typeof dataUrl !== 'string'
                || !dataUrl.startsWith('data:')
            )
                throw new Error('ATTACHMENT_AUDIO_DATA_INVALID:GOOGLE')

            const {
                mediaType,
                base64,
            } = parseDataUrl(dataUrl)
            out.push({ inlineData: {
                mimeType: mediaType,
                data: base64,
            } })
        } else
            throw new Error(`ATTACHMENT_BLOCK_UNSUPPORTED:GOOGLE:${String(blockType)}`)
    }

    return out.length > 0 ? out : ''
}

export const convertAttachmentsForProvider = (
    content: string | Array<Record<string, any>>,
    targetFormat: AttachmentFormat,
): string | Array<Record<string, any>> => {
    if (targetFormat === 'ANTHROPIC')
        return convertContentForAnthropic(content)

    if (targetFormat === 'OPENAI')
        return convertContentForOpenAI(content)

    if (targetFormat === 'GOOGLE')
        return convertContentForGoogle(content)

    return content
}
