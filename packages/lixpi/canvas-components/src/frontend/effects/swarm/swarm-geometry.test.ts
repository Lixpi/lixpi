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
    swarmDuration,
    swarmFrame,
    traceRibbon,
    type SwarmSequence,
} from './swarm-geometry.ts'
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
                traceRibbon(mesh, from, to, progress, 3)
                const [x1, y1, x2, y2] = mesh.positions.slice(-4)
                const spark = connectionPoint(from, to, progress)
                expect((x1 + x2) / 2).toBeCloseTo(spark.x)
                expect((y1 + y2) / 2).toBeCloseTo(spark.y)
                expect(mesh.positions.every(Number.isFinite)).toBe(true)
            }
        }
    })
})
