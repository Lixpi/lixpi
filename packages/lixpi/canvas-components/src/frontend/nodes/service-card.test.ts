// @vitest-environment happy-dom
import { describe, expect, it } from 'vitest'
import { ServiceCard } from './service-card.ts'

describe('ServiceCard', () => {
    it('emphasizes text within a sentence and clears it when the description changes', () => {
        const title = 'NATS cluster'
        const detail = 'The broker verifies each connection.'
        const card = new ServiceCard({
            document,
            data: {
                title,
                detail,
                description: ['An ', { strong: 'embedded verifier' }, ' admits clients. Store ', { strong: '<data>' }, ' on EBS.'],
            },
        })
        const description = card.element.querySelector('.ui-service-card-description')!
        expect(description.textContent).toBe('An embedded verifier admits clients. Store <data> on EBS.')
        expect(Array.from(description.querySelectorAll('strong'), run => run.textContent)).toEqual(['embedded verifier', '<data>'])
        expect(description.querySelector('data')).toBeNull()
        expect(card.element.querySelector('dl')?.hidden).toBe(true)
        expect(card.element.getAttribute('aria-description')).toBe(detail)

        card.update({
            title,
            description: 'Routes messages.',
        })
        expect(card.element.querySelector('.ui-service-card-description')?.textContent).toBe('Routes messages.')
        expect(card.element.querySelector('strong')).toBeNull()
        expect(card.element.hasAttribute('aria-description')).toBe(false)
        card.destroy()
    })

    it('keeps the description and facts together and hides only missing content on update', () => {
        const title = 'NATS cluster'
        const description = 'Routes scoped traffic and retains work.'
        const metadata = [{
            label: 'Admission',
            value: 'Embedded verifier',
        }]
        const card = new ServiceCard({
            document,
            data: {
                title,
                description,
                metadata,
            },
        })
        const body = () => card.element.querySelector<HTMLElement>('.ui-service-card-body')!
        expect(body().querySelector('p')?.textContent).toBe(description)
        expect(body().querySelector('dt')?.textContent).toBe(metadata[0].label)
        expect(body().querySelector('dd')?.textContent).toBe(metadata[0].value)

        card.update({
            title,
            metadata,
        })
        expect(body().hidden).toBe(false)
        expect(body().querySelector('p')?.hidden).toBe(true)
        expect(body().querySelector('dl')?.hidden).toBe(false)

        card.update({
            title,
            description,
        })
        expect(body().hidden).toBe(false)
        expect(body().querySelector('p')?.hidden).toBe(false)
        expect(body().querySelector('dl')?.hidden).toBe(true)

        card.update({ title })
        expect(body().hidden).toBe(true)
        expect(card.element.querySelector('header')?.textContent).toContain(title)
        card.destroy()
    })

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
