import {
    type AnchorPosition,
} from '../path-types.ts'

// Simple node bounds type for path obstacle avoidance
export type NodeBounds = {
    id: string
    x: number
    y: number
    width: number
    height: number
}

export type OrthogonalPoint = {
    x: number
    y: number
}

// The nearest node straight ahead of a point that leaves in a side's outward
// direction, and the free distance to it. A margin widens each node across
// that direction. A center position has no outward direction.
export const nearestNodeAhead = (
    point: OrthogonalPoint,
    position: AnchorPosition,
    nodes: readonly NodeBounds[],
    margin: number = 0,
): {
    nodeId: string
    distance: number
} | null => {
    const horizontal = position === 'left' || position === 'right'
    let nearest: {
        nodeId: string
        distance: number
    } | null = null

    if (position === 'center')
        return null

    for (const node of nodes) {
        const ahead = horizontal
            ? point.y >= node.y - margin && point.y <= node.y + node.height + margin
            : point.x >= node.x - margin && point.x <= node.x + node.width + margin
        const distance = {
            left: point.x - node.x - node.width,
            right: node.x - point.x,
            top: point.y - node.y - node.height,
            bottom: node.y - point.y,
        }[position]

        if (
            ahead
            && distance > 0
            && distance < (nearest?.distance ?? Infinity)
        )
            nearest = {
                nodeId: node.id,
                distance,
            }
    }

    return nearest
}

export const orthogonalRouteBlockers = (
    points: readonly OrthogonalPoint[],
    nodes: readonly NodeBounds[],
    margin: number,
): NodeBounds[] =>
    nodes.filter(
        node => points.slice(1).some((end, index) => {
            const start = points[index]
            const left = node.x - margin
            const right = node.x + node.width + margin
            const top = node.y - margin
            const bottom = node.y + node.height + margin

            return start.y === end.y
                ? start.y >= top
                    && start.y <= bottom
                    && Math.max(start.x, end.x) > left
                    && Math.min(start.x, end.x) < right
                : start.x >= left
                    && start.x <= right
                    && Math.max(start.y, end.y) > top
                    && Math.min(start.y, end.y) < bottom
        }),
    )

// Layout-computed routes and automatic detours share the same clearance test.
export const isOrthogonalRouteClear = (
    points: readonly OrthogonalPoint[],
    nodes: readonly NodeBounds[],
    margin: number = 10,
): boolean =>
    points.every(
        (point, index) =>
            Number.isFinite(point.x) && Number.isFinite(point.y) && (!index || point.x === points[index - 1].x || point.y === points[index - 1].y),
    )
        && orthogonalRouteBlockers(
            points,
            nodes,
            margin,
        ).length === 0
