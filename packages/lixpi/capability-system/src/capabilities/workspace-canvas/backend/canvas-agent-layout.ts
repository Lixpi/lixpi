import { createHash } from 'node:crypto'
import {
    type CanvasCollaborationChanges,
    type CanvasNode,
    type CanvasNodePosition,
    type CanvasState,
} from '@lixpi/constants'
import {
    type CanvasAgentRouteAssessment,
    type CanvasAgentSession,
} from './canvas-agent-ports.ts'

export type CanvasAgentLayoutBox = CanvasNodePosition & {
    width: number
    height: number
}

type LayoutNode = {
    node: CanvasNode
    bounds: CanvasAgentLayoutBox
    ancestors: ReadonlySet<string>
}

type LayoutOverlap = {
    nodeIds: [string, string]
    bounds: [CanvasAgentLayoutBox, CanvasAgentLayoutBox]
    intersection: CanvasAgentLayoutBox
}

export type CanvasAgentLayoutSpec = {
    nodeIds: string[]
} & (
    | {
        operation: 'align'
        alignment: 'left' | 'center-x' | 'right' | 'top' | 'center-y' | 'bottom'
    }
    | {
        operation: 'distribute'
        axis: 'x' | 'y'
        gap: number
    }
    | {
        operation: 'arrange'
        columns: number
        gap: number
    }
)

type LayoutPlacement = {
    nodeId: string
    position: CanvasNodePosition
    bounds: CanvasAgentLayoutBox
}

const INSERTION_GAP = 64
const MAX_FEEDBACK_OVERLAPS = 20
const MAX_FEEDBACK_NODES = 128

export const isCanvasLayoutServerOwned = (node: CanvasNode): boolean => node.type === 'operationStatus' && node.operation === 'media-generation'

export const canvasAgentStateAfter = (
    state: CanvasState,
    changes: CanvasCollaborationChanges,
): CanvasState => {
    const nodes = new Map(
        state.nodes.map(node => [node.nodeId, node]),
    )
    const edges = new Map(
        state.edges.map(edge => [edge.edgeId, edge]),
    )

    for (const id of changes.removedNodeIds ?? [])
        nodes.delete(id)

    for (const id of changes.removedEdgeIds ?? [])
        edges.delete(id)

    for (const node of changes.nodes ?? [])
        nodes.set(node.nodeId, node)

    for (const edge of changes.edges ?? [])
        edges.set(edge.edgeId, edge)

    return {
        ...state,
        nodes: [...nodes.values()],
        edges: [...edges.values()].filter(edge => nodes.has(edge.sourceNodeId) && nodes.has(edge.targetNodeId)),
    }
}

// Model parent-relative placements in world units, including descendants whose
// stored coordinates did not change when an ancestor moved.
const layoutNodes = (state: CanvasState): Map<string, LayoutNode> => {
    const byId = new Map(
        state.nodes.map(node => [node.nodeId, node]),
    )
    const result = new Map<string, LayoutNode>()
    const pending = new Set<string>()
    const resolve = (nodeId: string): LayoutNode => {
        const cached = result.get(nodeId)

        if (cached)
            return cached

        if (pending.has(nodeId))
            throw new Error('CANVAS_NODE_PARENT_CYCLE')

        const node = byId.get(nodeId)

        if (!node)
            throw new Error('CANVAS_NODE_NOT_FOUND')

        pending.add(nodeId)
        const parent = node.parentId
            && byId.has(node.parentId)
            ? resolve(node.parentId)
            : undefined
        const measured = {
            node,
            bounds: {
                x: node.position.x + (parent?.bounds.x ?? 0),
                y: node.position.y + (parent?.bounds.y ?? 0),
                ...node.dimensions,
            },
            ancestors: new Set(parent ? [parent.node.nodeId, ...parent.ancestors] : []),
        }
        result.set(nodeId, measured)
        pending.delete(nodeId)

        return measured
    }

    for (const node of state.nodes)
        resolve(node.nodeId)

    return result
}

const overlap = (
    a: CanvasAgentLayoutBox,
    b: CanvasAgentLayoutBox,
): CanvasAgentLayoutBox | undefined => {
    const x = Math.max(a.x, b.x)
    const y = Math.max(a.y, b.y)
    const width = Math.min(a.x + a.width, b.x + b.width) - x
    const height = Math.min(a.y + a.height, b.y + b.height) - y

    if (
        width > 0
        && height > 0
    )
        return {
            x,
            y,
            width,
            height,
        }
}

const related = (
    a: LayoutNode,
    b: LayoutNode,
): boolean => a.ancestors.has(b.node.nodeId) || b.ancestors.has(a.node.nodeId)

const findOverlaps = (nodes: Iterable<LayoutNode>): LayoutOverlap[] => {
    const byX = [...nodes].sort((a, b) => a.bounds.x - b.bounds.x)
    const conflicts: LayoutOverlap[] = []

    for (const [index, first] of byX.entries()) {
        for (let next = index + 1; next < byX.length; next++) {
            const second = byX[next]!

            if (second.bounds.x >= first.bounds.x + first.bounds.width)
                break

            if (related(first, second))
                continue

            const intersection = overlap(first.bounds, second.bounds)

            if (intersection) {
                const [a, b] = [first, second].sort((left, right) => left.node.nodeId.localeCompare(right.node.nodeId))
                conflicts.push({
                    nodeIds: [a!.node.nodeId, b!.node.nodeId],
                    bounds: [a!.bounds, b!.bounds],
                    intersection,
                })
            }
        }
    }

    return conflicts
}

const localPosition = (
    node: LayoutNode,
    position: CanvasNodePosition,
): CanvasNodePosition => ({
    x: node.node.position.x + position.x - node.bounds.x,
    y: node.node.position.y + position.y - node.bounds.y,
})

// A placement stays on the original horizontal or vertical line. Each node
// intersecting that line forbids one interval of positions for the candidate.
// The ends of the merged interval containing the candidate are both free.
const axisCandidates = (
    box: CanvasAgentLayoutBox,
    obstacles: CanvasAgentLayoutBox[],
    axis: 'x' | 'y',
): CanvasNodePosition[] => {
    const other = axis === 'x' ? 'y' : 'x'
    const size = axis === 'x' ? 'width' : 'height'
    const otherSize = axis === 'x' ? 'height' : 'width'
    const intervals = obstacles.filter(
        obstacle =>
            box[other] < obstacle[other] + obstacle[otherSize] + INSERTION_GAP
            && obstacle[other] < box[other] + box[otherSize] + INSERTION_GAP,
    ).map(
        obstacle => ({
            start: obstacle[axis] - box[size] - INSERTION_GAP,
            end: obstacle[axis] + obstacle[size] + INSERTION_GAP,
        }),
    ).sort((a, b) => a.start - b.start)
    const merged: typeof intervals = []

    for (const interval of intervals) {
        const previous = merged.at(-1)

        if (
            previous
            && previous.end > interval.start
        )
            previous.end = Math.max(previous.end, interval.end)
        else
            merged.push(interval)
    }

    const occupied = merged.find(interval => interval.start < box[axis] && box[axis] < interval.end)

    return occupied ? [occupied.start, occupied.end].map(
        value => ({
            x: box.x,
            y: box.y,
            [axis]: value,
        }),
    ) : []
}

const freePosition = (
    graph: Map<string, LayoutNode>,
    moving: LayoutNode,
): CanvasNodePosition => {
    const box = moving.bounds
    const obstacles = [...graph.values()].filter(candidate => candidate !== moving && !related(candidate, moving)).map(candidate => candidate.bounds)
    const distance = (point: CanvasNodePosition): number => Math.abs(point.x - box.x) + Math.abs(point.y - box.y)
    const candidates = [...axisCandidates(
        box,
        obstacles,
        'x',
    ), ...axisCandidates(
        box,
        obstacles,
        'y',
    )]
    const position = candidates.sort((a, b) => distance(a) - distance(b))[0] ?? box

    return localPosition(moving, position)
}

export const findCanvasAgentInsertion = (
    state: CanvasState,
    node: CanvasNode,
): CanvasNodePosition => {
    const graph = layoutNodes(
        canvasAgentStateAfter(state, { nodes: [node] }),
    )

    return freePosition(graph, graph.get(node.nodeId)!)
}

export const canvasAgentLayoutFeedback = (
    state: CanvasState,
    revision: number,
    nodeIds?: readonly string[],
    routes?: CanvasAgentRouteAssessment,
    includeBounds = false,
) => {
    const graph = layoutNodes(state)
    const filtered = nodeIds ? new Set(nodeIds) : undefined
    const conflicts = findOverlaps(
        graph.values(),
    ).filter(issue => !filtered || issue.nodeIds.some(id => filtered.has(id)))

    return {
        revision,
        complete: conflicts.length === 0 && !routes?.unverifiedCount && !routes?.blocked.some(route => route.authoritative),
        overlapCount: conflicts.length,
        overlaps: conflicts.slice(0, MAX_FEEDBACK_OVERLAPS),
        ...(routes ? { routes: summarizeRoutes(routes) } : {}),
        ...(includeBounds ? {
            nodeCount: nodeIds?.length ?? graph.size,
            nodes: (nodeIds ?? [...graph.keys()]).slice(0, MAX_FEEDBACK_NODES).flatMap(nodeId => {
                const bounds = graph.get(nodeId)?.bounds

                return bounds ? [{
                    nodeId,
                    bounds,
                }] : []
            }),
        } : {}),
    }
}

const summarizeRoutes = (routes: CanvasAgentRouteAssessment) => ({
    ...routes,
    blockedCount: routes.blocked.length,
    blocked: routes.blocked.slice(0, MAX_FEEDBACK_OVERLAPS),
    ...(routes.unverifiedCount ? { nextCheck: 'view_canvas' } : {}),
})

const conflictKey = (issue: LayoutOverlap): string => JSON.stringify(issue.nodeIds)

export const compareCanvasAgentLayouts = (
    before: CanvasState,
    after: CanvasState,
) => {
    const previous = layoutNodes(before)
    const proposed = layoutNodes(after)
    const oldOverlaps = new Map(
        findOverlaps(
            previous.values(),
        ).map(issue => [conflictKey(issue), issue.intersection]),
    )
    const remaining = findOverlaps(
        proposed.values(),
    )
    const violations = remaining.filter(issue => {
        const old = oldOverlaps.get(
            conflictKey(issue),
        )

        return !old || issue.intersection.width * issue.intersection.height > old.width * old.height
    })

    return {
        remaining,
        violations,
        previous,
        proposed,
    }
}

export const evaluateCanvasAgentLayout = (
    before: CanvasState,
    after: CanvasState,
    revision: number,
    assessRoutes?: CanvasAgentSession['assessRoutes'],
) => {
    const {
        remaining,
        violations,
        previous,
        proposed,
    } = compareCanvasAgentLayouts(before, after)
    const suggestions: LayoutPlacement[] = []
    const suggested = new Set<string>()

    for (const id of violations.slice(0, MAX_FEEDBACK_OVERLAPS).flatMap(issue => issue.nodeIds)) {
        const candidate = proposed.get(id)!
        const old = previous.get(id)?.bounds
        const box = candidate.bounds

        if (
            suggested.has(id)
            || (old && old.x === box.x && old.y === box.y && old.width === box.width && old.height === box.height)
        )
            continue

        suggested.add(id)
        const position = freePosition(proposed, candidate)
        const patch = {
            ...candidate.node,
            position,
        }
        const revised = canvasAgentStateAfter(after, { nodes: [patch] })
        const revisedLayout = compareCanvasAgentLayouts(before, revised)

        if (!revisedLayout.violations.some(issue => issue.nodeIds.includes(id) || issue.nodeIds.some(other => proposed.get(other)?.ancestors.has(id))))
            suggestions.push({
                nodeId: id,
                position,
                bounds: revisedLayout.proposed.get(id)!.bounds,
            })
    }

    const routes = assessRoutes?.(after)
    const authoritative = routes?.blocked.filter(route => route.authoritative) ?? []
    const previousBlocked = authoritative.length
        && assessRoutes
        ? new Set(
            assessRoutes(before).blocked.map(route => JSON.stringify([route.edgeId, route.zoom])),
        )
        : new Set<string>()
    const blockedRouteViolations = authoritative.filter(
        route => !previousBlocked.has(
            JSON.stringify([route.edgeId, route.zoom]),
        ),
    )

    return {
        revision,
        complete: remaining.length === 0 && authoritative.length === 0 && !routes?.unverifiedCount,
        overlapCount: remaining.length,
        overlaps: remaining.slice(0, MAX_FEEDBACK_OVERLAPS),
        violationCount: violations.length + blockedRouteViolations.length,
        violations: violations.slice(0, MAX_FEEDBACK_OVERLAPS),
        suggestions,
        ...(routes ? {
            routes: summarizeRoutes(routes),
            blockedRouteViolations: blockedRouteViolations.slice(0, MAX_FEEDBACK_OVERLAPS),
        } : {}),
    }
}

type CanvasAgentLayoutFeedback = ReturnType<typeof evaluateCanvasAgentLayout>

export class CanvasAgentLayoutConflict extends Error {
    constructor(readonly feedback: CanvasAgentLayoutFeedback) {
        super('CANVAS_LAYOUT_CONFLICT')
    }
}

export class CanvasAgentLayoutPreviewError extends Error {
    constructor(
        code: 'CANVAS_LAYOUT_PREVIEW_STALE' | 'CANVAS_LAYOUT_PREVIEW_MISMATCH',
        readonly revision: number,
    ) {
        super(code)
    }
}

const alignmentOffsets = {
    left: ['x', 'width', 0],
    'center-x': ['x', 'width', 0.5],
    right: ['x', 'width', 1],
    top: ['y', 'height', 0],
    'center-y': ['y', 'height', 0.5],
    bottom: ['y', 'height', 1],
} as const

export const planCanvasAgentLayout = (
    state: CanvasState,
    spec: CanvasAgentLayoutSpec,
): CanvasNode[] => {
    const graph = layoutNodes(state)
    const selected = new Set(spec.nodeIds)

    if (!selected.size)
        throw new Error('CANVAS_LAYOUT_SELECTION_REQUIRED')

    if (selected.size !== spec.nodeIds.length)
        throw new Error('CANVAS_NODE_PATCH_DUPLICATE')

    const nodes = spec.nodeIds.map(id => {
        const node = graph.get(id)

        if (!node)
            throw new Error('CANVAS_NODE_NOT_FOUND')

        if (isCanvasLayoutServerOwned(node.node))
            throw new Error('CANVAS_LAYOUT_SERVER_OWNED')

        if ([...node.ancestors].some(parent => selected.has(parent)))
            throw new Error('CANVAS_LAYOUT_NESTED_SELECTION')

        return node
    })
    const first = nodes[0]!.bounds
    const place = (
        node: LayoutNode,
        position: CanvasNodePosition,
    ): CanvasNode => ({
        ...node.node,
        position: localPosition(node, position),
    })

    if (spec.operation === 'align') {
        const [axis, size, offset] = alignmentOffsets[spec.alignment]
        const anchor = first[axis] + first[size] * offset

        return nodes.map(
            node => place(
                node,
                {
                    ...node.bounds,
                    [axis]: anchor - node.bounds[size] * offset,
                },
            ),
        )
    }

    if (spec.operation === 'distribute') {
        const size = spec.axis === 'x' ? 'width' : 'height'
        let next = first[spec.axis]

        return nodes.map(node => {
            const position = {
                ...node.bounds,
                [spec.axis]: next,
            }
            next += node.bounds[size] + spec.gap

            return place(node, position)
        })
    }

    const widths: number[] = []
    const heights: number[] = []

    for (const [index, { bounds }] of nodes.entries()) {
        const column = index % spec.columns
        const row = Math.floor(index / spec.columns)
        widths[column] = Math.max(widths[column] ?? 0, bounds.width)
        heights[row] = Math.max(heights[row] ?? 0, bounds.height)
    }

    const offsets = (
        sizes: number[],
        origin: number,
    ): number[] => {
        let next = origin

        return sizes.map(size => {
            const position = next
            next += size + spec.gap

            return position
        })
    }
    const columns = offsets(widths, first.x)
    const rows = offsets(heights, first.y)

    return nodes.map(
        (node, index) => place(
            node,
            {
                x: columns[index % spec.columns]!,
                y: rows[Math.floor(index / spec.columns)]!,
            },
        ),
    )
}

export const canvasAgentLayoutPreviewId = (
    workspaceId: string,
    revision: number,
    spec: CanvasAgentLayoutSpec,
    canvasId?: string,
): string => {
    const parameters = spec.operation === 'align'
        ? [spec.alignment]
        : spec.operation === 'distribute'
            ? [spec.axis, spec.gap]
            : [spec.columns, spec.gap]

    return createHash('sha256')
        .update(
            JSON.stringify([workspaceId, canvasId, revision, spec.operation, spec.nodeIds, parameters]),
        )
        .digest('hex')
}
