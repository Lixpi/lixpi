import {
    expect,
    it,
} from 'vitest'
import { createGradientSeparator } from './gradientSeparator.ts'

it('creates independent horizontal and vertical separators with optional paint overrides', () => {
    const horizontal = createGradientSeparator()
    const vertical = createGradientSeparator({
        direction: 'vertical',
        length: '80px',
        thickness: '3px',
        color: 'red',
        startColor: 'transparent',
        endColor: 'blue',
    })
    document.body.append(
        horizontal.element,
        vertical.element,
    )
    expect(horizontal.element.dataset.direction).toBe('horizontal')
    expect(horizontal.element.style.getPropertyValue('--gradient-separator-color')).toBe('')
    expect(vertical.element.dataset.direction).toBe('vertical')
    expect(vertical.element.style.getPropertyValue('--gradient-separator-length')).toBe('80px')
    expect(vertical.element.style.getPropertyValue('--gradient-separator-thickness')).toBe('3px')
    expect(vertical.element.style.getPropertyValue('--gradient-separator-color')).toBe('red')
    expect(vertical.element.getAttribute('aria-hidden')).toBe('true')
    vertical.destroy()
    expect(vertical.element.isConnected).toBe(false)
    expect(horizontal.element.isConnected).toBe(true)
    horizontal.destroy()
})
