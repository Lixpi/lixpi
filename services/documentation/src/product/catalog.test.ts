// @vitest-environment happy-dom
import {
    describe,
    expect,
    it,
} from 'vitest'
import { mountNestedList } from '@lixpi/prosemirror/frontend/nested-list'
import { getDocumentationDomain } from '../catalog/domains.ts'
import {
    buildDocumentationNavigationDocument,
    collapsibleEntryIds,
    navigationEntriesToExpand,
} from '../catalog/navigation-document.ts'
import { productPages } from './catalog.ts'

describe('Product navigation', () => {
    const branches = [
        {
            slug: 'system-architecture',
            title: 'System architecture',
            children: [
                ['authentication-and-permissions', 'Authentication and permissions'],
                ['distributed-architecture', 'Distributed architecture'],
                ['certificate-management', 'Certificate management'],
            ],
        },
        {
            slug: 'agent-orchestration',
            title: 'Agent orchestration',
            children: [
                ['agent-harnesses', 'Harness'],
                ['agent-swarms', 'Swarms'],
            ],
        },
    ]

    it.each(branches)('opens $title as an article with independently selectable subpages', branch => {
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
            const parentId = `domain:product-${branch.slug}`
            const parent = container.querySelector<HTMLElement>(`[data-entry-id="${parentId}"]`)!
            const label = parent.querySelector('p')!
            expect(label.textContent).toBe(branch.title)
            expect(parent.getAttribute('aria-expanded')).toBe('false')
            label.querySelector('button')!.click()
            expect(parent.getAttribute('aria-expanded')).toBe('true')
            expect(activated).toEqual([])

            label.click()
            const children = parent.querySelector('ul')!.querySelectorAll('p')
            expect(Array.from(children, child => child.textContent)).toEqual(branch.children.map(([, title]) => title))

            for (const child of children)
                child.click()

            expect(activated).toEqual([parentId, ...branch.children.map(([slug]) => `domain:product-${slug}`)])

            for (const id of activated)
                expect(container.querySelectorAll(`[data-entry-id="${id}"]`)).toHaveLength(1)
        } finally {
            list.destroy()
            container.remove()
        }
    })

    for (const branch of branches)
        it.each([branch.slug, ...branch.children.map(([slug]) => slug)])('reveals the correct branch on a direct link to %s', slug => {
            const page = productPages.find(candidate => candidate.slug === slug)!
            const domain = getDocumentationDomain(page.id)!
            expect(domain.examples).toEqual([page.id])
            expect(navigationEntriesToExpand(domain)).toEqual(['section:product', `domain:product-${branch.slug}`])
        })
})
