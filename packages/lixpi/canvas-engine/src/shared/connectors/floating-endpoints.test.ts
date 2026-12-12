import {
    describe,
    expect,
    it,
} from 'vitest'
import {
    choosePerimeterDirection,
    fromPerimeterPosition,
    getFloatingConnectorSides,
    getPerimeterArc,
    getPerimeterLength,
    getPerimeterMotionNormal,
    getPerimeterPoint,
    getPerimeterPositionAtArc,
    getPerimeterPositionGap,
    interpolatePerimeterPosition,
    toPerimeterPosition,
} from './floating-endpoints.ts'
import { getFacingConnectorSides } from './facing-sides.ts'
import {
    type CanvasEnginePoint,
    type CanvasEngineRect,
} from '../geometry/index.ts'

const rect = (
    x: number,
    y: number,
    width = 100,
    height = 100,
): CanvasEngineRect => ({
    x,
    y,
    width,
    height,
})

const isOnOutline = (
    point: CanvasEnginePoint,
    bounds: CanvasEngineRect,
): boolean => {
    const epsilon = 1e-6
    const insideX = point.x >= bounds.x - epsilon && point.x <= bounds.x + bounds.width + epsilon
    const insideY = point.y >= bounds.y - epsilon && point.y <= bounds.y + bounds.height + epsilon
    const onVertical = Math.abs(point.x - bounds.x) < epsilon || Math.abs(point.x - bounds.x - bounds.width) < epsilon
    const onHorizontal = Math.abs(point.y - bounds.y) < epsilon || Math.abs(point.y - bounds.y - bounds.height) < epsilon

    return insideX && insideY && (onVertical || onHorizontal)
}

// =============================================================================
// SIDE SELECTION
// =============================================================================

describe('getFloatingConnectorSides', () => {
    const source = rect(0, 0)

    it.each([
        ['east', rect(300, 0), 'right', 'left'],
        ['south-east', rect(250, 400), 'bottom', 'top'],
        ['south', rect(0, 300), 'bottom', 'top'],
        ['south-west', rect(-400, 250), 'left', 'right'],
        ['west', rect(-300, 0), 'left', 'right'],
        ['north-west', rect(-250, -400), 'top', 'bottom'],
        ['north', rect(0, -300), 'top', 'bottom'],
        ['north-east', rect(400, -250), 'right', 'left'],
    ] as const)('faces a node to the %s', (_name, target, sourceSide, targetSide) => {
        expect(getFloatingConnectorSides(source, target)).toEqual({
            source: sourceSide,
            target: targetSide,
        })
    })

    it('uses the gap between nodes so a wide node does not attach beside a node below it', () => {
        const wide = rect(0, 0, 400, 50)
        const below = rect(300, 100)

        expect(getFacingConnectorSides(wide, below).source).toBe('right')
        expect(getFloatingConnectorSides(wide, below)).toEqual({
            source: 'bottom',
            target: 'top',
        })
    })

    it('prefers horizontal sides on an exact diagonal', () => {
        expect(getFloatingConnectorSides(source, rect(200, 200))).toEqual({
            source: 'right',
            target: 'left',
        })
    })

    it('keeps the previous sides until the other axis wins by more than the hysteresis', () => {
        const previous = {
            source: 'right',
            target: 'left',
        } as const
        const slightlyLower = rect(200, 210)
        const clearlyLower = rect(200, 240)

        expect(getFloatingConnectorSides(source, slightlyLower).source).toBe('bottom')
        expect(getFloatingConnectorSides(
            source,
            slightlyLower,
            {
                previous,
                hysteresis: 24,
            },
        )).toEqual(previous)
        expect(getFloatingConnectorSides(
            source,
            clearlyLower,
            {
                previous,
                hysteresis: 24,
            },
        )).toEqual({
            source: 'bottom',
            target: 'top',
        })
    })

    it('keeps the previous direction while overlapping nodes swap centers within the hysteresis', () => {
        const previous = {
            source: 'right',
            target: 'left',
        } as const
        const overlapping = rect(-10, 0)

        expect(getFloatingConnectorSides(source, overlapping).source).toBe('left')
        expect(getFloatingConnectorSides(
            source,
            overlapping,
            {
                previous,
                hysteresis: 24,
            },
        )).toEqual(previous)
    })
})

// =============================================================================
// PERIMETER POSITIONS
// =============================================================================

describe('perimeter positions', () => {
    it.each([
        ['top', 0.25],
        ['right', 0.4],
        ['bottom', 0.7],
        ['left', 0.6],
    ] as const)('round-trips a %s anchor', (side, t) => {
        const anchor = fromPerimeterPosition(toPerimeterPosition(side, t))

        expect(anchor.side).toBe(side)
        expect(anchor.t).toBeCloseTo(t)
    })

    it('runs clockwise so corners shared by two sides map to the same point', () => {
        const bounds = rect(10, 20, 200, 100)
        const corners = [
            [toPerimeterPosition('top', 1), toPerimeterPosition('right', 0)],
            [toPerimeterPosition('right', 1), toPerimeterPosition('bottom', 1)],
            [toPerimeterPosition('bottom', 0), toPerimeterPosition('left', 1)],
            [toPerimeterPosition('left', 0), toPerimeterPosition('top', 0)],
        ]

        for (const [a, b] of corners) {
            expect(getPerimeterPositionGap(a!, b!)).toBeCloseTo(0)
            expect(getPerimeterPoint(a!, bounds)).toEqual(getPerimeterPoint(b!, bounds))
        }
    })

    it('converts between perimeter positions and world arc length', () => {
        const bounds = rect(0, 0, 200, 100)

        expect(getPerimeterLength(bounds)).toBe(600)
        expect(getPerimeterArc(toPerimeterPosition('right', 0.5), bounds)).toBe(250)
        expect(getPerimeterArc(toPerimeterPosition('left', 0.5), bounds)).toBe(550)

        for (const arc of [0, 120, 250, 330, 599])
            expect(getPerimeterArc(getPerimeterPositionAtArc(arc, bounds), bounds)).toBeCloseTo(arc)
    })

    it('measures the shortest gap across the start of the perimeter', () => {
        expect(getPerimeterPositionGap(3.9, 0.1)).toBeCloseTo(0.2)
        expect(getPerimeterPositionGap(1, 3)).toBe(2)
    })
})

// =============================================================================
// PERIMETER MOTION
// =============================================================================

describe('perimeter interpolation', () => {
    const bounds = rect(100, 100, 300, 100)

    it('takes the shorter way around the node', () => {
        const from = toPerimeterPosition('right', 0.5)

        expect(choosePerimeterDirection(
            from,
            toPerimeterPosition('bottom', 0.9),
            bounds,
        )).toBe(1)
        expect(choosePerimeterDirection(
            from,
            toPerimeterPosition('top', 0.9),
            bounds,
        )).toBe(-1)
    })

    it('passes the side nearer the other node when both ways are about equal', () => {
        const from = toPerimeterPosition('right', 0.5)
        const to = toPerimeterPosition('left', 0.5)

        expect(choosePerimeterDirection(
            from,
            to,
            bounds,
            {
                x: 250,
                y: 600,
            },
        )).toBe(1)
        expect(choosePerimeterDirection(
            from,
            to,
            bounds,
            {
                x: 250,
                y: -400,
            },
        )).toBe(-1)
    })

    it('stays on the outline and keeps an even world speed while going around corners', () => {
        const from = toPerimeterPosition('right', 0.5)
        const to = toPerimeterPosition('left', 0.5)
        const direction = choosePerimeterDirection(
            from,
            to,
            bounds,
            {
                x: 250,
                y: 600,
            },
        )
        const start = getPerimeterArc(from, bounds)
        const sides = new Set<string>()

        for (let step = 0; step <= 20; step++) {
            const progress = step / 20
            const position = interpolatePerimeterPosition(
                from,
                to,
                progress,
                bounds,
                direction,
            )
            sides.add(fromPerimeterPosition(position).side)

            expect(isOnOutline(getPerimeterPoint(position, bounds), bounds)).toBe(true)
            expect(getPerimeterArc(position, bounds) - start).toBeCloseTo(400 * progress)
        }

        expect(Array.from(sides)).toEqual(['right', 'bottom', 'left'])
        expect(fromPerimeterPosition(interpolatePerimeterPosition(
            from,
            to,
            1,
            bounds,
            direction,
        ))).toEqual(fromPerimeterPosition(to))
    })

    it('wraps through the top-left corner in the counterclockwise direction', () => {
        const from = toPerimeterPosition('top', 0.1)
        const to = toPerimeterPosition('left', 0.4)
        const direction = choosePerimeterDirection(from, to, bounds)
        const middle = interpolatePerimeterPosition(
            from,
            to,
            0.5,
            bounds,
            direction,
        )

        expect(direction).toBe(-1)
        expect(isOnOutline(getPerimeterPoint(middle, bounds), bounds)).toBe(true)
        expect(getPerimeterPoint(middle, bounds).x).toBeLessThanOrEqual(130)
        expect(getPerimeterPoint(middle, bounds).y).toBeLessThanOrEqual(160)
    })
})

// =============================================================================
// CORNER DIRECTION
// =============================================================================

describe('getPerimeterMotionNormal', () => {
    const bounds = rect(0, 0, 200, 100)
    const sideNormal = (position: number): CanvasEnginePoint => {
        const side = fromPerimeterPosition(position).side

        return {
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
        }[side]
    }
    const sample = (
        from: number,
        to: number,
        direction: 1 | -1,
    ) => Array.from(
        { length: 201 },
        (_, step) => {
            const position = interpolatePerimeterPosition(
                from,
                to,
                step / 200,
                bounds,
                direction,
            )

            return {
                position,
                normal: getPerimeterMotionNormal(
                    {
                        from,
                        to,
                        direction,
                    },
                    position,
                    bounds,
                    24,
                ),
            }
        },
    )

    it('turns gradually through each crossed corner and uses side normals at both ends', () => {
        const from = toPerimeterPosition('right', 0.5)
        const to = toPerimeterPosition('bottom', 0.5)
        const samples = sample(from, to, 1)
        const directions = samples.map(({
            position,
            normal,
        }) => normal ?? sideNormal(position))

        expect(samples[0]!.normal).toBeNull()
        expect(samples.at(-1)!.normal).toBeNull()

        for (let index = 1; index < directions.length; index++) {
            const previous = directions[index - 1]!
            const current = directions[index]!

            expect(Math.hypot(current.x, current.y)).toBeCloseTo(1)
            expect(Math.acos(Math.min(1, previous.x * current.x + previous.y * current.y))).toBeLessThan(0.1)
        }

        // At the corner itself the end points diagonally out of the node.
        const corner = getPerimeterMotionNormal(
            {
                from,
                to,
                direction: 1,
            },
            2,
            bounds,
            24,
        )
        expect(corner!.x).toBeCloseTo(Math.SQRT1_2)
        expect(corner!.y).toBeCloseTo(Math.SQRT1_2)
    })

    it('turns counterclockwise through two corners without overlapping turns', () => {
        const samples = sample(toPerimeterPosition('right', 0.2), toPerimeterPosition('left', 0.2), -1)
        const turning = samples.filter(({ normal }) => normal)

        expect(turning.length).toBeGreaterThan(0)
        expect(samples.some(({ position }) => fromPerimeterPosition(position).side === 'top')).toBe(true)

        for (let index = 1; index < samples.length; index++) {
            const previous = samples[index - 1]!.normal ?? sideNormal(samples[index - 1]!.position)
            const current = samples[index]!.normal ?? sideNormal(samples[index]!.position)

            expect(Math.acos(Math.min(1, previous.x * current.x + previous.y * current.y))).toBeLessThan(0.2)
        }
    })

    it('does not turn when the motion stays on one side or ends at a corner', () => {
        const along = sample(toPerimeterPosition('top', 0.2), toPerimeterPosition('top', 0.8), 1)
        const toCorner = sample(toPerimeterPosition('top', 0.5), 1, 1)

        expect(along.every(({ normal }) => normal === null)).toBe(true)
        expect(toCorner.every(({ normal }) => normal === null)).toBe(true)
        expect(getPerimeterMotionNormal(
            {
                from: 0.5,
                to: 1.5,
                direction: 1,
            },
            1,
            rect(0, 0, 0, 0),
            24,
        )).toBeNull()
    })
})
