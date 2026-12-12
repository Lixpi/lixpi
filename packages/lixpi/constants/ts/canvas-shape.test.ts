import {
    describe,
    expect,
    it,
} from 'vitest'
import {
    CANVAS_NODE_TYPES,
    isCanvasHexColor,
    isCanvasNodeType,
    readCanvasShapeConfiguration,
} from './canvas-shape.ts'

// =============================================================================
// CANVAS NODE TYPES
// =============================================================================

describe('canvas node types', () => {
    it('recognizes stored node types, including shapes', () => {
        expect(CANVAS_NODE_TYPES).toContain('shape')
        expect(isCanvasNodeType('shape')).toBe(true)
        expect(isCanvasNodeType('document')).toBe(true)
        expect(isCanvasNodeType('circle')).toBe(false)
        expect(isCanvasNodeType(undefined)).toBe(false)
    })
})

// =============================================================================
// SHAPE CONFIGURATION
// =============================================================================

describe('readCanvasShapeConfiguration', () => {
    it('returns a normalized copy of a complete configuration', () => {
        const input = {
            shape: 'ellipse',
            style: {
                fill: '#ff8800',
                radius: 12,
                border: {
                    width: 2,
                    style: 'dashed',
                    color: '#123',
                },
                shadow: {
                    offsetX: 0,
                    offsetY: 4,
                    blur: 12,
                    spread: -2,
                    color: '#00000033',
                },
            },
            text: 'Label',
            textColor: '#ffffff',
        }

        const configuration = readCanvasShapeConfiguration(input)

        expect(configuration).toEqual(input)
        expect(configuration.style).not.toBe(input.style)
    })

    it('keeps null as an explicit removal and omits absent fields', () => {
        expect(readCanvasShapeConfiguration({
            shape: 'rectangle',
            style: {
                fill: null,
                border: null,
                shadow: null,
            },
        })).toEqual({
            shape: 'rectangle',
            style: {
                fill: null,
                border: null,
                shadow: null,
            },
        })
        expect(readCanvasShapeConfiguration({ shape: 'rectangle' })).toEqual({
            shape: 'rectangle',
            style: {},
        })
    })

    it.each([
        ['an unknown shape', { shape: 'circle' }],
        ['a CSS function as a color', {
            shape: 'rectangle',
            style: { fill: 'url(https://example.invalid/a.png)' },
        }],
        ['a named color', {
            shape: 'rectangle',
            style: { fill: 'red' },
        }],
        ['a null style', {
            shape: 'rectangle',
            style: null,
        }],
        ['an unknown style field', {
            shape: 'rectangle',
            style: { opacity: 1 },
        }],
        ['a negative radius', {
            shape: 'rectangle',
            style: { radius: -1 },
        }],
        ['an oversized border', {
            shape: 'rectangle',
            style: {
                border: {
                    width: 65,
                    style: 'solid',
                    color: '#000',
                },
            },
        }],
        ['an incomplete shadow', {
            shape: 'rectangle',
            style: {
                shadow: {
                    offsetX: 0,
                    blur: 4,
                    spread: 0,
                    color: '#000',
                },
            },
        }],
        ['text that is not a string', {
            shape: 'rectangle',
            text: 4,
        }],
    ])('rejects %s', (_label, value) => void expect(() => readCanvasShapeConfiguration(value)).toThrow('INVALID_CANVAS_SHAPE'))

    it('accepts only hex colors', () => {
        expect(isCanvasHexColor('#abc')).toBe(true)
        expect(isCanvasHexColor('#abcd')).toBe(true)
        expect(isCanvasHexColor('#aabbcc')).toBe(true)
        expect(isCanvasHexColor('#aabbccdd')).toBe(true)
        expect(isCanvasHexColor('#abcde')).toBe(false)
        expect(isCanvasHexColor('var(--canvas-accent)')).toBe(false)
    })
})
