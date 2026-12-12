import {
    describe,
    expect,
    it,
} from 'vitest'
import { getFacingConnectorSides } from './facing-sides.ts'

const rect = (
    x: number,
    y: number,
) => ({
    x,
    y,
    width: 200,
    height: 100,
})

describe('getFacingConnectorSides', () => {
    it('uses the vertical sides when the vertical center offset dominates', () => {
        expect(getFacingConnectorSides(rect(300, 0), rect(0, 400))).toEqual({
            source: 'bottom',
            target: 'top',
        })
        expect(getFacingConnectorSides(rect(0, 400), rect(300, 0))).toEqual({
            source: 'top',
            target: 'bottom',
        })
    })

    it('uses the horizontal sides when the horizontal offset dominates or ties', () => {
        expect(getFacingConnectorSides(rect(0, 0), rect(500, 100))).toEqual({
            source: 'right',
            target: 'left',
        })
        expect(getFacingConnectorSides(rect(500, 0), rect(0, 100))).toEqual({
            source: 'left',
            target: 'right',
        })
        expect(getFacingConnectorSides(rect(0, 0), rect(300, 300))).toEqual({
            source: 'right',
            target: 'left',
        })
    })
})
