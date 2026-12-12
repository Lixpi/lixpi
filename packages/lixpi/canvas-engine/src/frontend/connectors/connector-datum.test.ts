import {
    describe,
    expect,
    it,
} from 'vitest'
import {
    computeConnectorDatum,
    computeConnectorEndpoints,
    type ConnectorDatumStyle,
} from './connector-datum.ts'
import {
    type EdgeConfig,
    type NodeConfig,
} from '../../shared/connectors/path-types.ts'
import matrixFixture from '../../shared/connectors/paths/matrix-anchor-regression-fixtures.json'

const nodes = new Map<string, NodeConfig>([
    ['a', {
        id: 'a',
        shape: 'rect',
        x: 0,
        y: 0,
        width: 100,
        height: 100,
    }],
    ['b', {
        id: 'b',
        shape: 'rect',
        x: 300,
        y: 0,
        width: 100,
        height: 100,
    }],
])
const edge: EdgeConfig = {
    id: 'ab',
    source: {
        nodeId: 'a',
        position: 'right',
    },
    target: {
        nodeId: 'b',
        position: 'left',
    },
    pathType: 'straight',
}
const style: ConnectorDatumStyle = {
    selected: false,
    color: '#000000',
    selectedColor: '#ffffff',
    strokeWidth: 2,
    markerSize: 12,
    markerOffset: {
        source: 5,
        target: 5,
    },
    worldMarkerSize: 20,
    markerBodyLengthFraction: 0.5,
}

describe('Connector geometry', () => {
    it('uses caller marker geometry while keeping undecorated endpoints at their plain gap', () => {
        const plain = computeConnectorDatum(edge, nodes, style)!
        expect(plain.svgPath).toContain('105')
        expect(plain.svgPath).toContain('295')
        expect(plain.arrowEnd).toBeNull()
        const decorated = computeConnectorDatum({
            ...edge,
            marker: 'arrowhead',
            markerStart: 'arrowhead',
        }, nodes, style)!
        expect(decorated.arrowStart?.x).toBe(115)
        expect(decorated.arrowEnd?.x).toBe(285)
        expect(decorated.arrowEnd?.baseScreenSize).toBe(12)
    })

    it('retains selected colors and dash presentation without knowing node data or artwork', () => {
        const result = computeConnectorDatum({
            ...edge,
            lineStyle: 'dashed',
        }, nodes, {
            ...style,
            selected: true,
        })!
        expect(result.strokeColor).toBe('#ffffff')
        expect(result.isDashed).toBe(true)
        expect(computeConnectorDatum(edge, new Map(), style)).toBeNull()
    })

    it('points straight and horizontal Bezier arrowheads along the path tangent on every side', () => {
        const world = new Map<string, NodeConfig>([
            ...nodes,
            ['c', {
                id: 'c',
                shape: 'rect',
                x: 300,
                y: 300,
                width: 100,
                height: 100,
            }],
            ['d', {
                id: 'd',
                shape: 'rect',
                x: 0,
                y: 300,
                width: 100,
                height: 100,
            }],
        ])
        const arrows = (config: EdgeConfig) => {
            const datum = computeConnectorDatum(
                {
                    ...config,
                    marker: 'arrowhead',
                    markerStart: 'arrowhead',
                },
                world,
                style,
            )!

            return {
                end: datum.arrowEnd!.angle,
                start: datum.arrowStart!.angle,
            }
        }
        const diagonal: EdgeConfig = {
            ...edge,
            source: {
                nodeId: 'a',
                position: 'bottom',
            },
            target: {
                nodeId: 'c',
                position: 'top',
            },
        }
        const straight = arrows(diagonal)
        expect(straight.end).toBeCloseTo(Math.atan2(170, 300))
        expect(straight.start).toBeCloseTo(Math.atan2(-170, -300))
        const curved = arrows({
            ...diagonal,
            pathType: 'bezier',
        })
        expect(curved.end).toBeCloseTo(Math.PI / 2)
        expect(curved.start).toBeCloseTo(-Math.PI / 2)
        const rightToRight = arrows({
            ...edge,
            target: {
                nodeId: 'b',
                position: 'right',
            },
            pathType: 'horizontal-bezier',
        })
        expect(rightToRight.end).toBeCloseTo(0)
        expect(rightToRight.start).toBeCloseTo(Math.PI)
        const leftToLeft = arrows({
            ...edge,
            source: {
                nodeId: 'a',
                position: 'left',
            },
            pathType: 'horizontal-bezier',
        })
        expect(leftToLeft.end).toBeCloseTo(0)
        expect(leftToLeft.start).toBeCloseTo(Math.PI)
        const stacked = arrows({
            ...edge,
            target: {
                nodeId: 'd',
                position: 'right',
            },
            pathType: 'horizontal-bezier',
        })
        expect(stacked.end).toBeCloseTo(Math.PI / 2)
        expect(stacked.start).toBeCloseTo(-Math.PI / 2)
    })
})


type CapturedMatrixCase = {
    source: string
    target: string
    edges: Array<{
        edge: EdgeConfig
        endpoints: {
            source: {
                x: number
                y: number
            }
            target: {
                x: number
                y: number
            }
        }
        style: ConnectorDatumStyle
    }>
}

const capturedMatrixCases = matrixFixture.cases as CapturedMatrixCase[]
const capturedMatrixNodes = matrixFixture.nodes as NodeConfig[]

describe('captured connector matrix datum regression', () => {
    it.each(capturedMatrixCases)('creates both connector datums for $source to $target anchors', ({ edges }) => {
        const worldNodeMap = new Map(capturedMatrixNodes.map(node => [node.id, node]))

        for (const sample of edges) {
            const {
                edge,
                endpoints,
                style: capturedStyle,
            } = sample
            const label = `${edge.id} ${edge.source.position} to ${edge.target.position}`
            const actualEndpoints = computeConnectorEndpoints(edge, worldNodeMap, capturedStyle)

            expect(actualEndpoints, `${label} resolves world endpoints`).not.toBeNull()
            expect(actualEndpoints, `${label} matches the captured browser endpoints`).toEqual(endpoints)

            const datum = computeConnectorDatum(edge, worldNodeMap, capturedStyle)

            expect(datum, `${label} creates a connector datum`).not.toBeNull()
            expect(datum?.svgPath, `${label} creates an SVG route`).toMatch(/^M /)
        }
    })
})

describe('Connector anchor normals', () => {
    const diagonal = {
        x: Math.SQRT1_2,
        y: Math.SQRT1_2,
    }
    const turning: EdgeConfig = {
        ...edge,
        source: {
            nodeId: 'a',
            position: 'right',
            t: 1,
            normal: diagonal,
        },
        target: {
            nodeId: 'b',
            position: 'left',
            normal: {
                x: -1,
                y: 0,
            },
        },
        marker: 'arrowhead',
    }

    it('keeps the side gap along a side normal given explicitly', () => {
        const plain = computeConnectorEndpoints({
            ...edge,
            marker: 'arrowhead',
        }, nodes, style)
        const explicit = computeConnectorEndpoints({
            ...turning,
            source: {
                ...turning.source,
                t: 0.5,
                normal: {
                    x: 1,
                    y: 0,
                },
            },
        }, nodes, style)

        expect(explicit).toEqual(plain)
    })

    it('moves a turning end out of its corner along the anchor normal', () => {
        const endpoints = computeConnectorEndpoints(turning, nodes, style)!

        expect(endpoints.source.x).toBeCloseTo(100 + 5 * Math.SQRT1_2)
        expect(endpoints.source.y).toBeCloseTo(100 + 5 * Math.SQRT1_2)
    })

    it('points a turning bezier handle and arrowhead along the anchor normal', () => {
        const datum = computeConnectorDatum({
            ...turning,
            pathType: 'bezier',
            target: {
                ...turning.target,
                normal: diagonal,
            },
        }, nodes, style)!
        const [, sx, sy, c1x, c1y] = datum.svgPath.match(/^M([-\d.]+),([-\d.]+) C([-\d.]+),([-\d.]+)/)!.map(Number)

        expect(c1x! - sx!).toBeCloseTo(c1y! - sy!)
        expect(c1x! - sx!).toBeGreaterThan(0)
        expect(datum.arrowEnd!.angle).toBeCloseTo(Math.atan2(-Math.SQRT1_2, -Math.SQRT1_2))
    })

    it('keeps orthogonal arrowheads on the route axis while the end turns', () => {
        const datum = computeConnectorDatum({
            ...turning,
            pathType: 'orthogonal',
            target: {
                ...turning.target,
                normal: {
                    x: -Math.SQRT1_2,
                    y: -Math.SQRT1_2,
                },
            },
        }, nodes, style)!

        expect(datum.arrowEnd!.angle).toBe(0)
    })
})
