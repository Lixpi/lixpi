import {
    computeObstructedOrthogonalPath,
    computePath,
    applyOffset,
    getOrthogonalRoutePoints,
} from '../../shared/connectors/paths/index.ts'
import {
    nearestNodeAhead,
    type OrthogonalPoint,
} from '../../shared/connectors/paths/route-clearance.ts'
import {
    type EdgeAnchor,
    type EdgeConfig,
    type NodeConfig,
    type AnchorPosition,
    type PathType,
} from '../../shared/connectors/path-types.ts'
import {
    type ConnectorRenderDatum,
    type ConnectorArrow,
} from './connector-renderer.ts'
import {
    type CanvasPort,
    type EngineNode,
} from '../../shared/scene/types.ts'
import {
    getAdaptiveBoundedZoomScalingOptions,
    getEdgeScaledSizes,
} from '../../shared/zoom-scaling/index.ts'
import {
    type ConnectionSettings,
} from './connection-types.ts'

// Layout, hit testing and label clearance use world units. The drawing
// backend still takes the unscaled stroke and marker sizes in screen pixels.
export const getConnectorWorldSizes = (
    settings: Pick<ConnectionSettings, 'scaling' | 'useZoomCompensatedScaling'>,
    zoom: number,
) => {
    const { scaling } = settings

    return settings.useZoomCompensatedScaling
        ? getEdgeScaledSizes(
            zoom,
            {
                baseStrokeWidth: scaling.strokeWidth,
                baseMarkerSize: scaling.markerSize,
                baseMarkerOffset: scaling.markerOffset,
                baseClickAreaWidth: scaling.clickAreaWidth,
                zoomScaling: getAdaptiveBoundedZoomScalingOptions(scaling.zoomScaling),
            },
        )
        : scaling
}

export const registeredConnectorAnchor = (
    node: Pick<EngineNode, 'nodeId' | 'dimensions'>,
    port: CanvasPort,
    y = port.anchor.y,
): EdgeAnchor => ({
    nodeId: node.nodeId,
    position: port.direction,
    t: 0,
    offset: {
        x: port.anchor.x - (port.direction === 'right' ? node.dimensions.width : 0),
        y: y - (port.direction === 'bottom' ? node.dimensions.height : 0),
    },
})

const computeWorldAnchorPoint = (
    position: AnchorPosition,
    t: number,
    node: NodeConfig,
): {
    x: number
    y: number
} => {
    const override = node.anchorOverrides?.[position]

    if (override)
        return override

    const {
        x,
        y,
        width,
        height,
    } = node

    switch (position) {
        case 'left':
            return {
                x,
                y: y + height * t,
            }
        case 'right':
            return {
                x: x + width,
                y: y + height * t,
            }
        case 'top':
            return {
                x: x + width * t,
                y,
            }
        case 'bottom':
            return {
                x: x + width * t,
                y: y + height,
            }
        default:
            return {
                x: x + width / 2,
                y: y + height / 2,
            }
    }
}

// The point on a node where an anchor attaches, before any marker gap.
export const computeConnectorAnchorPoint = (
    anchor: EdgeAnchor,
    node: NodeConfig,
): {
    x: number
    y: number
} => {
    const point = computeWorldAnchorPoint(
        anchor.position,
        anchor.t ?? 0.5,
        node,
    )

    return applyOffset(
        point.x,
        point.y,
        anchor.offset,
    )
}

const anchorArrowAngle = (position: AnchorPosition): number => {
    // Angle = direction the arrowhead tip points (into the node).
    // left anchor  → edge arrives from the left going rightward  → tip points RIGHT (0)
    // right anchor → edge arrives from the right going leftward  → tip points LEFT  (π)
    // top anchor   → edge arrives from above going downward      → tip points DOWN  (π/2)
    // bottom anchor→ edge arrives from below going upward        → tip points UP    (-π/2)
    switch (position) {
        case 'left':
            return 0
        case 'right':
            return Math.PI
        case 'top':
            return Math.PI / 2
        case 'bottom':
            return -Math.PI / 2
        default:
            return 0
    }
}

const SIDE_NORMALS: Partial<Record<AnchorPosition, {
    x: number
    y: number
}>> = {
    left: {
        x: -1,
        y: 0,
    },
    right: {
        x: 1,
        y: 0,
    },
    top: {
        x: 0,
        y: -1,
    },
    bottom: {
        x: 0,
        y: 1,
    },
}

// Moves an anchor point out of its node by `distance`, along the anchor's
// own normal when it has one and along its side's normal otherwise.
const offsetAlong = (
    anchor: EdgeAnchor,
    point: {
        x: number
        y: number
    },
    distance: number,
): {
    x: number
    y: number
} => {
    const normal = anchor.normal ?? SIDE_NORMALS[anchor.position]

    return normal
        ? {
            x: point.x + normal.x * distance,
            y: point.y + normal.y * distance,
        }
        : point
}

// Arrowheads follow the path's final tangent. Bezier, smoothstep and
// orthogonal paths arrive perpendicular to their anchor side, so the side
// angle is exact for them. A bezier end turning around a corner arrives
// along its anchor normal instead. A straight line arrives along its own
// direction. A horizontal Bezier arrives horizontally from the other
// endpoint's side, or vertically when both endpoints share an X coordinate.
const arrowAngle = (
    pathType: PathType,
    anchor: EdgeAnchor,
    from: {
        x: number
        y: number
    },
    to: {
        x: number
        y: number
    },
): number => {
    const dx = to.x - from.x
    const dy = to.y - from.y

    if (
        pathType === 'straight'
        && (dx !== 0 || dy !== 0)
    )
        return Math.atan2(dy, dx)

    if (pathType === 'horizontal-bezier') {
        if (dx !== 0)
            return dx > 0 ? 0 : Math.PI

        if (dy !== 0)
            return Math.atan2(dy, dx)
    }

    if (
        pathType === 'bezier'
        && anchor.normal
    )
        return Math.atan2(-anchor.normal.y, -anchor.normal.x)

    return anchorArrowAngle(anchor.position)
}

export type ConnectorDatumStyle = {
    selected: boolean
    color: string
    selectedColor: string
    strokeWidth: number
    markerSize: number
    markerOffset: {
        source: number
        target: number
    }
    worldMarkerSize: number
    markerBodyLengthFraction: number
}

type WorldPoint = {
    x: number
    y: number
}

// Room an obstacle-avoiding route needs between an intermediate node and a
// line end: the router's clearance plus a short straight run into the marker.
const OBSTACLE_LANE = 22
// Largest share of a corridor one line end may take when even the arrowhead
// does not fit beside a lane.
const NARROW_CORRIDOR_SHARE = 0.45
// Straight run a line keeps between a single corner and the marker after it.
const CORNER_RUN = 8
const DEFAULT_BORDER_RADIUS = 24

type ConnectorEnd = {
    port: EdgeAnchor
    anchor: WorldPoint
    gap: number
    // World length of the arrowhead, or zero for a plain end.
    arrow: number
}

// Distances from a node to the arrowhead's tail and to the line's end. They
// differ only where the arrowhead is longer than the space the line may use,
// and the arrowhead then covers the rest of the line.
type ConnectorEndExtent = {
    arrow: number
    line: number
}

// Ends on perpendicular sides meet at one corner when each side looks toward
// the other anchor. The returned distances run from each anchor to that corner.
const cornerDistances = (
    source: ConnectorEnd,
    target: ConnectorEnd,
): {
    source: number
    target: number
} | null => {
    const sourceNormal = SIDE_NORMALS[source.port.position]
    const targetNormal = SIDE_NORMALS[target.port.position]

    if (
        !sourceNormal
        || !targetNormal
        || sourceNormal.x * targetNormal.x + sourceNormal.y * targetNormal.y !== 0
    )
        return null

    const dx = target.anchor.x - source.anchor.x
    const dy = target.anchor.y - source.anchor.y
    const distances = {
        source: dx * sourceNormal.x + dy * sourceNormal.y,
        target: -dx * targetNormal.x - dy * targetNormal.y,
    }

    return distances.source > CORNER_RUN
        && distances.target > CORNER_RUN
        ? distances
        : null
}

// Every arrowhead on a canvas has the same size, so a narrow corridor takes
// space from the gap between the node and the marker and never from the marker.
const fitOrthogonalEnds = (
    source: ConnectorEnd,
    target: ConnectorEnd,
    worldNodeMap: ReadonlyMap<string, NodeConfig>,
): {
    source: ConnectorEndExtent
    target: ConnectorEndExtent
} => {
    const corridor = (end: ConnectorEnd) =>
        nearestNodeAhead(
            end.anchor,
            end.port.position,
            [...worldNodeMap.values()].filter(node => node.id !== end.port.nodeId),
        )
    const sourceCorridor = corridor(source)
    const targetCorridor = corridor(target)
    // Facing ends share one corridor. The markers come first, and the line
    // keeps at least half of what they leave.
    const shared = Math.min(
        sourceCorridor?.nodeId === target.port.nodeId ? sourceCorridor.distance : Infinity,
        targetCorridor?.nodeId === source.port.nodeId ? targetCorridor.distance : Infinity,
    )
    const gaps = source.gap + target.gap
    const sharedGapScale = gaps > 0
        ? Math.max(
            0,
            Math.min(1, (shared - source.arrow - target.arrow) / 2 / gaps),
        )
        : 1
    const corner = cornerDistances(source, target)

    const fit = (
        end: ConnectorEnd,
        ahead: ReturnType<typeof nearestNodeAhead>,
        otherNodeId: string,
        cornerDistance: number,
    ): ConnectorEndExtent => {
        const room = Math.min(
            cornerDistance - CORNER_RUN,
            ahead
                && ahead.nodeId !== otherNodeId
                ? Math.max(ahead.distance - OBSTACLE_LANE, ahead.distance * NARROW_CORRIDOR_SHARE)
                : Infinity,
        )
        const arrow = end.arrow + Math.min(
            end.gap * sharedGapScale,
            Math.max(0, room - end.arrow),
        )

        return {
            arrow,
            line: Math.min(arrow, room),
        }
    }
    const sourceExtent = fit(
        source,
        sourceCorridor,
        target.port.nodeId,
        corner?.source ?? Infinity,
    )
    const targetExtent = fit(
        target,
        targetCorridor,
        source.port.nodeId,
        corner?.target ?? Infinity,
    )
    // Line ends must not pass each other, even where the arrowheads overlap.
    const lineLength = sourceExtent.line + targetExtent.line
    const lineScale = lineLength < shared ? 1 : (shared * NARROW_CORRIDOR_SHARE * 2) / lineLength

    return {
        source: {
            ...sourceExtent,
            line: sourceExtent.line * lineScale,
        },
        target: {
            ...targetExtent,
            line: targetExtent.line * lineScale,
        },
    }
}

const computeConnectorGeometry = (
    edgeConfig: EdgeConfig,
    worldNodeMap: ReadonlyMap<string, NodeConfig>,
    style: Pick<ConnectorDatumStyle, 'markerOffset' | 'worldMarkerSize' | 'markerBodyLengthFraction'>,
): {
    source: WorldPoint
    target: WorldPoint
    sourceArrow: WorldPoint
    targetArrow: WorldPoint
} | null => {
    const {
        markerOffset,
        worldMarkerSize,
        markerBodyLengthFraction,
    } = style
    const {
        source,
        target,
        marker = 'none',
        markerStart = 'none',
    } = edgeConfig
    const sourceNode = worldNodeMap.get(source.nodeId)
    const targetNode = worldNodeMap.get(target.nodeId)

    if (
        !sourceNode
        || !targetNode
    )
        return null

    // markerOffset is the pure node-to-connector gap and knows nothing about
    // the arrowhead. The arrowhead occupies real length along the line, so an
    // end that draws one adds that length. The line then ends at the arrow's
    // tail and the tip lands at the same gap as a plain end.
    const arrowLength = worldMarkerSize * markerBodyLengthFraction
    const sourceEnd: ConnectorEnd = {
        port: source,
        anchor: computeConnectorAnchorPoint(source, sourceNode),
        gap: markerOffset.source,
        arrow: markerStart === 'none' ? 0 : arrowLength,
    }
    const targetEnd: ConnectorEnd = {
        port: target,
        anchor: computeConnectorAnchorPoint(target, targetNode),
        gap: markerOffset.target,
        arrow: marker === 'none' ? 0 : arrowLength,
    }
    const unconstrained = (end: ConnectorEnd): ConnectorEndExtent => ({
        arrow: end.gap + end.arrow,
        line: end.gap + end.arrow,
    })
    const extents = edgeConfig.pathType === 'orthogonal'
        ? fitOrthogonalEnds(
            sourceEnd,
            targetEnd,
            worldNodeMap,
        )
        : {
            source: unconstrained(sourceEnd),
            target: unconstrained(targetEnd),
        }

    return {
        source: offsetAlong(
            source,
            sourceEnd.anchor,
            extents.source.line,
        ),
        target: offsetAlong(
            target,
            targetEnd.anchor,
            extents.target.line,
        ),
        sourceArrow: offsetAlong(
            source,
            sourceEnd.anchor,
            extents.source.arrow,
        ),
        targetArrow: offsetAlong(
            target,
            targetEnd.anchor,
            extents.target.arrow,
        ),
    }
}

export const computeConnectorEndpoints = (
    edgeConfig: EdgeConfig,
    worldNodeMap: ReadonlyMap<string, NodeConfig>,
    style: Pick<ConnectorDatumStyle, 'markerOffset' | 'worldMarkerSize' | 'markerBodyLengthFraction'>,
) => {
    const geometry = computeConnectorGeometry(
        edgeConfig,
        worldNodeMap,
        style,
    )

    return geometry ? {
        source: geometry.source,
        target: geometry.target,
    } : null
}

// The clear orthogonal route an edge would draw, before corner rounding. Throws
// the routing error of an edge that has none.
export const computeConnectorRoutePoints = (
    edgeConfig: EdgeConfig,
    worldNodeMap: ReadonlyMap<string, NodeConfig>,
    style: Pick<ConnectorDatumStyle, 'markerOffset' | 'worldMarkerSize' | 'markerBodyLengthFraction'>,
): OrthogonalPoint[] | null => {
    const endpoints = computeConnectorEndpoints(
        edgeConfig,
        worldNodeMap,
        style,
    )

    return (
        endpoints && getOrthogonalRoutePoints(
            endpoints.source.x,
            endpoints.source.y,
            endpoints.target.x,
            endpoints.target.y,
            edgeConfig.source.position,
            edgeConfig.target.position,
            edgeConfig.borderRadius ?? DEFAULT_BORDER_RADIUS,
            edgeConfig.bendPoints,
            [...worldNodeMap.values()],
            edgeConfig.source.nodeId,
            edgeConfig.target.nodeId,
            edgeConfig.laneIndex ?? 0,
            edgeConfig.laneCount ?? 1,
        )
    )
}

// Draws an edge along its route. `obstructed` draws an orthogonal edge that has
// no clear route, so it may pass behind nodes.
const createDatum = (
    edgeConfig: EdgeConfig,
    worldNodeMap: Map<string, NodeConfig>,
    style: ConnectorDatumStyle,
    obstructed: boolean,
): ConnectorRenderDatum | null => {
    const {
        selected: isSelected,
        color: defaultColor,
        selectedColor: focusColor,
        strokeWidth: baseScreenStrokeWidth,
        markerSize: baseScreenMarkerSize,
    } = style
    const {
        id,
        source,
        target,
        pathType = 'bezier',
        marker = 'none',
        markerStart,
        curvature = 0.25,
        borderRadius = DEFAULT_BORDER_RADIUS,
        laneIndex = 0,
        laneCount = 1,
        bendPoints,
    } = edgeConfig

    const endpoints = computeConnectorGeometry(
        edgeConfig,
        worldNodeMap,
        style,
    )

    if (!endpoints)
        return null

    const {
        source: srcCoords,
        target: tgtCoords,
    } = endpoints

    const svgPath = obstructed
        ? computeObstructedOrthogonalPath(
            srcCoords,
            tgtCoords,
            source.position,
            target.position,
            borderRadius,
            [...worldNodeMap.values()],
            source.nodeId,
            target.nodeId,
            laneIndex,
            laneCount,
        )
        : computePath(
            pathType,
            srcCoords.x,
            srcCoords.y,
            tgtCoords.x,
            tgtCoords.y,
            source.position,
            target.position,
            curvature,
            borderRadius,
            bendPoints,
            worldNodeMap,
            source.nodeId,
            target.nodeId,
            laneIndex,
            laneCount,
            {
                source: source.normal,
                target: target.normal,
            },
        ).path

    const strokeColor = isSelected ? focusColor : defaultColor
    // Connector data deliberately carries stroke and arrow sizes as base screen
    // pixels, not pre-scaled world widths. The renderer is a screen-space drawing
    // layer, so it applies the bounded screen-size curve exactly once while
    // projecting path points from world to screen coordinates. Every arrowhead
    // uses the configured size, whatever space its connector has.
    //
    // Arrows sit at the path endpoints, not at the raw node-edge anchors. The
    // marker-offset gap is already built into those coordinates, matching the
    // SVG marker's refX/refY positioning.
    const arrowEnd: ConnectorArrow | null = marker !== 'none'
        ? {
            ...endpoints.targetArrow,
            angle: arrowAngle(
                pathType,
                target,
                srcCoords,
                tgtCoords,
            ),
            baseScreenSize: baseScreenMarkerSize,
        }
        : null

    const arrowStart: ConnectorArrow | null = markerStart
        && markerStart !== 'none'
        ? {
            ...endpoints.sourceArrow,
            angle: arrowAngle(
                pathType,
                source,
                tgtCoords,
                srcCoords,
            ),
            baseScreenSize: baseScreenMarkerSize,
        }
        : null

    return {
        id,
        svgPath,
        strokeColor,
        baseScreenStrokeWidth,
        isDashed: edgeConfig.lineStyle === 'dashed',
        arrowEnd,
        arrowStart,
    }
}

export const computeConnectorDatum = (
    edgeConfig: EdgeConfig,
    worldNodeMap: Map<string, NodeConfig>,
    style: ConnectorDatumStyle,
): ConnectorRenderDatum | null => createDatum(
    edgeConfig,
    worldNodeMap,
    style,
    false,
)

// The drawing of an orthogonal edge whose route `computeConnectorDatum` could
// not clear. It never fails on obstacles, so a saved edge is always drawn.
export const computeObstructedConnectorDatum = (
    edgeConfig: EdgeConfig,
    worldNodeMap: Map<string, NodeConfig>,
    style: ConnectorDatumStyle,
): ConnectorRenderDatum | null => createDatum(
    edgeConfig,
    worldNodeMap,
    style,
    true,
)
