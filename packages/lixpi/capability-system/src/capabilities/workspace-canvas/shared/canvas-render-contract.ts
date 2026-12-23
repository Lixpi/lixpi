// The renderer runs under Node type stripping. An inline type specifier would
// leave an empty runtime import of the constants barrel, which contains enums.
type AiModel = import("@lixpi/constants").AiModel
type Asset = import("@lixpi/constants").Asset
type AssetDocumentRole = import("@lixpi/constants").AssetDocumentRole
type AssetRenditionName = import("@lixpi/constants").AssetRenditionName
type CanvasState = import("@lixpi/constants").CanvasState
type ChartTemplateDefinition = import("@lixpi/constants").ChartTemplateDefinition

const maxOutputBytes = 4 * 1024 * 1024

export const canvasRenderLimits = {
    maxEdge: 1280,
    maxPixels: 921_600,
    maxAssets: 32,
    maxCharts: 64,
    maxAssetBytes: 6 * 1024 * 1024,
    maxMediaBytes: 12 * 1024 * 1024,
    maxRequestBytes: 18 * 1024 * 1024,
    maxOutputBytes,
    maxResponseBytes: Math.ceil(maxOutputBytes / 3) * 4 + 4096,
    timeoutMs: 15_000,
} as const

export type CanvasImageRegion = {
    x: number
    y: number
    width: number
    height: number
}

export const canvasRenderBoundsOverlap = (
    node: CanvasImageRegion,
    region: CanvasImageRegion,
): boolean => node.x < region.x + region.width
    && node.x + node.width > region.x
    && node.y < region.y + region.height
    && node.y + node.height > region.y

export type CanvasImageCaptureRequest = {
    region?: CanvasImageRegion
    nodeIds?: string[]
    expectedRevision?: number
}

export type CanvasRenderAsset = {
    asset: Asset
    documents: Partial<Record<AssetDocumentRole, {
        doc: object
        version: number
    }>>
    media?: {
        name: AssetRenditionName
        bytes: Uint8Array
        mimeType: string
    }
}

export type CanvasRenderInput = {
    workspaceId: string
    canvasRevision: number
    canvasState: CanvasState
    appearance?: string
    models: AiModel[]
    bounds: CanvasImageRegion
    width: number
    height: number
    assets: CanvasRenderAsset[]
    // The renderer has no network, so this holds every chart definition the API
    // could load for it. A drawn chart whose pinned definition is missing here
    // fails the render.
    charts: ChartTemplateDefinition[]
}

export type CanvasRenderDiagnostic = {
    code: 'connector-route-failed'
    edgeId: string
} | {
    code: 'audio-visual-unavailable'
    nodeId: string
}

export type CanvasRenderAssetVersion = {
    assetId: string
    revision: number
    documents: Partial<Record<AssetDocumentRole, number>>
    media?: {
        name: AssetRenditionName
        blobHash: string
    }
}

export type CanvasRenderOutput = {
    status: 'rendered'
    bytes: Uint8Array
    mimeType: 'image/png'
    canvasRevision: number
    bounds: CanvasImageRegion
    width: number
    height: number
    complete: boolean
    diagnostics: CanvasRenderDiagnostic[]
} | {
    status: 'error'
    code: 'CANVAS_RENDER_UNAVAILABLE' | 'CANVAS_RENDER_BUSY' | 'CANVAS_RENDER_TIMEOUT' | 'CANVAS_RENDER_INPUT_UNAVAILABLE' | 'CANVAS_RENDER_OUTPUT_TOO_LARGE'
}

export type CanvasRenderWireInput = Omit<CanvasRenderInput, 'assets'> & {
    assets: Array<Omit<CanvasRenderAsset, 'media'> & {
        media?: Omit<NonNullable<CanvasRenderAsset['media']>, 'bytes'> & { base64: string }
    }>
}

type CanvasRenderSuccess = Extract<CanvasRenderOutput, { status: 'rendered' }>

export type CanvasRenderWireOutput = (Omit<CanvasRenderSuccess, 'bytes'> & { pngBase64: string })
    | Extract<CanvasRenderOutput, { status: 'error' }>

export type CanvasImageCaptureReceipt = {
    captureId: string
    canvasRevision: number
    bounds: CanvasImageRegion
    width: number
    height: number
    mimeType: 'image/png'
    complete: boolean
    diagnostics: CanvasRenderDiagnostic[]
    assetVersions: CanvasRenderAssetVersion[]
}
