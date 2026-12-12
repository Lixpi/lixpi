// @vitest-environment happy-dom

import {
    describe,
    expect,
    it,
} from 'vitest'
import {
    connectBoxes,
    drawDiagram,
    routeSegments,
    touches,
} from './workspace-diagram-drawing.fixture.ts'

// Persisted world bounds and edges from the crowded arrangement. Output and
// Add to Storage overlap by 20 canvas units on the horizontal axis.
const boxes = {
    title: {
        x: 0,
        y: -300,
        width: 400,
        height: 80,
    },
    input: {
        x: -400,
        y: -120,
        width: 320,
        height: 70,
    },
    detection: {
        x: 0,
        y: 60,
        width: 320,
        height: 90,
    },
    storage: {
        x: 400,
        y: 60,
        width: 320,
        height: 90,
    },
    decision: {
        x: 0,
        y: 155,
        width: 160,
        height: 80,
    },
    output: {
        x: 0,
        y: 240,
        width: 320,
        height: 70,
    },
    remove: {
        x: -300,
        y: 240,
        width: 240,
        height: 70,
    },
    add: {
        x: 300,
        y: 240,
        width: 240,
        height: 70,
    },
    useCases: {
        x: 0,
        y: 400,
        width: 320,
        height: 110,
    },
    benefits: {
        x: 400,
        y: 400,
        width: 320,
        height: 110,
    },
    characteristics: {
        x: -400,
        y: 400,
        width: 320,
        height: 110,
    },
}
const edges = connectBoxes([
    ['title', 'input'],
    ['input', 'detection'],
    ['detection', 'storage'],
    ['detection', 'decision'],
    ['decision', 'remove'],
    ['decision', 'add'],
    ['remove', 'output'],
    ['add', 'output'],
])
const separated = {
    ...boxes,
    add: {
        ...boxes.add,
        x: 400,
    },
}

describe.each([
    {
        name: 'overlapping nodes',
        boxes,
    },
    {
        name: 'separated nodes',
        boxes: separated,
    },
])('crowded diagram with $name', diagram => {
    it.each([0.1, 0.2, 0.53, 1, 2, 4])('draws all saved edges clear of other nodes at zoom %s', zoom => {
        const drawn = drawDiagram({
            boxes: diagram.boxes,
            edges,
        }, zoom)

        expect(drawn.ids).toEqual(edges.map(edge => edge.edgeId).sort())
        expect(drawn.onError).not.toHaveBeenCalled()
        expect(drawn.onEdgesChange).not.toHaveBeenCalled()

        for (const edge of edges) {
            const datum = drawn.datum(edge.edgeId)
            const segments = routeSegments(datum)
            expect(datum.arrowEnd?.baseScreenSize, edge.edgeId).toEqual(drawn.settings.scaling.markerSize)

            for (const [nodeId, box] of Object.entries(diagram.boxes))
                if (![edge.sourceNodeId, edge.targetNodeId].includes(nodeId))
                    expect(segments.some(segment => touches(segment, box)), `${edge.edgeId} clears ${nodeId}`).toBe(false)
        }
    })
})
