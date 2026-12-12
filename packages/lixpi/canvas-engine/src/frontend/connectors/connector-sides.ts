import {
    getFacingConnectorSides,
    type FacingConnectorSide,
    type FacingConnectorSides,
} from '../../shared/connectors/facing-sides.ts'
import {
    type NodeConfig,
    type PathType,
} from '../../shared/connectors/path-types.ts'
import { OrthogonalRoutingError } from '../../shared/connectors/paths/index.ts'
import {
    type OrthogonalPoint,
} from '../../shared/connectors/paths/route-clearance.ts'
import { isOrthogonalRouteSimple } from '../../shared/connectors/paths/route-simplicity.ts'
import {
    computeConnectorAnchorPoint,
    computeConnectorRoutePoints,
    type ConnectorDatumStyle,
} from './connector-datum.ts'

export type ConnectorSideRequest = {
    edgeId: string
    sourceNodeId: string
    targetNodeId: string
    pathType: PathType
    // Sides the host has already decided. The missing ones are chosen here.
    sourceSide?: FacingConnectorSide
    targetSide?: FacingConnectorSide
}

export type ConnectorSideOptions = {
    // The largest world-space marker and gaps the canvas draws. Sides chosen for
    // them work at every zoom, so a connector does not change sides on zoom.
    style: Pick<ConnectorDatumStyle, 'markerOffset' | 'worldMarkerSize' | 'markerBodyLengthFraction'>
    // Free distance a side needs in front of it to show an arrowhead.
    minimumRoom: number
}

const SIDES: readonly FacingConnectorSide[] = ['right', 'left', 'bottom', 'top']

// World units of extra line that one bend, or one side shared by incoming and
// outgoing ends, is worth avoiding.
const BEND_COST = 50
const SHARED_SIDE_COST = 150

const sideKey = (
    nodeId: string,
    side: FacingConnectorSide,
): string => `${nodeId}:${side}`

// Free distance in front of the middle of a side. A node that covers the side
// leaves none.
const roomAhead = (
    node: NodeConfig,
    side: FacingConnectorSide,
    nodes: ReadonlyMap<string, NodeConfig>,
): number => {
    const point = computeConnectorAnchorPoint(
        {
            nodeId: node.id,
            position: side,
        },
        node,
    )
    const horizontal = side === 'left' || side === 'right'
    let room = Infinity

    for (const other of nodes.values()) {
        const beside = horizontal
            ? point.y < other.y || point.y > other.y + other.height
            : point.x < other.x || point.x > other.x + other.width

        if (
            other.id === node.id
            || beside
        )
            continue

        const [near, far] = {
            right: [other.x - point.x, other.x + other.width - point.x],
            left: [point.x - other.x - other.width, point.x - other.x],
            bottom: [other.y - point.y, other.y + other.height - point.y],
            top: [point.y - other.y - other.height, point.y - other.y],
        }[side] as [number, number]

        if (far > 0)
            room = Math.min(
                room,
                Math.max(0, near),
            )
    }

    return room
}

const routeCost = (points: readonly OrthogonalPoint[]): number => {
    let length = 0
    let bends = 0

    for (let index = 1; index < points.length; index++) {
        const previous = points[index - 1]!
        const point = points[index]!
        const next = points[index + 1]
        length += Math.abs(point.x - previous.x) + Math.abs(point.y - previous.y)

        if (
            next
            && (previous.x === point.x) !== (point.x === next.x)
        )
            bends++
    }

    return length + bends * BEND_COST
}

// Chooses the node sides of connectors that don't name them. The sides facing
// each other are the rule, shared with graph layout. A connector leaves them
// only when they cannot show it properly: a node covers a side or leaves no
// room for an arrowhead, no clear route joins them, or one side would hold both
// incoming and outgoing ends, whose arrowhead and line would lie on each other.
// It then takes the sides with the shortest, straightest clear route, and keeps
// the facing sides when no other pair is better.
export class ConnectorSideChooser {
    private readonly chosen = new Map<string, FacingConnectorSides>()
    private readonly outgoing = new Map<string, number>()
    private readonly incoming = new Map<string, number>()
    private readonly rooms = new Map<string, number>()

    constructor(
        private readonly requests: readonly ConnectorSideRequest[],
        private readonly nodes: ReadonlyMap<string, NodeConfig>,
        private readonly options: ConnectorSideOptions,
    ) {}

    choose(): ReadonlyMap<string, FacingConnectorSides> {
        const requests = this.requests.filter(request => this.nodes.has(request.sourceNodeId) && this.nodes.has(request.targetNodeId))

        for (const request of requests) {
            const facing = getFacingConnectorSides(this.nodes.get(request.sourceNodeId)!, this.nodes.get(request.targetNodeId)!)
            this.assign(
                request,
                {
                    source: request.sourceSide ?? facing.source,
                    target: request.targetSide ?? facing.target,
                },
            )
        }

        for (const request of requests)
            if (
                request.pathType === 'orthogonal'
                && request.sourceNodeId !== request.targetNodeId
                && !(request.sourceSide && request.targetSide)
            )
                this.improve(request)

        return this.chosen
    }

    private assign(
        request: ConnectorSideRequest,
        sides: FacingConnectorSides,
    ): void {
        const previous = this.chosen.get(request.edgeId)
        const count = (
            ends: Map<string, number>,
            key: string,
            change: number,
        ): void => void ends.set(key, (ends.get(key) ?? 0) + change)

        if (previous) {
            count(
                this.outgoing,
                sideKey(request.sourceNodeId, previous.source),
                -1,
            )
            count(
                this.incoming,
                sideKey(request.targetNodeId, previous.target),
                -1,
            )
        }

        count(
            this.outgoing,
            sideKey(request.sourceNodeId, sides.source),
            1,
        )
        count(
            this.incoming,
            sideKey(request.targetNodeId, sides.target),
            1,
        )
        this.chosen.set(request.edgeId, sides)
    }

    private improve(request: ConnectorSideRequest): void {
        const facing = this.chosen.get(request.edgeId)!

        if (
            this.sharedSides(request, facing) === 0
            && this.cost(request, facing) !== null
        )
            return

        const pairs = (request.sourceSide ? [request.sourceSide] : SIDES).flatMap(
            source => (request.targetSide ? [request.targetSide] : SIDES).map(
                target => ({
                    source,
                    target,
                }),
            ),
        )
        let best: {
            sides: FacingConnectorSides
            cost: number
        } | null = null

        // The facing sides come first, so they win a tie.
        for (const sides of [facing, ...pairs]) {
            const cost = this.cost(request, sides)

            if (
                cost !== null
                && cost < (best?.cost ?? Infinity)
            )
                best = {
                    sides,
                    cost,
                }
        }

        if (best)
            this.assign(request, best.sides)
    }

    // Sides of this connector that also hold an end of the opposite direction.
    private sharedSides(
        request: ConnectorSideRequest,
        sides: FacingConnectorSides,
    ): number {
        return Number((this.incoming.get(
            sideKey(request.sourceNodeId, sides.source),
        ) ?? 0) > 0)
            + Number((this.outgoing.get(
                sideKey(request.targetNodeId, sides.target),
            ) ?? 0) > 0)
    }

    private cost(
        request: ConnectorSideRequest,
        sides: FacingConnectorSides,
    ): number | null {
        if (
            this.room(request.sourceNodeId, sides.source) < this.options.minimumRoom
            || this.room(request.targetNodeId, sides.target) < this.options.minimumRoom
        )
            return null

        try {
            const route = computeConnectorRoutePoints(
                {
                    id: request.edgeId,
                    pathType: 'orthogonal',
                    marker: 'arrowhead',
                    source: {
                        nodeId: request.sourceNodeId,
                        position: sides.source,
                    },
                    target: {
                        nodeId: request.targetNodeId,
                        position: sides.target,
                    },
                },
                this.nodes,
                this.options.style,
            )

            return route
                && isOrthogonalRouteSimple(route)
                ? routeCost(route) + this.sharedSides(request, sides) * SHARED_SIDE_COST
                : null
        } catch (error) {
            if (!(error instanceof OrthogonalRoutingError))
                throw error

            return null
        }
    }

    private room(
        nodeId: string,
        side: FacingConnectorSide,
    ): number {
        const key = sideKey(nodeId, side)
        const known = this.rooms.get(key)

        if (known !== undefined)
            return known

        const room = roomAhead(
            this.nodes.get(nodeId)!,
            side,
            this.nodes,
        )
        this.rooms.set(key, room)

        return room
    }
}
