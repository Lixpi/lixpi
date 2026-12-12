// @vitest-environment happy-dom
import {
    expect,
    it,
} from 'vitest'
import { createPaintedSvg } from './paint.ts'

it('keeps identical artwork independently addressable when two previews have different fills', () => {
    const options = {
        document,
        url: '/server.svg',
        label: 'Server',
        size: 80,
    }
    const first = createPaintedSvg({
        ...options,
        fill: 'red',
    })
    const second = createPaintedSvg({
        ...options,
        fill: 'currentColor',
    })
    const firstMask = first.querySelector('mask')!
    expect(firstMask.id).not.toBe(second.querySelector('mask')!.id)
    expect(first.querySelector('rect')!.getAttribute('mask')).toBe(`url(#${firstMask.id})`)
    first.setAttribute('fill', 'blue')
    expect(first.querySelector('rect')!.hasAttribute('fill')).toBe(false)
    expect(first.querySelector('image')!.getAttribute('href')).toBe('/server.svg')
    expect(second.getAttribute('fill')).toBe('currentColor')
})
