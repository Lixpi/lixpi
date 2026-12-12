import {
    type CanvasState,
} from '@lixpi/constants'
import {
    buildNodesById,
    computeWorldPosition,
    getAdaptiveBoundedZoomScalingOptions,
    getEdgeScaledSizes,
    OrthogonalRoutingError,
    type CanvasEnginePoint,
    type EngineNode,
} from '@lixpi/canvas-engine/shared'
import {
    computeConnectorRoutePoints,
    registeredConnectorAnchor,
    type NodeConfig,
} from '@lixpi/canvas-engine/frontend/connectors'
import { arrowRightMarkerBodyLengthFraction } from '@lixpi/ui-kit/svg'
import { createCanvasConnectorSettings } from '../../../frontend/connectors/connector-settings.ts'
import { WorkspaceConnectionProjection } from './workspace-connection-projection.ts'
import {
    computeSpreadTValues,
    createWorkspaceConnectionPolicy,
    type WorkspaceConnectionNodeData,
} from './workspace-connection-manager.ts'

type Route = {
    edgeId: string
    points: CanvasEnginePoint[]
}
type Segment = [CanvasEnginePoint, CanvasEnginePoint]

const segments = (route: Route): Segment[] => route.points.slice(1).map((end, index) => [route.points[index]!, end])
const between = (
    value: number,
    start: number,
    end: number,
): boolean => value > Math.min(start, end) && value < Math.max(start, end)
const crosses = (
    first: Segment,
    second: Segment,
): boolean => {
    const [horizontal, vertical] = first[0].y === first[1].y ? [first, second] : [second, first]

    return horizontal[0].y === horizontal[1].y
        && vertical[0].x === vertical[1].x
        && between(
            vertical[0].x,
            horizontal[0].x,
            horizontal[1].x,
        )
        && between(
            horizontal[0].y,
            vertical[0].y,
            vertical[1].y,
        )
}

// The saved projection is exact for native shape diagrams. Other node types
// may use measured connector bounds, model circles or editor content anchors.
// Their stored projections remain useful diagnostics without blocking a write.
export const measureWorkspaceLayoutRoutes = (state: CanvasState) => {
    const settings = createCanvasConnectorSettings()
    const nodes: EngineNode<WorkspaceConnectionNodeData>[] = state.nodes.map(
        node => ({
            ...node,
            ports: [],
            data: { node },
        }),
    )
    const authoritative = state.nodes.every(node => node.type === 'shape')
    const projection = new WorkspaceConnectionProjection<WorkspaceConnectionNodeData>({
        settings,
        connectorBounds: node => ({
            ...node.position,
            ...node.dimensions,
        }),
    }).project(nodes, state.edges)
    const byId = buildNodesById(projection.nodes)
    const worlds = projection.nodes.map(
        node => ({
            ...node,
            parentId: undefined,
            position: computeWorldPosition(node, byId),
        }),
    )
    const worldById = buildNodesById(worlds)
    const bounds = new Map<string, NodeConfig>(
        worlds.map(
            node => [node.nodeId, {
                id: node.nodeId,
                shape: 'rect',
                ...node.position,
                ...node.dimensions,
            }],
        ),
    )
    const wires = new Map(
        state.edges.map(edge => [edge.edgeId, edge]),
    )
    const spread = computeSpreadTValues(
        projection.edges.flatMap(edge => {
            const wire = wires.get(edge.edgeId)
            const source = worldById.get(edge.source.nodeId)?.ports.find(port => port.id === edge.source.portId)
            const target = worldById.get(edge.target.nodeId)?.ports.find(port => port.id === edge.target.portId)

            return wire
                && source
                && target
                ? [{
                    ...wire,
                    sourceHandle: source.direction,
                    targetHandle: target.direction,
                }]
                : []
        }),
        worlds.map(
            node => ({
                ...node.data.node,
                position: node.position,
                parentId: undefined,
            }),
        ),
        settings,
    )
    const policy = createWorkspaceConnectionPolicy()
    const { scaling } = settings
    const zooms = [1, scaling.zoomScaling.minZoom]
    const blocked: Array<{
        edgeId: string
        zoom: number
        authoritative: boolean
    }> = []
    const routes: Route[] = []
    const unverifiedEdgeIds = new Set<string>()

    for (const edge of projection.edges) {
        const exact = authoritative && !wires.get(edge.edgeId)?.sourceMessageId

        if (
            !exact
            || edge.path !== 'orthogonal'
        )
            unverifiedEdgeIds.add(edge.edgeId)

        if (edge.path !== 'orthogonal')
            continue

        const source = worldById.get(edge.source.nodeId)!
        const target = worldById.get(edge.target.nodeId)!
        const sourcePort = source.ports.find(port => port.id === edge.source.portId)!
        const targetPort = target.ports.find(port => port.id === edge.target.portId)!
        const lane = spread.get(edge.edgeId)
        const edgeConfig = {
            id: edge.edgeId,
            source: registeredConnectorAnchor(source, sourcePort),
            target: registeredConnectorAnchor(target, targetPort),
            pathType: edge.path,
            bendPoints: edge.bendPoints,
            marker: policy.targetMarker?.(
                target,
                false,
                wires.get(edge.edgeId)!,
            ),
            laneIndex: lane?.laneIndex,
            laneCount: lane?.laneCount,
        }

        for (const zoom of zooms) {
            const sizes = getEdgeScaledSizes(
                zoom,
                {
                    baseStrokeWidth: scaling.strokeWidth,
                    baseMarkerSize: scaling.markerSize,
                    baseMarkerOffset: scaling.markerOffset,
                    baseClickAreaWidth: scaling.clickAreaWidth,
                    zoomScaling: getAdaptiveBoundedZoomScalingOptions(scaling.zoomScaling),
                },
            )

            try {
                const points = computeConnectorRoutePoints(
                    edgeConfig,
                    bounds,
                    {
                        markerOffset: sizes.markerOffset,
                        worldMarkerSize: sizes.markerSize,
                        markerBodyLengthFraction: arrowRightMarkerBodyLengthFraction,
                    },
                )

                if (
                    zoom === 1
                    && points
                )
                    routes.push({
                        edgeId: edge.edgeId,
                        points,
                    })
            } catch (error) {
                if (!(error instanceof OrthogonalRoutingError))
                    throw error

                blocked.push({
                    edgeId: edge.edgeId,
                    zoom,
                    authoritative: exact,
                })
            }
        }
    }

    const routeSegments = routes.map(
        route => ({
            edgeId: route.edgeId,
            segments: segments(route),
        }),
    )
    const crossings: Array<[string, string]> = []

    for (const [index, first] of routeSegments.entries())
        for (const second of routeSegments.slice(index + 1))
            if (first.segments.some(segment => second.segments.some(other => crosses(segment, other))))
                crossings.push([first.edgeId, second.edgeId])

    return {
        referenceZooms: zooms,
        blocked,
        unverifiedCount: unverifiedEdgeIds.size,
        unverifiedEdgeIds: [...unverifiedEdgeIds].slice(0, 20),
        crossingCount: crossings.length,
        crossings: crossings.slice(0, 20),
        routes: routeSegments.map(
            route => ({
                edgeId: route.edgeId,
                bends: route.segments.slice(1).filter(([start, end], index) => {
                    const [previousStart, previousEnd] = route.segments[index]!

                    return (start.y === end.y) !== (previousStart.y === previousEnd.y)
                }).length,
            }),
        ).slice(0, 20),
    }
}
