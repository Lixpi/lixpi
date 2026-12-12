import {
    type CanvasEnginePoint,
    type CanvasEngineRect,
} from '../geometry/index.ts'
import {
    type FacingConnectorSide,
    type FacingConnectorSides,
} from './facing-sides.ts'

// Pure geometry for connectors whose endpoints float around their nodes.
// Side selection decides where each endpoint attaches; perimeter positions
// let an animation move an endpoint around the outline instead of across it.

export type FloatingConnectorAnchor = {
    side: FacingConnectorSide
    t: number
}
export type FloatingConnectorSideOptions = {
    // Sides chosen for the previous frame. They are kept until the other axis
    // wins by more than the hysteresis distance.
    previous?: FacingConnectorSides | null
    // World units the competing axis must gain before the sides change.
    hysteresis?: number
}

const opposite: Record<FacingConnectorSide, FacingConnectorSide> = {
    top: 'bottom',
    right: 'left',
    bottom: 'top',
    left: 'right',
}

const sidesFor = (
    horizontal: boolean,
    positive: boolean,
): FacingConnectorSides => {
    const source: FacingConnectorSide = horizontal
        ? positive
            ? 'right'
            : 'left'
        : positive
            ? 'bottom'
            : 'top'

    return {
        source,
        target: opposite[source],
    }
}

const isHorizontalSide = (side: FacingConnectorSide): boolean => side === 'left' || side === 'right'

const isPositiveSide = (side: FacingConnectorSide): boolean => side === 'right' || side === 'bottom'

// Chooses the facing sides along the axis where the rectangles are farther
// apart. The separation on each axis is the empty space between the two
// rectangles; a negative value means their projections overlap. Measuring the
// gap instead of the center offset keeps a wide node from attaching its right
// side to a node that starts underneath it. A tie favors the horizontal axis,
// like getFacingConnectorSides.
export const getFloatingConnectorSides = (
    source: CanvasEngineRect,
    target: CanvasEngineRect,
    options: FloatingConnectorSideOptions = {},
): FacingConnectorSides => {
    const hysteresis = Math.max(0, options.hysteresis ?? 0)
    const dx = target.x + target.width / 2 - source.x - source.width / 2
    const dy = target.y + target.height / 2 - source.y - source.height / 2
    const gapX = Math.abs(dx) - (source.width + target.width) / 2
    const gapY = Math.abs(dy) - (source.height + target.height) / 2
    const previous = options.previous ?? null
    const previousHorizontal = previous ? isHorizontalSide(previous.source) : null
    const horizontal = previousHorizontal === null
        ? gapX >= gapY
        : previousHorizontal
            ? gapY <= gapX + hysteresis
            : gapX > gapY + hysteresis
    const delta = horizontal ? dx : dy
    const positive = previous
        && previousHorizontal === horizontal
        && Math.abs(delta) <= hysteresis
        ? isPositiveSide(previous.source)
        : delta >= 0

    return sidesFor(horizontal, positive)
}

const SIDE_ORDER: readonly FacingConnectorSide[] = [
    'top',
    'right',
    'bottom',
    'left',
]
const PERIMETER_SIDES = SIDE_ORDER.length

const wrap = (
    value: number,
    length: number,
): number => ((value % length) + length) % length

const clampUnit = (value: number): number => Math.max(
    0,
    Math.min(1, value),
)

// A perimeter position runs clockwise from the top-left corner in side units:
// [0, 1) is the top side, [1, 2) right, [2, 3) bottom and [3, 4) left. It is
// independent of the node size, so it stays on the outline while a node moves
// or resizes during an animation.
export const toPerimeterPosition = (
    side: FacingConnectorSide,
    t: number,
): number => {
    const along = clampUnit(t)

    switch (side) {
        case 'top':
            return along
        case 'right':
            return 1 + along
        case 'bottom':
            return 2 + (1 - along)
        case 'left':
            return wrap(3 + (1 - along), PERIMETER_SIDES)
    }
}

export const fromPerimeterPosition = (position: number): FloatingConnectorAnchor => {
    const wrapped = wrap(position, PERIMETER_SIDES)
    const index = Math.min(
        PERIMETER_SIDES - 1,
        Math.floor(wrapped),
    )
    const along = wrapped - index

    return {
        side: SIDE_ORDER[index]!,
        t: index < 2 ? along : 1 - along,
    }
}

// Shortest distance between two perimeter positions, in side units.
export const getPerimeterPositionGap = (
    a: number,
    b: number,
): number => {
    const forward = wrap(b - a, PERIMETER_SIDES)

    return Math.min(forward, PERIMETER_SIDES - forward)
}

const sideLengths = (rect: CanvasEngineRect): readonly number[] => [
    Math.max(0, rect.width),
    Math.max(0, rect.height),
    Math.max(0, rect.width),
    Math.max(0, rect.height),
]

export const getPerimeterLength = (rect: CanvasEngineRect): number => 2 * (Math.max(0, rect.width) + Math.max(0, rect.height))

// World distance travelled clockwise from the top-left corner.
export const getPerimeterArc = (
    position: number,
    rect: CanvasEngineRect,
): number => {
    const lengths = sideLengths(rect)
    const wrapped = wrap(position, PERIMETER_SIDES)
    const index = Math.min(
        PERIMETER_SIDES - 1,
        Math.floor(wrapped),
    )
    let arc = 0

    for (let side = 0; side < index; side++)
        arc += lengths[side]!

    return arc + (wrapped - index) * lengths[index]!
}

export const getPerimeterPositionAtArc = (
    arc: number,
    rect: CanvasEngineRect,
): number => {
    const total = getPerimeterLength(rect)

    if (total <= 0)
        return 0

    const lengths = sideLengths(rect)
    let remaining = wrap(arc, total)

    for (let side = 0; side < PERIMETER_SIDES; side++) {
        const length = lengths[side]!

        if (
            length > 0
            && remaining <= length
        )
            return side + remaining / length

        remaining -= length
    }

    return 0
}

export const getPerimeterPoint = (
    position: number,
    rect: CanvasEngineRect,
): CanvasEnginePoint => {
    const {
        side,
        t,
    } = fromPerimeterPosition(position)

    switch (side) {
        case 'top':
            return {
                x: rect.x + rect.width * t,
                y: rect.y,
            }
        case 'right':
            return {
                x: rect.x + rect.width,
                y: rect.y + rect.height * t,
            }
        case 'bottom':
            return {
                x: rect.x + rect.width * t,
                y: rect.y + rect.height,
            }
        case 'left':
            return {
                x: rect.x,
                y: rect.y + rect.height * t,
            }
    }
}

// Within this share of the perimeter, both ways around count as equal.
const NEAR_TIE_SHARE = 0.1

// Returns 1 to travel clockwise and -1 to travel counterclockwise. The shorter
// way wins. When both ways are about equally long, such as moving from one
// side to the opposite side, the endpoint passes the side nearer `toward`, so
// it swings around the part of the node that faces the other node.
export const choosePerimeterDirection = (
    from: number,
    to: number,
    rect: CanvasEngineRect,
    toward?: CanvasEnginePoint,
): 1 | -1 => {
    const total = getPerimeterLength(rect)

    if (total <= 0)
        return 1

    const start = getPerimeterArc(from, rect)
    const forward = wrap(getPerimeterArc(to, rect) - start, total)
    const backward = total - forward

    if (
        toward
        && forward > 0
        && Math.abs(forward - backward) <= total * NEAR_TIE_SHARE
    ) {
        const distance = (point: CanvasEnginePoint) => Math.hypot(point.x - toward.x, point.y - toward.y)
        const forwardMiddle = getPerimeterPoint(
            getPerimeterPositionAtArc(start + forward / 2, rect),
            rect,
        )
        const backwardMiddle = getPerimeterPoint(
            getPerimeterPositionAtArc(start - backward / 2, rect),
            rect,
        )

        return distance(forwardMiddle) <= distance(backwardMiddle) ? 1 : -1
    }

    return forward <= backward ? 1 : -1
}

export type PerimeterMotionPath = {
    from: number
    to: number
    direction: 1 | -1
    // Direction shown when this motion started, such as a turn interrupted by
    // a retarget. It eases into the path's own direction.
    startNormal?: CanvasEnginePoint
}

const SIDE_NORMALS: Record<FacingConnectorSide, CanvasEnginePoint> = {
    top: {
        x: 0,
        y: -1,
    },
    right: {
        x: 1,
        y: 0,
    },
    bottom: {
        x: 0,
        y: 1,
    },
    left: {
        x: -1,
        y: 0,
    },
}

const travelledArc = (
    start: number,
    arc: number,
    total: number,
    direction: 1 | -1,
): number => (direction === 1 ? wrap(arc - start, total) : wrap(start - arc, total))

const blendNormals = (
    from: CanvasEnginePoint,
    to: CanvasEnginePoint,
    progress: number,
): CanvasEnginePoint => {
    const x = from.x + (to.x - from.x) * progress
    const y = from.y + (to.y - from.y) * progress
    const length = Math.hypot(x, y)

    return length > 1e-9
        ? {
            x: x / length,
            y: y / length,
        }
        : to
}

// The outward direction of an endpoint moving along the outline. A side's
// normal points straight out, so passing a corner would turn the connector
// end by 90 degrees at once. Within `radius` world units of each corner the
// motion crosses, the direction turns gradually from the side it leaves to
// the side it enters. The turn never extends past the start or end of the
// motion, so the last frame uses the plain side normal, and so does the first
// unless the path has a start normal. Returns null wherever the side normal
// applies.
export const getPerimeterMotionNormal = (
    path: PerimeterMotionPath,
    position: number,
    rect: CanvasEngineRect,
    radius: number,
): CanvasEnginePoint | null => {
    const total = getPerimeterLength(rect)
    const corner = getCornerTurnNormal(
        path,
        position,
        rect,
        radius,
    )

    if (
        !path.startNormal
        || total <= 0
        || !(radius > 0)
    )
        return corner

    const start = getPerimeterArc(path.from, rect)
    const span = Math.min(
        radius,
        travelledArc(
            start,
            getPerimeterArc(path.to, rect),
            total,
            path.direction,
        ),
    )
    const travelled = travelledArc(
        start,
        getPerimeterArc(position, rect),
        total,
        path.direction,
    )

    if (
        !(span > 0)
        || travelled >= span
    )
        return corner

    return blendNormals(
        path.startNormal,
        corner ?? SIDE_NORMALS[fromPerimeterPosition(position).side],
        travelled / span,
    )
}

const getCornerTurnNormal = (
    path: PerimeterMotionPath,
    position: number,
    rect: CanvasEngineRect,
    radius: number,
): CanvasEnginePoint | null => {
    const total = getPerimeterLength(rect)

    if (
        total <= 0
        || !(radius > 0)
    )
        return null

    const lengths = sideLengths(rect)
    const start = getPerimeterArc(path.from, rect)
    const distance = travelledArc(
        start,
        getPerimeterArc(path.to, rect),
        total,
        path.direction,
    )
    const travelled = travelledArc(
        start,
        getPerimeterArc(position, rect),
        total,
        path.direction,
    )
    let cornerArc = 0

    // Corner `corner` starts side `corner`; the side before it ends there.
    for (let corner = 0; corner < PERIMETER_SIDES; corner++) {
        const before = (corner + PERIMETER_SIDES - 1) % PERIMETER_SIDES
        const reached = travelledArc(
            start,
            cornerArc,
            total,
            path.direction,
        )
        const span = Math.min(
            radius,
            reached,
            distance - reached,
            lengths[before]! / 2,
            lengths[corner]! / 2,
        )
        cornerArc += lengths[corner]!

        if (
            !(span > 0)
            || Math.abs(travelled - reached) >= span
        )
            continue

        return blendNormals(
            SIDE_NORMALS[SIDE_ORDER[path.direction === 1 ? before : corner]!],
            SIDE_NORMALS[SIDE_ORDER[path.direction === 1 ? corner : before]!],
            (travelled - reached + span) / (2 * span),
        )
    }

    return null
}

// Moves along the outline of `rect` from one perimeter position to another in
// the given direction. Progress is measured in world distance, so the endpoint
// keeps an even speed across long and short sides.
export const interpolatePerimeterPosition = (
    from: number,
    to: number,
    progress: number,
    rect: CanvasEngineRect,
    direction: 1 | -1,
): number => {
    if (progress <= 0)
        return wrap(from, PERIMETER_SIDES)

    if (progress >= 1)
        return wrap(to, PERIMETER_SIDES)

    const total = getPerimeterLength(rect)

    if (total <= 0)
        return wrap(to, PERIMETER_SIDES)

    const start = getPerimeterArc(from, rect)
    const end = getPerimeterArc(to, rect)
    const distance = direction === 1
        ? wrap(end - start, total)
        : -wrap(start - end, total)

    return getPerimeterPositionAtArc(start + distance * progress, rect)
}
