import {
    easeHover,
    type EasingFunction,
} from '@lixpi/ui-primitives/animation'
import {
    choosePerimeterDirection,
    fromPerimeterPosition,
    getPerimeterMotionNormal,
    getPerimeterPositionGap,
    interpolatePerimeterPosition,
    toPerimeterPosition,
    type CanvasEnginePoint,
    type CanvasEngineRect,
    type FacingConnectorSides,
    type FloatingConnectorAnchor,
} from '../../shared/index.ts'

export type FloatingConnectorPlacement = {
    source: FloatingConnectorAnchor
    target: FloatingConnectorAnchor
}
export type FloatingConnectorBounds = {
    source: CanvasEngineRect
    target: CanvasEngineRect
}
export type FloatingConnectorFrameAnchor = FloatingConnectorAnchor & {
    // Outward direction while the endpoint turns around a corner. Absent
    // where the side normal applies.
    normal?: CanvasEnginePoint
}
export type FloatingConnectorFrame = {
    source: FloatingConnectorFrameAnchor
    target: FloatingConnectorFrameAnchor
    // True while either endpoint is between its previous and planned anchor.
    moving: boolean
}
export type FloatingEndpointMotionOptions = {
    now: () => number
    requestFrame: (callback: FrameRequestCallback) => number
    cancelFrame: (id: number) => void
    // Runs once per animation frame while an endpoint moves, and once more
    // after the last one arrives.
    onFrame: () => void
    onError: (error: unknown) => void
    prefersReducedMotion?: () => boolean
    easing?: EasingFunction
}

type EndpointTrack = {
    // The planned anchor, returned exactly once the endpoint arrives.
    anchor: FloatingConnectorAnchor
    from: number
    to: number
    direction: 1 | -1
    // Direction shown when a retarget interrupted a turn around a corner.
    startNormal?: CanvasEnginePoint
    startedAt: number
    duration: number
}
type EdgeTrack = {
    sides: FacingConnectorSides
    source: EndpointTrack
    target: EndpointTrack
}

const POSITION_EPSILON = 1e-6
// World distance on each side of a corner over which a moving endpoint turns
// from one side's direction to the next.
const CORNER_TURN_DISTANCE = 24

const settledTrack = (
    anchor: FloatingConnectorAnchor,
    now: number,
): EndpointTrack => {
    const position = toPerimeterPosition(anchor.side, anchor.t)

    return {
        anchor: { ...anchor },
        from: position,
        to: position,
        direction: 1,
        startedAt: now,
        duration: 0,
    }
}

const centerOf = (rect: CanvasEngineRect): CanvasEnginePoint => ({
    x: rect.x + rect.width / 2,
    y: rect.y + rect.height / 2,
})

// Owns the animated position of floating connector endpoints and the side
// memory used for hysteresis. Positions move along each node's outline in
// perimeter units, so an endpoint going around a corner stays on the node
// edge and never cuts through the node body. Retargeting starts from the
// endpoint's current place, so rapid changes during a drag do not jump.
export class FloatingEndpointMotion {
    private readonly tracks = new Map<string, EdgeTrack>()
    private readonly easing: EasingFunction
    private frameId: number | null = null
    private destroyed = false

    constructor(private readonly options: FloatingEndpointMotionOptions) {
        this.easing = options.easing ?? easeHover
    }

    get size(): number {
        return this.tracks.size
    }

    sides(key: string): FacingConnectorSides | null {
        const sides = this.tracks.get(key)?.sides

        return sides ? { ...sides } : null
    }

    has(key: string): boolean {
        return this.tracks.has(key)
    }

    // Starts tracking a key at the anchors where it is drawn now, such as the
    // fixed ports of an edge that starts floating, so the next retarget moves
    // from there. A key that is already tracked keeps its motion.
    place(
        key: string,
        placement: FloatingConnectorPlacement,
        sides: FacingConnectorSides,
    ): void {
        if (
            this.destroyed
            || this.tracks.has(key)
        )
            return

        const now = this.options.now()

        this.tracks.set(
            key,
            {
                sides: { ...sides },
                source: settledTrack(placement.source, now),
                target: settledTrack(placement.target, now),
            },
        )
    }

    // Ends a key's motion at its planned anchors.
    settle(key: string): void {
        const track = this.tracks.get(key)

        if (!track)
            return

        const now = this.options.now()

        this.tracks.set(
            key,
            {
                sides: track.sides,
                source: settledTrack(track.source.anchor, now),
                target: settledTrack(track.target.anchor, now),
            },
        )
    }

    retarget(
        key: string,
        placement: FloatingConnectorPlacement,
        sides: FacingConnectorSides,
        bounds: FloatingConnectorBounds,
        duration: number,
    ): void {
        if (this.destroyed)
            return

        const now = this.options.now()
        const animated = duration > 0
            && Number.isFinite(duration)
            && !(this.options.prefersReducedMotion?.() ?? false)
        const span = animated ? duration : 0
        const previous = this.tracks.get(key)

        this.tracks.set(
            key,
            {
                sides: { ...sides },
                source: this.retargetEndpoint(
                    previous?.source,
                    placement.source,
                    bounds.source,
                    centerOf(bounds.target),
                    now,
                    span,
                ),
                target: this.retargetEndpoint(
                    previous?.target,
                    placement.target,
                    bounds.target,
                    centerOf(bounds.source),
                    now,
                    span,
                ),
            },
        )

        if (this.isMoving(key))
            this.schedule()
    }

    // The anchors to draw now. Null means the key has no floating state.
    frame(
        key: string,
        bounds: FloatingConnectorBounds,
    ): FloatingConnectorFrame | null {
        const track = this.tracks.get(key)

        if (!track)
            return null

        const now = this.options.now()
        const source = this.display(
            track.source,
            bounds.source,
            now,
        )
        const target = this.display(
            track.target,
            bounds.target,
            now,
        )

        return {
            source: source.anchor,
            target: target.anchor,
            moving: source.moving || target.moving,
        }
    }

    isMoving(key: string): boolean {
        const track = this.tracks.get(key)

        if (!track)
            return false

        const now = this.options.now()

        return this.progress(track.source, now) < 1 || this.progress(track.target, now) < 1
    }

    // Forgets every key that is not drawn anymore, such as a removed edge.
    retain(keys: ReadonlySet<string>): void {
        for (const key of Array.from(
            this.tracks.keys(),
        ))
            if (!keys.has(key))
                this.tracks.delete(key)

        if (this.tracks.size === 0)
            this.cancel()
    }

    clear(): void {
        this.tracks.clear()
        this.cancel()
    }

    destroy(): void {
        if (this.destroyed)
            return

        this.destroyed = true
        this.clear()
    }

    private retargetEndpoint(
        track: EndpointTrack | undefined,
        anchor: FloatingConnectorAnchor,
        rect: CanvasEngineRect,
        toward: CanvasEnginePoint,
        now: number,
        duration: number,
    ): EndpointTrack {
        const to = toPerimeterPosition(anchor.side, anchor.t)

        if (
            !track
            || duration <= 0
        )
            return settledTrack(anchor, now)

        // The same destination keeps its flight instead of restarting it.
        if (getPerimeterPositionGap(track.to, to) <= POSITION_EPSILON)
            return {
                ...track,
                anchor: { ...anchor },
            }

        const from = this.position(
            track,
            rect,
            now,
        )

        if (getPerimeterPositionGap(from, to) <= POSITION_EPSILON)
            return settledTrack(anchor, now)

        // A retarget during a corner turn continues from the direction shown.
        const startNormal = this.progress(track, now) < 1
            ? getPerimeterMotionNormal(
                track,
                from,
                rect,
                CORNER_TURN_DISTANCE,
            )
            : null

        return {
            anchor: { ...anchor },
            from,
            to,
            direction: choosePerimeterDirection(
                from,
                to,
                rect,
                toward,
            ),
            ...(startNormal ? { startNormal } : {}),
            startedAt: now,
            duration,
        }
    }

    private progress(
        track: EndpointTrack,
        now: number,
    ): number {
        if (track.duration <= 0)
            return 1

        return Math.max(
            0,
            Math.min(1, (now - track.startedAt) / track.duration),
        )
    }

    private position(
        track: EndpointTrack,
        rect: CanvasEngineRect,
        now: number,
    ): number {
        const progress = this.progress(track, now)

        if (progress >= 1)
            return track.to

        return interpolatePerimeterPosition(
            track.from,
            track.to,
            this.easing(progress),
            rect,
            track.direction,
        )
    }

    private display(
        track: EndpointTrack,
        rect: CanvasEngineRect,
        now: number,
    ): {
        anchor: FloatingConnectorFrameAnchor
        moving: boolean
    } {
        if (this.progress(track, now) >= 1)
            return {
                anchor: { ...track.anchor },
                moving: false,
            }

        const position = this.position(
            track,
            rect,
            now,
        )
        const normal = getPerimeterMotionNormal(
            track,
            position,
            rect,
            CORNER_TURN_DISTANCE,
        )

        return {
            anchor: {
                ...fromPerimeterPosition(position),
                ...(normal ? { normal } : {}),
            },
            moving: true,
        }
    }

    private anyMoving(): boolean {
        for (const key of this.tracks.keys())
            if (this.isMoving(key))
                return true

        return false
    }

    private schedule(): void {
        if (
            this.frameId !== null
            || this.destroyed
        )
            return

        this.frameId = this.options.requestFrame(this.tick)
    }

    private cancel(): void {
        if (this.frameId === null)
            return

        this.options.cancelFrame(this.frameId)
        this.frameId = null
    }

    private tick = (): void => {
        this.frameId = null

        if (this.destroyed)
            return

        // A frame drawn mid-flight is followed by another one, so the last
        // frame always shows the planned anchors.
        const moving = this.anyMoving()

        try {
            this.options.onFrame()
        } catch (error) {
            this.options.onError(error)
        }

        if (
            moving
            && !this.destroyed
        )
            this.schedule()
    }
}
