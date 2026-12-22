import RBush from 'rbush'
import {
    unionRectangles,
    type CanvasEnginePoint,
    type CanvasEngineRect,
    type CanvasEngineSize,
} from '../../shared/index.ts'

export type ConnectorLabelRoute = {
    id: string
    points: readonly CanvasEnginePoint[]
    label?: CanvasEngineSize
    arrowStart?: CanvasEnginePoint | null
    arrowEnd?: CanvasEnginePoint | null
}

type Segment = {
    start: CanvasEnginePoint
    end: CanvasEnginePoint
    length: number
}

type Obstacle = {
    minX: number
    minY: number
    maxX: number
    maxY: number
    segment?: Segment
}

const bounds = (
    box: CanvasEngineRect,
    padding = 0,
): Obstacle => ({
    minX: box.x - padding,
    minY: box.y - padding,
    maxX: box.x + box.width + padding,
    maxY: box.y + box.height + padding,
})

// The spatial index checks the X and Y axes. Check the segment normal too,
// so a diagonal or a flattened curve only blocks the space it passes through.
const crosses = (
    segment: Segment,
    box: CanvasEngineRect,
    clearance: number,
): boolean => {
    const dx = segment.end.x - segment.start.x
    const dy = segment.end.y - segment.start.y
    const x = box.x + box.width / 2 - segment.start.x
    const y = box.y + box.height / 2 - segment.start.y

    return Math.abs(dx * y - dy * x) <= (Math.abs(dx) * box.height) / 2 + (Math.abs(dy) * box.width) / 2 + clearance * segment.length
}

const beside = (
    {
        start,
        end,
        length,
    }: Segment,
    size: CanvasEngineSize,
    along: number,
    side: number,
    gap: number,
): CanvasEngineRect => {
    const dx = end.x - start.x
    const dy = end.y - start.y
    // Prefer above horizontal runs and right of vertical runs in either direction.
    const orientation = Math.abs(dx) >= Math.abs(dy) ? Math.sign(dx) : Math.sign(dy)
    const nx = (orientation * side * dy) / length
    const ny = (-orientation * side * dx) / length
    const distance = gap + (Math.abs(nx) * size.width + Math.abs(ny) * size.height) / 2

    return {
        ...size,
        x: start.x + along * dx + nx * distance - size.width / 2,
        y: start.y + along * dy + ny * distance - size.height / 2,
    }
}

// On a straight run the closest free position is the midpoint or immediately
// beside a blocker. A fixed set of fractions can miss narrow openings.
const positionsAlongRun = (
    segment: Segment,
    size: CanvasEngineSize,
    side: number,
    gap: number,
    obstacles: RBush<Obstacle>,
): number[] => {
    const {
        start,
        end,
        length,
    } = segment
    const horizontal = start.y === end.y
    const positions = [0.5]

    if (
        !horizontal
        && start.x !== end.x
    )
        return positions

    const area = bounds(
        beside(
            segment,
            size,
            0.5,
            side,
            gap,
        ),
    )
    const min = horizontal ? 'minX' : 'minY'
    const max = horizontal ? 'maxX' : 'maxY'
    const half = (horizontal ? size.width : size.height) / 2
    const origin = horizontal ? start.x : start.y
    const delta = (horizontal ? end.x : end.y) - origin
    area[min] -= length / 2
    area[max] += length / 2

    for (const obstacle of obstacles.search(area))
        for (const center of [obstacle[min] - half - 1, obstacle[max] + half + 1]) {
            const along = (center - origin) / delta

            if (
                along > 0
                && along < 1
            )
                positions.push(along)
        }

    return positions
}

// This pass consumes the painted paths. No label dimension enters routing,
// marker placement, port selection or node collision resolution.
export const layoutConnectorLabels = (
    routes: readonly ConnectorLabelRoute[],
    nodes: readonly CanvasEngineRect[],
    scale: {
        markerSize: number
        strokeWidth: number
    },
): Map<string, CanvasEngineRect> => {
    const clearance = scale.strokeWidth / 2 + 4
    const markerClearance = scale.markerSize + 2
    const obstacles = new RBush<Obstacle>()
    const placements = new Map<string, CanvasEngineRect>()
    const extent = unionRectangles(nodes)
    const pending: {
        id: string
        size: CanvasEngineSize
        segments: Segment[]
    }[] = []

    obstacles.load(
        nodes.map(node => bounds(node, 5)),
    )

    for (const route of routes) {
        for (const arrow of [route.arrowStart, route.arrowEnd])
            if (arrow)
                obstacles.insert(
                    bounds(
                        {
                            ...arrow,
                            width: 0,
                            height: 0,
                        },
                        markerClearance,
                    ),
                )

        const segments: Segment[] = []

        for (let index = 1; index < route.points.length; index++) {
            const start = route.points[index - 1]
            const end = route.points[index]
            const length = Math.hypot(end.x - start.x, end.y - start.y)

            if (!length)
                continue

            const segment = {
                start,
                end,
                length,
            }
            obstacles.insert({
                minX: Math.min(start.x, end.x) - clearance,
                minY: Math.min(start.y, end.y) - clearance,
                maxX: Math.max(start.x, end.x) + clearance,
                maxY: Math.max(start.y, end.y) + clearance,
                segment,
            })
            segments.push(segment)
        }

        if (
            route.label
            && segments.length
        )
            pending.push({
                id: route.id,
                size: route.label,
                segments: segments.sort((a, b) => b.length - a.length),
            })
    }

    // Place the most constrained labels first. Keep ordering stable if
    // selection changes the order in which connectors are painted.
    pending.sort((a, b) => a.segments[0].length - b.segments[0].length || a.id.localeCompare(b.id))

    for (const {
        id,
        size,
        segments,
    } of pending) {
        let best: CanvasEngineRect | undefined
        let bestCost = Infinity

        for (const segment of segments) {
            const lengthCost = 20 * (1 - segment.length / segments[0].length)

            if (lengthCost >= bestCost)
                break

            // A short run may have room just beyond the marker, but not a whole line farther out.
            const markerGap = Math.max(0, markerClearance + 1 - (clearance + 4))

            for (const extra of [0, markerGap, scale.markerSize / 2 + 2, size.height, size.height * 2]) {
                if (lengthCost + extra >= bestCost)
                    continue

                const gap = clearance + 4 + extra

                for (const side of [1, -1]) {
                    for (const along of positionsAlongRun(
                        segment,
                        size,
                        side,
                        gap,
                        obstacles,
                    )) {
                        const cost = lengthCost + extra + (Math.abs(along - 0.5) * segment.length) / 4

                        if (cost >= bestCost)
                            continue

                        const box = beside(
                            segment,
                            size,
                            along,
                            side,
                            gap,
                        )
                        const outside = extent
                            && (
                            box.x < extent.x
                            || box.y < extent.y
                            || box.x + size.width > extent.x + extent.width
                            || box.y + size.height > extent.y + extent.height
                        )
                        const score = cost + (outside ? size.width + size.height : 0)

                        if (
                            score >= bestCost
                            || obstacles.search(
                                bounds(box),
                            ).some(
                                item => !item.segment || crosses(
                                    item.segment,
                                    box,
                                    clearance,
                                ),
                            )
                        )
                            continue

                        bestCost = score
                        best = box
                    }
                }
            }
        }

        if (best) {
            placements.set(id, best)
            obstacles.insert(
                bounds(best, 6),
            )
        }
    }

    return placements
}
