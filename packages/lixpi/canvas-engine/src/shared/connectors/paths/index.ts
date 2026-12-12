// Pure connector geometry, including obstacle-aware orthogonal routing.

import {
    getBezierPath,
    getStraightPath,
    getSmoothStepPath,
    type PathNormal,
} from './standard.ts'
import {
    type PathType,
    type ComputedPath,
    type AnchorPosition,
    type NodeConfig,
} from '../path-types.ts'

import {
    isOrthogonalRouteClear,
    nearestNodeAhead,
    orthogonalRouteBlockers,
    type NodeBounds,
    type OrthogonalPoint,
} from './route-clearance.ts'
import { isOrthogonalRouteSimple } from './route-simplicity.ts'
import { findSimpleDirectedRoute } from './directed-route.ts'

export { isOrthogonalRouteClear } from './route-clearance.ts'

export class OrthogonalRoutingError extends Error {
    constructor(readonly edgeId?: string) {
        super(`Orthogonal connector${edgeId ? ` ${edgeId}` : ''} cannot clear obstacles with local detours`)
        this.name = 'OrthogonalRoutingError'
    }
}

const toPathDirection = (position: AnchorPosition) => (position === 'center' ? 'bottom' : position)

// Build a horizontal symmetric S-curve bezier path
// Leaves horizontally from source, transitions in the middle, arrives horizontally at target
// This is the custom path type used in contextSelector for smooth horizontal flows
const buildHorizontalBezierPath = (
    sourceX: number,
    sourceY: number,
    targetX: number,
    targetY: number,
): string => {
    // Place both control points at the horizontal midpoint
    const midX = (sourceX + targetX) / 2

    // Control point 1: at midpoint X, source Y (stays horizontal from source)
    const c1x = midX
    const c1y = sourceY

    // Control point 2: at midpoint X, target Y (stays horizontal to target)
    const c2x = midX
    const c2y = targetY

    return `M ${sourceX},${sourceY} C ${c1x},${c1y} ${c2x},${c2y} ${targetX},${targetY}`
}

// Find vertical lane X positions that avoid ALL nodes
// The vertical segment goes from sourceY to targetY, so any node that overlaps
// this Y range AND would be intersected by our vertical line is a blocker
// Returns X coordinates for the vertical segment, nearest to the midpoint
// first. The horizontal legs can still hit a node, so after the nearest lane
// come the other lanes between the endpoints, which need no detour.
const findSafeVerticalLanes = (
    sourceX: number,
    sourceY: number,
    targetX: number,
    targetY: number,
    obstacleNodes: NodeBounds[],
    margin: number = 15,
): number[] => {
    const minY = Math.min(sourceY, targetY)
    const maxY = Math.max(sourceY, targetY)

    // For a 3-segment path (H→V→H), the vertical segment will be at some X position
    // between sourceX and targetX (ideally midpoint). We need to find an X where
    // the vertical line from sourceY to targetY doesn't intersect any node.

    // First, find all nodes that overlap with our Y range (these could block the vertical segment)
    const nodesInYRange = obstacleNodes.filter(node => {
        const nodeTop = node.y
        const nodeBottom = node.y + node.height

        // Node overlaps with the vertical range of the edge
        return nodeBottom + margin > minY && nodeTop - margin < maxY
    })

    if (nodesInYRange.length === 0) {
        // No nodes in our Y range, use the midpoint
        return [(sourceX + targetX) / 2]
    }

    // Collect all "forbidden" X ranges where we can't place the vertical segment
    // A vertical line at X would hit a node if X is within [node.x - margin, node.x + node.width + margin]
    const forbiddenRanges: Array<{
        left: number
        right: number
    }> = []

    for (const node of nodesInYRange) {
        forbiddenRanges.push({
            left: node.x - margin,
            right: node.x + node.width + margin,
        })
    }

    // Merge overlapping forbidden ranges
    forbiddenRanges.sort((a, b) => a.left - b.left)
    const mergedRanges: Array<{
        left: number
        right: number
    }> = []

    for (const range of forbiddenRanges) {
        if (mergedRanges.length === 0)
            mergedRanges.push(range)
        else {
            const last = mergedRanges.at(-1)!

            if (range.left <= last.right) {
                // Overlapping, merge
                last.right = Math.max(last.right, range.right)
            } else
                mergedRanges.push(range)
        }
    }

    // The vertical segment should ideally be between sourceX and targetX
    // But if all positions between them are blocked, we go outside
    const minX = Math.min(sourceX, targetX)
    const maxX = Math.max(sourceX, targetX)
    const midX = (sourceX + targetX) / 2

    // Find valid X positions (gaps between forbidden ranges)
    // We search in a wider range: from leftmost obstacle edge to rightmost
    const searchLeft = Math.min(minX, ...mergedRanges.map(r => r.left)) - margin * 2
    const searchRight = Math.max(maxX, ...mergedRanges.map(r => r.right)) + margin * 2

    const validRanges: Array<{
        left: number
        right: number
    }> = []

    // Check space before first forbidden range
    if (mergedRanges[0].left > searchLeft)
        validRanges.push({
            left: searchLeft,
            right: mergedRanges[0].left,
        })

    // Check gaps between forbidden ranges
    for (let i = 0; i < mergedRanges.length - 1; i++) {
        validRanges.push({
            left: mergedRanges[i].right,
            right: mergedRanges[i + 1].left,
        })
    }

    // Check space after last forbidden range
    const lastMergedRange = mergedRanges.at(-1)!

    if (lastMergedRange.right < searchRight)
        validRanges.push({
            left: lastMergedRange.right,
            right: searchRight,
        })

    // If no valid ranges at all (shouldn't happen), fall back to midpoint
    if (validRanges.length === 0)
        return [midX]

    // Take the point of each range closest to the midpoint
    return validRanges.map(
        range => Math.max(
            range.left,
            Math.min(range.right, midX),
        ),
    )
        .sort((a, b) => Math.abs(a - midX) - Math.abs(b - midX)).filter((x, index) => index === 0 || (x > minX && x < maxX))
}

// Find a safe Y position for a horizontal detour around a blocking node
const findSafeHorizontalLane = (
    node: NodeBounds,
    sourceY: number,
    targetY: number,
    margin: number = 15,
): number => {
    const nodeTop = node.y - margin
    const nodeBottom = node.y + node.height + margin

    // Go above or below the node, whichever is closer to our path
    const avgY = (sourceY + targetY) / 2
    const distToTop = Math.abs(avgY - nodeTop)
    const distToBottom = Math.abs(avgY - nodeBottom)

    // Return Y position that avoids the node
    return distToTop < distToBottom ? nodeTop : nodeBottom
}

// Build an SVG path with rounded corners from a sequence of orthogonal points
const buildMultiSegmentPath = (
    input: OrthogonalPoint[],
    borderRadius: number = 8,
): string => {
    const points = input.filter((point, index) => !index || point.x !== input[index - 1].x || point.y !== input[index - 1].y).filter(
        (
            point,
            index,
            all,
        ) => !index || index === all.length - 1 || !(
                (point.x === all[index - 1].x && point.x === all[index + 1].x
                    || point.y === all[index - 1].y && point.y === all[index + 1].y)
                && (point.x - all[index - 1].x) * (all[index + 1].x - point.x) + (point.y - all[index - 1].y) * (all[index + 1].y - point.y) >= 0
            ),
    )

    if (points.length < 2)
        return ''

    if (points.length === 2)
        return `M ${points[0].x},${points[0].y} L ${points[1].x},${points[1].y}`

    const segments: string[] = [`M ${points[0].x},${points[0].y}`]

    for (let i = 1; i < points.length - 1; i++) {
        const prev = points[i - 1]
        const curr = points[i]
        const next = points[i + 1]

        // Calculate distances to determine max radius
        const distToPrev = Math.abs(curr.x - prev.x) + Math.abs(curr.y - prev.y)
        const distToNext = Math.abs(next.x - curr.x) + Math.abs(next.y - curr.y)
        const r = Math.min(
            borderRadius,
            distToPrev / 2,
            distToNext / 2,
        )

        if (r < 1) {
            segments.push(`L ${curr.x},${curr.y}`)

            continue
        }

        // Direction from prev to curr
        const dirFromPrev = {
            x: curr.x === prev.x
                ? 0
                : curr.x > prev.x
                    ? 1
                    : -1,
            y: curr.y === prev.y
                ? 0
                : curr.y > prev.y
                    ? 1
                    : -1,
        }
        // Direction from curr to next
        const dirToNext = {
            x: next.x === curr.x
                ? 0
                : next.x > curr.x
                    ? 1
                    : -1,
            y: next.y === curr.y
                ? 0
                : next.y > curr.y
                    ? 1
                    : -1,
        }

        // Curve start (approaching the corner)
        const curveStart = {
            x: curr.x - dirFromPrev.x * r,
            y: curr.y - dirFromPrev.y * r,
        }
        // Curve end (leaving the corner)
        const curveEnd = {
            x: curr.x + dirToNext.x * r,
            y: curr.y + dirToNext.y * r,
        }

        segments.push(`L ${curveStart.x},${curveStart.y}`)
        segments.push(`Q ${curr.x},${curr.y} ${curveEnd.x},${curveEnd.y}`)
    }

    // Final line to last point
    const last = points.at(-1)!
    segments.push(`L ${last.x},${last.y}`)

    return segments.join(' ')
}

// Distance between a detour lane and the node it passes. Where an endpoint is
// close behind that node, the lane takes a third of the space and leaves the
// rest as a straight run into the endpoint. The result always exceeds the
// 10 unit route clearance.
const detourStandoff = (distanceToEndpoint: number): number => distanceToEndpoint > 0
    ? Math.max(
        11,
        Math.min(20, distanceToEndpoint / 3),
    )
    : 20

// A local detour can clear its first blocker and enter another node on a
// later leg. Check the complete candidate before painting it, then absorb
// newly encountered blockers into the same detour envelope.
const buildObstacleDetourPoints = (
    sourceX: number,
    sourceY: number,
    targetX: number,
    targetY: number,
    firstBlocker: NodeBounds,
    obstacleNodes: NodeBounds[],
): OrthogonalPoint[] => {
    const absorbedIds = new Set([firstBlocker.id])
    let envelope = { ...firstBlocker }
    const goingRight = targetX > sourceX
    const intersections = (points: OrthogonalPoint[]): NodeBounds[] => orthogonalRouteBlockers(
        points,
        obstacleNodes,
        10,
    )

    // Every unsuccessful pass must absorb at least one new obstacle.
    for (let attempt = 0; attempt <= obstacleNodes.length; attempt++) {
        const preferredY = findSafeHorizontalLane(
            envelope,
            sourceY,
            targetY,
        )
        const alternateY = preferredY === envelope.y - 15
            ? envelope.y + envelope.height + 15
            : envelope.y - 15
        const leftX = envelope.x - detourStandoff(envelope.x - (goingRight ? sourceX : targetX))
        const envelopeRight = envelope.x + envelope.width
        const rightX = envelopeRight + detourStandoff((goingRight ? targetX : sourceX) - envelopeRight)
        const beforeX = goingRight ? leftX : rightX
        const afterX = goingRight ? rightX : leftX
        let newlyBlocked: NodeBounds[] = []

        for (const detourY of [preferredY, alternateY]) {
            const points = [
                {
                    x: sourceX,
                    y: sourceY,
                },
                {
                    x: beforeX,
                    y: sourceY,
                },
                {
                    x: beforeX,
                    y: detourY,
                },
                {
                    x: afterX,
                    y: detourY,
                },
                {
                    x: afterX,
                    y: targetY,
                },
                {
                    x: targetX,
                    y: targetY,
                },
            ]
            const blocked = intersections(points)

            if (blocked.length === 0)
                return points

            if (newlyBlocked.length === 0)
                newlyBlocked = blocked.filter(node => !absorbedIds.has(node.id))
        }

        if (newlyBlocked.length === 0)
            break

        const left = Math.min(envelope.x, ...newlyBlocked.map(node => node.x))
        const top = Math.min(envelope.y, ...newlyBlocked.map(node => node.y))
        const right = Math.max(envelope.x + envelope.width, ...newlyBlocked.map(node => node.x + node.width))
        const bottom = Math.max(envelope.y + envelope.height, ...newlyBlocked.map(node => node.y + node.height))
        envelope = {
            ...envelope,
            x: left,
            y: top,
            width: right - left,
            height: bottom - top,
        }

        for (const node of newlyBlocked)
            absorbedIds.add(node.id)
    }

    throw new OrthogonalRoutingError()
}

// Automatic routing solves along the endpoint axis. Vertical ports use the
// same obstacle solver with transposed geometry, so their leads stay vertical.
const buildOrthogonalPoints = (
    sourceX: number,
    sourceY: number,
    targetX: number,
    targetY: number,
    obstacleNodes: NodeBounds[],
    laneIndex: number,
    laneCount: number,
): OrthogonalPoint[] => {
    const source = {
        x: sourceX,
        y: sourceY,
    }
    const target = {
        x: targetX,
        y: targetY,
    }

    if (
        Math.abs(targetY - sourceY) < 2
        && Math.abs(targetX - sourceX) > 1
        && isOrthogonalRouteClear([source, target], obstacleNodes)
    )
        return [source, target]

    const lanes = findSafeVerticalLanes(
        sourceX,
        sourceY,
        targetX,
        targetY,
        obstacleNodes,
    )
    const offset = laneCount > 1
        ? (laneIndex - (laneCount - 1) / 2) * (targetX > sourceX ? 15 : -15)
        : 0
    let firstBlocker: NodeBounds | undefined

    for (const lane of lanes) {
        const points = [
            source,
            {
                x: lane + offset,
                y: sourceY,
            },
            {
                x: lane + offset,
                y: targetY,
            },
            target,
        ]
        const blocker = orthogonalRouteBlockers(
            points,
            obstacleNodes,
            10,
        )[0]

        if (!blocker)
            return points

        firstBlocker ??= blocker
    }

    // Two bends cannot clear the nodes, so go around the first one in the way.
    return buildObstacleDetourPoints(
        sourceX,
        sourceY,
        targetX,
        targetY,
        firstBlocker!,
        obstacleNodes,
    )
}

export const getOrthogonalRoutePoints = (
    sourceX: number,
    sourceY: number,
    targetX: number,
    targetY: number,
    sourcePosition: AnchorPosition,
    targetPosition: AnchorPosition,
    borderRadius: number,
    bendPoints: OrthogonalPoint[] | undefined,
    obstacleNodes: NodeBounds[],
    sourceNodeId: string | undefined,
    targetNodeId: string | undefined,
    laneIndex: number,
    laneCount: number,
    minimumLeadLength: number = 0,
): OrthogonalPoint[] => {
    const obstacles = obstacleNodes.filter(node => node.id !== sourceNodeId && node.id !== targetNodeId)

    if (bendPoints?.length) {
        const points = [
            {
                x: sourceX,
                y: sourceY,
            },
            ...bendPoints,
            {
                x: targetX,
                y: targetY,
            },
        ]

        if (!isOrthogonalRouteClear(points, obstacles))
            throw new OrthogonalRoutingError()

        return points
    }

    const toward = (
        from: OrthogonalPoint,
        to: OrthogonalPoint,
    ): AnchorPosition => Math.abs(to.x - from.x) >= Math.abs(to.y - from.y)
        ? to.x >= from.x
            ? 'right'
            : 'left'
        : to.y >= from.y
            ? 'bottom'
            : 'top'

    if (sourcePosition === 'center')
        sourcePosition = toward(
            {
                x: sourceX,
                y: sourceY,
            },
            {
                x: targetX,
                y: targetY,
            },
        )

    if (targetPosition === 'center')
        targetPosition = toward(
            {
                x: targetX,
                y: targetY,
            },
            {
                x: sourceX,
                y: sourceY,
            },
        )

    const sourceVertical = sourcePosition === 'top' || sourcePosition === 'bottom'
    const targetVertical = targetPosition === 'top' || targetPosition === 'bottom'
    const vertical = sourceVertical && targetVertical
    const direct = [
        {
            x: sourceX,
            y: sourceY,
        },
        sourceVertical ? {
            x: sourceX,
            y: targetY,
        } : {
            x: targetX,
            y: sourceY,
        },
        {
            x: targetX,
            y: targetY,
        },
    ]
    const points = sourceVertical !== targetVertical
        && isOrthogonalRouteClear(direct, obstacles)
        ? direct
        : vertical
            ? buildOrthogonalPoints(
                sourceY,
                sourceX,
                targetY,
                targetX,
                obstacles.map(
                    node => ({
                        ...node,
                        x: node.y,
                        y: node.x,
                        width: node.height,
                        height: node.width,
                    }),
                ),
                laneIndex,
                laneCount,
            ).map(
                point => ({
                    x: point.y,
                    y: point.x,
                }),
            )
            : buildOrthogonalPoints(
                sourceX,
                sourceY,
                targetX,
                targetY,
                obstacles,
                laneIndex,
                laneCount,
            )

    const outward = (
        endpoint: OrthogonalPoint,
        adjacent: OrthogonalPoint | undefined,
        position: AnchorPosition,
    ): boolean => {
        if (
            !adjacent
            || Math.abs(adjacent.x - endpoint.x) + Math.abs(adjacent.y - endpoint.y) < minimumLeadLength
        )
            return false

        switch (position) {
            case 'top':
                return adjacent.x === endpoint.x && adjacent.y < endpoint.y
            case 'bottom':
                return adjacent.x === endpoint.x && adjacent.y > endpoint.y
            case 'left':
                return adjacent.y === endpoint.y && adjacent.x < endpoint.x
            case 'right':
                return adjacent.y === endpoint.y && adjacent.x > endpoint.x
            default:
                return true
        }
    }
    const first = points[0]
    const last = points.at(-1)!
    const firstLead = points.find(point => point.x !== first.x || point.y !== first.y)
    const lastLead = points.toReversed().find(point => point.x !== last.x || point.y !== last.y)

    if (
        outward(
            first,
            firstLead,
            sourcePosition,
        )
        && outward(
            last,
            lastLead,
            targetPosition,
        )
        && isOrthogonalRouteSimple(points)
    )
        return points

    // Backward, equal-side or obstructed mixed ports need outward leads before
    // crossing to the other endpoint. Reuse the same obstacle solver between
    // those leads, now including endpoint bodies as intermediate obstacles.
    const lead = (
        point: OrthogonalPoint,
        position: AnchorPosition,
        nodeId: string | undefined,
    ): OrthogonalPoint => {
        const node = obstacleNodes.find(candidate => candidate.id === nodeId)
        // A node close ahead shortens the lead to what its clearance leaves.
        const ahead = nearestNodeAhead(
            point,
            position,
            obstacleNodes.filter(candidate => candidate.id !== nodeId),
            10,
        )
        const room = ahead ? ahead.distance - 11 : Infinity
        const leadLength = Math.max(
            minimumLeadLength,
            Math.min(
                Math.max(20, borderRadius),
                room > 0 ? room : Infinity,
            ),
        )

        return {
            x: position === 'left'
                ? Math.min(point.x - leadLength, node ? node.x - 20 : point.x - leadLength)
                : position === 'right'
                    ? Math.max(point.x + leadLength, node ? node.x + node.width + 20 : point.x + leadLength)
                    : point.x,
            y: position === 'top'
                ? Math.min(point.y - leadLength, node ? node.y - 20 : point.y - leadLength)
                : position === 'bottom'
                    ? Math.max(point.y + leadLength, node ? node.y + node.height + 20 : point.y + leadLength)
                    : point.y,
        }
    }
    const sourceLead = lead(
        first,
        sourcePosition,
        sourceNodeId,
    )
    const targetLead = lead(
        last,
        targetPosition,
        targetNodeId,
    )
    let bridge: OrthogonalPoint[] = []

    try {
        bridge = sourceVertical
            ? buildOrthogonalPoints(
                sourceLead.x,
                sourceLead.y,
                targetLead.x,
                targetLead.y,
                obstacleNodes,
                laneIndex,
                laneCount,
            )
            : buildOrthogonalPoints(
                sourceLead.y,
                sourceLead.x,
                targetLead.y,
                targetLead.x,
                obstacleNodes.map(
                    node => ({
                        ...node,
                        x: node.y,
                        y: node.x,
                        width: node.height,
                        height: node.width,
                    }),
                ),
                laneIndex,
                laneCount,
            ).map(
                point => ({
                    x: point.y,
                    y: point.x,
                }),
            )
    } catch (error) {
        if (!(error instanceof OrthogonalRoutingError))
            throw error
    }

    const directed = [first, ...bridge, last]

    if (
        bridge.length
        && isOrthogonalRouteClear(directed, obstacles)
        && isOrthogonalRouteSimple(directed)
    )
        return directed

    const alternative = findSimpleDirectedRoute({
        source: first,
        target: last,
        sourceLead,
        targetLead,
        sourceVertical,
        targetVertical,
        obstacles,
        bridgeObstacles: obstacleNodes,
        laneOffset: laneCount > 1 ? (laneIndex - (laneCount - 1) / 2) * 15 : 0,
    })

    if (!alternative)
        throw new OrthogonalRoutingError()

    return alternative
}

// Layout planners share the native point solver; rendering rounds the same route.
const buildOrthogonalPath = (...args: Parameters<typeof getOrthogonalRoutePoints>): string => buildMultiSegmentPath(
    getOrthogonalRoutePoints(...args),
    args[6],
)

// Draws a connector that has no clear route. A saved connection stays visible,
// so each attempt ignores more of the nodes in the way: first only invalid bend
// points, then the nodes covering an endpoint, then every node between the
// endpoints. The last attempt is a plain corner, which always exists.
export const computeObstructedOrthogonalPath = (
    source: OrthogonalPoint,
    target: OrthogonalPoint,
    sourcePosition: AnchorPosition,
    targetPosition: AnchorPosition,
    borderRadius: number,
    nodes: readonly NodeBounds[],
    sourceNodeId: string,
    targetNodeId: string,
    laneIndex: number = 0,
    laneCount: number = 1,
): string => {
    const isEndpoint = (node: NodeBounds): boolean => node.id === sourceNodeId || node.id === targetNodeId
    const covers = (
        node: NodeBounds,
        point: OrthogonalPoint,
    ): boolean => !isOrthogonalRouteClear([point, point], [node])
    const attempts = [
        [...nodes],
        nodes.filter(node => isEndpoint(node) || !(covers(node, source) || covers(node, target))),
        nodes.filter(isEndpoint),
        [],
    ]

    for (const obstacles of attempts) {
        try {
            const path = buildOrthogonalPath(
                source.x,
                source.y,
                target.x,
                target.y,
                sourcePosition,
                targetPosition,
                borderRadius,
                undefined,
                obstacles,
                sourceNodeId,
                targetNodeId,
                laneIndex,
                laneCount,
            )

            if (path)
                return path
        } catch (error) {
            if (!(error instanceof OrthogonalRoutingError))
                throw error
        }
    }

    return `M ${source.x},${source.y} L ${target.x},${source.y} L ${target.x},${target.y}`
}

// Compute SVG path between two points using specified path type
// Returns computed path with SVG string and label coordinates
// allNodes is used by orthogonal paths to avoid node intersections
export const computePath = (
    pathType: PathType,
    sourceX: number,
    sourceY: number,
    targetX: number,
    targetY: number,
    sourcePosition: AnchorPosition,
    targetPosition: AnchorPosition,
    curvature: number = 0.25,
    borderRadius: number = 8,
    bendPoints?: Array<{
        x: number
        y: number
    }>,
    allNodes?: Map<string, NodeConfig>,
    sourceNodeId?: string,
    targetNodeId?: string,
    laneIndex: number = 0,
    laneCount: number = 1,
    // Anchor directions that replace the side normals of a bezier's handles.
    // Other path types leave along their anchor sides.
    normals: {
        source?: PathNormal
        target?: PathNormal
    } = {},
): ComputedPath => {
    switch (pathType) {
        case 'bezier': {
            const [path, labelX, labelY, offsetX, offsetY] = getBezierPath({
                sourceX,
                sourceY,
                sourcePosition: toPathDirection(sourcePosition),
                targetX,
                targetY,
                targetPosition: toPathDirection(targetPosition),
                curvature,
                sourceNormal: normals.source,
                targetNormal: normals.target,
            })

            return {
                path,
                labelX,
                labelY,
                offsetX,
                offsetY,
            }
        }
        case 'straight': {
            const [path, labelX, labelY, offsetX, offsetY] = getStraightPath({
                sourceX,
                sourceY,
                targetX,
                targetY,
            })

            return {
                path,
                labelX,
                labelY,
                offsetX,
                offsetY,
            }
        }
        case 'smoothstep': {
            const [path, labelX, labelY, offsetX, offsetY] = getSmoothStepPath({
                sourceX,
                sourceY,
                sourcePosition: toPathDirection(sourcePosition),
                targetX,
                targetY,
                targetPosition: toPathDirection(targetPosition),
                borderRadius: 8, // Default border radius
                offset: 20, // Default orthogonal offset
            })

            return {
                path,
                labelX,
                labelY,
                offsetX,
                offsetY,
            }
        }
        case 'horizontal-bezier': {
            const path = buildHorizontalBezierPath(
                sourceX,
                sourceY,
                targetX,
                targetY,
            )
            // For custom paths, compute label position as midpoint
            const labelX = (sourceX + targetX) / 2
            const labelY = (sourceY + targetY) / 2
            const offsetX = Math.abs(labelX - sourceX)
            const offsetY = Math.abs(labelY - sourceY)

            return {
                path,
                labelX,
                labelY,
                offsetX,
                offsetY,
            }
        }
        case 'orthogonal': {
            // Convert nodes Map to array of bounds for obstacle avoidance
            const obstacleNodes: NodeBounds[] = allNodes
                ? Array.from(
                    allNodes.values(),
                ).map(
                    n => ({
                        id: n.id,
                        x: n.x,
                        y: n.y,
                        width: n.width,
                        height: n.height,
                    }),
                )
                : []

            const path = buildOrthogonalPath(
                sourceX,
                sourceY,
                targetX,
                targetY,
                sourcePosition,
                targetPosition,
                borderRadius,
                bendPoints,
                obstacleNodes,
                sourceNodeId,
                targetNodeId,
                laneIndex,
                laneCount,
            )
            // For orthogonal paths, compute label position as midpoint
            const labelX = (sourceX + targetX) / 2
            const labelY = (sourceY + targetY) / 2
            const offsetX = Math.abs(labelX - sourceX)
            const offsetY = Math.abs(labelY - sourceY)

            return {
                path,
                labelX,
                labelY,
                offsetX,
                offsetY,
            }
        }
        default:
            // Fallback to straight path
            const [path, labelX, labelY, offsetX, offsetY] = getStraightPath({
                sourceX,
                sourceY,
                targetX,
                targetY,
            })

            return {
                path,
                labelX,
                labelY,
                offsetX,
                offsetY,
            }
    }
}

// Compute label position for a path (center point)
// Useful for placing text or icons along edges
export const computeLabelPosition = (
    sourceX: number,
    sourceY: number,
    targetX: number,
    targetY: number,
): {
    x: number
    y: number
} => {
    return {
        x: (sourceX + targetX) / 2,
        y: (sourceY + targetY) / 2,
    }
}

// Adjust coordinates with offset
export const applyOffset = (
    x: number,
    y: number,
    offset?: {
        x?: number
        y?: number
    },
): {
    x: number
    y: number
} => {
    return {
        x: x + (offset?.x ?? 0),
        y: y + (offset?.y ?? 0),
    }
}
