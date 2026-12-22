// @vitest-environment happy-dom
import {
    expect,
    it,
    vi,
} from 'vitest'
import { ShapeRegistryClient } from '@lixpi/svg-shapes-library'
import { PublicCompositionClient } from '@lixpi/svg-shapes-library/public-composition-client'
import {
    type CompositionManifest,
} from '@lixpi/svg-shapes-library/compositions'
import { CompositionBrowser } from './browser.ts'

it('searches, refreshes and mounts a published example by exact revision', async () => {
    const manifest: CompositionManifest = {
        schemaVersion: 1,
        pin: {
            entryId: 'test/entry',
            revision: 1,
        },
        name: 'Runtime entry',
        description: 'Fixture composition',
        configuration: {},
        requires: {
            primitives: ['text'],
            capabilities: [],
        },
        dependencies: [],
        ports: [],
        layout: {
            type: 'text',
            role: 'title',
            value: 'Rendered fixture',
        },
        examples: [{
            id: 'only',
            name: 'Example',
            configuration: {},
        }],
    }
    const client = new ShapeRegistryClient({ baseUrl: 'http://example.test/' })
    const search = vi.spyOn(client, 'searchCompositions').mockResolvedValue({ entries: [{
        pin: manifest.pin,
        name: manifest.name,
        description: manifest.description,
        ports: [],
        operations: [],
        tags: [],
        capabilities: [],
        lifecycles: [],
    }] })
    vi.spyOn(client, 'compositionHistory').mockResolvedValue({
        schemaVersion: 1,
        entryId: manifest.pin.entryId,
        revisions: [{ revision: 1 }],
    })
    const resolve = vi.spyOn(client, 'resolveComposition').mockResolvedValue({
        root: manifest.pin,
        manifests: new Map([['test/entry@1', manifest]]),
    })
    const browser = new CompositionBrowser(client)
    document.body.append(browser.element)

    try {
        await vi.waitFor(() => expect(browser.element.textContent).toContain('Runtime entry'))
        const input = browser.element.querySelector('input')!
        input.value = 'Runtime'
        input.dispatchEvent(new Event('input'))
        await vi.waitFor(() => expect(search).toHaveBeenLastCalledWith(expect.objectContaining({ text: 'Runtime' }), expect.any(AbortSignal)))
        await vi.waitFor(() => expect(browser.element.querySelector('li button')).not.toBeNull())
        await vi.waitFor(() => expect(browser.element.querySelector('[role="status"]')?.textContent).toBe('1 block shown.'))
        await vi.waitFor(() => expect(browser.element.querySelector('.block-sample')?.textContent).toContain('Rendered fixture'))
        browser.element.querySelector<HTMLButtonElement>('.block-copy button')!.click()
        await vi.waitFor(() => expect(browser.element.querySelector('.block-facts')?.textContent).toContain('Metadata'))
        expect(browser.element.querySelector('pre')).toBeNull()
        expect(browser.element.querySelector('.ui-composition')?.textContent).toContain('Rendered fixture')
        expect(resolve).toHaveBeenCalledWith(manifest.pin, expect.any(AbortSignal))
        expect(browser.element.textContent).toContain('Published revision 1')
        browser.element.querySelector<HTMLButtonElement>('.composition-browser-details button')!.click()
        expect(browser.element.querySelector<HTMLElement>('.composition-browser-details')?.hidden).toBe(true)
        browser.element.querySelector<HTMLButtonElement>('.composition-browser-controls > button')!.click()
        expect(search).toHaveBeenCalledTimes(3)
    } finally {
        browser.destroy()
    }
})

it('keeps bundled results available if anonymous publication discovery fails', async () => {
    const client = new ShapeRegistryClient({ baseUrl: 'http://example.test/' })
    vi.spyOn(client, 'searchCompositions').mockResolvedValue({ entries: [{
        pin: {
            entryId: 'test/bundled',
            revision: 1,
        },
        name: 'Bundled composition',
        description: 'Fixture',
        ports: [],
        operations: [],
        tags: [],
        capabilities: [],
        lifecycles: [],
    }] })
    const published = new PublicCompositionClient({ baseUrl: 'http://example.test/api/public/compositions/' })
    vi.spyOn(client, 'resolveComposition').mockRejectedValue(new Error('Unavailable'))
    vi.spyOn(published, 'searchCompositions').mockRejectedValue(new Error('Unavailable'))
    const browser = new CompositionBrowser(client, published)
    document.body.append(browser.element)

    try {
        await vi.waitFor(() => expect(browser.element.textContent).toContain('Public publications unavailable.'))
        expect(browser.element.textContent).toContain('Bundled composition')
    } finally {
        browser.destroy()
    }
})
