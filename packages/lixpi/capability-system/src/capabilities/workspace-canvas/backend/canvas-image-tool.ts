import {
    type CapabilityActionAuthorizationContext,
} from '../../../backend/capability-action-registry.ts'
import {
    type CapabilityAgentRegistration,
} from '../../../backend/capability-agent-registry.ts'
import {
    canvasRenderBoundsOverlap,
    canvasRenderLimits,
    type CanvasImageCaptureReceipt,
    type CanvasImageCaptureRequest,
    type CanvasImageRegion,
    type CanvasRenderAsset,
    type CanvasRenderInput,
    type CanvasRenderOutput,
} from '../shared/canvas-render-contract.ts'
import {
    type CanvasNode,
    type CanvasState,
    type ChartDefinitionPin,
} from '@lixpi/constants'
import { WORKSPACE_CANVAS_OPERATION } from './canvas-agent-tools.ts'
import { collectRenderChartPins } from './canvas-render-charts.ts'

const failureMessages = {
    AGENT_MODEL_IMAGE_UNSUPPORTED: 'The selected reasoning model does not accept image input.',
    CANVAS_RENDER_UNAVAILABLE: 'Canvas rendering is unavailable for this turn.',
    CANVAS_RENDER_BUSY: 'The canvas renderer is busy. Try again shortly.',
    CANVAS_RENDER_TIMEOUT: 'Canvas rendering timed out. Try a smaller region.',
    CANVAS_RENDER_INPUT_UNAVAILABLE: 'The requested canvas content could not be rendered with the current access and resources.',
    CANVAS_RENDER_OUTPUT_TOO_LARGE: 'The rendered image exceeds the image limit. Try a smaller region.',
    CANVAS_RENDER_INVALID_BOUNDS: 'Provide either a region with positive width and height or a list of node IDs.',
    STALE_CANVAS_STATE: 'The canvas revision has changed. Inspect the current canvas before requesting the view again.',
} satisfies Record<Extract<CanvasRenderOutput, { status: 'error' }>['code'] | 'AGENT_MODEL_IMAGE_UNSUPPORTED' | 'CANVAS_RENDER_INVALID_BOUNDS' | 'STALE_CANVAS_STATE', string>

export type CanvasImageCaptureAccess = (context: CapabilityActionAuthorizationContext) => Promise<CanvasImageCaptureSession>

type CanvasImageCaptureSession = {
    workspaceId: string
    readGraph: () => Promise<{
        canvasState: CanvasState
        canvasRevision: number
        appearance?: string
        models: CanvasRenderInput['models']
        projectedBounds: ReadonlyMap<string, CanvasImageRegion>
    }>
    readAssets: (assetIds: readonly string[]) => Promise<CanvasRenderAsset[]>
    // Returns the exact revisions the registry has and leaves out the others.
    readCharts: (pins: readonly ChartDefinitionPin[]) => Promise<CanvasRenderInput['charts']>
    render: (input: CanvasRenderInput) => Promise<CanvasRenderOutput>
    publish: (
        image: Extract<CanvasRenderOutput, { status: 'rendered' }>,
        assets: CanvasRenderAsset[],
    ) => Promise<CanvasImageCaptureReceipt>
}

type CaptureOutcome = {
    status: 'completed'
    data: CanvasImageCaptureReceipt
} | {
    status: 'error'
    code: keyof typeof failureMessages
}

const validRegion = (bounds: CanvasImageRegion): boolean => Number.isFinite(bounds.x)
    && Number.isFinite(bounds.y)
    && Number.isFinite(bounds.x + bounds.width)
    && Number.isFinite(bounds.y + bounds.height)
    && bounds.width > 0
    && bounds.height > 0

const paddedBounds = (nodes: CanvasImageRegion[]): CanvasImageRegion => {
    if (!nodes.length)
        return {
            x: 0,
            y: 0,
            width: 1024,
            height: 576,
        }

    const left = Math.min(...nodes.map(node => node.x)) - 32
    const top = Math.min(...nodes.map(node => node.y)) - 32
    const right = Math.max(...nodes.map(node => node.x + node.width)) + 32
    const bottom = Math.max(...nodes.map(node => node.y + node.height)) + 32

    return {
        x: left,
        y: top,
        width: right - left,
        height: bottom - top,
    }
}

const resolveCapture = async (
    capture: CanvasImageCaptureAccess,
    context: CapabilityActionAuthorizationContext,
    request: CanvasImageCaptureRequest,
): Promise<CaptureOutcome> => {
    if (
        (request.region && request.nodeIds)
        || (request.region && !validRegion(request.region))
    )
        return {
            status: 'error',
            code: 'CANVAS_RENDER_INVALID_BOUNDS',
        }

    try {
        const session = await capture(context)
        const {
            canvasState,
            canvasRevision,
            appearance,
            models,
            projectedBounds,
        } = await session.readGraph()

        if (
            request.expectedRevision !== undefined
            && request.expectedRevision !== canvasRevision
        )
            return {
                status: 'error',
                code: 'STALE_CANVAS_STATE',
            }

        const selected = request.nodeIds?.flatMap(nodeId => {
            const node = projectedBounds.get(nodeId)

            return node ? [node] : []
        })

        if (
            request.nodeIds
            && selected?.length !== request.nodeIds.length
        )
            return {
                status: 'error',
                code: 'CANVAS_RENDER_INVALID_BOUNDS',
            }

        const bounds = request.region ?? paddedBounds(selected ?? [...projectedBounds.values()])

        if (!validRegion(bounds))
            return {
                status: 'error',
                code: 'CANVAS_RENDER_INVALID_BOUNDS',
            }

        const scale = Math.min(
            canvasRenderLimits.maxEdge / Math.max(bounds.width, bounds.height),
            Math.sqrt(canvasRenderLimits.maxPixels / bounds.width / bounds.height),
            2,
        )
        const ids = new Set<string>()
        const capturedNodes: CanvasNode[] = []

        for (const node of canvasState.nodes) {
            const geometry = projectedBounds.get(node.nodeId)

            if (
                !geometry
                || !canvasRenderBoundsOverlap(geometry, bounds)
            )
                continue

            capturedNodes.push(node)

            if (
                'assetId' in node
                && typeof node.assetId === 'string'
            )
                ids.add(node.assetId)

            if (
                'conversationAssetId' in node
                && typeof node.conversationAssetId === 'string'
            )
                ids.add(node.conversationAssetId)
        }

        if (ids.size > canvasRenderLimits.maxAssets)
            return {
                status: 'error',
                code: 'CANVAS_RENDER_INPUT_UNAVAILABLE',
            }

        const assets = await session.readAssets([...ids])
        const pins = collectRenderChartPins(
            capturedNodes,
            canvasState.nodes,
            assets,
        )
        const charts = pins.length ? await session.readCharts(pins) : []
        const result = await session.render({
            workspaceId: session.workspaceId,
            canvasState,
            canvasRevision,
            appearance,
            models,
            bounds,
            width: Math.max(
                1,
                Math.floor(bounds.width * scale),
            ),
            height: Math.max(
                1,
                Math.floor(bounds.height * scale),
            ),
            assets,
            charts,
        })

        return result.status === 'rendered'
            ? {
                status: 'completed',
                data: await session.publish(result, assets),
            }
            : result
    } catch (error) {
        if (
            error instanceof Error
            && Object.hasOwn(failureMessages, error.message)
        )
            return {
                status: 'error',
                code: error.message as keyof typeof failureMessages,
            }

        throw error
    }
}

export const createCanvasImageTool = (capture: CanvasImageCaptureAccess): CapabilityAgentRegistration => ({
    kind: 'tool',
    name: 'view_canvas',
    description: 'Render the saved workspace canvas as an image when appearance, readability, or spatial layout needs visual inspection. Use inspect_canvas for IDs, geometry, and connection data. Omit the crop for an overview, pass a world-space region, or pass node IDs to frame their area. Supply the canvas revision from inspect_canvas when the image must match that revision.',
    schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
            region: {
                type: 'object',
                additionalProperties: false,
                required: ['x', 'y', 'width', 'height'],
                properties: {
                    x: { type: 'number' },
                    y: { type: 'number' },
                    width: {
                        type: 'number',
                        exclusiveMinimum: 0,
                    },
                    height: {
                        type: 'number',
                        exclusiveMinimum: 0,
                    },
                },
            },
            nodeIds: {
                type: 'array',
                minItems: 1,
                maxItems: 32,
                uniqueItems: true,
                items: {
                    type: 'string',
                    minLength: 1,
                    maxLength: 192,
                },
            },
            expectedRevision: {
                type: 'integer',
                minimum: 0,
                maximum: Number.MAX_SAFE_INTEGER,
            },
        },
    },
    intent: 'inspect',
    externalSession: true,
    modelOutput: 'image',
    operationFamilies: [WORKSPACE_CANVAS_OPERATION],
    execute: async (input, context) => {
        const outcome = await resolveCapture(
            capture,
            context,
            input as CanvasImageCaptureRequest,
        )

        return outcome.status === 'completed' ? {
            ...outcome,
            imageAttachmentId: outcome.data.captureId,
        } : {
            status: 'error',
            error: {
                code: outcome.code,
                message: failureMessages[outcome.code],
            },
        }
    },
})
