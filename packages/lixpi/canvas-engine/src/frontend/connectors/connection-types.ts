import {
    type CanvasEnginePoint,
    type ConnectionGeometryNode,
    type BoundedZoomScalingOptions,
    type ConnectorFloatingEndpointMode,
} from '../../shared/index.ts'
import {
    type ConnectorRenderDatum,
} from './connector-renderer.ts'
import {
    type NodeConfig,
    type PathType,
    type MarkerType,
} from '../../shared/connectors/path-types.ts'
import {
    type SpreadEdge,
} from './connector-spread.ts'

export type ConnectionNode = ConnectionGeometryNode

export type ConnectionEdge<Data = unknown> = SpreadEdge & {
    pathType?: PathType
    label?: string
    bendPoints?: CanvasEnginePoint[]
    // Overrides ConnectionSettings.floatingEndpoints.mode for this edge.
    // 'off' keeps the stored ports even when the canvas default floats.
    floatingEndpoints?: ConnectorFloatingEndpointMode
    data?: Data
}

// Floating endpoints move to the node sides that face each other instead of
// the stored ports. The stored ports remain the edge's identity, and stored
// bend points, port anchors and content anchors do not apply while floating.
export type ConnectorFloatingEndpointSettings = {
    // Canvas-wide default. An edge's own floatingEndpoints value overrides it.
    mode: ConnectorFloatingEndpointMode
    // World units the other axis must win by before a floating endpoint
    // changes sides, so nodes near a diagonal do not flip back and forth.
    sideHysteresis?: number
    // Milliseconds an endpoint takes to travel to a new position. Zero, or a
    // reduced-motion preference, moves it immediately.
    transitionDuration?: number
}
export type ProximityCandidate = {
    sourceNodeId: string
    sourceHandle: 'left' | 'right'
    targetNodeId: string
    targetHandle: 'left' | 'right'
    sourceT?: number
    targetT?: number
}

export type ConnectionDraft = {
    source: CanvasEnginePoint
    target: CanvasEnginePoint
    pathType: PathType
    lineStyle: 'solid' | 'dashed'
}

export type ConnectionSettings = {
    lineCurve: PathType
    useZoomCompensatedScaling: boolean
    scaling: {
        strokeWidth: number
        markerSize: number
        markerOffset: {
            source: number
            target: number
        }
        clickAreaWidth: number
        zoomScaling: BoundedZoomScalingOptions
    }
    proximityConnectThreshold: number
    menuConnectionSnapRadius: number
    autoAlign: {
        minSlideHeight: number
        edgeMargin: number
    }
    // Omit it, or use mode 'off', to keep every connector on its stored ports.
    floatingEndpoints?: ConnectorFloatingEndpointSettings
    styles: {
        lineDefaultColor: string
        lineFocusColor: string
    }
}

export type ConnectionManagerConfig<Node extends ConnectionNode> = {
    paneEl: HTMLDivElement
    viewportEl: HTMLDivElement
    flowId?: string
    getTransform: () => [number, number, number]
    panBy: (delta: {
        x: number
        y: number
    }) => Promise<boolean>
    onEdgesChange: (edges: ConnectionEdge[]) => void
    onError: (error: unknown) => void
    onSelectedEdgeChange?: (edgeId: string | null) => void
    onConnectorGeometry?: (edges: ConnectorRenderDatum[]) => void
    onDraftChange?: (draft: ConnectionDraft | null) => void
    onSettingsChange?: (settings: ConnectionSettings) => void
    // A false result rejects new, changed, selected and deleted connections
    // while existing connectors keep rendering.
    isEditable?: () => boolean
    settings: ConnectionSettings
    markerBodyLengthFraction: number
} & ConnectionPolicy<Node>

export type ConnectionPolicy<Node extends ConnectionNode> = {
    isCentered: (node: Node | undefined) => boolean
    isReconnectionCentered?: (node: Node | undefined) => boolean
    defaultTargetHandle?: (node: Node | undefined) => 'left' | 'right'
    targetMarker?: (
        node: Node | undefined,
        selected: boolean,
        edge: ConnectionEdge,
    ) => MarkerType
    sourceMarker?: (
        node: Node | undefined,
        selected: boolean,
        edge: ConnectionEdge,
    ) => MarkerType
    additionalGeometry?: (
        node: Node,
        nodes: readonly Node[],
    ) => readonly NodeConfig[]
    renderedSourceNodeId?: (
        edge: ConnectionEdge,
        nodes: readonly Node[],
    ) => string
    // A content-relative vertical anchor overrides left/right named-port height.
    // Null or a nonfinite value keeps the port's configured anchor.
    sourceAnchorT?: (
        edge: ConnectionEdge,
        element: HTMLElement | undefined,
    ) => number | null
    isNodeTarget?: (target: Element) => boolean
    canConnectProximity?: (
        source: Node,
        target: Node,
    ) => boolean
}
