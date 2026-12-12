// @vitest-environment happy-dom
import { describe, expect, it } from 'vitest'
import { ServiceCard } from './serviceCard.ts'

describe('ServiceCard', () => {
    it('updates service identity and metadata without retaining old artwork or fields', () => {
        const card = new ServiceCard({
            document,
            data: {
                title: 'Application API',
                icon: { url: '/fargate.svg' },
                metadata: [{
                    label: 'Placement',
                    value: 'Private subnet',
                }],
            },
        })
        expect(card.element.querySelector('img')?.getAttribute('src')).toBe('/fargate.svg')
        expect(card.element.querySelector('dt')?.textContent).toBe('Placement')
        card.update({
            title: 'Runner',
            description: '<script>plain text</script>',
        })
        expect(card.element.querySelector('img')).toBeNull()
        expect(card.element.querySelector('script')).toBeNull()
        expect(card.element.textContent).not.toContain('Private subnet')
        expect(card.element.textContent).toContain('<script>plain text</script>')
        expect(card.element.querySelector<HTMLElement>('.ui-service-card-icon')?.hidden).toBe(true)
        card.destroy()
        card.update({ title: 'Stale update' })
        expect(card.element.childNodes.length).toBe(0)
    })

    it('keeps appearance independent from content and clears removed overrides', () => {
        const card = new ServiceCard({
            document,
            data: { title: 'NATS' },
            appearance: {
                iconSize: 64,
                titleSize: 20,
                headerBackground: 'var(--theme-surface-secondary)',
                dividerColor: 'var(--theme-border)',
            },
        })
        card.update({
            title: 'NATS cluster',
            subtitle: 'EC2',
        })
        expect(card.element.style.getPropertyValue('--service-card-icon-size')).toBe('64px')
        expect(card.element.style.getPropertyValue('--service-card-header-background')).toBe('var(--theme-surface-secondary)')
        card.setAppearance({ iconSize: 40 })
        expect(card.element.style.getPropertyValue('--service-card-icon-size')).toBe('40px')
        expect(card.element.style.getPropertyValue('--service-card-title-size')).toBe('')
        expect(card.element.style.getPropertyValue('--service-card-header-background')).toBe('')
        expect(card.element.style.getPropertyValue('--service-card-divider')).toBe('')
        expect(() => card.setAppearance({ iconSize: -1 })).toThrow()
        card.destroy()
    })
})
