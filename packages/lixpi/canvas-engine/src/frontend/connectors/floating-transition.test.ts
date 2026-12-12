import {
    describe,
    expect,
    it,
} from 'vitest'
import {
    isSameEdgeScale,
    isSameRoutingGeometry,
    projectEdgeAnchor,
    projectEdgePlacement,
} from './floating-transition.ts'
import {
    type EdgeConfig,
    type NodeConfig,
} from '../../shared/connectors/path-types.ts'

const node = (
    id: string,
    x: number,
    y: number,
): NodeConfig => ({
    id,
    shape: 'rect',
    x,
    y,
    width: 200,
    height: 100,
})
const nodes = new Map([
    ['a', node('a', 0, 0)],
    ['b', node('b', 400, 0)],
])

// =============================================================================
// PROJECTION
// =============================================================================

describe('projectEdgeAnchor', () => {
    it('resolves port offsets to their position along the side', () => {
        expect(projectEdgeAnchor(
            {
                nodeId: 'a',
                position: 'right',
                t: 0,
                offset: {
                    x: 0,
                    y: 25,
                },
            },
            nodes.get('a')!,
        )).toEqual({
            side: 'right',
            t: 0.25,
        })
        expect(projectEdgeAnchor(
            {
                nodeId: 'a',
                position: 'bottom',
                t: 0.4,
            },
            nodes.get('a')!,
        )).toEqual({
            side: 'bottom',
            t: 0.4,
        })
    })

    it('clamps anchors beyond the side and skips center anchors', () => {
        expect(projectEdgeAnchor(
            {
                nodeId: 'a',
                position: 'left',
                t: 0,
                offset: { y: 400 },
            },
            nodes.get('a')!,
        )).toEqual({
            side: 'left',
            t: 1,
        })
        expect(projectEdgeAnchor(
            {
                nodeId: 'a',
                position: 'center',
            },
            nodes.get('a')!,
        )).toBeNull()
    })

    it('projects both ends of an edge and skips missing nodes', () => {
        const edge: EdgeConfig = {
            id: 'ab',
            source: {
                nodeId: 'a',
                position: 'right',
                t: 0.3,
            },
            target: {
                nodeId: 'b',
                position: 'left',
                t: 0.7,
            },
        }

        expect(projectEdgePlacement(edge, nodes)).toEqual({
            source: {
                side: 'right',
                t: 0.3,
            },
            target: {
                side: 'left',
                t: 0.7,
            },
        })
        expect(projectEdgePlacement({
            ...edge,
            target: {
                ...edge.target,
                nodeId: 'missing',
            },
        }, nodes)).toBeNull()
    })
})

// =============================================================================
// GEOMETRY IDENTITY
// =============================================================================

describe('isSameRoutingGeometry', () => {
    it('matches equal geometry in different maps', () => void expect(isSameRoutingGeometry(nodes, new Map(Array.from(nodes, ([id, config]) => [id, { ...config }])))).toBe(true))

    it.each([
        ['a moved node', new Map([
            ['a', node('a', 0, 1)],
            ['b', node('b', 400, 0)],
        ])],
        ['an added obstacle', new Map([
            ...nodes,
            ['c', node('c', 0, 300)],
        ])],
        ['a removed node', new Map([['a', node('a', 0, 0)]])],
        ['a changed anchor override', new Map([
            ['a', {
                ...node('a', 0, 0),
                anchorOverrides: {
                    right: {
                        x: 200,
                        y: 10,
                    },
                },
            }],
            ['b', node('b', 400, 0)],
        ])],
    ])('rejects %s', (_name, changed) => void expect(isSameRoutingGeometry(nodes, changed)).toBe(false))
})

describe('isSameEdgeScale', () => {
    const scale = {
        markerOffset: {
            source: 15,
            target: 15,
        },
        worldMarkerSize: 23,
    }

    it('compares marker gaps and marker size', () => {
        expect(isSameEdgeScale(scale, structuredClone(scale))).toBe(true)
        expect(isSameEdgeScale(scale, {
            ...scale,
            worldMarkerSize: 30,
        })).toBe(false)
        expect(isSameEdgeScale(scale, {
            ...scale,
            markerOffset: {
                source: 15,
                target: 20,
            },
        })).toBe(false)
    })
})
