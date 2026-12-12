// @vitest-environment happy-dom

import {
    describe,
    expect,
    it,
} from 'vitest'
import {
    DIAGRAM_ZOOMS as zooms,
    bendCount,
    connectBoxes,
    drawDiagram,
    routePoints,
    routeSegments as segments,
    touches,
    type Box,
} from './workspace-diagram-drawing.fixture.ts'

// Geometry and connection fields saved by an agent that drew this diagram. Its
// connection calls named two nodes and a path type, so the workspace chooses
// every side, attachment point and arrowhead.
const boxes: Record<string, Box> = {
    title: {
        x: 400,
        y: 50,
        width: 300,
        height: 60,
    },
    input: {
        x: 50,
        y: 180,
        width: 160,
        height: 80,
    },
    step1: {
        x: 300,
        y: 180,
        width: 160,
        height: 80,
    },
    step2: {
        x: 550,
        y: 180,
        width: 160,
        height: 80,
    },
    step3: {
        x: 800,
        y: 180,
        width: 160,
        height: 80,
    },
    output: {
        x: 1050,
        y: 180,
        width: 160,
        height: 80,
    },
    insight: {
        x: 300,
        y: 350,
        width: 400,
        height: 100,
    },
    details1: {
        x: 50,
        y: 500,
        width: 220,
        height: 120,
    },
    details2: {
        x: 320,
        y: 500,
        width: 220,
        height: 120,
    },
    details3: {
        x: 590,
        y: 500,
        width: 220,
        height: 120,
    },
    applications: {
        x: 860,
        y: 500,
        width: 220,
        height: 120,
    },
}
const mainRow = [
    ['input', 'step1'],
    ['step1', 'step2'],
    ['step2', 'step3'],
    ['step3', 'output'],
] as const
const details = [
    ['step1', 'details1'],
    ['step2', 'details2'],
    ['step3', 'details3'],
    ['output', 'applications'],
] as const
const edges = connectBoxes([...mainRow, ...details])
const render = (
    diagramEdges = edges,
    zoom = 1,
    configure?: Parameters<typeof drawDiagram>[2],
) => drawDiagram(
    {
        boxes,
        edges: diagramEdges,
    },
    zoom,
    configure,
)

describe('agent-drawn diagram connectors', () => {
    it('attaches every connector at the center of its sides', () => {
        const rendered = render()

        for (const [sourceId, targetId] of details) {
            const source = boxes[sourceId]!
            const target = boxes[targetId]!
            const datum = rendered.datum(`${sourceId}->${targetId}`)
            expect(routePoints(datum)[0]!.x, datum.id).toBeCloseTo(source.x + source.width / 2)
            expect(datum.arrowEnd!.x, datum.id).toBeCloseTo(target.x + target.width / 2)
        }

        for (const [sourceId, targetId] of mainRow) {
            const datum = rendered.datum(`${sourceId}->${targetId}`)
            const target = boxes[targetId]!
            expect(datum.arrowEnd!.y, datum.id).toBeCloseTo(target.y + target.height / 2)
        }
    })

    it.each(zooms)('bends only where the node positions require it at zoom %s', zoom => {
        const rendered = render(edges, zoom)

        for (const [sourceId, targetId] of mainRow)
            expect(bendCount(rendered.datum(`${sourceId}->${targetId}`))).toBe(0)

        // These boxes sit to the left of their steps, so a right-angled line
        // needs two bends. Both ends of the second one face Key Insight, so
        // passing that box takes two more.
        expect(bendCount(rendered.datum('step1->details1'))).toBe(2)
        expect(bendCount(rendered.datum('step2->details2'))).toBe(4)
        expect(bendCount(rendered.datum('step3->details3'))).toBe(2)
        expect(bendCount(rendered.datum('output->applications'))).toBe(2)
    })

    it.each(zooms)('draws every arrowhead at the configured size outside its node at zoom %s', zoom => {
        const rendered = render(edges, zoom)
        expect(rendered.onError).not.toHaveBeenCalled()
        expect(rendered.ids).toEqual(edges.map(edge => edge.edgeId).sort())

        for (const edge of edges) {
            const arrow = rendered.datum(edge.edgeId).arrowEnd!
            const target = boxes[edge.targetNodeId]!
            const gap = mainRow.some(([, targetId]) => targetId === edge.targetNodeId)
                ? target.x - arrow.x - rendered.arrowLength
                : target.y - arrow.y - rendered.arrowLength
            expect(arrow.baseScreenSize, edge.edgeId).toBe(rendered.settings.scaling.markerSize)
            expect(gap, edge.edgeId).toBeGreaterThan(0)
        }
    })

    it.each(zooms)('keeps routes clear of other nodes and of each other at zoom %s', zoom => {
        const rendered = render(edges, zoom)

        for (const edge of edges)
            for (const [nodeId, box] of Object.entries(boxes))
                if (![edge.sourceNodeId, edge.targetNodeId].includes(nodeId))
                    expect(
                        segments(rendered.datum(edge.edgeId)).some(segment => touches(segment, box)),
                        `${edge.edgeId} clears ${nodeId}`,
                    ).toBe(false)

        for (const [index, first] of edges.entries())
            for (const second of edges.slice(index + 1))
                expect(
                    segments(rendered.datum(first.edgeId)).some(
                        segment => segments(rendered.datum(second.edgeId)).some(other => touches(segment, other)),
                    ),
                    `${first.edgeId} stays apart from ${second.edgeId}`,
                ).toBe(false)
    })

    it('keeps attachment fractions and sides that an agent asks for', () => {
        const requested = edges.map(edge => edge.edgeId === 'output->applications'
            ? {
                ...edge,
                sourceT: 0.25,
                targetHandle: 'right' as const,
                targetT: 0.8,
            }
            : edge)
        const datum = render(requested).datum('output->applications')
        expect(routePoints(datum)[0]!.x).toBeCloseTo(1050 + 160 * 0.25)
        expect(datum.arrowEnd!.y).toBeCloseTo(500 + 120 * 0.8)
        expect(datum.arrowEnd!.angle).toBeCloseTo(Math.PI)
    })

    it('slides endpoints along the perimeter only when the canvas or the edge asks for it', () => {
        const slid = render(edges, 1, settings => {
            settings.floatingEndpoints = {
                mode: 'perimeter',
                transitionDuration: 0,
                sideHysteresis: 0,
            }
        }).datum('output->applications')
        expect(slid.arrowEnd!.x).not.toBeCloseTo(970)
        const centered = render(edges, 1, settings => {
            settings.floatingEndpoints = {
                mode: 'side-center',
                transitionDuration: 0,
                sideHysteresis: 0,
            }
        }).datum('output->applications')
        expect(centered.arrowEnd!.x).toBeCloseTo(970)
        expect(render().datum('output->applications').arrowEnd!.x).toBeCloseTo(970)
    })
})
