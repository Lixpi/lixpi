// @vitest-environment happy-dom

import {
    describe,
    expect,
    it,
} from 'vitest'
import {
    type CanvasState,
    type ShapeCanvasNode,
} from '@lixpi/constants'
import {
    connectBoxes,
    drawDiagram,
} from './workspace-diagram-drawing.fixture.ts'
import { measureWorkspaceLayoutRoutes } from './workspace-layout-routes.ts'

const boxes = {
    from: {
        x: 0,
        y: 0,
        width: 100,
        height: 100,
    },
    to: {
        x: 600,
        y: 0,
        width: 100,
        height: 100,
    },
    left: {
        x: 550,
        y: -50,
        width: 40,
        height: 200,
    },
    right: {
        x: 710,
        y: -50,
        width: 40,
        height: 200,
    },
    top: {
        x: 550,
        y: -50,
        width: 200,
        height: 40,
    },
    bottom: {
        x: 550,
        y: 110,
        width: 200,
        height: 40,
    },
}
const edges = connectBoxes([['from', 'to']])
const nodes: ShapeCanvasNode[] = Object.entries(boxes).map(([nodeId, box]) => ({
    nodeId,
    type: 'shape',
    shape: 'rectangle',
    style: {},
    position: {
        x: box.x,
        y: box.y,
    },
    dimensions: {
        width: box.width,
        height: box.height,
    },
}))
const state: CanvasState = {
    nodes,
    edges,
    viewport: {
        x: 0,
        y: 0,
        zoom: 1,
    },
}

describe('saved workspace route diagnostics', () => {
    it('traces the same blocked routes as the renderer at both reference zooms', () => {
        const result = measureWorkspaceLayoutRoutes(state)

        for (const zoom of result.referenceZooms) {
            const drawn = drawDiagram({
                boxes,
                edges,
            }, zoom)
            expect(drawn.onError).toHaveBeenCalledOnce()
            expect(result.blocked).toContainEqual({
                edgeId: 'from->to',
                zoom,
                authoritative: true,
            })
        }

        const repaired = {
            ...state,
            nodes: nodes.filter(node => node.nodeId !== 'left'),
        }
        expect(measureWorkspaceLayoutRoutes(repaired).blocked).toEqual([])
    })

    it('marks routes requiring live layout as unverified', () => {
        const mixed = {
            ...state,
            nodes: [...nodes, {
                nodeId: 'document',
                type: 'document' as const,
                assetId: 'asset',
                position: {
                    x: 900,
                    y: 500,
                },
                dimensions: {
                    width: 200,
                    height: 200,
                },
            }],
        }

        const result = measureWorkspaceLayoutRoutes(mixed)

        expect(result.unverifiedEdgeIds).toEqual(['from->to'])
        expect(result.blocked.every(route => !route.authoritative)).toBe(true)
    })
})
