import {
    type CanvasNode,
    type CanvasState,
    type ChartSpec,
    type ChartTemplateDefinition,
    type DocumentCanvasNode,
} from '@lixpi/constants'
import {
    describe,
    expect,
    it,
    vi,
} from 'vitest'
import {
    type CapabilityActionAuthorizationContext,
} from '../../../backend/capability-action-registry.ts'
import { validateJsonSchemaValue } from '../../../shared/capability-json-schema.ts'
import { canvasRenderLimits } from '../shared/canvas-render-contract.ts'
import {
    createCanvasImageTool,
    type CanvasImageCaptureAccess,
} from './canvas-image-tool.ts'

type Session = Awaited<ReturnType<CanvasImageCaptureAccess>>

const context: CapabilityActionAuthorizationContext = {
    organizationId: 'org',
    workspaceId: 'workspace',
    userId: 'owner',
    conversationAssetId: 'chat',
    rootCapabilityId: 'view_canvas',
    runId: 'turn',
    origin: 'model',
    variant: {
        axis: 'request',
        variantKey: 'request',
    },
}
const captureId = 'a'.repeat(64)

const document = (id: string, x: number, y: number): DocumentCanvasNode => ({
    nodeId: `node-${id}`,
    type: 'document',
    assetId: `asset-${id}`,
    position: {
        x,
        y,
    },
    dimensions: {
        width: 32,
        height: 20,
    },
})

const chartSpec = (overrides: Partial<ChartSpec> = {}): ChartSpec => ({
    kind: 'line',
    title: 'Orders',
    columns: ['Month', 'Orders'],
    rows: [['Jan', 2], ['Feb', 4]],
    ...overrides,
})

const chartNode = (id: string, x: number, chart: ChartSpec): CanvasNode => ({
    ...document(id, x, 30),
    type: 'chart',
    chart,
} as CanvasNode)

const fixture = (nodes: CanvasNode[] = [document('one', 12, 30), document('two', 640, 100)]) => {
    const canvasState: CanvasState = {
        viewport: {
            x: 0,
            y: 0,
            zoom: 1,
        },
        nodes,
        edges: [{
            edgeId: 'edge',
            sourceNodeId: nodes[0].nodeId,
            targetNodeId: nodes[1].nodeId,
            pathType: 'orthogonal',
        }],
    }
    const readGraph = vi.fn<Session['readGraph']>().mockResolvedValue({
        canvasState,
        canvasRevision: 13,
        models: [],
        projectedBounds: new Map(nodes.map(node => [node.nodeId, {
            ...node.position,
            ...node.dimensions,
        }])),
    })
    const readAssets = vi.fn<Session['readAssets']>().mockResolvedValue([])
    const readCharts = vi.fn<Session['readCharts']>().mockResolvedValue([])
    const render = vi.fn<Session['render']>(async input => ({
        status: 'rendered',
        bytes: Uint8Array.of(42, 19),
        mimeType: 'image/png',
        canvasRevision: input.canvasRevision,
        bounds: input.bounds,
        width: input.width,
        height: input.height,
        complete: false,
        diagnostics: [{
            code: 'connector-route-failed',
            edgeId: 'edge',
        }],
    }))
    const publish = vi.fn<Session['publish']>(async ({
        bytes: _bytes,
        status: _status,
        ...image
    }) => ({
        ...image,
        captureId,
        assetVersions: [],
    }))
    const access = vi.fn<CanvasImageCaptureAccess>().mockResolvedValue({
        workspaceId: 'workspace',
        readGraph,
        readAssets,
        readCharts,
        render,
        publish,
    })
    const tool = createCanvasImageTool(access)

    if (!('execute' in tool))
        throw new Error('Expected an executable image tool')

    return {
        tool,
        access,
        canvasState,
        readGraph,
        readAssets,
        readCharts,
        render,
        publish,
    }
}

describe('view_canvas capture selection', () => {
    it('fits the full saved graph to the overview with a bounded image size', async () => {
        const {
            tool,
            readAssets,
            render,
            canvasState,
        } = fixture()

        expect(validateJsonSchemaValue(tool.schema, {}).valid).toBe(true)
        await tool.execute({}, context)

        expect(readAssets).toHaveBeenCalledWith(['asset-one', 'asset-two'])
        const [input] = render.mock.calls[0]
        expect(input.canvasState).toBe(canvasState)
        expect(input.bounds).toEqual({
            x: -20,
            y: -2,
            width: 724,
            height: 154,
        })
        expect(Math.max(input.width, input.height)).toBeLessThanOrEqual(canvasRenderLimits.maxEdge)
        expect(input.width * input.height).toBeLessThanOrEqual(canvasRenderLimits.maxPixels)
    })

    it.each([
        {
            request: { nodeIds: ['node-one'] },
            bounds: {
                x: -20,
                y: -2,
                width: 96,
                height: 84,
            },
        },
        {
            request: { region: {
                x: 0,
                y: 0,
                width: 80,
                height: 80,
            } },
            bounds: {
                x: 0,
                y: 0,
                width: 80,
                height: 80,
            },
        },
    ])('loads visible Assets for $request while providing full node and edge geometry', async ({
        request,
        bounds,
    }) => {
        const {
            tool,
            readAssets,
            render,
            canvasState,
        } = fixture()

        expect(validateJsonSchemaValue(tool.schema, request).valid).toBe(true)
        await tool.execute(request, context)

        expect(readAssets).toHaveBeenCalledExactlyOnceWith(['asset-one'])
        expect(render).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
            bounds,
            canvasState,
        }))
    })

    it('rejects both crop selectors before obtaining a capture session', async () => {
        const {
            tool,
            access,
        } = fixture()

        await expect(tool.execute({
            region: {
                x: 0,
                y: 0,
                width: 100,
                height: 100,
            },
            nodeIds: ['node-one'],
        }, context)).resolves.toMatchObject({
            status: 'error',
            error: { code: 'CANVAS_RENDER_INVALID_BOUNDS' },
        })
        expect(access).not.toHaveBeenCalled()
    })

    it('rejects a stale expected revision before reading or rendering Assets', async () => {
        const {
            tool,
            readGraph,
            readAssets,
            render,
            publish,
        } = fixture()

        await expect(tool.execute({ expectedRevision: 12 }, context)).resolves.toMatchObject({
            status: 'error',
            error: { code: 'STALE_CANVAS_STATE' },
        })
        expect(readGraph).toHaveBeenCalledOnce()
        expect(readAssets).not.toHaveBeenCalled()
        expect(render).not.toHaveBeenCalled()
        expect(publish).not.toHaveBeenCalled()
    })

    it('rejects an overview exceeding the asset limit before reading the source bytes', async () => {
        const nodes = Array.from({ length: canvasRenderLimits.maxAssets + 1 }, (_, index) => document(String(index), index * 48, 0))
        const {
            tool,
            readAssets,
            render,
        } = fixture(nodes)

        await expect(tool.execute({}, context)).resolves.toMatchObject({
            status: 'error',
            error: { code: 'CANVAS_RENDER_INPUT_UNAVAILABLE' },
        })
        expect(readAssets).not.toHaveBeenCalled()
        expect(render).not.toHaveBeenCalled()
    })

    it('loads each definition used by captured nodes and documents once', async () => {
        const pin = {
            id: 'brand-trend',
            revision: 2,
        }
        const pinned = chartSpec({ definition: pin })
        const {
            tool,
            readAssets,
            readCharts,
            render,
        } = fixture([
            document('one', 12, 30),
            chartNode('pinned', 60, pinned),
            // Its data comes from a chart outside the region, its look does not.
            chartNode('live', 100, chartSpec({
                kind: 'bar',
                source: { nodeId: 'node-outside' },
            })),
            chartNode('outside', 900, chartSpec({
                definition: {
                    id: 'outside',
                    revision: 1,
                },
            })),
        ])
        readAssets.mockResolvedValue([{
            asset: { assetId: 'asset-one' },
            documents: { content: {
                version: 1,
                doc: {
                    type: 'doc',
                    content: [{
                        type: 'blockquote',
                        content: [pinned, chartSpec({
                            definition: {
                                id: 'document-trend',
                                revision: 3,
                            },
                        })].map(spec => ({
                            type: 'chart',
                            attrs: { spec },
                        })),
                    }, {
                        type: 'chart',
                        attrs: { spec: null },
                    }],
                },
            } },
        }] as unknown as Awaited<ReturnType<Session['readAssets']>>)
        const loaded = [{ ...pin }] as ChartTemplateDefinition[]
        readCharts.mockResolvedValue(loaded)

        await expect(tool.execute({ region: {
            x: 0,
            y: 0,
            width: 300,
            height: 100,
        } }, context)).resolves.toMatchObject({ status: 'completed' })

        expect(readCharts).toHaveBeenCalledExactlyOnceWith([
            pin,
            {
                id: 'bar',
                revision: 1,
            },
            {
                id: 'document-trend',
                revision: 3,
            },
        ])
        expect(render.mock.calls[0][0].charts).toBe(loaded)
    })

    it('does not contact the registry when nothing captured has a chart', async () => {
        const {
            tool,
            readCharts,
            render,
        } = fixture()

        await tool.execute({}, context)
        expect(readCharts).not.toHaveBeenCalled()
        expect(render.mock.calls[0][0].charts).toEqual([])
    })

    it('returns route diagnostics and the attachment identifier in a compact receipt', async () => {
        const {
            tool,
            publish,
        } = fixture()
        const result = await tool.execute({}, context)

        expect(publish.mock.calls[0][0].bytes).toEqual(Uint8Array.of(42, 19))
        expect(result).toMatchObject({
            status: 'completed',
            imageAttachmentId: captureId,
            data: {
                canvasRevision: 13,
                complete: false,
                diagnostics: [{
                    code: 'connector-route-failed',
                    edgeId: 'edge',
                }],
            },
        })
        expect(JSON.stringify(result)).not.toContain('"bytes"')
    })
})
