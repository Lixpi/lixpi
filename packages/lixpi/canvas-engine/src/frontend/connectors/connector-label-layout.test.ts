import { describe, expect, it } from 'vitest'
import {
    layoutConnectorLabels,
    type ConnectorLabelRoute,
} from './connector-label-layout.ts'

const scale = {
    markerSize: 12,
    strokeWidth: 2,
}
const label = {
    width: 64,
    height: 18,
}
const line: ConnectorLabelRoute = {
    id: 'line',
    points: [{
        x: 0,
        y: 100,
    }, {
        x: 150,
        y: 100,
    }],
    label,
    arrowStart: {
        x: 0,
        y: 100,
    },
    arrowEnd: {
        x: 150,
        y: 100,
    },
}

describe('Connector labels', () => {
    it('fits a two-line label beside large markers on a short run between compact cards', () => {
        const route = {
            id: 'reply',
            points: [{
                x: 300,
                y: 62,
            }, {
                x: 388,
                y: 62,
            }],
            arrowStart: {
                x: 300,
                y: 62,
            },
            arrowEnd: {
                x: 388,
                y: 62,
            },
            label: {
                width: 98,
                height: 35,
            },
        }
        const box = layoutConnectorLabels([route], [
            {
                x: 0,
                y: 0,
                width: 284,
                height: 124,
            },
            {
                x: 404,
                y: 0,
                width: 284,
                height: 124,
            },
        ], {
            strokeWidth: 3.3,
            markerSize: 23,
        }).get(route.id)!

        expect(box.y).toBeGreaterThanOrEqual(0)
        expect(box.y + box.height).toBeLessThan(62 - 23)
    })

    it('centers on the longest run, independent of the direction of travel', () => {
        const points = [...line.points, {
            x: 150,
            y: 130,
        }]
        const forward = layoutConnectorLabels([{
            ...line,
            points,
        }], [], scale)
        const backward = layoutConnectorLabels([{
            ...line,
            points: [...points].reverse(),
        }], [], scale)
        const box = forward.get(line.id)!

        expect(box.x + box.width / 2).toBe(75)
        expect(box.y + box.height).toBeLessThan(100)
        expect(backward).toEqual(forward)
    })

    it('moves the text clear of a short segment with two large arrowheads', () => {
        const start = {
            x: 20,
            y: 0,
        }
        const end = {
            x: 20,
            y: 32,
        }
        const route = {
            ...line,
            points: [start, end],
            arrowStart: start,
            arrowEnd: end,
        }
        const box = layoutConnectorLabels([route], [], {
            ...scale,
            markerSize: 20,
        }).get(line.id)!

        expect(box.x).toBeGreaterThan(start.x + 20)
        expect(box.y + box.height / 2).toBe(16)
        expect(route.points).toEqual([{
            x: 20,
            y: 0,
        }, {
            x: 20,
            y: 32,
        }])
    })

    it('avoids nodes and unlabeled paths including diagonal lines', () => {
        const obstacle = {
            x: 0,
            y: 65,
            width: 150,
            height: 25,
        }
        const other = {
            id: 'unlabeled',
            points: [{
                x: 0,
                y: 74,
            }, {
                x: 150,
                y: 88,
            }],
        }
        const nodeBlocked = layoutConnectorLabels([line], [obstacle], scale)
        const lineBlocked = layoutConnectorLabels([line, other], [], scale)

        expect(nodeBlocked.get(line.id)!.y).toBeGreaterThan(100)
        expect(lineBlocked.get(line.id)!.y).toBeGreaterThan(100)
        expect(lineBlocked.has(other.id)).toBe(false)
    })

    it('slides alongside the actual obstacle edges to find a narrow opening', () => {
        const route = {
            ...line,
            points: [{
                x: 0,
                y: 100,
            }, {
                x: 500,
                y: 100,
            }],
            arrowEnd: {
                x: 500,
                y: 100,
            },
        }
        const nodes = [0, 108].flatMap(y => [
            {
                x: 0,
                y,
                width: 110,
                height: 92,
            },
            {
                x: 190,
                y,
                width: 310,
                height: 92,
            },
        ])
        const box = layoutConnectorLabels([route], nodes, scale).get(route.id)!

        expect(box.x).toBeGreaterThan(110)
        expect(box.x + box.width).toBeLessThan(190)
    })

    it('resolves competing labels consistently when the paint order changes', () => {
        const other = {
            ...line,
            id: 'other',
        }
        const placements = layoutConnectorLabels([line, other], [], scale)
        const first = placements.get(line.id)!
        const second = placements.get(other.id)!

        expect(first.y + first.height).toBeLessThan(second.y)
        expect(layoutConnectorLabels([other, line], [], scale)).toEqual(placements)
    })
})
