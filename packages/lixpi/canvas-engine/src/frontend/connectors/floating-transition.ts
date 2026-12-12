import {
    type FacingConnectorSide,
    type FloatingConnectorAnchor,
} from '../../shared/index.ts'
import {
    type EdgeAnchor,
    type EdgeConfig,
    type NodeConfig,
} from '../../shared/connectors/path-types.ts'
import {
    computeConnectorAnchorPoint,
    type ConnectorDatumStyle,
} from './connector-datum.ts'
import {
    type FloatingConnectorPlacement,
} from './floating-endpoint-motion.ts'

// Helpers for moving an endpoint between fixed ports and floating sides, and
// for deciding whether a drawn route is still valid for the current geometry.

const isSide = (position: EdgeAnchor['position']): position is FacingConnectorSide => position !== 'center'

const clampUnit = (value: number): number => Math.max(
    0,
    Math.min(1, value),
)

// Where a drawn anchor sits along its side. Port offsets and content anchors
// are resolved to their attachment point first, so an endpoint moving to or
// from a fixed port starts or ends where that port draws.
export const projectEdgeAnchor = (
    anchor: EdgeAnchor,
    node: NodeConfig,
): FloatingConnectorAnchor | null => {
    if (!isSide(anchor.position))
        return null

    const point = computeConnectorAnchorPoint(anchor, node)
    const horizontal = anchor.position === 'top' || anchor.position === 'bottom'
    const length = horizontal ? node.width : node.height
    const along = horizontal ? point.x - node.x : point.y - node.y

    return {
        side: anchor.position,
        t: length > 0 ? clampUnit(along / length) : 0.5,
    }
}

export const projectEdgePlacement = (
    edgeConfig: EdgeConfig,
    worldNodeMap: ReadonlyMap<string, NodeConfig>,
): FloatingConnectorPlacement | null => {
    const sourceNode = worldNodeMap.get(edgeConfig.source.nodeId)
    const targetNode = worldNodeMap.get(edgeConfig.target.nodeId)

    if (
        !sourceNode
        || !targetNode
    )
        return null

    const source = projectEdgeAnchor(edgeConfig.source, sourceNode)
    const target = projectEdgeAnchor(edgeConfig.target, targetNode)

    return source
        && target
        ? {
            source,
            target,
        }
        : null
}

const sameOverrides = (
    a: NodeConfig['anchorOverrides'],
    b: NodeConfig['anchorOverrides'],
): boolean => {
    if (a === b)
        return true

    if (
        !a
        || !b
    )
        return false

    const keys = Object.keys(a) as Array<keyof typeof a>

    return keys.length === Object.keys(b).length
        && keys.every(key => a[key]?.x === b[key]?.x && a[key]?.y === b[key]?.y)
}

// True when every node, obstacle and anchor override is where it was. A
// route validated against one of these maps is valid against the other.
export const isSameRoutingGeometry = (
    a: ReadonlyMap<string, NodeConfig>,
    b: ReadonlyMap<string, NodeConfig>,
): boolean => {
    if (a === b)
        return true

    if (a.size !== b.size)
        return false

    for (const [id, node] of a) {
        const other = b.get(id)

        if (
            !other
            || other.x !== node.x
            || other.y !== node.y
            || other.width !== node.width
            || other.height !== node.height
            || !sameOverrides(node.anchorOverrides, other.anchorOverrides)
        )
            return false
    }

    return true
}

export const isSameEdgeScale = (
    a: Pick<ConnectorDatumStyle, 'markerOffset' | 'worldMarkerSize'>,
    b: Pick<ConnectorDatumStyle, 'markerOffset' | 'worldMarkerSize'>,
): boolean => a.worldMarkerSize === b.worldMarkerSize
    && a.markerOffset.source === b.markerOffset.source
    && a.markerOffset.target === b.markerOffset.target
