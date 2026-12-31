// @vitest-environment happy-dom
import {
    afterEach,
    expect,
    it,
    vi,
} from 'vitest'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { ShapeRegistryClient } from '@lixpi/svg-shapes-library'
import { walkFiles } from '@lixpi/svg-shapes-library/publisher'
import {
    parseCompositionManifest,
    summarizeComposition,
    type CompositionManifest,
} from '@lixpi/svg-shapes-library/compositions'
import { PublicCompositionClient } from '@lixpi/svg-shapes-library/public-composition-client'
import { CompositionBrowser } from './browser.ts'
import { WorkspaceCatalogClient } from './registry.ts'

afterEach(() => {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
    document.body.replaceChildren()
})

it('lists the latest revision of every bundled definition through the documentation gallery', async () => {
    const library = '/usr/src/canvas-renderer-packages/svg-shapes-library/library'
    const root = join(library, 'compositions/revisions')
    const names = new Map<string, CompositionManifest>()

    for (const path of await walkFiles(root)) {
        if (!path.endsWith('.json'))
            continue

        const manifest = parseCompositionManifest(JSON.parse(await readFile(join(root, path), 'utf8')))
        const current = names.get(manifest.pin.entryId)

        if (
            !current
            || current.pin.revision < manifest.pin.revision
        )
            names.set(manifest.pin.entryId, manifest)
    }

    const client = new ShapeRegistryClient({
        baseUrl: 'https://catalog.test/',
        fetch: async input => new Response(await readFile(join(library, new URL(String(input)).pathname), 'utf8')),
    })
    const browser = new CompositionBrowser(client)
    document.body.append(browser.element)

    try {
        expect(names.size).toBeGreaterThan(0)
        await vi.waitFor(() => {
            const rows = Array.from(browser.element.querySelectorAll('.block-card h2'), heading => heading.textContent)
            expect(rows.sort()).toEqual([...names.values()].map(manifest => manifest.name).sort())
        })
        const index = await client.compositionIndex()
        const pins = []

        for (let page = 0; page < index.pages.length; page++)
            pins.push(...(await client.compositionPage(index, page)).entries.map(entry => entry.pin))

        expect(pins).toHaveLength(names.size)
        expect(pins).toEqual(expect.arrayContaining([...names.values()].map(manifest => manifest.pin)))
        expect([...names.keys()].every(id => id.startsWith('lixpi/'))).toBe(true)
    } finally {
        browser.destroy()
    }
})

const pin = {
    entryId: 'team/status',
    revision: 2,
}
const manifest: CompositionManifest = {
    schemaVersion: 1,
    pin,
    name: 'Release status',
    description: 'Current release',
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
        value: 'Release',
    },
    examples: [{
        id: 'release',
        name: 'Release',
        configuration: {},
    }],
}

const setup = () => {
    let signedIn = true
    let notify = () => {}
    const account = {
        isSignedIn: () => signedIn,
        signIn: vi.fn(),
        signOut: async () => {
            signedIn = false
            notify()
        },
        subscribe: (listener: () => void) => {
            notify = listener

            return () => {}
        },
        getToken: vi.fn(async () => 'test-session'),
    }
    const bundled = new ShapeRegistryClient({ baseUrl: 'https://catalog.test/' })
    const anonymous = new PublicCompositionClient({ baseUrl: 'https://catalog.test/api/public/compositions/' })
    vi.spyOn(anonymous, 'searchCompositions').mockResolvedValue({ entries: [] })
    let global = false
    const requests: {
        url: URL
        body: unknown
        token: string | null
    }[] = []
    vi.stubGlobal('fetch', async (input: URL, options: RequestInit) => {
        const url = new URL(String(input))
        const body = options.body && JSON.parse(String(options.body))
        requests.push({
            url,
            body,
            token: new Headers(options.headers).get('authorization'),
        })

        if (url.pathname.endsWith('/global')) {
            if (!body.confirmation)
                return Response.json({
                    digest: 'review',
                    entryVersion: 7,
                    revisions: 2,
                    organizationName: 'Acme',
                    blocked: false,
                })

            global = true

            return Response.json({ scope: 'organization' })
        }

        if (url.pathname.endsWith('/team/status/2'))
            return Response.json(manifest)

        if (url.pathname.endsWith('/team/status'))
            return Response.json({
                schemaVersion: 1,
                entryId: pin.entryId,
                revisions: [{ revision: 2 }],
            })

        if (!url.searchParams.has('cursor'))
            return Response.json({
                entries: [],
                cursor: 'next',
            })

        const catalog = {
            origin: 'agent',
            workspaceName: 'Shipping',
            organizationName: 'Acme',
            canMakeGlobal: !global,
            ...(global ? {
                scope: 'organization',
                organizationId: 'org',
            } : {
                scope: 'workspace',
                workspaceId: 'ws',
            }),
        }

        return Response.json({ entries: [{
            ...summarizeComposition(manifest),
            catalog,
        }] })
    })
    const browser = new CompositionBrowser(bundled, anonymous, account)
    document.body.append(browser.element)
    const button = (text: string) =>
        [...browser.element.querySelectorAll('button')].find(candidate => candidate.textContent?.trim() === text)
    const click = async (label: string) => {
        await vi.waitFor(() => expect(button(label)).toBeDefined())
        button(label)!.click()
    }

    return {
        browser,
        requests,
        account,
        button,
        click,
    }
}

it('loads all pages, reviews the source organization, confirms promotion, then clears private results on sign-out', async () => {
    const {
        browser,
        requests,
        button,
        click,
        account,
    } = setup()

    try {
        await vi.waitFor(() => expect(browser.element.textContent).toContain('Created by an agent · Workspace · Shipping · Acme'))
        await click('View block')
        await click('Make global')
        await vi.waitFor(() => expect(browser.element.textContent).toContain('Everyone in Acme'))
        expect(requests.filter(request => request.body)).toHaveLength(1)
        await click('Cancel')
        expect(requests.filter(request => request.body)).toHaveLength(1)
        await click('Make global')
        await click('Confirm')
        await vi.waitFor(() => expect(browser.element.textContent).toContain('Created by an agent · Global · Acme · From Shipping'))
        expect(requests.filter(request => request.body).at(-1)?.body).toMatchObject({
            workspaceId: 'ws',
            confirmation: {
                digest: 'review',
                entryVersion: 7,
                requestId: expect.any(String),
            },
        })
        expect(requests.every(({
            url,
            token,
        }) => url.origin === location.origin && token === 'Bearer test-session')).toBe(true)
        expect(requests.some(({ url }) => url.searchParams.get('workspaceId') === 'ws')).toBe(true)
        await click('View block')
        await vi.waitFor(() => expect(browser.element.textContent).toContain('Published revision 2'))
        expect(requests.some(({ url }) => url.searchParams.get('organizationId') === 'org')).toBe(true)
        expect(button('Make global')).toBeUndefined()
        await account.signOut()
        expect(browser.element.textContent).not.toContain('Release status')
        expect(browser.element.textContent).not.toContain('Shipping')
    } finally {
        browser.destroy()
    }
})

it('never attaches session credentials to a cross-origin catalog URL', async () => {
    const {
        browser,
        account,
    } = setup()

    try {
        const client = new WorkspaceCatalogClient(account)
        client.baseUrl.host = 'another.example'
        await expect(client.searchCompositions()).rejects.toThrow('Sign in')
    } finally {
        browser.destroy()
    }
})
