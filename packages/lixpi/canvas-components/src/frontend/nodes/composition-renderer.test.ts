// @vitest-environment happy-dom
import {
    expect,
    it,
} from 'vitest'
import { CompositionView } from './composition-renderer.ts'
import { compositionFixture } from './composition-renderer.fixture.ts'

it('renders emphasis as text, preserves natural card content and clears missing fields', () => {
    const view = new CompositionView({
        document,
        manifest: compositionFixture,
        configuration: {
            title: 'NATS',
            detail: 'Broker details',
            description: ['An ', { strong: 'embedded verifier' }, ' rejects ', { strong: '<data>' }],
            icon: { url: '/fargate.svg' },
            metadata: [{
                label: 'Admission',
                value: 'Per connection',
            }],
            appearance: {
                iconSize: 64,
                titleSize: 20,
            },
        },
        host: { resolveArtworkUrl: url => url },
    })
    const card = view.element.querySelector<HTMLElement>('article')!
    const description = card.querySelector('.ui-composition-text-body')!
    expect(description.textContent).toBe('An embedded verifier rejects <data>')
    expect([...description.querySelectorAll('strong')].map(run => run.textContent)).toEqual(['embedded verifier', '<data>'])
    expect(description.querySelector('data')).toBeNull()
    expect(card.getAttribute('aria-description')).toBe('Broker details')
    expect(card.querySelector('dt')?.textContent).toBe('Admission')
    expect(card.querySelector('img')?.getAttribute('src')).toBe('/fargate.svg')
    expect(card.style.getPropertyValue('--composition-icon-size')).toBe('64px')

    view.update({
        manifest: compositionFixture,
        configuration: {
            title: 'Updated',
            appearance: { iconSize: 40 },
        },
    })
    expect(card.querySelector('img')).toBeNull()
    expect(card.querySelector('dl')?.hidden).toBe(true)
    expect(card.querySelector('.ui-composition-body')?.hidden).toBe(true)
    expect(card.hasAttribute('aria-description')).toBe(false)
    expect(card.style.getPropertyValue('--composition-icon-size')).toBe('40px')
    expect(card.style.getPropertyValue('--composition-title-size')).toBe('')
    view.destroy()
    expect(view.element.childNodes.length).toBe(0)
})

it('denies direct URLs by default and renders unavailable pins without another revision', () => {
    const view = new CompositionView({
        document,
        manifest: compositionFixture,
        configuration: {
            title: 'NATS',
            icon: { url: 'https://untrusted.example/image.svg' },
        },
    })
    expect(view.element.querySelector('img')).toBeNull()
    view.update({ configuration: { title: 'NATS' } })
    expect(view.element.textContent).toBe('This content is unavailable.')
    view.destroy()
})
