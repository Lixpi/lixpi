import { describe, expect, it } from 'vitest'
import { computeConnectorDatum, computeConnectorEndpoints } from './connector-datum.ts'
import { getEdgeScaledSizes } from '../../shared/zoom-scaling/zoom-scaling.ts'
import { type EdgeConfig, type NodeConfig } from '../../shared/connectors/path-types.ts'

const nodes = new Map<string, NodeConfig>([
    ['title', {
        id: 'title',
        shape: 'rect',
        x: 300,
        y: 50,
        width: 400,
        height: 80,
    }],
    ['input', {
        id: 'input',
        shape: 'rect',
        x: 50,
        y: 200,
        width: 220,
        height: 100,
    }],
    ['analysis', {
        id: 'analysis',
        shape: 'rect',
        x: 340,
        y: 200,
        width: 220,
        height: 100,
    }],
])

const edges: EdgeConfig[] = [
    {
        id: 'title-input',
        source: {
            nodeId: 'title',
            position: 'left',
        },
        target: {
            nodeId: 'input',
            position: 'right',
        },
        pathType: 'orthogonal',
        marker: 'arrowhead',
    },
    {
        id: 'title-analysis',
        source: {
            nodeId: 'title',
            position: 'bottom',
        },
        target: {
            nodeId: 'analysis',
            position: 'top',
            t: 160 / 220,
        },
        pathType: 'orthogonal',
        marker: 'arrowhead',
    },
    {
        id: 'input-analysis',
        source: {
            nodeId: 'input',
            position: 'right',
        },
        target: {
            nodeId: 'analysis',
            position: 'left',
        },
        pathType: 'orthogonal',
        marker: 'arrowhead',
    },
]

describe('connector visibility across zoom', () => {
    it.each(edges)('retains $id through closely spaced nodes at every zoom', edge => {
        for (let percent = 10; percent <= 400; percent += 1) {
            const sizes = getEdgeScaledSizes(percent / 100, {
                baseMarkerSize: 23,
                baseMarkerOffset: {
                    source: 15,
                    target: 15,
                },
                zoomScaling: {
                    minZoom: 0.4,
                    lowZoomPower: 0.45,
                },
            })
            const style = {
                selected: false,
                color: '#5d656d',
                selectedColor: '#000000',
                strokeWidth: 3,
                markerSize: 23,
                markerOffset: sizes.markerOffset,
                worldMarkerSize: sizes.markerSize,
                markerBodyLengthFraction: (228.992 - 48) / 256,
            }
            const datum = computeConnectorDatum(edge, nodes, style)
            expect(datum, `zoom ${percent}%`).not.toBeNull()
            expect(datum!.svgPath).not.toMatch(/NaN|Infinity/)
            expect(datum!.arrowEnd).not.toBeNull()
            const endpoints = computeConnectorEndpoints(edge, nodes, style)!
            expect(datum!.arrowEnd!.x).toBe(endpoints.target.x)
            expect(datum!.arrowEnd!.y).toBe(endpoints.target.y)

            if (edge.id === 'input-analysis')
                expect(endpoints.source.x).toBeLessThan(endpoints.target.x)
        }
    })

    it.each([false, true])('keeps marker tips outside nodes with bidirectional markers: %s', bidirectional => {
        const edge = {
            ...edges[2],
            markerStart: bidirectional ? 'arrowhead' as const : 'none' as const,
        }
        const style = {
            selected: false,
            color: '#5d656d',
            selectedColor: '#000000',
            strokeWidth: 3,
            markerSize: 23,
            markerOffset: {
                source: 30,
                target: 30,
            },
            worldMarkerSize: 46,
            markerBodyLengthFraction: 0.7,
        }
        const datum = computeConnectorDatum(edge, nodes, style)!
        const endpoints = computeConnectorEndpoints(edge, nodes, style)!
        const arrow = datum.arrowEnd!
        const markerLength = arrow.baseScreenSize * 2 * style.markerBodyLengthFraction
        const targetGap = 340 - arrow.x - markerLength
        const sourceLength = bidirectional ? markerLength : 0
        const sourceGap = endpoints.source.x - 270 - sourceLength

        expect(endpoints.source.x).toBeLessThan(endpoints.target.x)
        expect(targetGap).toBeGreaterThan(0)
        expect(sourceGap).toBeCloseTo(targetGap)
        expect(targetGap).toBeLessThan(style.markerOffset.target)
        expect(arrow.baseScreenSize).toBe(style.markerSize)

        if (bidirectional)
            expect(datum.arrowStart!.baseScreenSize).toBe(style.markerSize)
        else
            expect(datum.arrowStart).toBeNull()
    })

    it.each([4, 12, 20, 26, 34, 50, 70, 120])('keeps the configured arrowhead size and line direction across a %s unit corridor', corridor => {
        const pair = new Map([nodes.get('input')!, {
            ...nodes.get('analysis')!,
            x: 270 + corridor,
        }].map(node => [node.id, node]))
        const style = {
            selected: false,
            color: '#5d656d',
            selectedColor: '#000000',
            strokeWidth: 3,
            markerSize: 23,
            markerOffset: {
                source: 15,
                target: 15,
            },
            worldMarkerSize: 23,
            markerBodyLengthFraction: 0.7,
        }
        const datum = computeConnectorDatum(edges[2]!, pair, style)!
        const endpoints = computeConnectorEndpoints(edges[2]!, pair, style)!
        const tip = datum.arrowEnd!.x + style.worldMarkerSize * style.markerBodyLengthFraction

        expect(datum.arrowEnd!.baseScreenSize).toBe(style.markerSize)
        expect(tip).toBeLessThanOrEqual(270 + corridor + 1e-9)
        expect(endpoints.source.x).toBeGreaterThanOrEqual(270)
        expect(endpoints.source.x).toBeLessThan(endpoints.target.x)
        // A line end never shows between the arrowhead and its node.
        expect(endpoints.target.x).toBeGreaterThanOrEqual(datum.arrowEnd!.x)
        expect(endpoints.target.x).toBeLessThanOrEqual(tip)
    })

    it('gives up gap before an obstructed arrowhead loses its size or its route', () => {
        for (let distance = 24; distance <= 100; distance += 1) {
            const world = new Map<string, NodeConfig>([
                {
                    id: 'from',
                    shape: 'rect' as const,
                    x: 400,
                    y: 0,
                    width: 100,
                    height: 60,
                },
                {
                    id: 'obstacle',
                    shape: 'rect' as const,
                    x: 100,
                    y: 150,
                    width: 200,
                    height: 50,
                },
                {
                    id: 'to',
                    shape: 'rect' as const,
                    x: 150,
                    y: 200 + distance,
                    width: 100,
                    height: 60,
                },
            ].map(node => [node.id, node]))
            const datum = computeConnectorDatum(
                {
                    id: 'around',
                    source: {
                        nodeId: 'from',
                        position: 'bottom',
                    },
                    target: {
                        nodeId: 'to',
                        position: 'top',
                    },
                    pathType: 'orthogonal',
                    marker: 'arrowhead',
                },
                world,
                {
                    selected: false,
                    color: '#5d656d',
                    selectedColor: '#000000',
                    strokeWidth: 3,
                    markerSize: 23,
                    markerOffset: {
                        source: 15,
                        target: 15,
                    },
                    worldMarkerSize: 23,
                    markerBodyLengthFraction: 0.7,
                },
            )!
            expect(datum.arrowEnd!.baseScreenSize, `${distance} units`).toBe(23)
            expect(datum.arrowEnd!.y + 23 * 0.7, `${distance} units`).toBeLessThanOrEqual(200 + distance)
        }
    })
})
