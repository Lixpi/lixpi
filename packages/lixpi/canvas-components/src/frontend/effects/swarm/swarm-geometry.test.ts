import {
    describe,
    expect,
    it,
} from 'vitest'
import {
    connectionPoint,
    createRibbon,
    haloRing,
    leaderRing,
    orbitAngle,
    outerEdge,
    prepareSwarm,
    sparkPosition,
    swarmDuration,
    swarmFrame,
    traceRibbon,
    type SwarmSequence,
} from './swarm-geometry.ts'
import { createRipple, rippleMotion } from './swarm-ripples.ts'
import { iconScale } from './swarm-textures.ts'

const sequence: SwarmSequence = {
    agents: [
        {
            icon: 'A',
            color: '#ff8844',
            enter: 0,
            fan: {
                x: -300,
                y: 0,
            },
            expanded: {
                x: -400,
                y: 0,
            },
        },
        {
            icon: 'B',
            color: '#aaccff',
            enter: 0.4,
            fan: {
                x: 300,
                y: 200,
            },
            expanded: {
                x: 200,
                y: 180,
            },
        },
        {
            icon: 'C',
            color: '#ffaacc',
            enter: 0.7,
            fan: {
                x: 230,
                y: -180,
            },
            expanded: {
                x: 0,
                y: -200,
            },
        },
    ],
    handoffs: [
        {
            at: 3.3,
            leader: 2,
        },
        {
            at: 5.6,
            leader: 0,
        },
    ],
}

describe('swarm animation', () => {
    it('fits diagonals and round icons to the same radius inside unchanged rings', () => {
        const size = 256

        for (const [x, y] of [[125, 0], [125, 106], [118, 67]]) {
            const data = new Uint8ClampedArray(size * size * 4)
            data[4 * ((128 + y) * size + 128 + x) + 3] = 255
            const scale = iconScale({
                width: size,
                getContext: () => ({ getImageData: () => ({ data }) }),
            } as unknown as OffscreenCanvas)
            expect(scale).toBeLessThan(2)
            expect(Math.hypot(x + 0.5, y + 0.5) * scale / size).toBeCloseTo(0.91)
        }
    })

    it('reveals the fan and keeps the same icons through every handoff', () => {
        const first = swarmFrame(sequence, 0.3)
        expect(first.nodes.map(node => node.opacity)).toEqual([1, 0, 0])
        expect(first.links.every(link => link.opacity === 0)).toBe(true)
        const fan = swarmFrame(sequence, 1.28)
        expect(fan.nodes.map(node => node.opacity)).toEqual([1, 1, 1])
        expect(fan.links.map(link => link.opacity)).toEqual([0, 1, 1])
        expect(fan.orbit).toEqual(sequence.agents[0].fan)
        expect(fan.radius).toBe(56)
    })

    it('passes the ring to the next agent and redraws links from it', () => {
        const start = swarmFrame(sequence, 3.3)
        expect(start.orbit).toEqual(sequence.agents[0].expanded)
        expect(start.links.map(link => link.opacity)).toEqual([0, 1, 1])
        const middle = swarmFrame(sequence, 3.4)
        // The ring bows above the straight path and covers most of the
        // distance in the first half, leaving the rest for a soft landing.
        expect(middle.orbit.y).toBeLessThan(-130)
        expect(swarmFrame(sequence, 3.49).orbit.x).toBeGreaterThan(-100)
        expect(swarmFrame(sequence, 3.69).orbit).toEqual(sequence.agents[2].expanded)
        expect(middle.links.every(link => link.progress === 1)).toBe(true)
        const source = middle.orbit
        const destination = middle.nodes[0]
        const {
            from,
            to,
        } = middle.links[0]
        expect(Math.hypot(from.x - source.x, from.y - source.y)).toBeGreaterThan(middle.radius)
        expect(Math.hypot(to.x - destination.x, to.y - destination.y)).toBeGreaterThan(destination.radius)
        const settled = swarmFrame(sequence, 4)
        expect(settled.orbit).toEqual(sequence.agents[2].expanded)
        expect(settled.links.map(link => link.opacity)).toEqual([1, 1, 0])
        expect(settled.nodes.map(node => node.radius)).toEqual([38, 38, 48])
        expect(swarmFrame(sequence, 6.2).orbit).toEqual(sequence.agents[0].expanded)
    })

    it('can sweep around a skipped follower without dropping its connection', () => {
        const skip = {
            ...sequence,
            agents: sequence.agents.map((agent, index) => ({
                ...agent,
                expanded: {
                    x: (index - 1) * 400,
                    y: index === 1 ? -124 : 0,
                },
            })),
            handoffs: [{
                at: 3.3,
                leader: 2,
                reverseArc: true,
            }],
        }

        for (let i = 0; i <= 48; i++) {
            const frame = swarmFrame(skip, 3.3 + i / 120)
            expect(frame.links[1].opacity).toBe(1)
        }

        expect(swarmFrame(skip, 3.4).orbit.y).toBeGreaterThan(0)
        expect(swarmFrame(skip, 3.7).orbit).toEqual(skip.agents[2].expanded)
    })

    it('returns to the opening layout and holds it after the last handoff', () => {
        const end = swarmFrame(sequence, swarmDuration(sequence))
        expect(end.leader).toBe(0)
        expect(end.radius).toBe(56)
        expect(end.orbit).toEqual(sequence.agents[0].fan)
        expect(end.nodes.map(node => node.opacity)).toEqual([1, 1, 1])
        expect(end.links.map(link => link.opacity)).toEqual([0, 1, 1])
        expect(swarmFrame(sequence, 60)).toEqual(end)
    })

    it('keeps the visible ribbon ends on the traveling ring and each icon without restarting any wires', () => {
        const edge = (ring: typeof haloRing) => (ring.radius + ring.stroke / 2) * ring.scale / ring.size
        const mesh = createRibbon()

        for (let i = 60; i <= 440; i++) {
            const frame = swarmFrame(sequence, i / 60)
            expect(frame.links.filter(link => link.opacity > 0).length).toBeGreaterThanOrEqual(2)

            for (const [index, link] of frame.links.entries()) {
                if (!link.opacity)
                    continue

                expect(link.progress).toBe(1)
                traceRibbon(mesh, link.from, link.to, link.progress, 3)
                const node = frame.nodes[index]
                const [x1, y1, x2, y2] = mesh.positions
                const [x3, y3, x4, y4] = mesh.positions.slice(-4)
                const start = Math.hypot((x1 + x2) / 2 - frame.orbit.x, (y1 + y2) / 2 - frame.orbit.y)
                const end = Math.hypot((x3 + x4) / 2 - node.x, (y3 + y4) / 2 - node.y)
                expect(start).toBeCloseTo(frame.radius * edge(leaderRing), 4)
                expect(end).toBeCloseTo(node.radius * edge(haloRing), 4)
            }
        }
    })

    it('fans siblings from adjacent ports on their parent and follows it across handoffs', () => {
        const family = {
            ...sequence,
            children: [-1, 1].map(side => ({
                parent: 0,
                agent: 1,
                enter: 1.4,
                returnAt: 4.5,
                offset: {
                    x: 54 * side,
                    y: 216,
                },
                followerOffset: {
                    x: 50 * side,
                    y: 184,
                },
            })),
        }
        expect(swarmFrame(family, 1).nodes[3].opacity).toBe(0)

        for (let i = 180; i <= 252; i++) {
            const frame = swarmFrame(family, i / 60)
            const [parent, , , left, right] = frame.nodes
            const [a, b] = frame.links.slice(3)
            expect(left.opacity).toBe(1)
            expect(right.opacity).toBe(1)
            expect(right.x - left.x).toBeGreaterThanOrEqual(100)
            expect(Math.hypot(a.from.x - b.from.x, a.from.y - b.from.y)).toBeLessThan(10)

            for (const link of [a, b]) {
                expect(link.vertical).toBe(true)
                expect(link.progress).toBe(1)
                expect(link.from.y).toBeGreaterThan(parent.y)

                if (
                    frame.leader !== 0
                    && i >= 222
                )
                    expect(Math.hypot(link.from.x - parent.x, link.from.y - parent.y))
                        .toBeCloseTo(parent.radius * (haloRing.radius + haloRing.stroke / 2) * haloRing.scale / haloRing.size)
            }
        }

        const after = swarmFrame(family, 4.2)
        expect(after.leader).toBe(2)
        expect(after.nodes[3].y - after.nodes[0].y).toBe(184)
    })

    it('returns each nested reply to the instance that started it even when siblings share an icon', () => {
        const worker = {
            agent: 0,
            parent: 0,
            enter: 1,
            returnAt: 5.1,
        }
        const family = prepareSwarm({
            ...sequence,
            children: [
                {
                    ...worker,
                    offset: {
                        x: -50,
                        y: 180,
                    },
                },
                {
                    ...worker,
                    offset: {
                        x: 50,
                        y: 180,
                    },
                    children: [1, 2].map(agent => ({
                        agent,
                        enter: 2,
                        returnAt: 4.3,
                        offset: {
                            x: 158,
                            y: agent === 1 ? -41 : 41,
                        },
                    })),
                },
            ],
        })

        for (const seconds of [3, 3.41, 4.4, 4.67]) {
            const frame = swarmFrame(family, seconds)
            const owner = frame.nodes[4]
            const [a, b] = frame.links.slice(5)
            expect(a.from.x).toBeGreaterThan(owner.x)
            expect(Math.hypot(a.from.x - b.from.x, a.from.y - b.from.y)).toBeLessThan(4)
            expect(Math.hypot(a.from.x - owner.x, a.from.y - owner.y))
                .toBeCloseTo(owner.radius * (haloRing.radius + haloRing.stroke / 2) * haloRing.scale / haloRing.size)
            expect(frame.links[4].returning).toBe(false)
        }

        const received = swarmFrame(family, 4.67)
        expect(received.links[5].progress).toBe(0)
        expect(received.nodes[4].opacity).toBe(1)
        const upstream = swarmFrame(family, 5.2)
        expect(upstream.links[4].returning).toBe(true)
        expect(upstream.links[5].opacity).toBe(0)
        expect(upstream.links[6].opacity).toBe(0)
    })

    it('reverses both sparks in place, collapses the child and lands the reply on the parent', () => {
        const family = {
            ...sequence,
            children: [{
                parent: 0,
                agent: 1,
                enter: 1.4,
                returnAt: 4.5,
                offset: {
                    x: -212,
                    y: 50,
                },
            }],
        }
        const frameAt = (elapsed: number) => swarmFrame(family, 4.5 + elapsed)
        const sparkAt = (elapsed: number, spark: number) => sparkPosition(
            frameAt(elapsed).links[3], 3, 4.5 + elapsed, spark,
        )

        for (const i of [0, 1]) {
            expect(sparkAt(-0.05, i)).toBeLessThan(sparkAt(0, i))
            expect(sparkAt(-0.000001, i)).toBeCloseTo(sparkAt(0, i), 5)
            expect(sparkAt(0.1, i)).toBeLessThan(sparkAt(0, i))
            expect(sparkAt(0.2, i)).toBeLessThan(sparkAt(0.1, i))
            expect(sparkAt(0.27, i)).toBe(0)
        }

        // By half time the wire has covered most of its path in either direction.
        const opening = swarmFrame(family, 1.52)
        expect(opening.links[3].progress).toBeGreaterThan(0.85)
        expect(opening.nodes[3].opacity).toBeGreaterThan(0.75)
        expect(swarmFrame(family, 1.54).nodes[3].radius).toBeGreaterThan(frameAt(0).nodes[3].radius)
        expect(frameAt(0.04).nodes[3].radius).toBeGreaterThan(frameAt(0).nodes[3].radius)
        expect(frameAt(0.13).links[3].progress).toBeCloseTo(1 - opening.links[3].progress)
        expect(frameAt(0.17).nodes[3].opacity).toBe(0)
        expect(frameAt(0.17).links[3].progress).toBeGreaterThan(0)
        expect(frameAt(0.27).links[3].progress).toBe(0)
        expect(frameAt(0.27).links[3].opacity).toBeGreaterThan(0)
        expect(frameAt(0.5).links[3].opacity).toBe(0)
        expect(frameAt(0.5).links.slice(0, 3)).toEqual(swarmFrame(sequence, 5).links)
    })

    it('leaves the outer rim circular at every active port while the lights and wires move', () => {
        const family = prepareSwarm({
            ...sequence,
            children: [{
                agent: 0,
                parent: 0,
                enter: 1.1,
                returnAt: 4.5,
                offset: {
                    x: 50,
                    y: 190,
                },
            }],
        })
        const ripple = createRipple()
        const { positions } = ripple.mesh
        const rest = positions.slice()
        const count = (rest.length - 2) / 8

        for (let tick = 72; tick <= 420; tick++) {
            const seconds = tick / 60
            const frame = swarmFrame(family, seconds)
            const motion = rippleMotion(seconds)
            ripple.update(frame, motion, true)
            const edge = frame.radius * outerEdge(leaderRing)

            for (const link of frame.links) {
                const x = link.from.x - frame.orbit.x
                const y = link.from.y - frame.orbit.y

                if (
                    !link.opacity
                    || Math.abs(Math.hypot(x, y) - edge) > 0.01
                )
                    continue

                // Both sides of the strip stay fixed through the segment
                // containing the port, including across the angular seam.
                const sector = (Math.atan2(y, x) - motion.rim) * count / (2 * Math.PI)
                const first = Math.floor(sector)

                for (let i = first - 1; i <= first + 2; i++) {
                    const k = 4 + 8 * (((i % count) + count) % count)
                    expect(positions.subarray(k, k + 4)).toEqual(rest.subarray(k, k + 4))
                }
            }
        }
    })

    it('ripples only the two lead outlines and resets the halo on handoff or reduced motion', () => {
        const frame = swarmFrame(sequence, 2)
        const inner = createRipple(0)
        const outer = createRipple()
        const follower = createRipple(2)
        expect(follower.update(frame, rippleMotion(2), true)).toBe(false)

        for (const ripple of [inner, outer]) {
            const { positions } = ripple.mesh
            const rest = positions.slice()
            ripple.update(frame, rippleMotion(2), true)
            const first = positions.slice()
            ripple.update(frame, rippleMotion(2.45), true)
            expect(positions).not.toEqual(first)
            let maxShift = 0
            let crests = 0
            let inside = false

            for (let i = 2; i < positions.length; i += 8) {
                // The fixed rows keep the glow and the middle band round.
                expect(positions.subarray(i, i + 2)).toEqual(rest.subarray(i, i + 2))
                expect(positions.subarray(i + 6, i + 8)).toEqual(rest.subarray(i + 6, i + 8))
                const shift = Math.hypot(positions[i + 2], positions[i + 3]) - Math.hypot(rest[i + 2], rest[i + 3])
                maxShift = Math.max(maxShift, Math.abs(shift))

                if (
                    shift > 0
                    && inside
                )
                    crests++

                if (shift !== 0)
                    inside = shift < 0
            }

            expect(crests).toBeGreaterThanOrEqual(6)
            expect(maxShift).toBeGreaterThan(0.001)
            expect(maxShift).toBeLessThan(0.0047)
            ripple.update(swarmFrame(sequence, 4), rippleMotion(4), ripple === inner)
            expect(positions).toEqual(rest)
        }

        expect(follower.update(swarmFrame(sequence, 4), rippleMotion(4), true)).toBe(true)
    })

    it('changes the ripple contour smoothly even with all three rotations held still', () => {
        const frame = swarmFrame(sequence, 2)
        const motion = rippleMotion(2)

        for (const shape of [createRipple(), createRipple(0)]) {
            const sample = (seconds: number) => {
                shape.update(frame, {
                    ...motion,
                    seconds,
                }, true)

                return shape.mesh.positions.slice()
            }
            const start = sample(2)
            const next = sample(2.4)
            expect(next).not.toEqual(start)
            expect(sample(2)).toEqual(start)
            const adjacent = sample(2.001)
            expect(start.every((v, index) => Math.abs(v - adjacent[index]) < 0.0001)).toBe(true)
        }
    })

    it('keeps both moving outlines clear of every dot as they drift in opposite directions', () => {
        const outer = createRipple()
        const inner = createRipple(0)
        const frame = swarmFrame(sequence, 2)
        const count = (outer.mesh.positions.length - 2) / 8
        const step = 2 * Math.PI / count
        let clearance = Infinity
        let previous = rippleMotion(0)

        for (let tick = 1; tick <= 720; tick++) {
            const motion = rippleMotion(tick / 60)
            expect(motion.rim).toBeLessThan(previous.rim)
            expect(motion.halo).toBeGreaterThan(previous.halo)
            previous = motion
            inner.update(frame, motion, true)
            outer.update(frame, motion, true)

            for (let i = 0; i < count; i++) {
                const k = 4 + 8 * i
                const a = inner.mesh.positions
                const b = outer.mesh.positions
                // Compare both strokes in the middle ring's texture units.
                const halo = (Math.hypot(a[k + 2], a[k + 3]) * haloRing.size - 2 + haloRing.stroke / 2)
                    * haloRing.scale / haloRing.size * leaderRing.size / leaderRing.scale
                const rim = Math.hypot(b[k], b[k + 1]) * leaderRing.size + 2 - leaderRing.stroke / 2
                clearance = Math.min(clearance, leaderRing.trackRadius - halo)

                for (let dot = 0; dot < leaderRing.spectrum.length; dot++) {
                    const angle = motion.orbit + dot * 2 * Math.PI / leaderRing.spectrum.length
                    const arc = i * step + motion.rim - angle
                    const x = rim * Math.cos(arc) - leaderRing.trackRadius
                    const y = rim * Math.sin(arc)
                    clearance = Math.min(clearance, Math.hypot(x, y))
                }
            }
        }

        expect(clearance).toBeGreaterThan(leaderRing.dotRadius + 0.9)
    })

    it('changes orbital speed smoothly without stopping or reversing', () => {
        const speeds = Array.from({ length: 1200 }, (_, index) =>
            (orbitAngle((index + 1) / 60) - orbitAngle(index / 60)) * 60)
        expect(Math.min(...speeds)).toBeGreaterThan(0)
        expect(Math.max(...speeds)).toBeGreaterThan(3 * Math.min(...speeds))
        expect(speeds.slice(1).every((speed, i) => Math.abs(speed - speeds[i]) < 0.06)).toBe(true)
    })

    it('keeps the light at the tip of a growing ribbon, including vertical connections', () => {
        const mesh = createRibbon()
        const from = {
            x: 50,
            y: 200,
        }

        for (const to of [{
            x: 50,
            y: -200,
        }, {
            x: -350,
            y: 0,
        }, {
            x: 420,
            y: 200,
        }]) {
            for (const progress of [0, 0.23, 0.77, 1]) {
                const vertical = to.x === from.x
                traceRibbon(mesh, from, to, progress, 3, vertical)
                const [x1, y1, x2, y2] = mesh.positions.slice(-4)
                const spark = connectionPoint(from, to, progress, vertical)
                expect((x1 + x2) / 2).toBeCloseTo(spark.x)
                expect((y1 + y2) / 2).toBeCloseTo(spark.y)
                expect(mesh.positions.every(Number.isFinite)).toBe(true)
            }
        }
    })
})
