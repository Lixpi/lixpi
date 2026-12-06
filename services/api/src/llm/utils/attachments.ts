import sharp from 'sharp'

import type NatsService from '@lixpi/nats-service'
import {
    info,
    warn,
} from '@lixpi/debug-tools'
import { parseDataUrl } from '@lixpi/agent-runtime/structured-vlm/attachments'

export {
    assertMessageInputKindsSupported,
    convertAttachmentsForProvider,
    parseDataUrl,
    type AttachmentFormat,
} from '@lixpi/agent-runtime/structured-vlm/attachments'

// Anthropic's 5MB limit applies to the base64-encoded string. Base64 inflates
// raw bytes by ~4/3, so 5242880 * 3/4 = 3932160. Use 3.75MB for safety.
const MAX_IMAGE_BYTES = 3750000
const MAX_IMAGE_DIMENSION = 2048

const SAFE_MIMES = new Set([
    'image/png',
    'image/jpeg',
    'image/gif',
])

const detectImageMime = (data: Buffer): string => {
    if (
        data.length > 8
        && data[0] === 0x89
        && data[1] === 0x50
        && data[2] === 0x4e
        && data[3] === 0x47
        && data[4] === 0x0d
        && data[5] === 0x0a
        && data[6] === 0x1a
        && data[7] === 0x0a
    )
        return 'image/png'

    if (
        data.length > 2
        && data[0] === 0xff
        && data[1] === 0xd8
    )
        return 'image/jpeg'

    if (
        data.length > 4
        && data[0] === 0x47
        && data[1] === 0x49
        && data[2] === 0x46
        && data[3] === 0x38
    )
        return 'image/gif'

    if (
        data.length > 12
        && data[0] === 0x52
        && data[1] === 0x49
        && data[2] === 0x46
        && data[3] === 0x46
        && data[8] === 0x57
        && data[9] === 0x45
        && data[10] === 0x42
        && data[11] === 0x50
    )
        return 'image/webp'

    return 'image/png'
}

export const parseNatsObjectRef = (ref: string): {
    bucket: string
    key: string
} | undefined => {
    if (!ref.startsWith('nats-obj://'))
        return undefined

    const path = ref.slice('nats-obj://'.length)
    const slash = path.indexOf('/')

    if (slash < 1)
        return undefined

    return {
        bucket: path.slice(0, slash),
        key: path.slice(slash + 1),
    }
}

// Convert image bytes to PNG (alpha) or JPEG (opaque) if the MIME type isn't
// natively supported by all major LLM vision APIs (e.g. WebP → PNG/JPEG).
const normalizeAttachmentData = async (
    data: Buffer,
    mimeType: string,
): Promise<{
    data: Buffer
    mimeType: string
}> => {
    if (SAFE_MIMES.has(mimeType))
        return {
            data,
            mimeType,
        }

    try {
        const img = sharp(data)
        const meta = await img.metadata()
        const hasAlpha = !!meta.hasAlpha

        if (hasAlpha) {
            const out = await img.png().toBuffer()

            return {
                data: out,
                mimeType: 'image/png',
            }
        }

        const out = await img.jpeg({
            quality: 92,
            mozjpeg: true,
        }).toBuffer()

        return {
            data: out,
            mimeType: 'image/jpeg',
        }
    } catch (e) {
        warn(`Failed to convert image (${mimeType}):`, e)

        return {
            data,
            mimeType,
        }
    }
}

// progressive quality ladder [92,85,78,70,60] + alpha→white fallback + aggressive resize; mirrors Python Pillow strategy
const downscaleImageIfNeeded = async (
    data: Buffer,
    mimeType: string,
): Promise<{
    data: Buffer
    mimeType: string
}> => {
    if (data.length <= MAX_IMAGE_BYTES)
        return {
            data,
            mimeType,
        }

    info(`Image exceeds ${MAX_IMAGE_BYTES} bytes (${data.length} bytes), downscaling...`)

    let img: sharp.Sharp
    let meta: sharp.Metadata

    try {
        img = sharp(data)
        meta = await img.metadata()
    } catch (e) {
        warn(`Failed to open image for downscaling: ${e}`)

        return {
            data,
            mimeType,
        }
    }

    const hasAlpha = !!meta.hasAlpha

    // Resize if dimensions exceed the maximum.
    const width = meta.width ?? 0
    const height = meta.height ?? 0
    const longest = Math.max(width, height)
    let working = img

    if (longest > MAX_IMAGE_DIMENSION) {
        const scale = MAX_IMAGE_DIMENSION / longest
        const newW = Math.round(width * scale)
        const newH = Math.round(height * scale)
        working = working.resize(
            newW,
            newH,
            { kernel: 'lanczos3' },
        )
    }

    // Choose output format: PNG for transparency, otherwise JPEG.
    if (hasAlpha) {
        const out = await working.clone().png({ compressionLevel: 9 }).toBuffer()

        if (out.length <= MAX_IMAGE_BYTES)
            return {
                data: out,
                mimeType: 'image/png',
            }

        // Still too large — composite onto white and try JPEG quality steps.
        for (const quality of [85, 78, 70, 60]) {
            try {
                const composited = await sharp(out)
                    .flatten({ background: {
                        r: 255,
                        g: 255,
                        b: 255,
                    } })
                    .jpeg({
                        quality,
                        mozjpeg: true,
                    })
                    .toBuffer()

                if (composited.length <= MAX_IMAGE_BYTES)
                    return {
                        data: composited,
                        mimeType: 'image/jpeg',
                    }
            } catch {}
        }
    } else {
        for (const quality of [92, 85, 78, 70, 60]) {
            const out = await working.clone().jpeg({
                quality,
                mozjpeg: true,
            }).toBuffer()

            if (out.length <= MAX_IMAGE_BYTES)
                return {
                    data: out,
                    mimeType: 'image/jpeg',
                }
        }
    }

    // Aggressive resize fallback.
    for (const scale of [0.75, 0.5]) {
        const newW = Math.round(width * scale)
        const newH = Math.round(height * scale)

        try {
            const out = await sharp(data)
                .resize(
                    newW,
                    newH,
                    { kernel: 'lanczos3' },
                )
                .flatten({ background: {
                    r: 255,
                    g: 255,
                    b: 255,
                } })
                .jpeg({
                    quality: 70,
                    mozjpeg: true,
                })
                .toBuffer()

            if (out.length <= MAX_IMAGE_BYTES)
                return {
                    data: out,
                    mimeType: 'image/jpeg',
                }
        } catch {}
    }

    warn(`Could not downscale image below ${MAX_IMAGE_BYTES} bytes, returning best effort`)

    // Best effort: re-encode as low-quality JPEG.
    try {
        const out = await sharp(data)
            .flatten({ background: {
                r: 255,
                g: 255,
                b: 255,
            } })
            .jpeg({
                quality: 60,
                mozjpeg: true,
            })
            .toBuffer()

        return {
            data: out,
            mimeType: 'image/jpeg',
        }
    } catch {
        return {
            data,
            mimeType,
        }
    }
}

const normalizeAndDownscale = async (
    data: Buffer,
    mimeType: string,
): Promise<{
    data: Buffer
    mimeType: string
}> => {
    const norm = await normalizeAttachmentData(data, mimeType)

    return downscaleImageIfNeeded(norm.data, norm.mimeType)
}

const normalizeDataUrlBlock = async (block: Record<string, any>): Promise<Record<string, any>> => {
    const url = block.image_url ?? ''

    if (typeof url !== 'string')
        return block

    let mediaType: string
    let base64Data: string

    try {
        const parsed = parseDataUrl(url)
        mediaType = parsed.mediaType
        base64Data = parsed.base64
    } catch {
        return block
    }

    const raw = Buffer.from(base64Data, 'base64')
    const {
        data: outData,
        mimeType: outMime,
    } = await normalizeAndDownscale(raw, mediaType)

    if (
        outData === raw
        && outMime === mediaType
    )
        return block

    const newB64 = outData.toString('base64')

    return {
        ...block,
        image_url: `data:${outMime};base64,${newB64}`,
    }
}

// Resolve every cited image or fail the complete request.
export const resolveImageUrls = async (
    content: string | Array<Record<string, any>>,
    natsClient?: NatsService,
): Promise<string | Array<Record<string, any>>> => {
    if (typeof content === 'string')
        return content

    if (!Array.isArray(content))
        return content

    const resolved: Array<Record<string, any>> = []

    for (const block of content) {
        if (
            typeof block !== 'object'
            || block === null
        ) {
            resolved.push(block)

            continue
        }

        const blockType = (block as any).type

        if (blockType !== 'input_image') {
            resolved.push(block)

            continue
        }

        const url: string = (block as any).image_url ?? ''

        if (url.startsWith('data:')) {
            resolved.push(await normalizeDataUrlBlock(block))

            continue
        }

        const objRef = parseNatsObjectRef(url)

        if (
            objRef
            && natsClient
        ) {
            let raw: Uint8Array | null = null

            try {
                raw = await natsClient.getObject(objRef.bucket, objRef.key)
            } catch (e) {
                throw new Error(`ATTACHMENT_OBJECT_READ_FAILED:${url}`, { cause: e })
            }

            if (!raw)
                throw new Error(`ATTACHMENT_OBJECT_NOT_FOUND:${url}`)

            const buf = Buffer.from(raw)
            const detected = detectImageMime(buf)
            const {
                data: outData,
                mimeType: outMime,
            } = await normalizeAndDownscale(buf, detected)
            const b64 = outData.toString('base64')
            resolved.push({
                ...block,
                image_url: `data:${outMime};base64,${b64}`,
            })

            continue
        }

        if (url.startsWith('https://')) {
            resolved.push(block)

            continue
        }

        throw new Error(`ATTACHMENT_IMAGE_URL_UNSUPPORTED:${url}`)
    }

    return resolved
}
