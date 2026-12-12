import {
    type WorkspaceEdge,
} from '@lixpi/constants'
import {
    getFacingConnectorSides,
    type CanvasEngineRect,
    type CanvasPort,
    type ConnectorPathType,
    type EdgeEndpoint,
    type EngineEdge,
    type EngineNode,
    type FacingConnectorSides,
} from '@lixpi/canvas-engine/shared'
import {
    ConnectorSideChooser,
    type ConnectorSideOptions,
} from '@lixpi/canvas-engine/frontend/connectors'
import {
    createWorkspaceConnectionPolicy,
    type WorkspaceConnectionNodeData,
} from './workspace-connection-manager.ts'

export type WorkspaceEdgeSide = CanvasPort['direction']
export type WorkspaceWireAttachment = {
    nodeId: string
    handle: WorkspaceEdgeSide
    t: number
}
export type WorkspaceEdgeAnchorPositions = {
    sourceT?: number
    targetT?: number
}
export type WorkspaceEdgeRoute = {
    source: WorkspaceEdgeSide
    target: WorkspaceEdgeSide
    path: ConnectorPathType
}
// Read on every projection, so a changed setting reaches edges that store no path.
export type WorkspaceEdgePortSettings = { lineCurve: ConnectorPathType }

const SIDES: readonly WorkspaceEdgeSide[] = ['left', 'right', 'top', 'bottom']

const fraction = (value: number | undefined): number => {
    return value !== undefined
        && Number.isFinite(value)
        ? Math.max(
            0,
            Math.min(1, value),
        )
        : 0.5
}

const storedSide = (handle: string | undefined): WorkspaceEdgeSide | undefined => SIDES.find(side => side === handle)

const rect = (node: EngineNode): CanvasEngineRect => ({
    x: node.position.x,
    y: node.position.y,
    width: node.dimensions.width,
    height: node.dimensions.height,
})

const sideAnchor = (
    node: EngineNode,
    side: WorkspaceEdgeSide,
    t: number,
): CanvasPort['anchor'] => {
    const {
        width,
        height,
    } = node.dimensions

    switch (side) {
        case 'left':
            return {
                x: 0,
                y: height * t,
            }
        case 'right':
            return {
                x: width,
                y: height * t,
            }
        case 'top':
            return {
                x: width * t,
                y: 0,
            }
        case 'bottom':
            return {
                x: width * t,
                y: height,
            }
    }
}

// Each committed endpoint has its own stable port. The original wire fields
// remain opaque edge data; temporary layout anchors need not rewrite them.
// A stored side handle keeps its side. A missing handle takes its chosen side,
// or the side facing the other node when none was chosen, except where the
// workspace policy names a left target side.
export class WorkspaceEdgePorts {
    private attachments = new Map<string, Map<string, WorkspaceWireAttachment>>()
    private readonly policy = createWorkspaceConnectionPolicy()

    constructor(private readonly settings: Readonly<WorkspaceEdgePortSettings>) {}

    private fixedSides(
        edge: WorkspaceEdge,
        target: EngineNode | undefined,
    ): Partial<FacingConnectorSides> {
        return {
            source: storedSide(edge.sourceHandle),
            target: storedSide(edge.targetHandle)
                ?? (target
                    && this.policy.defaultTargetHandle!(target) === 'left'
                    ? 'left'
                    : undefined),
        }
    }

    private route(
        edge: WorkspaceEdge,
        source: EngineNode,
        target: EngineNode,
        chosen: FacingConnectorSides | undefined,
    ): WorkspaceEdgeRoute {
        const fixed = this.fixedSides(edge, target)
        const sides = chosen ?? getFacingConnectorSides(
            rect(source),
            rect(target),
        )

        return {
            source: fixed.source ?? sides.source,
            target: fixed.target ?? sides.target,
            path: edge.pathType ?? this.settings.lineCurve,
        }
    }

    // The side every edge is drawn on, taking the other nodes into account.
    chooseSides<Data extends WorkspaceConnectionNodeData>(
        nodes: readonly EngineNode<Data>[],
        edges: readonly WorkspaceEdge[],
        options: ConnectorSideOptions,
    ): ReadonlyMap<string, FacingConnectorSides> {
        const byId = new Map(
            nodes.map(node => [node.nodeId, node]),
        )

        return new ConnectorSideChooser(
            edges.map(edge => {
                const fixed = this.fixedSides(
                    edge,
                    byId.get(edge.targetNodeId),
                )

                return {
                    edgeId: edge.edgeId,
                    sourceNodeId: edge.sourceNodeId,
                    targetNodeId: edge.targetNodeId,
                    pathType: edge.pathType ?? this.settings.lineCurve,
                    sourceSide: fixed.source,
                    targetSide: fixed.target,
                }
            }),
            new Map(
                nodes.map(
                    node => [node.nodeId, {
                        id: node.nodeId,
                        shape: 'rect',
                        ...rect(node),
                    }],
                ),
            ),
            options,
        ).choose()
    }

    project<Data extends WorkspaceConnectionNodeData>(
        nodes: readonly EngineNode<Data>[],
        edges: readonly WorkspaceEdge[],
        anchors: ReadonlyMap<string, WorkspaceEdgeAnchorPositions> = new Map(),
        sides: ReadonlyMap<string, FacingConnectorSides> = new Map(),
    ): {
        nodes: EngineNode<Data>[]
        edges: EngineEdge<WorkspaceEdge>[]
    } {
        const byId = new Map(
            nodes.map(node => [node.nodeId, node]),
        )
        const ports = new Map<string, CanvasPort[]>()
        const attachments = new Map<string, Map<string, WorkspaceWireAttachment>>()
        const add = (
            node: EngineNode<Data>,
            portId: string,
            handle: WorkspaceEdgeSide,
            t: number,
            role: CanvasPort['role'],
        ) => {
            const sideT = fraction(t)
            ports.get(node.nodeId)!.push({
                id: portId,
                role,
                direction: handle,
                anchor: sideAnchor(
                    node,
                    handle,
                    sideT,
                ),
            })
            attachments.get(node.nodeId)!.set(
                portId,
                {
                    nodeId: node.nodeId,
                    handle,
                    t: sideT,
                },
            )
        }

        for (const node of nodes) {
            ports.set(node.nodeId, [])
            attachments.set(
                node.nodeId,
                new Map(),
            )
            add(
                node,
                'left',
                'left',
                0.5,
                'input',
            )
            add(
                node,
                'right',
                'right',
                0.5,
                'both',
            )
        }

        const projected: EngineEdge<WorkspaceEdge>[] = []

        for (const edge of edges) {
            const source = byId.get(edge.sourceNodeId)
            const target = byId.get(edge.targetNodeId)

            if (
                !source
                || !target
            )
                throw new Error(`Cannot project edge ${edge.edgeId}: an endpoint is missing`)

            const sourcePort = `edge:${encodeURIComponent(edge.edgeId)}:source`
            const targetPort = `edge:${encodeURIComponent(edge.edgeId)}:target`
            const override = anchors.get(edge.edgeId)
            const route = this.route(
                edge,
                source,
                target,
                sides.get(edge.edgeId),
            )
            add(
                source,
                sourcePort,
                route.source,
                fraction(override?.sourceT ?? edge.sourceT),
                'output',
            )
            add(
                target,
                targetPort,
                route.target,
                fraction(override?.targetT ?? edge.targetT),
                'input',
            )
            projected.push({
                edgeId: edge.edgeId,
                source: {
                    nodeId: source.nodeId,
                    portId: sourcePort,
                },
                target: {
                    nodeId: target.nodeId,
                    portId: targetPort,
                },
                path: route.path,
                data: edge,
            })
        }

        this.attachments = attachments

        return {
            nodes: nodes.map(
                node => ({
                    ...node,
                    ports: ports.get(node.nodeId)!,
                }),
            ),
            edges: projected,
        }
    }

    resolve(endpoint: EdgeEndpoint): WorkspaceWireAttachment | undefined {
        const attachment = this.attachments.get(endpoint.nodeId)?.get(endpoint.portId)

        return attachment ? { ...attachment } : undefined
    }

    reconnect(
        edge: WorkspaceEdge,
        source: EdgeEndpoint,
        target: EdgeEndpoint,
    ): WorkspaceEdge | undefined {
        const sourceAttachment = this.resolve(source)
        const targetAttachment = this.resolve(target)

        if (
            !sourceAttachment
            || !targetAttachment
        )
            return undefined

        const unchangedSource = source.nodeId === edge.sourceNodeId && source.portId === `edge:${encodeURIComponent(edge.edgeId)}:source`
        const unchangedTarget = target.nodeId === edge.targetNodeId && target.portId === `edge:${encodeURIComponent(edge.edgeId)}:target`

        return {
            ...edge,
            ...(!unchangedSource ? {
                sourceNodeId: sourceAttachment.nodeId,
                sourceHandle: sourceAttachment.handle,
                sourceT: sourceAttachment.t,
            } : {}),
            ...(!unchangedTarget ? {
                targetNodeId: targetAttachment.nodeId,
                targetHandle: targetAttachment.handle,
                targetT: targetAttachment.t,
            } : {}),
        }
    }

    clear(): void {
        this.attachments.clear()
    }
}
