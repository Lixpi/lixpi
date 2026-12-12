import {
    getFloatingConnectorSides,
    isConnectorFloatingEndpointMode,
    type CanvasEngineRect,
    type FacingConnectorSides,
} from '../../shared/index.ts'
import {
    type FloatingSpreadMode,
} from './connector-spread.ts'
import {
    type ConnectionEdge,
    type ConnectorFloatingEndpointSettings,
} from './connection-types.ts'

export type ResolvedConnectorFloatingEndpointSettings = Required<ConnectorFloatingEndpointSettings>

// Floating stays off unless a canvas or an edge asks for it.
export const DEFAULT_CONNECTOR_FLOATING_ENDPOINT_SETTINGS: Readonly<ResolvedConnectorFloatingEndpointSettings> = Object.freeze({
    mode: 'off',
    sideHysteresis: 24,
    transitionDuration: 240,
})

const nonNegative = (
    value: number | undefined,
    fallback: number,
): number => value !== undefined
    && Number.isFinite(value)
    ? Math.max(0, value)
    : fallback

// Unknown modes and invalid numbers fall back to the defaults, so a malformed
// setting keeps connectors on their stored ports.
export const resolveConnectorFloatingEndpointSettings = (settings: ConnectorFloatingEndpointSettings | undefined): ResolvedConnectorFloatingEndpointSettings => {
    const mode = settings?.mode

    return {
        mode: isConnectorFloatingEndpointMode(mode) ? mode : DEFAULT_CONNECTOR_FLOATING_ENDPOINT_SETTINGS.mode,
        sideHysteresis: nonNegative(settings?.sideHysteresis, DEFAULT_CONNECTOR_FLOATING_ENDPOINT_SETTINGS.sideHysteresis),
        transitionDuration: nonNegative(settings?.transitionDuration, DEFAULT_CONNECTOR_FLOATING_ENDPOINT_SETTINGS.transitionDuration),
    }
}

export type FloatingConnectorEdgePlan = {
    mode: FloatingSpreadMode
    // The node the connector is drawn from, which a policy may place on an
    // additional surface. The edge's logical source stays unchanged.
    sourceNodeId: string
    sides: FacingConnectorSides
    bounds: {
        source: CanvasEngineRect
        target: CanvasEngineRect
    }
}
export type FloatingConnectorPlanOptions = {
    settings: ResolvedConnectorFloatingEndpointSettings
    renderedSourceNodeId: (edge: ConnectionEdge) => string
    bounds: (nodeId: string) => CanvasEngineRect | undefined
    previousSides: (edgeId: string) => FacingConnectorSides | null
}

// Decides which edges float and which sides they attach to. An edge's own
// mode wins over the canvas mode; an unknown edge mode inherits the canvas
// mode. An edge without bounds for both ends keeps its stored ports, like any
// unresolved edge.
export const planFloatingConnectorEdges = (
    edges: readonly ConnectionEdge[],
    options: FloatingConnectorPlanOptions,
): Map<string, FloatingConnectorEdgePlan> => {
    const plans = new Map<string, FloatingConnectorEdgePlan>()

    for (const edge of edges) {
        const mode = isConnectorFloatingEndpointMode(edge.floatingEndpoints)
            ? edge.floatingEndpoints
            : options.settings.mode

        if (mode === 'off')
            continue

        const sourceNodeId = options.renderedSourceNodeId(edge)
        const source = options.bounds(sourceNodeId)
        const target = options.bounds(edge.targetNodeId)

        if (
            !source
            || !target
        )
            continue

        plans.set(
            edge.edgeId,
            {
                mode,
                sourceNodeId,
                sides: getFloatingConnectorSides(
                    source,
                    target,
                    {
                        previous: options.previousSides(edge.edgeId),
                        hysteresis: options.settings.sideHysteresis,
                    },
                ),
                bounds: {
                    source,
                    target,
                },
            },
        )
    }

    return plans
}
