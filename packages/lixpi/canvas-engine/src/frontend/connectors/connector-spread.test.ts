import {
    describe,
    expect,
    it,
} from 'vitest'
import { computeConnectorSpread } from './connector-spread.ts'

const box = (
    nodeId: string,
    x: number,
    y: number,
    width = 100,
    height = 100,
) => ({
    nodeId,
    position: {
        x,
        y,
    },
    dimensions: {
        width,
        height,
    },
})

describe('Connector spreading', () => {
    const nodes = [
        box('source', 0, 100),
        box('top', 300, 0, 100, 300),
        box('bottom', 300, 300, 100, 300),
    ]
    const edges = [
        {
            edgeId: 'b',
            sourceNodeId: 'source',
            targetNodeId: 'bottom',
        },
        {
            edgeId: 'a',
            sourceNodeId: 'source',
            targetNodeId: 'top',
        },
    ]

    it('orders source anchors by target height and clamps sliding anchors to the configured margin', () => {
        const result = computeConnectorSpread(edges, nodes, {
            isCentered: () => false,
            minSlideHeight: 50,
            edgeMargin: 0.1,
        })
        expect(result.get('a')?.sourceT).toBe(0.35)
        expect(result.get('b')?.sourceT).toBe(0.65)
        expect(result.get('a')?.targetT).toBe(0.5)
        expect(result.get('b')?.targetT).toBe(0.1)
        expect(edges.map(edge => edge.edgeId)).toEqual(['b', 'a'])
    })

    it('honors caller-defined centered anchors without inspecting a product node type', () => {
        const result = computeConnectorSpread(edges, nodes, {
            isCentered: () => true,
            minSlideHeight: 50,
            edgeMargin: 0.1,
        })
        expect(Array.from(result.values()).every(value => value.sourceT === 0.5 && value.targetT === 0.5)).toBe(true)
    })

    const vertical = [
        box('parent', 200, 0, 200),
        box('left', 0, 300),
        box('middle', 250, 300),
        box('right', 500, 300),
    ]
    const down = (
        edgeId: string,
        targetNodeId: string,
    ) => ({
        edgeId,
        sourceNodeId: 'parent',
        targetNodeId,
        sourceHandle: 'bottom',
        targetHandle: 'top',
    })

    it('orders and aligns top and bottom anchors along X', () => {
        const result = computeConnectorSpread([down('r', 'right'), down('l', 'left')], vertical, {
            isCentered: () => false,
            minSlideHeight: 50,
            edgeMargin: 0.1,
        })
        expect(result.get('l')?.sourceT).toBeCloseTo(0.35)
        expect(result.get('r')?.sourceT).toBeCloseTo(0.65)
        expect(result.get('l')?.targetT).toBeCloseTo(0.9)
        expect(result.get('r')?.targetT).toBeCloseTo(0.1)
    })

    const resting = {
        isCentered: () => false,
        restsOffAxisTargets: () => true,
        minSlideHeight: 50,
        edgeMargin: 0.1,
    }
    const into = (sourceNodeId: string) => ({
        edgeId: sourceNodeId,
        sourceNodeId,
        targetNodeId: 'target',
        sourceHandle: 'bottom',
        targetHandle: 'top',
    })
    const target = box('target', 200, 300, 200)

    it('rests a target endpoint at the center unless sliding draws a straight line', () => {
        const nodes = [target, box('off', 600, 0), box('above', 200, 0)]
        expect(computeConnectorSpread([into('off')], nodes, resting).get('off')?.targetT).toBe(0.5)
        expect(computeConnectorSpread([into('above')], nodes, resting).get('above')?.targetT).toBeCloseTo(0.25)
        expect(computeConnectorSpread([into('off')], nodes, {
            ...resting,
            restsOffAxisTargets: () => false,
        }).get('off')?.targetT).toBeCloseTo(0.9)
    })

    it('divides a shared target side in source order without moving aligned endpoints', () => {
        const nodes = [target, box('far-right', 800, 0), box('above', 250, 0), box('right', 600, 0), box('left', -200, 0)]
        const shared = computeConnectorSpread([into('far-right'), into('above'), into('right'), into('left')], nodes, resting)
        expect(shared.get('above')?.targetT).toBeCloseTo(0.5)
        const order = ['left', 'above', 'right', 'far-right'].map(id => shared.get(id)!.targetT)
        expect(order).toEqual([...order].sort((a, b) => a - b))
        expect(new Set(order).size).toBe(4)
        expect(order.every(t => t >= 0.1 && t <= 0.9)).toBe(true)

        const offAxis = computeConnectorSpread([into('right'), into('left')], nodes, resting)
        expect(offAxis.get('left')?.targetT).toBeCloseTo(0.35)
        expect(offAxis.get('right')?.targetT).toBeCloseTo(0.65)
    })

    it('leaves stored and floating endpoints alone when off-axis targets rest', () => {
        const nodes = [target, box('off', 600, 0)]
        expect(computeConnectorSpread([{
            ...into('off'),
            targetT: 0.8,
        }], nodes, {
            ...resting,
            preserveStoredT: true,
        }).get('off')?.targetT).toBe(0.8)
        expect(computeConnectorSpread([into('off')], nodes, {
            ...resting,
            floating: new Map([['off', 'perimeter']]),
        }).get('off')?.targetT).toBeCloseTo(0.9)
    })

    it('keeps stored fractions and spreads only unspecified endpoints when asked', () => {
        const mixed = [
            down('r', 'right'),
            {
                ...down('kept', 'middle'),
                sourceT: 0.2,
                targetT: 0.7,
            },
            down('l', 'left'),
        ]
        const options = {
            isCentered: () => false,
            minSlideHeight: 50,
            edgeMargin: 0.1,
        }
        const preserved = computeConnectorSpread(mixed, vertical, {
            ...options,
            preserveStoredT: true,
        })
        expect(preserved.get('kept')?.sourceT).toBe(0.2)
        expect(preserved.get('kept')?.targetT).toBe(0.7)
        const centered = computeConnectorSpread(mixed, vertical, {
            ...options,
            isCentered: () => true,
            preserveStoredT: true,
        })
        expect(centered.get('kept')?.sourceT).toBe(0.2)
        expect(centered.get('kept')?.targetT).toBe(0.7)
        expect(preserved.get('l')?.sourceT).toBeCloseTo(0.35)
        expect(preserved.get('r')?.sourceT).toBeCloseTo(0.65)
        const spread = computeConnectorSpread(mixed, vertical, options)
        expect(spread.get('kept')?.sourceT).toBeCloseTo(0.5)
        expect(spread.get('kept')?.targetT).toBeCloseTo(0.5)
    })
})

// =============================================================================
// FLOATING ENDPOINTS
// =============================================================================

describe('Connector spreading with floating endpoints', () => {
    const options = {
        isCentered: () => false,
        minSlideHeight: 50,
        edgeMargin: 0.1,
    }
    const floating = (
        edgeId: string,
        sourceNodeId: string,
        targetNodeId: string,
        sourceHandle: string,
        targetHandle: string,
    ) => ({
        edgeId,
        sourceNodeId,
        targetNodeId,
        sourceHandle,
        targetHandle,
        sourceT: 0.9,
        targetT: 0.9,
    })
    const worldAlong = (
        node: ReturnType<typeof box>,
        horizontal: boolean,
        t: number,
    ) => horizontal
        ? node.position.x + node.dimensions.width * t
        : node.position.y + node.dimensions.height * t

    it('meets in the middle of overlapping sides so the connector is straight', () => {
        const nodes = [
            box('a', 0, 0, 200, 100),
            box('b', 120, 300, 200, 100),
        ]
        const result = computeConnectorSpread(
            [floating('ab', 'a', 'b', 'bottom', 'top')],
            nodes,
            {
                ...options,
                floating: new Map([['ab', 'perimeter']]),
            },
        ).get('ab')!

        expect(worldAlong(nodes[0]!, true, result.sourceT)).toBeCloseTo(160)
        expect(worldAlong(nodes[1]!, true, result.targetT)).toBeCloseTo(160)
    })

    it('slides both endpoints toward each other and stops at the margin when the sides do not overlap', () => {
        const nodes = [
            box('a', 0, 0, 100, 200),
            box('b', 400, 500, 100, 200),
        ]
        const result = computeConnectorSpread(
            [floating('ab', 'a', 'b', 'right', 'left')],
            nodes,
            {
                ...options,
                floating: new Map([['ab', 'perimeter']]),
            },
        ).get('ab')!

        expect(result.sourceT).toBe(0.9)
        expect(result.targetT).toBe(0.1)
    })

    it('aligns a sliding endpoint with an endpoint that must stay centered', () => {
        const nodes = [
            box('small', 0, 120, 100, 40),
            box('tall', 300, 0, 100, 400),
        ]
        const result = computeConnectorSpread(
            [floating('st', 'small', 'tall', 'right', 'left')],
            nodes,
            {
                ...options,
                floating: new Map([['st', 'perimeter']]),
            },
        ).get('st')!

        expect(result.sourceT).toBe(0.5)
        expect(worldAlong(nodes[1]!, false, result.targetT)).toBeCloseTo(140)

        const centered = computeConnectorSpread(
            [floating('st', 'small', 'tall', 'right', 'left')],
            nodes,
            {
                ...options,
                isCentered: node => node?.nodeId === 'tall',
                floating: new Map([['st', 'perimeter']]),
            },
        ).get('st')!

        expect(centered.targetT).toBe(0.5)
    })

    it('attaches side-center endpoints at the middle and ignores stored fractions', () => {
        const nodes = [
            box('a', 0, 0, 200, 100),
            box('b', 120, 300, 200, 100),
        ]
        const result = computeConnectorSpread(
            [floating('ab', 'a', 'b', 'bottom', 'top')],
            nodes,
            {
                ...options,
                preserveStoredT: true,
                floating: new Map([['ab', 'side-center']]),
            },
        ).get('ab')!

        expect(result.sourceT).toBe(0.5)
        expect(result.targetT).toBe(0.5)
    })

    it('keeps floating endpoints out of source fan-out while fixed edges still fan out', () => {
        const nodes = [
            box('source', 0, 100, 100, 300),
            box('upper', 300, 0, 100, 100),
            box('lower', 300, 400, 100, 100),
            box('fixed', 300, 200, 100, 100),
        ]
        const result = computeConnectorSpread(
            [
                floating('up', 'source', 'upper', 'right', 'left'),
                floating('down', 'source', 'lower', 'right', 'left'),
                {
                    edgeId: 'fixed-a',
                    sourceNodeId: 'source',
                    targetNodeId: 'fixed',
                },
                {
                    edgeId: 'fixed-b',
                    sourceNodeId: 'source',
                    targetNodeId: 'lower',
                },
            ],
            nodes,
            {
                ...options,
                floating: new Map([
                    ['up', 'perimeter'],
                    ['down', 'perimeter'],
                ]),
            },
        )

        expect(worldAlong(nodes[0]!, false, result.get('up')!.sourceT)).toBeCloseTo(130)
        expect(worldAlong(nodes[0]!, false, result.get('down')!.sourceT)).toBeCloseTo(370)
        expect(result.get('fixed-a')!.sourceT).toBeCloseTo(0.35)
        expect(result.get('fixed-b')!.sourceT).toBeCloseTo(0.65)
        expect(result.get('down')!.laneCount).toBe(2)
    })
})
