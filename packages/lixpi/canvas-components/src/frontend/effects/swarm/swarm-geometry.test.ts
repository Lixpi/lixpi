import {
    describe,
    expect,
    it,
} from 'vitest'
import {
    connectionPoint,
    createRibbon,
    swarmDuration,
    swarmFrame,
    traceRibbon,
    type SwarmSequence,
} from './swarm-geometry.ts'

const sequence: SwarmSequence = {
    agents: [
        {
            label: 'A',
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
            label: 'B',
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
            label: 'C',
            color: '#ffaacc',
            enter: 2,
            expanded: {
                x: 0,
                y: -200,
            },
        },
    ],
    handoffs: [
        {
            at: 2.31,
            leader: 2,
        },
        {
            at: 3.53,
            leader: 0,
        },
    ],
}

describe('swarm animation', () => {
    it('reveals the initial fan before the other agents join', () => {
        const first = swarmFrame(sequence, 0.3)
        expect(first.nodes.map(node => node.opacity)).toEqual([1, 0, 0])
        expect(first.links.every(link => link.opacity === 0)).toBe(true)
        const fan = swarmFrame(sequence, 1.28)
        expect(fan.nodes.map(node => node.opacity)).toEqual([1, 1, 0])
        expect(fan.links.map(link => link.opacity)).toEqual([0, 1, 0])
        expect(fan.orbit).toEqual(sequence.agents[0].fan)
        expect(fan.radius).toBe(56)
    })

    it('passes the ring to the next agent and redraws links from it', () => {
        const start = swarmFrame(sequence, 2.31)
        expect(start.orbit).toEqual(sequence.agents[0].expanded)
        expect(start.links.every(link => link.progress === 0)).toBe(true)
        const middle = swarmFrame(sequence, 2.405)
        expect(middle.orbit.x).toBeCloseTo(-200)
        expect(middle.orbit.y).toBeCloseTo(-100)
        const settled = swarmFrame(sequence, 2.6)
        expect(settled.orbit).toEqual(sequence.agents[2].expanded)
        expect(settled.links.map(link => link.opacity)).toEqual([1, 1, 0])
        expect(settled.nodes.every(node => node.radius === 32)).toBe(true)
        expect(swarmFrame(sequence, 3.75).orbit).toEqual(sequence.agents[0].expanded)
    })

    it('returns to the opening layout and holds it after the last handoff', () => {
        const end = swarmFrame(sequence, swarmDuration)
        expect(end.leader).toBe(0)
        expect(end.radius).toBe(56)
        expect(end.orbit).toEqual(sequence.agents[0].fan)
        expect(end.nodes.map(node => node.opacity)).toEqual([1, 1, 0])
        expect(end.links.map(link => link.opacity)).toEqual([0, 1, 0])
        expect(swarmFrame(sequence, 60)).toEqual(end)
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
