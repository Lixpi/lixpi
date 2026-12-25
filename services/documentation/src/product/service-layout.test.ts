import {
    describe,
    expect,
    it,
} from 'vitest'
import {
    layoutServiceCards,
    serviceCardDimensions,
    serviceCardGap,
    serviceCardPosition,
} from './service-layout.ts'

describe('Product service card layout', () => {
    it('places adjacent cards with space for their connections', () => {
        const next = serviceCardPosition({
            column: 1,
            row: 1,
        })

        expect(next.x - serviceCardDimensions.width).toBe(serviceCardGap.column)
        expect(next.y - serviceCardDimensions.height).toBe(serviceCardGap.row)
    })

    it('fits each measured card and centers branches between unequal rows', () => {
        const frames = layoutServiceCards([
            {
                id: 'a',
                grid: {
                    column: 0,
                    row: 0,
                },
            },
            {
                id: 'b',
                grid: {
                    column: 0,
                    row: 1,
                },
            },
            {
                id: 'branch',
                grid: {
                    column: 1,
                    row: 0.5,
                },
            },
        ], new Map([
            ['a', 161],
            ['b', 103],
            ['branch', 85],
        ]))
        const center = (id: string) => {
            const frame = frames.get(id)!

            return frame.position.y + frame.dimensions.height / 2
        }

        expect(frames.get('b')!.position.y).toBe(161 + serviceCardGap.row)
        expect(frames.get('branch')!.dimensions.height).toBe(85)
        expect(center('branch')).toBe((center('a') + center('b')) / 2)
    })

    it('keeps an authored position and width while the measured height moves the ports', () => {
        const position = {
            x: 24,
            y: 56,
        }
        const frame = layoutServiceCards([{
            id: 'a',
            position,
            width: 356,
        }], new Map([['a', 184]])).get('a')!

        expect(frame.position).toEqual(position)
        expect(frame.dimensions).toEqual({
            width: 356,
            height: 184,
        })
        expect(frame.ports.find(port => port.id === 'right')?.anchor).toEqual({
            x: 356,
            y: 92,
        })
    })
})
