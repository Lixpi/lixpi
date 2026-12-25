// @vitest-environment happy-dom
import {
    describe,
    expect,
    it,
} from 'vitest'
import {
    documentationExamples,
    mountDocumentationExample,
} from './catalog.ts'
import { componentCoverage } from './coverage.ts'
import { documentationDomains } from './domains.ts'

describe('Service card documentation', () => {
    it('lives in the Building Blocks explorer without a canvas component page', () => {
        const examples = documentationExamples.map(example => example.id)
        const pages = documentationDomains.flatMap(domain => domain.examples)

        expect(examples.includes('building-blocks'), 'the registry explorer is registered').toBe(true)
        expect(pages.includes('building-blocks'), 'the registry explorer has a page').toBe(true)
        expect(examples.includes('node-service'), 'the service card has no catalog entry').toBe(false)
        expect(pages.includes('node-service'), 'the service card has no node page').toBe(false)
        expect(Object.hasOwn(componentCoverage, 'node-service'), 'the service card has no component coverage').toBe(false)
    })

    it('has no bespoke example to mount', async () => {
        await expect(mountDocumentationExample(document.createElement('div'), 'node-service')).rejects.toThrow('Unknown documentation example: node-service')
    })
})
