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
    resultLayout,
    sparkPosition,
    swarmDuration,
    swarmFrame,
    traceRibbon,
    type SwarmSequence,
} from './swarm-geometry.ts'
import { resultLayers } from './swarm-results.ts'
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
                traceRibbon(mesh, link.from, link.to, link.progress, 3, link.verticalWeight)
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

    it('turns the steep OpenAI link onto the top of Gemini and keeps the moving tip on the curve', () => {
        const swarm = {
            ...sequence,
            handoffs: [{
                at: 3.3,
                leader: 1,
                verticalTargets: [2],
                positions: [{
                    x: -368,
                    y: 95,
                }, {
                    x: -82,
                    y: -211,
                }, {
                    x: 22,
                    y: 245,
                }],
            }, {
                at: 5,
                leader: 0,
            }],
        }
        const frame = swarmFrame(swarm, 4)
        const target = frame.nodes[2]
        const wire = frame.links[2]
        expect(frame.links[0].verticalWeight).toBe(0)
        expect(wire.verticalWeight).toBe(1)
        expect(Math.abs(wire.to.x - target.x)).toBeLessThan(4)
        expect(wire.to.y).toBeCloseTo(target.y - target.radius * outerEdge(haloRing), 0)
        expect(swarmFrame(swarm, 5.5).links[2].verticalWeight).toBe(0)

        for (const time of [3.4, 5.1]) {
            const link = swarmFrame(swarm, time).links[2]
            expect(link.verticalWeight).toBeGreaterThan(0)
            expect(link.verticalWeight).toBeLessThan(1)
            const mesh = createRibbon()
            traceRibbon(mesh, link.from, link.to, 0.6, 3, link.verticalWeight)
            const tip = connectionPoint(link.from, link.to, 0.6, link.verticalWeight)
            const [x1, y1, x2, y2] = mesh.positions.slice(-4)
            expect((x1 + x2) / 2).toBeCloseTo(tip.x)
            expect((y1 + y2) / 2).toBeCloseTo(tip.y)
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
                expect(link.verticalWeight).toBe(1)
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

    it('damps both outlines and restores their exact circular vertices at rest', () => {
        const frame = swarmFrame(sequence, 2)

        for (const shape of [createRipple(0), createRipple()]) {
            const { positions } = shape.mesh
            const rest = positions.slice()
            shape.update(frame, rippleMotion(2), true)
            const active = positions.slice()
            expect(active).not.toEqual(rest)
            shape.update(frame, rippleMotion(2, 0.5), true)
            expect(positions).not.toEqual(rest)
            expect(positions).not.toEqual(active)
            expect(shape.update(frame, rippleMotion(2, 1), true)).toBe(true)
            expect(positions).toEqual(rest)
            expect(shape.update(frame, rippleMotion(2, 1), true)).toBe(false)
        }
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

    it('aligns the research brief, chart panels and report without overlapping', () => {
        const bounds = Object.keys(resultLayout).map(key => {
            const kind = key as keyof typeof resultLayout
            const {
                x,
                y,
            } = resultLayout[kind]
            const { positions } = resultLayers(kind).panel
            const left = x + positions[0]
            const top = y + positions[1]
            const right = x + positions[4]
            const bottom = y + positions[5]
            expect(left).toBeGreaterThan(-500)
            expect(top).toBeGreaterThan(-484)
            expect(right).toBeLessThan(532)
            expect(bottom).toBeLessThan(496)

            return {
                left,
                top,
                right,
                bottom,
            }
        })
        // The brief spans both columns above the aligned chart panels.
        bounds.push({
            left: -462,
            right: 494,
            top: -448,
            bottom: -358,
        })

        for (const [i, a] of bounds.entries())
            for (const b of bounds.slice(i + 1))
                expect(Math.max(a.left - b.right, b.left - a.right, a.top - b.bottom, b.top - a.bottom)).toBeGreaterThan(8)
    })

    it('finishes the handoffs before replacing the workers with three connected findings', () => {
        const card = {
            title: 'Evaluation',
            kind: 'evaluation' as const,
            summary: 'Sample queries',
            method: 'Compare the same queries.',
            metric: 'Recall',
            baseline: 82,
            ranking: [0.64, 0.76] as const,
            latency: [42, 56] as const,
            epochs: [82, 91] as const,
            color: '#54d7be',
            duration: 3,
        }
        const withResults: SwarmSequence = {
            ...sequence,
            results: [card, {
                ...card,
                kind: 'papers',
                hypothesis: 'A second pass improves recall.',
                topics: [
                    {
                        name: 'A',
                        count: 1,
                        method: 'First',
                    },
                    {
                        name: 'B',
                        count: 2,
                        method: 'Second',
                    },
                    {
                        name: 'C',
                        count: 3,
                        method: 'Third',
                    },
                ],
                duration: 4,
            }, {
                ...card,
                kind: 'report',
                recommendation: 'Keep the tuned model.',
                finding: 'Recall improved.',
                tradeoff: 'Higher latency.',
                files: ['papers.bib', 'results.csv', 'workflow.canvas'],
                budget: 60,
                trials: [{
                    label: 'Tuned',
                    latency: 56,
                    recall: 91,
                }],
                duration: 5,
            }],
        }
        const landing = 5.6 + 0.48
        const start = swarmFrame(withResults, landing)
        expect(start.nodes).toEqual(swarmFrame(sequence, landing).nodes)
        expect(start.results.every(result => !result.opacity)).toBe(true)

        const collecting = swarmFrame(withResults, landing + 0.35)
        expect(collecting.nodes[1].opacity).toBeGreaterThan(0)
        expect(collecting.nodes[1].opacity).toBeLessThan(1)
        expect(collecting.links[1].returning).toBe(true)
        expect(collecting.results.every(result => !result.opacity)).toBe(true)
        const collected = swarmFrame(withResults, landing + 0.6)
        expect(collected.nodes.map(node => node.opacity)).toEqual([1, 0, 0])
        const active = swarmFrame(withResults, landing + 2)
        expect(active.nodes.map(node => node.opacity)).toEqual([1, 0, 0])
        expect(active.links.slice(0, 3).every(link => !link.opacity)).toBe(true)
        expect(active.results.every(result => result.progress > 0 && result.progress < 1)).toBe(true)

        for (const [i, result] of active.results.entries()) {
            const link = active.links[active.nodes.length + i]
            const layout = resultLayout[withResults.results![i].kind]
            const side = withResults.results![i].kind === 'report' ? -1 : 1
            expect(result.scale).toBe(0.8)
            expect(link.to.x).toBeCloseTo(result.position.x + layout.width * result.scale / 2)
            expect(link.to.y).toBeCloseTo(result.position.y + side * layout.height * result.scale / 2)
            expect(Math.hypot(link.from.x - link.to.x, link.from.y - link.to.y)).toBeLessThan(160)
            expect(link.progress).toBe(1)
            expect(link.opacity).toBe(1)
            expect(Math.hypot(link.from.x - active.orbit.x, link.from.y - active.orbit.y))
                .toBeCloseTo(active.radius * outerEdge(leaderRing))
        }

        // The ribbons meet the facing edges of the charts and report vertically.
        // Sample the actual mesh, including both sides of the stroke.
        for (const [index, link] of active.links.slice(active.nodes.length).entries()) {
            const ribbon = createRibbon()
            traceRibbon(ribbon, link.from, link.to, 1, 3, link.verticalWeight)
            expect(ribbon.positions.at(-1)).toBeCloseTo(link.to.y)
            expect(ribbon.positions.at(-3)).toBeCloseTo(link.to.y)

            for (const [other, note] of active.results.entries()) {
                if (index === other)
                    continue

                const layout = resultLayout[withResults.results![other].kind]

                for (let i = 0; i < ribbon.positions.length; i += 2) {
                    const x = ribbon.positions[i]
                    const y = ribbon.positions[i + 1]
                    expect(x < note.position.x || x > note.position.x + layout.width * note.scale
                        || Math.abs(y - note.position.y) > layout.height * note.scale / 2).toBe(true)
                }
            }
        }

        const first = swarmFrame(withResults, landing + 4.4)
        expect(first.results.map(result => result.progress === 1)).toEqual([true, false, false])
        const end = swarmDuration(withResults)
        const done = swarmFrame(withResults, end)
        const presented = swarmFrame(withResults, end - 0.75)
        expect(presented.results.every(result => result.progress === 1)).toBe(true)
        expect(presented.links.slice(3)).toEqual(active.links.slice(3))
        expect(presented.ringOpacity).toBe(1)
        // The tip retraces the entrance with the same mesh and color.
        // Keep the lead and the complete remaining stroke at full opacity.
        const exit = end - 0.66

        for (const fraction of [0.1, 0.35, 0.65, 0.9]) {
            const retracting = swarmFrame(withResults, exit + 0.16 * fraction)
            const opening = swarmFrame(sequence, sequence.agents[1].enter - 0.065 + 0.31 * (1 - fraction))
            expect(retracting.radius).toBe(presented.radius)

            for (const [index, link] of retracting.links.slice(3).entries()) {
                const full = presented.links[3 + index]
                expect(link.progress).toBeCloseTo(opening.links[1].progress)
                expect(link.opacity).toBe(1)
                expect(link.to).toEqual(full.to)
                expect(link.from).toEqual(full.from)
            }
        }

        const closing = swarmFrame(withResults, exit + 0.25)
        expect(closing.links.every(link => link.opacity === 0)).toBe(true)
        expect(closing.links.slice(3).every(link => link.progress === 0)).toBe(true)
        expect(closing.ringOpacity).toBe(1)
        expect(closing.nodes[0].opacity).toBe(1)
        expect(closing.radius).toBeGreaterThan(0)
        expect(closing.radius).toBeLessThan(presented.radius)
        const opened = swarmFrame(withResults, end - 0.2)
        expect(opened.results[0].scale).toBeGreaterThan(presented.results[0].scale)
        expect(opened.results[0].scale).toBeLessThan(1)
        expect(done.results.every(result => result.progress === 1 && result.scale === 1)).toBe(true)
        expect(done.links.every(link => !link.opacity)).toBe(true)
        expect(done.nodes.every(node => !node.opacity)).toBe(true)
        expect(done.ringOpacity).toBe(0)
        expect(done.expand).toBe(1)

        for (let tick = 0; tick <= 90; tick++) {
            const frame = swarmFrame(withResults, end - tick / 60)

            if (frame.expand > 0)
                expect(frame.links.every(link => link.opacity === 0)).toBe(true)

            const bounds = frame.results.map(({
                position,
                scale,
            }, index) => {
                const layout = resultLayout[withResults.results![index].kind]

                return {
                    left: position.x,
                    top: position.y - layout.height * scale / 2,
                    right: position.x + layout.width * scale,
                    bottom: position.y + layout.height * scale / 2,
                }
            })

            for (const [i, a] of bounds.entries())
                for (const b of bounds.slice(i + 1))
                    expect(Math.max(a.left - b.right, b.left - a.right, a.top - b.bottom, b.top - a.bottom)).toBeGreaterThan(8)
        }

        expect(swarmFrame(withResults, 90)).toEqual(done)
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
                const vertical = to.x === from.x ? 1 : 0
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
