import {
    describe,
    expect,
    it,
    vi,
} from 'vitest'
import {
    FloatingEndpointMotion,
    type FloatingConnectorBounds,
    type FloatingConnectorPlacement,
} from './floating-endpoint-motion.ts'
import {
    getPerimeterPoint,
    toPerimeterPosition,
    type CanvasEngineRect,
    type FacingConnectorSides,
    type FloatingConnectorAnchor,
} from '../../shared/index.ts'

const bounds: FloatingConnectorBounds = {
    source: {
        x: 0,
        y: 0,
        width: 200,
        height: 100,
    },
    target: {
        x: 500,
        y: 0,
        width: 100,
        height: 100,
    },
}
const horizontal: FacingConnectorSides = {
    source: 'right',
    target: 'left',
}
const vertical: FacingConnectorSides = {
    source: 'bottom',
    target: 'top',
}
const placement = (
    source: FloatingConnectorAnchor,
    target: FloatingConnectorAnchor,
): FloatingConnectorPlacement => ({
    source,
    target,
})
const facingRight = placement(
    {
        side: 'right',
        t: 0.5,
    },
    {
        side: 'left',
        t: 0.5,
    },
)
const facingDown = placement(
    {
        side: 'bottom',
        t: 0.5,
    },
    {
        side: 'top',
        t: 0.5,
    },
)

const pointOf = (
    anchor: FloatingConnectorAnchor,
    rect: CanvasEngineRect,
) => getPerimeterPoint(toPerimeterPosition(anchor.side, anchor.t), rect)

const isOnOutline = (
    anchor: FloatingConnectorAnchor,
    rect: CanvasEngineRect,
): boolean => {
    const point = pointOf(anchor, rect)
    const epsilon = 1e-6
    const left = Math.abs(point.x - rect.x) < epsilon
    const right = Math.abs(point.x - rect.x - rect.width) < epsilon
    const top = Math.abs(point.y - rect.y) < epsilon
    const bottom = Math.abs(point.y - rect.y - rect.height) < epsilon

    return left || right || top || bottom
}

const setup = (options: { reducedMotion?: boolean } = {}) => {
    let time = 0
    let nextFrame = 0
    const frames = new Map<number, FrameRequestCallback>()
    const onFrame = vi.fn()
    const onError = vi.fn()
    const motion = new FloatingEndpointMotion({
        now: () => time,
        requestFrame: callback => {
            frames.set(++nextFrame, callback)

            return nextFrame
        },
        cancelFrame: id => void frames.delete(id),
        prefersReducedMotion: () => options.reducedMotion ?? false,
        onFrame,
        onError,
    })
    const advance = (milliseconds: number) => {
        time += milliseconds

        for (const [id, callback] of Array.from(frames)) {
            frames.delete(id)
            callback(time)
        }
    }

    return {
        motion,
        frames,
        onFrame,
        onError,
        advance,
    }
}

// =============================================================================
// RETARGETING
// =============================================================================

describe('FloatingEndpointMotion retargeting', () => {
    it('places a new edge directly and remembers its sides', () => {
        const {
            motion,
            frames,
        } = setup()
        motion.retarget(
            'edge',
            facingRight,
            horizontal,
            bounds,
            240,
        )

        expect(frames.size).toBe(0)
        expect(motion.sides('edge')).toEqual(horizontal)
        expect(motion.frame('edge', bounds)).toEqual({
            ...facingRight,
            moving: false,
        })
    })

    it('moves a side change around the node outline and lands exactly on the planned anchors', () => {
        const {
            motion,
            frames,
            onFrame,
            advance,
        } = setup()
        motion.retarget(
            'edge',
            facingRight,
            horizontal,
            bounds,
            240,
        )
        motion.retarget(
            'edge',
            facingDown,
            vertical,
            bounds,
            240,
        )

        expect(frames.size).toBe(1)
        expect(motion.sides('edge')).toEqual(vertical)
        const visited = new Set<string>()

        for (let frame = 0; frame < 60; frame++) {
            advance(4)
            const current = motion.frame('edge', bounds)!

            visited.add(current.source.side)
            expect(isOnOutline(current.source, bounds.source)).toBe(true)
            expect(isOnOutline(current.target, bounds.target)).toBe(true)
        }

        advance(400)
        expect(motion.frame('edge', bounds)).toEqual({
            ...facingDown,
            moving: false,
        })
        expect(visited.has('right')).toBe(true)
        expect(visited.has('bottom')).toBe(true)
        expect(visited.has('top')).toBe(false)
        expect(frames.size).toBe(0)
        expect(onFrame.mock.calls.length).toBeGreaterThan(1)
    })

    it('continues from the current position when retargeted in flight', () => {
        const {
            motion,
            advance,
        } = setup()
        motion.retarget(
            'edge',
            facingRight,
            horizontal,
            bounds,
            240,
        )
        motion.retarget(
            'edge',
            facingDown,
            vertical,
            bounds,
            240,
        )
        advance(40)
        const before = pointOf(motion.frame('edge', bounds)!.source, bounds.source)

        motion.retarget(
            'edge',
            placement(
                {
                    side: 'right',
                    t: 0.2,
                },
                {
                    side: 'left',
                    t: 0.2,
                },
            ),
            horizontal,
            bounds,
            240,
        )
        const after = pointOf(motion.frame('edge', bounds)!.source, bounds.source)

        expect(after.x).toBeCloseTo(before.x)
        expect(after.y).toBeCloseTo(before.y)

        for (let step = 0; step < 6; step++) {
            motion.retarget(
                'edge',
                step % 2 === 0 ? facingDown : facingRight,
                step % 2 === 0 ? vertical : horizontal,
                bounds,
                240,
            )
            advance(8)
            const current = motion.frame('edge', bounds)!

            expect(Number.isFinite(current.source.t)).toBe(true)
            expect(isOnOutline(current.source, bounds.source)).toBe(true)
        }

        advance(1000)
        expect(motion.frame('edge', bounds)).toEqual({
            ...facingRight,
            moving: false,
        })
    })

    it('keeps one flight when the same destination is planned again', () => {
        const {
            motion,
            advance,
        } = setup()
        motion.retarget(
            'edge',
            facingRight,
            horizontal,
            bounds,
            240,
        )
        motion.retarget(
            'edge',
            facingDown,
            vertical,
            bounds,
            240,
        )
        advance(120)
        const halfway = motion.frame('edge', bounds)!
        motion.retarget(
            'edge',
            facingDown,
            vertical,
            bounds,
            240,
        )

        expect(motion.frame('edge', bounds)).toEqual(halfway)
        advance(121)
        expect(motion.isMoving('edge')).toBe(false)
    })

    it('follows the node while it moves during a flight', () => {
        const {
            motion,
            advance,
        } = setup()
        motion.retarget(
            'edge',
            facingRight,
            horizontal,
            bounds,
            240,
        )
        motion.retarget(
            'edge',
            facingDown,
            vertical,
            bounds,
            240,
        )
        advance(60)
        const moved = {
            source: {
                ...bounds.source,
                x: 300,
                y: 450,
                width: 260,
            },
            target: bounds.target,
        }

        expect(isOnOutline(motion.frame('edge', moved)!.source, moved.source)).toBe(true)
    })

    it('turns the endpoint direction gradually through a corner', () => {
        const {
            motion,
            advance,
        } = setup()
        const sideNormals = {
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
        motion.retarget(
            'edge',
            facingRight,
            horizontal,
            bounds,
            240,
        )
        motion.retarget(
            'edge',
            facingDown,
            vertical,
            bounds,
            240,
        )
        let previous = sideNormals.right
        let turned = false

        for (let step = 0; step < 260; step++) {
            advance(1)
            const {
                source,
                moving,
            } = motion.frame('edge', bounds)!
            const direction = source.normal ?? sideNormals[source.side]

            turned ||= Boolean(source.normal)
            expect(Math.acos(Math.min(1, previous.x * direction.x + previous.y * direction.y))).toBeLessThan(0.25)
            previous = direction

            if (!moving)
                expect(source.normal).toBeUndefined()
        }

        expect(turned).toBe(true)
        expect(previous).toEqual(sideNormals.bottom)
    })

    it('continues an interrupted corner turn from the direction it shows', () => {
        const {
            motion,
            advance,
        } = setup()
        motion.retarget(
            'edge',
            facingRight,
            horizontal,
            bounds,
            240,
        )
        motion.retarget(
            'edge',
            facingDown,
            vertical,
            bounds,
            240,
        )
        let turning = motion.frame('edge', bounds)!.source

        for (let step = 0; step < 240; step++) {
            if (turning.normal)
                break

            advance(1)
            turning = motion.frame('edge', bounds)!.source
        }

        expect(turning.normal).toBeDefined()
        motion.retarget(
            'edge',
            facingRight,
            horizontal,
            bounds,
            240,
        )
        const reversed = motion.frame('edge', bounds)!.source

        expect(reversed.normal!.x).toBeCloseTo(turning.normal!.x)
        expect(reversed.normal!.y).toBeCloseTo(turning.normal!.y)
        advance(400)
        expect(motion.frame('edge', bounds)).toEqual({
            ...facingRight,
            moving: false,
        })
    })

    it('starts a placed key from its drawn anchors and keeps an existing flight', () => {
        const {
            motion,
            frames,
            advance,
        } = setup()
        motion.place('edge', facingRight, horizontal)

        expect(motion.has('edge')).toBe(true)
        expect(frames.size).toBe(0)
        expect(motion.frame('edge', bounds)).toEqual({
            ...facingRight,
            moving: false,
        })

        motion.retarget(
            'edge',
            facingDown,
            vertical,
            bounds,
            240,
        )
        expect(motion.frame('edge', bounds)!.source).toEqual(facingRight.source)
        advance(60)
        const flying = motion.frame('edge', bounds)

        motion.place('edge', facingRight, horizontal)
        expect(motion.frame('edge', bounds)).toEqual(flying)
    })

    it('settles a flight at its planned anchors', () => {
        const {
            motion,
            advance,
        } = setup()
        motion.retarget(
            'edge',
            facingRight,
            horizontal,
            bounds,
            240,
        )
        motion.retarget(
            'edge',
            facingDown,
            vertical,
            bounds,
            240,
        )
        advance(60)
        motion.settle('edge')

        expect(motion.isMoving('edge')).toBe(false)
        expect(motion.frame('edge', bounds)).toEqual({
            ...facingDown,
            moving: false,
        })
        expect(motion.sides('edge')).toEqual(vertical)
    })

    it.each([
        ['reduced motion', true, 240],
        ['a zero duration', false, 0],
    ] as const)('moves immediately with %s', (_name, reducedMotion, duration) => {
        const {
            motion,
            frames,
        } = setup({ reducedMotion })
        motion.retarget(
            'edge',
            facingRight,
            horizontal,
            bounds,
            duration,
        )
        motion.retarget(
            'edge',
            facingDown,
            vertical,
            bounds,
            duration,
        )

        expect(frames.size).toBe(0)
        expect(motion.frame('edge', bounds)).toEqual({
            ...facingDown,
            moving: false,
        })
    })
})

// =============================================================================
// LIFECYCLE
// =============================================================================

describe('FloatingEndpointMotion lifecycle', () => {
    const startFlight = (motion: FloatingEndpointMotion, key: string) => {
        motion.retarget(
            key,
            facingRight,
            horizontal,
            bounds,
            240,
        )
        motion.retarget(
            key,
            facingDown,
            vertical,
            bounds,
            240,
        )
    }

    it('forgets removed keys and stops its frame when none remain', () => {
        const {
            motion,
            frames,
        } = setup()
        startFlight(motion, 'kept')
        startFlight(motion, 'removed')
        motion.retain(new Set(['kept']))

        expect(motion.sides('removed')).toBeNull()
        expect(motion.frame('removed', bounds)).toBeNull()
        expect(frames.size).toBe(1)

        motion.retain(new Set())
        expect(motion.size).toBe(0)
        expect(frames.size).toBe(0)
    })

    it('cancels pending frames on clear and destroy', () => {
        const {
            motion,
            frames,
            onFrame,
            advance,
        } = setup()
        startFlight(motion, 'edge')
        motion.clear()

        expect(frames.size).toBe(0)
        expect(motion.sides('edge')).toBeNull()

        startFlight(motion, 'edge')
        motion.destroy()
        advance(16)
        expect(frames.size).toBe(0)
        expect(onFrame).not.toHaveBeenCalled()

        startFlight(motion, 'edge')
        expect(motion.size).toBe(0)
        expect(frames.size).toBe(0)
    })

    it('reports a failing frame callback and still finishes the flight', () => {
        const {
            motion,
            frames,
            onFrame,
            onError,
            advance,
        } = setup()
        const error = new Error('draw failed')
        onFrame.mockImplementationOnce(() => {
            throw error
        })
        startFlight(motion, 'edge')
        advance(16)

        expect(onError).toHaveBeenCalledExactlyOnceWith(error)
        advance(400)
        advance(16)
        expect(frames.size).toBe(0)
        expect(motion.isMoving('edge')).toBe(false)
    })
})
