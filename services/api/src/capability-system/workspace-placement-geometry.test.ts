import {
    describe,
    expect,
    it,
} from 'vitest'
import {
    type CanvasState,
    type ShapeCanvasNode,
} from '@lixpi/constants'
import { resolveCanvasPlacement } from './workspace-placement-geometry.ts'

describe('workspace agent placement', () => {
    it('moves a new shape away from a saved shape that overlaps its requested position', () => {
        const output: ShapeCanvasNode = {
            nodeId: 'output',
            type: 'shape',
            shape: 'rectangle',
            style: {},
            position: {
                x: 0,
                y: 240,
            },
            dimensions: {
                width: 320,
                height: 70,
            },
        }
        const add: ShapeCanvasNode = {
            ...output,
            nodeId: 'add',
            position: {
                x: 300,
                y: 240,
            },
            dimensions: {
                width: 240,
                height: 70,
            },
        }
        const state: CanvasState = {
            viewport: {
                x: 0,
                y: 0,
                zoom: 1,
            },
            nodes: [output],
            edges: [],
        }

        const placement = resolveCanvasPlacement(state, add)

        expect(placement.x).toBeGreaterThan(output.position.x + output.dimensions.width)
        expect(placement.y).toBe(add.position.y)
        expect(state.nodes[0]?.position).toEqual({
            x: 0,
            y: 240,
        })
    })
})
