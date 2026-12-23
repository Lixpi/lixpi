import {
    canvasRenderLimits,
    type CanvasRenderWireInput,
} from '@lixpi/capability-system/workspace-canvas/render-contract'

const rasterMimeTypes = new Set([
    'image/avif',
    'image/gif',
    'image/jpeg',
    'image/png',
    'image/webp',
    'image/bmp',
    'image/x-icon',
    'image/vnd.microsoft.icon',
])

const renditionNames = new Set([
    'original',
    'canonical',
    'preview',
    'thumbnail',
    'poster',
    'representativeFrame',
])

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value)

const isDimension = (value: unknown): value is number =>
    typeof value === 'number' && Number.isSafeInteger(value) && value > 0 && value <= canvasRenderLimits.maxEdge

const isFiniteNumber = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value)

const hasBounds = (value: unknown): boolean => isRecord(value)
    && isFiniteNumber(value.x)
    && isFiniteNumber(value.y)
    && isFiniteNumber(value.width)
    && isFiniteNumber(value.height)
    && value.width > 0
    && value.height > 0
    && Number.isFinite(value.x + value.width)
    && Number.isFinite(value.y + value.height)

const isCanvasState = (value: unknown): boolean => isRecord(value)
    && isRecord(value.viewport)
    && Array.isArray(value.nodes)
    && value.nodes.every(isRecord)
    && Array.isArray(value.edges)
    && value.edges.every(edge => isRecord(edge) && typeof edge.edgeId === 'string')

const hasAsset = (value: unknown): value is Record<string, unknown> =>
    isRecord(value)
        && isRecord(value.asset)
        && typeof value.asset.assetId === 'string'
        && isRecord(value.documents)
        && Object.values(value.documents).every(document => isRecord(document) && isRecord(document.doc) && Number.isSafeInteger(document.version))

const mediaBytes = (value: unknown): number => {
    if (
        !isRecord(value)
        || typeof value.name !== 'string'
        || !renditionNames.has(value.name)
        || typeof value.mimeType !== 'string'
        || !rasterMimeTypes.has(value.mimeType)
        || typeof value.base64 !== 'string'
        || value.base64.length > Math.ceil(canvasRenderLimits.maxAssetBytes / 3) * 4
    )
        return -1

    const bytes = Buffer.from(value.base64, 'base64')

    if (
        bytes.length === 0
        || bytes.length > canvasRenderLimits.maxAssetBytes
        || bytes.toString('base64') !== value.base64
    )
        return -1

    return bytes.length
}

export const parseCanvasRenderInput = (body: Buffer): CanvasRenderWireInput | undefined => {
    let input: unknown

    try {
        input = JSON.parse(
            body.toString('utf8'),
        )
    } catch {
        return undefined
    }

    if (
        !isRecord(input)
        || typeof input.workspaceId !== 'string'
        || input.workspaceId.length === 0
        || typeof input.canvasRevision !== 'number'
        || !Number.isSafeInteger(input.canvasRevision)
        || input.canvasRevision < 0
        || !isCanvasState(input.canvasState)
        || !Array.isArray(input.models)
        || !input.models.every(isRecord)
        || (input.appearance !== undefined && typeof input.appearance !== 'string')
        || !hasBounds(input.bounds)
        || !isDimension(input.width)
        || !isDimension(input.height)
        || input.width * input.height > canvasRenderLimits.maxPixels
        || !Array.isArray(input.assets)
        || input.assets.length > canvasRenderLimits.maxAssets
        || !Array.isArray(input.charts)
        || input.charts.length > canvasRenderLimits.maxCharts
        || !input.charts.every(isRecord)
    )
        return undefined

    let totalMediaBytes = 0

    for (const asset of input.assets) {
        if (!hasAsset(asset))
            return undefined

        if (asset.media === undefined)
            continue

        const bytes = mediaBytes(asset.media)
        totalMediaBytes += bytes

        if (
            bytes < 0
            || totalMediaBytes > canvasRenderLimits.maxMediaBytes
        )
            return undefined
    }

    // The API owns the canonical document, asset and Canvas schemas. This boundary
    // validates the envelope and browser resource limits before loading the job.
    // The page checks each chart definition when it preloads them.
    return input as CanvasRenderWireInput
}
