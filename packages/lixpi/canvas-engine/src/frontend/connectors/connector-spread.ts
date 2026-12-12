import {
    type CanvasGeometryNode,
    type ConnectorFloatingEndpointMode,
} from '../../shared/index.ts'

export type SpreadEdge = {
    edgeId: string
    sourceNodeId: string
    targetNodeId: string
    sourceHandle?: string
    targetHandle?: string
    sourceT?: number
    targetT?: number
}
export type FloatingSpreadMode = Exclude<ConnectorFloatingEndpointMode, 'off'>
export type ConnectorSpreadOptions<Node> = {
    isCentered: (node: Node | undefined) => boolean
    // Minimum length of the attachment side before an anchor can slide away from its center.
    minSlideHeight: number
    edgeMargin: number
    // Keep stored sourceT and targetT values and spread only endpoints without one.
    preserveStoredT?: boolean
    // Nodes whose target endpoints slide only as far as a straight line needs.
    // A source beyond the side's reach gets a bend wherever it attaches, so
    // its endpoint rests at the center instead of the nearest corner.
    // Endpoints that share the side divide it in source order. Floating edges
    // and stored T values are unaffected.
    restsOffAxisTargets?: (node: Node) => boolean
    // Edges whose handles already name their floating sides, by edge ID.
    // 'perimeter' slides both endpoints toward the other node and
    // 'side-center' keeps both at the side center. Stored T values and
    // source fan-out do not apply to them; lanes still do.
    floating?: ReadonlyMap<string, FloatingSpreadMode>
}

// Compute spread-out t values for edges that share the same node+side
// This prevents multiple edges from converging to the exact same point
// Edges are ordered along the side by the OTHER node's center (Y for left
// and right sides, X for top and bottom sides) to prevent line crossings
// Also computes lane indices for segment ordering
export type SpreadResult = {
    sourceT: number
    targetT: number
    laneIndex: number // Index within edges sharing same target side
    laneCount: number // Total edges sharing same target side
    sourceY: number // Source node center Y for lane calculation
}

const runsHorizontally = (side: string | undefined): boolean => side === 'top' || side === 'bottom'

const centerAlong = (
    node: CanvasGeometryNode | undefined,
    horizontal: boolean,
): number => {
    if (!node)
        return 0

    return horizontal
        ? node.position.x + node.dimensions.width / 2
        : node.position.y + node.dimensions.height / 2
}

const sideStart = (
    node: CanvasGeometryNode,
    horizontal: boolean,
): number => (horizontal ? node.position.x : node.position.y)

const sideLength = (
    node: CanvasGeometryNode,
    horizontal: boolean,
): number => (horizontal ? node.dimensions.width : node.dimensions.height)

// Slides an anchor toward a world coordinate along the side, stopping at the
// configured margin from each corner.
const slideToward = (
    node: CanvasGeometryNode,
    horizontal: boolean,
    coordinate: number,
    edgeMargin: number,
): number => {
    const idealT = (coordinate - sideStart(node, horizontal)) / sideLength(node, horizontal)

    return Math.max(
        edgeMargin,
        Math.min(1 - edgeMargin, idealT),
    )
}

// Both floating sides lie on the same axis. When the nodes overlap along the
// sides, both endpoints meet at the middle of that overlap, which draws a
// straight connector. Otherwise each endpoint slides toward the other node's
// center. An endpoint that cannot slide stays centered, and the other one
// aligns with it.
const floatingSpreadT = <Node extends CanvasGeometryNode>(
    edge: SpreadEdge,
    sourceNode: Node | undefined,
    targetNode: Node | undefined,
    mode: FloatingSpreadMode,
    options: ConnectorSpreadOptions<Node>,
): {
    sourceT: number
    targetT: number
} => {
    if (
        mode === 'side-center'
        || !sourceNode
        || !targetNode
    )
        return {
            sourceT: 0.5,
            targetT: 0.5,
        }

    const horizontal = runsHorizontally(edge.sourceHandle)
    const canSlide = (node: Node): boolean => {
        const length = sideLength(node, horizontal)

        return !options.isCentered(node) && length > 0 && length >= options.minSlideHeight
    }
    const sourceSlides = canSlide(sourceNode)
    const targetSlides = canSlide(targetNode)
    const margin = options.edgeMargin

    if (
        sourceSlides
        && targetSlides
    ) {
        const overlapStart = Math.max(
            sideStart(sourceNode, horizontal),
            sideStart(targetNode, horizontal),
        )
        const overlapEnd = Math.min(
            sideStart(sourceNode, horizontal) + sideLength(sourceNode, horizontal),
            sideStart(targetNode, horizontal) + sideLength(targetNode, horizontal),
        )
        const shared = overlapEnd > overlapStart ? (overlapStart + overlapEnd) / 2 : null

        return {
            sourceT: slideToward(
                sourceNode,
                horizontal,
                shared ?? centerAlong(targetNode, horizontal),
                margin,
            ),
            targetT: slideToward(
                targetNode,
                horizontal,
                shared ?? centerAlong(sourceNode, horizontal),
                margin,
            ),
        }
    }

    return {
        sourceT: sourceSlides
            ? slideToward(
                sourceNode,
                horizontal,
                centerAlong(targetNode, horizontal),
                margin,
            )
            : 0.5,
        targetT: targetSlides
            ? slideToward(
                targetNode,
                horizontal,
                centerAlong(sourceNode, horizontal),
                margin,
            )
            : 0.5,
    }
}

// Spreads endpoints evenly between 0.35 and 0.65, a subtle fan near the center.
const FAN_MARGIN = 0.35
const fanT = (
    index: number,
    count: number,
): number => (count === 1 ? 0.5 : FAN_MARGIN + index * ((1 - 2 * FAN_MARGIN) / (count - 1)))

// Endpoint positions on one side of a node that rests off-axis endpoints.
// Aligned endpoints keep their straight lines. The others share the space
// between the corner margin and the nearest aligned endpoint. All of them fan
// out around the center when nothing on the side is aligned, or when keeping
// the lines straight would put two endpoints closer together than the fan does.
const restingT = (
    idealTs: ReadonlyMap<string, number>,
    margin: number,
): Map<string, number> => {
    const ordered = [...idealTs].sort(([firstId, a], [secondId, b]) => a - b || firstId.localeCompare(secondId))
    const before = ordered.filter(([, t]) => t < margin)
    const aligned = ordered.filter(([, t]) => t >= margin && t <= 1 - margin)
    const after = ordered.filter(([, t]) => t > 1 - margin)
    const fan = new Map(
        ordered.map(([id], index) => [id, fanT(index, ordered.length)]),
    )

    if (aligned.length === 0)
        return fan

    const first = aligned[0]![1]
    const last = aligned.at(-1)![1]
    const placed: [string, number][] = [
        ...before.map(([id], index): [string, number] => [id, margin + (first - margin) * (index + 1) / (before.length + 1)]),
        ...aligned,
        ...after.map(([id], index): [string, number] => [id, last + (1 - margin - last) * (index + 1) / (after.length + 1)]),
    ]
    const fanStep = (1 - 2 * FAN_MARGIN) / Math.max(1, ordered.length - 1)
    const crowded = placed.some(([, t], index) => index > 0 && t - placed[index - 1]![1] < fanStep)

    return crowded ? fan : new Map(placed)
}

export const computeConnectorSpread = <Node extends CanvasGeometryNode>(
    edges: readonly SpreadEdge[],
    nodes: readonly Node[],
    options: ConnectorSpreadOptions<Node>,
): Map<string, SpreadResult> => {
    const result = new Map<string, SpreadResult>()
    const nodeMap = new Map(
        nodes.map(n => [n.nodeId, n]),
    )

    // Group edges by source node+side
    const sourceGroups = new Map<string, SpreadEdge[]>()
    // Group edges by target node+side
    const targetGroups = new Map<string, SpreadEdge[]>()

    for (const edge of edges) {
        const targetSide = edge.targetHandle ?? 'left'
        const sourceKey = `${edge.sourceNodeId}:${edge.sourceHandle ?? 'right'}`
        const targetKey = `${edge.targetNodeId}:${targetSide}`

        if (!sourceGroups.has(sourceKey))
            sourceGroups.set(sourceKey, [])

        if (!targetGroups.has(targetKey))
            targetGroups.set(targetKey, [])

        sourceGroups.get(sourceKey)!.push(edge)
        targetGroups.get(targetKey)!.push(edge)

        const sourceNode = nodeMap.get(edge.sourceNodeId)
        const targetNode = nodeMap.get(edge.targetNodeId)
        const sourceY = centerAlong(sourceNode, false)
        const floating = options.floating?.get(edge.edgeId)

        if (floating) {
            result.set(
                edge.edgeId,
                {
                    ...floatingSpreadT(
                        edge,
                        sourceNode,
                        targetNode,
                        floating,
                        options,
                    ),
                    laneIndex: 0,
                    laneCount: 1,
                    sourceY,
                },
            )

            continue
        }

        const storedTargetT = options.preserveStoredT === true
            && edge.targetT !== undefined

        // Default to stored T or 0.5
        const sourceT = options.preserveStoredT
            && edge.sourceT !== undefined
            ? edge.sourceT
            : options.isCentered(sourceNode)
                ? 0.5
                : (edge.sourceT ?? 0.5)
        let targetT = storedTargetT
            ? edge.targetT!
            : options.isCentered(targetNode)
                ? 0.5
                : (edge.targetT ?? 0.5)

        // Dynamic auto-align: when the source center lies within the target side, keep the line straight
        // This ensures that even during dragging or node moving, the line attempts to stay straight
        // For off-axis nodes, we clamp to the nearest corner instead of snapping to center
        if (
            sourceNode
            && targetNode
            && !options.isCentered(targetNode)
            && !storedTargetT
        ) {
            const horizontal = runsHorizontally(targetSide)
            const length = sideLength(targetNode, horizontal)

            // When the target side is shorter than the minimum slide length, snap to center.
            // Otherwise project the source center onto the side, leaving a configurable margin.
            targetT = length <= 0
                || length < options.minSlideHeight
                ? 0.5
                : slideToward(
                    targetNode,
                    horizontal,
                    centerAlong(sourceNode, horizontal),
                    options.edgeMargin,
                )
        }

        // Initialize with values
        result.set(
            edge.edgeId,
            {
                sourceT,
                targetT,
                laneIndex: 0,
                laneCount: 1,
                sourceY,
            },
        )
    }

    // Spread source t values for edges sharing the same source node+side
    for (const [, group] of sourceGroups) {
        const fixed = group.filter(edge => !options.floating?.has(edge.edgeId))
        const spreadable = options.preserveStoredT
            ? fixed.filter(edge => edge.sourceT === undefined)
            : fixed

        if (spreadable.length <= 1)
            continue

        if (options.isCentered(
            nodeMap.get(group[0]?.sourceNodeId),
        ))
            continue

        const horizontal = runsHorizontally(group[0]!.sourceHandle)

        // Sort by the target node's center along the side so lines don't cross
        spreadable.sort(
            (a, b) => centerAlong(
                nodeMap.get(a.targetNodeId),
                horizontal,
            ) - centerAlong(
                nodeMap.get(b.targetNodeId),
                horizontal,
            ),
        )

        for (const [index, edge] of spreadable.entries())
            result.get(edge.edgeId)!.sourceT = fanT(index, spreadable.length)
    }

    const rests = (node: Node | undefined): node is Node => node !== undefined
        && options.restsOffAxisTargets?.(node) === true
        && !options.isCentered(node)
    const isFree = (
        edge: SpreadEdge,
        storedT: number | undefined,
    ): boolean => !options.floating?.has(edge.edgeId) && !(options.preserveStoredT && storedT !== undefined)
    const idealT = (
        node: Node,
        horizontal: boolean,
        coordinate: number,
    ): number => (coordinate - sideStart(node, horizontal)) / sideLength(node, horizontal)
    const dividedTargets = new Set<SpreadEdge[]>()

    // Place every endpoint on a side of a resting node that sends more than one
    // connector or both sends and receives them. An incoming arrowhead would
    // otherwise lie on the line of an outgoing connector.
    for (const [key, outgoing] of sourceGroups) {
        const node = nodeMap.get(outgoing[0]!.sourceNodeId)
        const horizontal = runsHorizontally(outgoing[0]!.sourceHandle)
        const incoming = targetGroups.get(key) ?? []
        const sources = outgoing.filter(edge => isFree(edge, edge.sourceT))
        const targets = incoming.filter(edge => isFree(edge, edge.targetT))

        if (
            !rests(node)
            || sideLength(node, horizontal) <= 0
            || sources.length + targets.length < 2
            || sources.length === 0
        )
            continue

        const idealTs = new Map<string, number>()

        for (const edge of sources) {
            const other = nodeMap.get(edge.targetNodeId)
            idealTs.set(
                `source:${edge.edgeId}`,
                other
                    ? idealT(
                        node,
                        horizontal,
                        centerAlong(other, horizontal),
                    )
                    : 0.5,
            )
        }

        for (const edge of targets) {
            const other = nodeMap.get(edge.sourceNodeId)
            idealTs.set(
                `target:${edge.edgeId}`,
                other
                    ? idealT(
                        node,
                        horizontal,
                        centerAlong(other, horizontal),
                    )
                    : 0.5,
            )
        }

        const placed = restingT(idealTs, options.edgeMargin)

        for (const edge of sources)
            result.get(edge.edgeId)!.sourceT = placed.get(`source:${edge.edgeId}`)!

        for (const edge of targets)
            result.get(edge.edgeId)!.targetT = placed.get(`target:${edge.edgeId}`)!

        if (targets.length > 0)
            dividedTargets.add(incoming)
    }

    // Place the target endpoints of nodes that rest off-axis endpoints
    for (const [, group] of targetGroups) {
        const targetNode = nodeMap.get(group[0]!.targetNodeId)
        const horizontal = runsHorizontally(group[0]!.targetHandle)

        if (
            !rests(targetNode)
            || dividedTargets.has(group)
            || sideLength(targetNode, horizontal) < options.minSlideHeight
        )
            continue

        const idealTs = new Map<string, number>()

        for (const edge of group) {
            const sourceNode = nodeMap.get(edge.sourceNodeId)

            // A source on a parallel side may have moved off its center, and
            // the line is straight only from where it attaches.
            if (
                sourceNode
                && isFree(edge, edge.targetT)
            )
                idealTs.set(
                    edge.edgeId,
                    idealT(
                        targetNode,
                        horizontal,
                        runsHorizontally(edge.sourceHandle) === horizontal
                            ? sideStart(sourceNode, horizontal) + sideLength(sourceNode, horizontal) * result.get(edge.edgeId)!.sourceT
                            : centerAlong(sourceNode, horizontal),
                    ),
                )
        }

        for (const [edgeId, targetT] of restingT(idealTs, options.edgeMargin))
            result.get(edgeId)!.targetT = targetT
    }

    // Assign lane indices for edges sharing the same target node+side
    // Sort by the source node's center along the side so lanes don't cross
    for (const [, group] of targetGroups) {
        if (group.length <= 1)
            continue

        const horizontal = runsHorizontally(group[0]!.targetHandle)

        group.sort(
            (a, b) => centerAlong(
                nodeMap.get(a.sourceNodeId),
                horizontal,
            ) - centerAlong(
                nodeMap.get(b.sourceNodeId),
                horizontal,
            ),
        )

        // Target t values stay aligned with their sources; lanes separate overlapping segments.
        const count = group.length

        for (let i = 0; i < group.length; i++) {
            const edge = group[i]
            const values = result.get(edge.edgeId)!
            values.laneIndex = i
            values.laneCount = count
        }
    }

    return result
}
