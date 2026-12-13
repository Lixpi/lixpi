import { getFacingConnectorSides } from '../../shared/connectors/facing-sides.ts'
import {
    type EdgeConfig,
    type NodeConfig,
} from '../../shared/connectors/path-types.ts'
import { OrthogonalRoutingError } from '../../shared/connectors/paths/index.ts'
import {
    isOrthogonalRouteClear,
    type OrthogonalPoint,
} from '../../shared/connectors/paths/route-clearance.ts'
import {
    buildNodesById,
    computeWorldBounds,
} from '../../shared/scene/node-index.ts'
import {
    type CanvasPort,
    type EngineEdge,
    type EngineNode,
    type SceneSnapshot,
} from '../../shared/scene/types.ts'
import {
    computeConnectorAnchorPoint,
    computeConnectorRoutePoints,
    registeredConnectorAnchor,
    type ConnectorDatumStyle,
} from './connector-datum.ts'

type RoutingStyle = Pick<ConnectorDatumStyle, 'markerOffset' | 'worldMarkerSize' | 'markerBodyLengthFraction'>
type Axis = 'x' | 'y'
type Segment = {
    axis: Axis
    fixed: number
    min: number
    max: number
}
type Route = {
    segments: Segment[]
    path: Segment[]
    markerDeficit: number
}
type Rank = readonly number[]
type PortChoice = {
    rank: Rank
    route: Route
    sourcePort: CanvasPort
    targetPort: CanvasPort
}

const MINIMUM_LEAD = 16
const CORNER_MARGIN = 0.15
const EPSILON = 0.000001

const centerOffset = (
    from: NodeConfig,
    to: NodeConfig,
): OrthogonalPoint => ({
    x: to.x + to.width / 2 - from.x - from.width / 2,
    y: to.y + to.height / 2 - from.y - from.height / 2,
})

// Look at both branches before reserving either port. A small shift for
// arrowhead clearance can otherwise send the first branch to the shared face.
const mirroredSide = (
    hub: NodeConfig,
    peer: NodeConfig,
    neighbors: readonly NodeConfig[],
): CanvasPort['direction'] | undefined => {
    const {
        x,
        y,
    } = centerOffset(hub, peer)

    if (
        Math.abs(x) <= EPSILON
        || Math.abs(y) <= EPSILON
    )
        return

    let vertical = false
    let horizontal = false

    for (const neighbor of neighbors) {
        const other = centerOffset(hub, neighbor)
        vertical ||= Math.abs(x - other.x) <= EPSILON && Math.abs(y + other.y) <= EPSILON
        horizontal ||= Math.abs(y - other.y) <= EPSILON && Math.abs(x + other.x) <= EPSILON
    }

    if (vertical === horizontal)
        return

    if (vertical)
        return y < 0 ? 'top' : 'bottom'

    return x < 0 ? 'left' : 'right'
}

const distance = (
    first: OrthogonalPoint,
    second: OrthogonalPoint,
): number => Math.abs(first.x - second.x) + Math.abs(first.y - second.y)

const perpendicularAxis = (port: CanvasPort): Axis => port.direction === 'left'
    || port.direction === 'right'
    ? 'y'
    : 'x'

const within = (
    value: number,
    min: number,
    max: number,
): number => Math.max(
    min,
    Math.min(value, max),
)

// The router can return redundant points along a straight run. Merge them to
// count turns and measure the full lead before each bend.
const getSegments = (points: readonly OrthogonalPoint[]): Segment[] => {
    const segments: Segment[] = []

    for (let index = 1; index < points.length; index++) {
        const start = points[index - 1]
        const end = points[index]

        if (distance(start, end) <= EPSILON)
            continue

        const axis = start.x === end.x ? 'y' : 'x'
        const fixed = axis === 'x' ? start.y : start.x
        const min = Math.min(start[axis], end[axis])
        const max = Math.max(start[axis], end[axis])
        const previous = segments.at(-1)

        if (
            previous?.axis === axis
            && previous.fixed === fixed
        ) {
            previous.min = Math.min(previous.min, min)
            previous.max = Math.max(previous.max, max)
        } else {
            segments.push({
                axis,
                fixed,
                min,
                max,
            })
        }
    }

    return segments
}

const beats = (
    rank: Rank,
    previous: Rank,
): boolean => {
    for (let index = 0; index < rank.length; index++)
        if (Math.abs(rank[index] - previous[index]) > EPSILON)
            return rank[index] < previous[index]

    return false
}

const routeRank = (
    route: Route,
    placed: readonly Segment[],
    crowding: number,
    unmatchedSides: number,
    displacement: number,
): Rank => {
    let overlap = 0
    let crossings = 0
    let length = 0

    for (const segment of route.segments) {
        length += segment.max - segment.min

        for (const other of placed) {
            if (segment.axis === other.axis) {
                if (Math.abs(segment.fixed - other.fixed) <= EPSILON)
                    overlap += Math.max(0, Math.min(segment.max, other.max) - Math.max(segment.min, other.min))
            } else if (
                segment.min <= other.fixed
                && other.fixed <= segment.max
                && other.min <= segment.fixed
                && segment.fixed <= other.max
            )
                crossings++
        }
    }

    const leadLength = (segment: Segment): number => segment.max - segment.min
    const shortLead = Math.max(
        0,
        MINIMUM_LEAD - leadLength(route.path[0]),
        MINIMUM_LEAD - leadLength(route.path.at(-1)!),
    )

    return [
        route.markerDeficit + shortLead,
        crowding,
        overlap,
        crossings,
        route.path.length,
        route.path.length === 2 ? unmatchedSides : 0,
        length,
        displacement,
    ]
}

// Plans fixed orthogonal edges on a positioned scene. A side's standard port
// is its starting point. Extra ports keep shared sides clear and let facing
// sides align when the node centers differ.
export const planOrthogonalPorts = <NodeData, EdgeData>(
    scene: SceneSnapshot<NodeData, EdgeData>,
    style: RoutingStyle,
    hasSourceMarker: (edge: EngineEdge<EdgeData>) => boolean = () => true,
): SceneSnapshot<NodeData, EdgeData> => {
    const nodes = buildNodesById(scene.nodes)
    const bounds = new Map<string, NodeConfig>(
        scene.nodes.map(
            node => [
                node.nodeId,
                {
                    id: node.nodeId,
                    shape: 'rect',
                    ...computeWorldBounds(node, nodes),
                },
            ],
        ),
    )
    const obstacles = [...bounds.values()]
    const placed: Segment[] = []
    const occupied = new Map<string, CanvasPort[]>()
    const added = new Map<string, CanvasPort[]>()
    const spacing = Math.max(24, style.worldMarkerSize)
    const arrow = style.worldMarkerSize * style.markerBodyLengthFraction

    const calculateRoute = (
        edge: EngineEdge<EdgeData>,
        source: EngineNode<NodeData>,
        sourcePort: CanvasPort,
        target: EngineNode<NodeData>,
        targetPort: CanvasPort,
        sourceHasMarker: boolean,
    ): Route | null => {
        const config: EdgeConfig = {
            id: edge.edgeId,
            pathType: 'orthogonal',
            source: registeredConnectorAnchor(source, sourcePort),
            target: registeredConnectorAnchor(target, targetPort),
            markerStart: sourceHasMarker ? 'arrowhead' : 'none',
            marker: 'arrowhead',
            bendPoints: edge.bendPoints,
        }

        try {
            const line = computeConnectorRoutePoints(
                config,
                bounds,
                style,
            )

            if (!line?.length)
                return null

            const start = computeConnectorAnchorPoint(config.source, bounds.get(source.nodeId)!)
            const end = computeConnectorAnchorPoint(config.target, bounds.get(target.nodeId)!)
            const points = [start, ...line, end].filter((
                point,
                index,
                route,
            ) => index === 0 || distance(point, route[index - 1]) > EPSILON)
            const path = getSegments(line)

            if (
                !path.length
                || !isOrthogonalRouteClear(
                    points,
                    obstacles,
                    0,
                )
            )
                return null

            // The renderer can close the gap to a node when zoomed out.
            // Only a clipped arrow or short straight run warrants a detour.
            const sourceDeficit = sourceHasMarker ? Math.max(0, arrow - distance(start, line[0])) : 0
            const targetDeficit = Math.max(0, arrow - distance(end, line.at(-1)!))

            return {
                path,
                segments: getSegments(points),
                markerDeficit: sourceDeficit + targetDeficit,
            }
        } catch (error) {
            if (!(error instanceof OrthogonalRoutingError))
                throw error

            return null
        }
    }

    const remember = (
        node: EngineNode<NodeData>,
        port: CanvasPort,
    ): void => {
        const ports = occupied.get(node.nodeId) ?? []
        ports.push(port)
        occupied.set(node.nodeId, ports)
    }

    const clearance = (
        node: EngineNode<NodeData>,
        port: CanvasPort,
    ): number => {
        const axis = perpendicularAxis(port)
        const neighbors = occupied.get(node.nodeId) ?? []

        return neighbors.reduce(
            (nearest, neighbor) => neighbor.direction === port.direction
                ? Math.min(
                    nearest,
                    Math.abs(neighbor.anchor[axis] - port.anchor[axis]),
                )
                : nearest,
            Infinity,
        )
    }

    const offsets = (
        node: EngineNode<NodeData>,
        port: CanvasPort,
        other: NodeConfig,
        otherEnd: number,
    ): CanvasPort[] => {
        const axis = perpendicularAxis(port)
        const size = axis === 'x' ? node.dimensions.width : node.dimensions.height
        const margin = size * CORNER_MARGIN
        const center = port.anchor[axis]
        const position = bounds.get(node.nodeId)![axis] + center
        const span = axis === 'x' ? other.width : other.height
        const toward = other[axis] + span / 2 < position ? -1 : 1
        const choices = [port]

        // A perpendicular approach needs room between this port's axis
        // and the other node's face for its marker and the final straight run.
        const gap = toward > 0 ? other[axis] - position : position - other[axis] - span
        const missing = otherEnd + MINIMUM_LEAD - gap

        if (
            missing > EPSILON
            && missing <= size / 2 - margin
        )
            choices.push({
                ...port,
                anchor: {
                    ...port.anchor,
                    [axis]: center - toward * missing,
                },
            })

        if (clearance(node, port) >= spacing - EPSILON)
            return choices

        for (const sign of [toward, -toward]) {
            for (
                let coordinate = center + sign * spacing;
                coordinate >= margin
                && coordinate <= size - margin;
                coordinate += sign * spacing
            ) {
                const candidate = {
                    ...port,
                    anchor: {
                        ...port.anchor,
                        [axis]: coordinate,
                    },
                }

                if (clearance(node, candidate) >= spacing - EPSILON) {
                    choices.push(candidate)

                    break
                }
            }
        }

        return choices
    }

    const retainPort = (
        node: EngineNode<NodeData>,
        proposed: CanvasPort,
        edgeId: string,
        end: 'source' | 'target',
    ): string => {
        const extras = added.get(node.nodeId) ?? []
        const ports = [...node.ports, ...extras]
        const existing = ports.find(
            port => port.direction === proposed.direction && port.role === proposed.role && distance(port.anchor, proposed.anchor) <= EPSILON,
        )

        if (existing)
            return existing.id

        const base = `route-${edgeId}-${end}`
        let id = base
        let suffix = 1

        while (ports.some(port => port.id === id))
            id = `${base}-${suffix++}`

        extras.push({
            ...proposed,
            id,
        })
        added.set(node.nodeId, extras)

        return id
    }

    const endpoints = (edge: EngineEdge<EdgeData>) => {
        const source = nodes.get(edge.source.nodeId)
        const target = nodes.get(edge.target.nodeId)
        const sourcePort = source?.ports.find(port => port.id === edge.source.portId)
        const targetPort = target?.ports.find(port => port.id === edge.target.portId)

        return source
            && target
            && sourcePort
            && targetPort
            ? {
                source,
                target,
                sourcePort,
                targetPort,
            }
            : null
    }
    const canPlan = (edge: EngineEdge<EdgeData>): boolean => edge.path === 'orthogonal'
        && !edge.bendPoints?.length
        && edge.source.nodeId !== edge.target.nodeId
        && (!edge.floatingEndpoints || edge.floatingEndpoints === 'off')

    const outgoing = new Map<NodeConfig, NodeConfig[]>()
    const incoming = new Map<NodeConfig, NodeConfig[]>()
    const addNeighbor = (
        groups: Map<NodeConfig, NodeConfig[]>,
        hub: NodeConfig,
        peer: NodeConfig,
    ): void => {
        const neighbors = groups.get(hub) ?? []
        neighbors.push(peer)
        groups.set(hub, neighbors)
    }

    for (const edge of scene.edges) {
        const pair = endpoints(edge)

        if (!pair)
            continue

        if (canPlan(edge)) {
            const source = bounds.get(pair.source.nodeId)!
            const target = bounds.get(pair.target.nodeId)!
            addNeighbor(
                outgoing,
                source,
                target,
            )
            addNeighbor(
                incoming,
                target,
                source,
            )

            continue
        }

        remember(pair.source, pair.sourcePort)
        remember(pair.target, pair.targetPort)

        if (
            edge.path === 'orthogonal'
            && edge.bendPoints?.length
        ) {
            const route = calculateRoute(
                edge,
                pair.source,
                pair.sourcePort,
                pair.target,
                pair.targetPort,
                hasSourceMarker(edge),
            )

            if (route)
                placed.push(...route.segments)
        }
    }

    // Give a straight run first choice of the facing ports. Otherwise a
    // diagonal edge listed first can force two aligned neighbors to detour.
    const canAlign = (edge: EngineEdge<EdgeData>): boolean => {
        const source = bounds.get(edge.source.nodeId)
        const target = bounds.get(edge.target.nodeId)

        if (
            !source
            || !target
        )
            return false

        const {
            x,
            y,
        } = centerOffset(source, target)

        return Math.abs(x) <= EPSILON || Math.abs(y) <= EPSILON
    }
    const planEdge = (edge: EngineEdge<EdgeData>): EngineEdge<EdgeData> => {
        const pair = endpoints(edge)

        if (
            !pair
            || !canPlan(edge)
        )
            return edge

        const {
            source,
            target,
        } = pair
        const sourceBounds = bounds.get(source.nodeId)!
        const targetBounds = bounds.get(target.nodeId)!
        const sourceBranch = mirroredSide(
            sourceBounds,
            targetBounds,
            outgoing.get(sourceBounds)!,
        )
        const targetBranch = mirroredSide(
            targetBounds,
            sourceBounds,
            incoming.get(targetBounds)!,
        )
        const facing = getFacingConnectorSides(sourceBounds, targetBounds)
        const sourceSides = source.ports.filter(port => port.id === port.direction && port.role !== 'input')
        const targetSides = target.ports.filter(port => port.id === port.direction && port.role !== 'output')
        sourceSides.sort((first, second) => Number(second.direction === facing.source) - Number(first.direction === facing.source))
        targetSides.sort((first, second) => Number(second.direction === facing.target) - Number(first.direction === facing.target))
        const sourceHasMarker = hasSourceMarker(edge)
        const sourceOptions = sourceSides.map(
            port => ({
                port,
                offsets: offsets(
                    source,
                    port,
                    targetBounds,
                    style.markerOffset.target + arrow,
                ),
            }),
        )
        const targetOptions = targetSides.map(
            port => ({
                port,
                offsets: offsets(
                    target,
                    port,
                    sourceBounds,
                    style.markerOffset.source + (sourceHasMarker ? arrow : 0),
                ),
            }),
        )
        let best: PortChoice | undefined

        const consider = (
            sourcePort: CanvasPort,
            targetPort: CanvasPort,
            displacement: number,
        ): void => {
            const axis = perpendicularAxis(sourcePort)
            const canBeStraight = axis === perpendicularAxis(targetPort)
                && sourcePort.direction !== targetPort.direction
                && Math.abs(sourceBounds[axis] + sourcePort.anchor[axis] - targetBounds[axis] - targetPort.anchor[axis]) <= EPSILON

            if (
                !canBeStraight
                && best?.route.path.length === 1
                && best.rank.slice(0, 4).every(cost => cost <= EPSILON)
            )
                return

            const route = calculateRoute(
                edge,
                source,
                sourcePort,
                target,
                targetPort,
                sourceHasMarker,
            )

            if (!route)
                return

            const crowding = Math.max(0, spacing - clearance(source, sourcePort)) + Math.max(0, spacing - clearance(target, targetPort))
            const unmatchedSides = Number(sourceBranch !== undefined && sourcePort.direction !== sourceBranch)
                + Number(targetBranch !== undefined && targetPort.direction !== targetBranch)
            const rank = routeRank(
                route,
                placed,
                crowding,
                unmatchedSides,
                displacement,
            )

            if (
                !best
                || beats(rank, best.rank)
            )
                best = {
                    rank,
                    route,
                    sourcePort,
                    targetPort,
                }
        }

        for (const sourceOption of sourceOptions)
            for (const targetOption of targetOptions) {
                const sourceSide = sourceOption.port
                const targetSide = targetOption.port

                for (const sourcePort of sourceOption.offsets)
                    for (const targetPort of targetOption.offsets)
                        consider(
                            sourcePort,
                            targetPort,
                            distance(sourceSide.anchor, sourcePort.anchor) + distance(targetSide.anchor, targetPort.anchor),
                        )

                const axis = perpendicularAxis(sourceSide)

                if (
                    axis !== perpendicularAxis(targetSide)
                    || sourceSide.direction === targetSide.direction
                )
                    continue

                const size = axis === 'x' ? 'width' : 'height'
                const min = Math.max(sourceBounds[axis] + sourceBounds[size] * CORNER_MARGIN, targetBounds[axis] + targetBounds[size] * CORNER_MARGIN)
                const max = Math.min(
                    sourceBounds[axis] + sourceBounds[size] * (1 - CORNER_MARGIN),
                    targetBounds[axis] + targetBounds[size] * (1 - CORNER_MARGIN),
                )

                if (min > max)
                    continue

                const center = within(
                    (sourceBounds[axis] + sourceSide.anchor[axis] + targetBounds[axis] + targetSide.anchor[axis]) / 2,
                    min,
                    max,
                )
                const sourceOffset = center - sourceBounds[axis]
                const targetOffset = center - targetBounds[axis]

                if (
                    sourceSide.anchor[axis] !== sourceOffset
                    || targetSide.anchor[axis] !== targetOffset
                )
                    consider(
                        {
                            ...sourceSide,
                            anchor: {
                                ...sourceSide.anchor,
                                [axis]: sourceOffset,
                            },
                        },
                        {
                            ...targetSide,
                            anchor: {
                                ...targetSide.anchor,
                                [axis]: targetOffset,
                            },
                        },
                        Math.abs(sourceSide.anchor[axis] - sourceOffset) + Math.abs(targetSide.anchor[axis] - targetOffset),
                    )
            }

        if (!best) {
            remember(source, pair.sourcePort)
            remember(target, pair.targetPort)

            return edge
        }

        const {
            sourcePort,
            targetPort,
            route,
        } = best
        remember(source, sourcePort)
        remember(target, targetPort)
        placed.push(...route.segments)

        return {
            ...edge,
            source: {
                ...edge.source,
                portId: retainPort(
                    source,
                    sourcePort,
                    edge.edgeId,
                    'source',
                ),
            },
            target: {
                ...edge.target,
                portId: retainPort(
                    target,
                    targetPort,
                    edge.edgeId,
                    'target',
                ),
            },
        }
    }

    const edges = [...scene.edges]
    const order = scene.edges.map(
        (edge, index) => ({
            index,
            aligned: canAlign(edge),
        }),
    )
    order.sort((a, b) => Number(b.aligned) - Number(a.aligned))

    for (const { index } of order)
        edges[index] = planEdge(scene.edges[index])

    return {
        ...scene,
        nodes: scene.nodes.map(node => {
            const extras = added.get(node.nodeId)

            return extras ? {
                ...node,
                ports: [...node.ports, ...extras],
            } : node
        }),
        edges,
    }
}
