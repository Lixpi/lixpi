import { vi } from 'vitest'
import {
    type CanvasNode,
    type WorkspaceEdge,
} from '@lixpi/constants'
import {
    getAdaptiveBoundedZoomScalingOptions,
    scaleCanvasControlsWorldSizeForZoom,
    type EngineNode,
} from '@lixpi/canvas-engine/shared'
import {
    ConnectionManager,
    type ConnectorRenderDatum,
} from '@lixpi/canvas-engine/frontend/connectors'
import { createCanvasConnectorSettings } from '@lixpi/canvas-components/connectors'
import { arrowRightMarkerBodyLengthFraction } from '@lixpi/ui-kit/svg'
import { WorkspaceConnectionProjection } from './workspace-connection-projection.ts'
import {
    createWorkspaceConnectionPolicy,
    type WorkspaceConnectionNodeData,
} from './workspace-connection-manager.ts'

export type Box = {
    x: number
    y: number
    width: number
    height: number
}

export type Point = {
    x: number
    y: number
}

export type Diagram = {
    boxes: Record<string, Box>
    edges: WorkspaceEdge[]
}

export const DIAGRAM_ZOOMS = Array.from({ length: 79 }, (_, index) => (10 + index * 5) / 100)

// Edges the way an agent saves them: two node IDs and a path type.
export const connectBoxes = (pairs: readonly (readonly [string, string])[]): WorkspaceEdge[] =>
    pairs.map(
        ([sourceNodeId, targetNodeId]) => ({
            edgeId: `${sourceNodeId}->${targetNodeId}`,
            sourceNodeId,
            targetNodeId,
            pathType: 'orthogonal',
        }),
    )

const shapeNodes = (boxes: Record<string, Box>): EngineNode<WorkspaceConnectionNodeData>[] =>
    Object.entries(boxes).map(
        ([nodeId, box]) => {
            const node = {
                nodeId,
                type: 'shape',
                position: {
                    x: box.x,
                    y: box.y,
                },
                dimensions: {
                    width: box.width,
                    height: box.height,
                },
            } as CanvasNode

            return {
                ...node,
                ports: [],
                data: { node },
            }
        },
    )

// Projects and renders a diagram the way the workspace canvas controller does.
export const drawDiagram = (
    {
        boxes,
        edges,
    }: Diagram,
    zoom = 1,
    configure: (settings: ReturnType<typeof createCanvasConnectorSettings>) => void = () => undefined,
) => {
    const settings = createCanvasConnectorSettings({ lineDefaultColor: '#000000' })
    configure(settings)
    const graph = new WorkspaceConnectionProjection<WorkspaceConnectionNodeData>({
        settings,
        connectorBounds: node => ({
            ...node.position,
            ...node.dimensions,
        }),
    }).project(
        shapeNodes(boxes),
        edges,
    )
    const onConnectorGeometry = vi.fn()
    const onError = vi.fn()
    const onEdgesChange = vi.fn()
    const manager = new ConnectionManager<EngineNode>({
        paneEl: document.createElement('div'),
        viewportEl: document.createElement('div'),
        getTransform: () => [0, 0, zoom],
        panBy: async () => true,
        onEdgesChange,
        onError,
        onConnectorGeometry,
        settings,
        markerBodyLengthFraction: arrowRightMarkerBodyLengthFraction,
        ...createWorkspaceConnectionPolicy(),
    })
    manager.syncNodes(graph.nodes)
    manager.syncEdges(
        graph.edges.map(
            edge => ({
                edgeId: edge.edgeId,
                sourceNodeId: edge.source.nodeId,
                sourceHandle: edge.source.portId,
                targetNodeId: edge.target.nodeId,
                targetHandle: edge.target.portId,
                pathType: edge.path,
                floatingEndpoints: edge.floatingEndpoints,
                data: edge.data,
            }),
        ),
    )
    manager.render()
    const datums = (onConnectorGeometry.mock.calls.at(-1)?.[0] ?? []) as ConnectorRenderDatum[]
    manager.destroy()
    const worldSize = (value: number) => scaleCanvasControlsWorldSizeForZoom(
        value,
        zoom,
        getAdaptiveBoundedZoomScalingOptions(settings.scaling.zoomScaling),
    )

    return {
        settings,
        onError,
        onEdgesChange,
        arrowLength: worldSize(settings.scaling.markerSize) * arrowRightMarkerBodyLengthFraction,
        arrowWidth: worldSize(settings.scaling.markerSize),
        datum: (edgeId: string) => datums.find(datum => datum.id === edgeId)!,
        ids: datums.map(datum => datum.id).sort(),
    }
}

// The route before corner rounding: straight joints plus each curve's corner.
export const routePoints = (datum: ConnectorRenderDatum): Point[] => {
    const points = Array.from(
        datum.svgPath.matchAll(/([MLQ]) ?(-?[\d.e-]+),(-?[\d.e-]+)/g),
        match => ({
            x: Number(match[2]),
            y: Number(match[3]),
        }),
    )

    return points.filter((point, index) => !index || point.x !== points[index - 1]!.x || point.y !== points[index - 1]!.y).filter((
        point,
        index,
        all,
    ) => {
        const previous = all[index - 1]
        const next = all[index + 1]

        return !previous || !next || !(
                (previous.x === point.x && next.x === point.x)
                || (previous.y === point.y && next.y === point.y)
            )
    })
}

export const bendCount = (datum: ConnectorRenderDatum): number => routePoints(datum).length - 2

export const routeSegments = (datum: ConnectorRenderDatum): Box[] => {
    const points = routePoints(datum)

    return points.slice(1).map(
        (end, index) => ({
            x: Math.min(end.x, points[index]!.x),
            y: Math.min(end.y, points[index]!.y),
            width: Math.abs(end.x - points[index]!.x),
            height: Math.abs(end.y - points[index]!.y),
        }),
    )
}

export const touches = (
    first: Box,
    second: Box,
): boolean => first.x <= second.x + second.width
    && second.x <= first.x + first.width
    && first.y <= second.y + second.height
    && second.y <= first.y + first.height
