// @vitest-environment happy-dom
import {
    afterEach,
    expect,
    it,
    vi,
} from 'vitest'
import { ShapeBrowser } from './browser.ts'

let browser: ShapeBrowser | undefined
afterEach(() => {
    browser?.destroy()
    browser = undefined
    vi.unstubAllGlobals()
    document.body.replaceChildren()
})

it('shows NATS in the Synadia gallery when the provider row is selected', async () => {
    const collection = {
        id: 'messaging/synadia/logos',
        provider: 'synadia',
        name: 'logos',
        domain: 'messaging',
        count: 1,
        directories: [''],
        pages: ['registry/collections/messaging/synadia/logos/page-1.json'],
    }
    const id = collection.id + '/nats'
    const shape = {
        id, name: 'nats', provider: 'synadia', domain: 'messaging', collection: collection.id,
        asset: 'assets/' + id + '.svg', sourcePath: 'nats.svg', attribution: 'Fixture',
        ownership: 'third-party', sha256: 'a'.repeat(64), bytes: 10,
    }
    vi.stubGlobal('fetch', async (url: URL) => Response.json(url.pathname.endsWith('/catalog.json')
        ? { schemaVersion: 1, collections: [collection] }
        : { schemaVersion: 1, collection: collection.id, shapes: [shape] }))
    vi.stubGlobal('IntersectionObserver', class {
        observe = vi.fn()
        unobserve = vi.fn()
        disconnect = vi.fn()
    })
    browser = new ShapeBrowser(document.body)
    const row = await vi.waitFor(() => {
        const provider = document.querySelector<HTMLElement>('[role="treeitem"][aria-label="Synadia"]')
        expect(provider).not.toBeNull()
        return provider!
    })
    expect(row.hasAttribute('aria-expanded')).toBe(false)
    expect(row.querySelector('img')).toBeNull()
    row.click()
    await vi.waitFor(() => expect(document.querySelector('figure img')?.getAttribute('data-src')).toContain(shape.asset))
})

it('requests only the active metadata page and waits for intersection before loading artwork', async () => {
    const hash = 'a'.repeat(64)
    const collection = {
        id: 'cloud/aws/compute',
        name: 'Compute',
        domain: 'cloud',
        directories: ['Compute/64', 'Unassigned'],
        categoryShapes: { 'Compute/64': 'cloud/aws/compute/compute-category' },
        provider: 'aws',
        count: 1,
        pages: ['registry/collections/cloud/aws/compute/page-1.json'],
    }
    const shape = {
        id: 'cloud/aws/compute/example',
        name: 'Example',
        domain: 'cloud',
        provider: 'aws',
        collection: collection.id,
        sourcePath: 'Compute/64/example.svg',
        attribution: 'Fixture',
        ownership: 'third-party',
        asset: 'assets/cloud/aws/compute/example.svg',
        sha256: hash,
        bytes: 10,
    }
    const fetcher = vi.fn<typeof fetch>(async input => {
        if (String(input).endsWith('catalog.json'))
            return Response.json({
                schemaVersion: 1,
                revision: hash,
                count: 1,
                collections: [collection],
            })

        return Response.json({
            schemaVersion: 1,
            collection: collection.id,
            shapes: [shape],
        })
    })
    let intersect: IntersectionObserverCallback | undefined
    const disconnect = vi.fn()
    vi.stubGlobal('fetch', fetcher)
    vi.stubGlobal('IntersectionObserver', class {
        constructor(callback: IntersectionObserverCallback) { intersect = callback }
        observe = vi.fn()
        unobserve = vi.fn()
        disconnect = disconnect
    })
    const host = document.createElement('div')
    document.body.append(host)
    browser = new ShapeBrowser(host)
    for (const name of ['Compute']) {
        await vi.waitFor(() => expect(host.querySelector('figure img')).not.toBeNull())
        await vi.waitFor(() => {
            const folder = [...host.querySelectorAll<HTMLElement>('[role="treeitem"]')].find(button => button.textContent.trim().endsWith(name))
            expect(folder).toBeDefined()
            expect(folder!.querySelector('img')?.src).toContain('/assets/cloud/aws/compute/compute-category.svg')
            folder!.click()
        })
    }
    await vi.waitFor(() => expect(host.querySelector('figure img')).not.toBeNull())
    const unassigned = host.querySelector('[role="treeitem"][aria-label="Unassigned"]')
    expect(unassigned).not.toBeNull()
    expect(unassigned!.querySelector('img')).toBeNull()
    expect(fetcher).toHaveBeenCalledTimes(3)
    const image = host.querySelector<HTMLImageElement>('figure img')!
    expect(image.hasAttribute('src')).toBe(false)
    intersect!([{
        target: image,
        isIntersecting: true,
    } as unknown as IntersectionObserverEntry], {} as IntersectionObserver)
    expect(image.src).toContain('/assets/cloud/aws/compute/example.svg')
    expect(fetcher).toHaveBeenCalledTimes(3)
    expect(host.querySelector('[aria-label="64"]')).toBeNull()
    browser.destroy()
    browser = undefined
    expect(disconnect).toHaveBeenCalled()
    expect(host.children.length).toBe(0)
    expect(fetcher.mock.calls.at(-1)?.[1]?.signal?.aborted).toBe(true)
})
