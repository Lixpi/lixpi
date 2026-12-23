// @vitest-environment happy-dom
import {
    describe,
    expect,
    it,
} from 'vitest'
import {
    chartCatalog,
    chartExamples,
} from '@lixpi/constants/chart-catalog'
import { mountNestedList } from '@lixpi/prosemirror/frontend/nested-list'
import { documentationExamples } from '../catalog/catalog.ts'
import {
    documentationDomains,
    getDocumentationDomain,
} from '../catalog/domains.ts'
import {
    buildDocumentationNavigationDocument,
    collapsibleEntryIds,
    navigationEntriesToExpand,
} from '../catalog/navigation-document.ts'
import { chartFamilies } from './families.ts'

describe('Chart families', () => {
    it('give every Apache category and every template exactly one page', () => {
        const categories = [...new Set(chartExamples.map(example => example.category))]
        expect(chartFamilies.map(family => family.category).sort()).toEqual(categories.sort())

        for (const template of chartCatalog)
            expect(chartFamilies.filter(family => family.templates.includes(template.kind))).toHaveLength(1)
    })

    it('register one page each that opens inside Apache ECharts on a direct link', () => {
        for (const family of chartFamilies) {
            const domain = getDocumentationDomain(family.id)!
            expect(domain.examples).toEqual([family.id])
            expect(navigationEntriesToExpand(domain)).toEqual([
                'section:building-blocks',
                'domain:data-visualization',
                'domain:charts',
            ])
            expect(documentationExamples.filter(example => example.id === family.id)).toHaveLength(1)
        }

        const ids = documentationDomains.map(domain => domain.id)
        expect(new Set(ids).size).toBe(ids.length)
    })
})

describe('Building Blocks navigation', () => {
    it('is a top-level group holding Browse blocks and every chart type', () => {
        const container = document.createElement('nav')
        document.body.append(container)
        const activated: string[] = []
        const list = mountNestedList({
            container,
            document: buildDocumentationNavigationDocument(),
            readOnly: true,
            collapsed: collapsibleEntryIds,
            onActivate: ({ entryId }) => activated.push(entryId),
        })

        try {
            const titles = Array.from(container.querySelectorAll('h1'), heading => heading.textContent)
            expect(titles).toEqual(['Product', 'Building Blocks', 'User Interface'])

            const blocks = container.querySelector<HTMLElement>('[data-entry-id="domain:building-blocks"]')!
            const visualization = container.querySelector<HTMLElement>('[data-entry-id="domain:data-visualization"]')!
            const charts = container.querySelector<HTMLElement>('[data-entry-id="domain:charts"]')!
            expect(blocks.querySelector('p')!.textContent).toBe('Browse blocks')
            expect(visualization.querySelector('p')!.textContent).toBe('Data Visualization')
            expect(visualization.parentElement).toBe(blocks.parentElement)
            expect(charts.querySelector('p')!.textContent).toBe('Apache ECharts')
            expect(charts.parentElement!.closest('[data-entry-id^="domain:"]')).toBe(visualization)
            expect(container.querySelector('[data-entry-id="section:building-blocks"]')).toBeNull()

            const rows = charts.querySelectorAll<HTMLElement>('ul p')
            expect(Array.from(rows, row => row.textContent)).toEqual(chartFamilies.map(family => family.title))

            for (const row of rows)
                row.click()

            expect(activated).toEqual(chartFamilies.map(family => `domain:${family.id}`))
        } finally {
            list.destroy()
            container.remove()
        }
    })
})
