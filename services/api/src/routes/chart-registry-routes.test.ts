import {
    createServer,
    type Server,
} from 'node:http'
import {
    type AddressInfo,
} from 'node:net'
import express from 'express'
import {
    afterEach,
    beforeEach,
    describe,
    expect,
    it,
    vi,
} from 'vitest'
import {
    ChartRegistryClient,
    type ChartExampleDefinition,
    type ChartTemplateDefinition,
} from '@lixpi/constants'
import { publicChartRoutes } from './chart-registry-routes.ts'

const mocks = vi.hoisted(() => ({ warn: vi.fn() }))

vi.mock('@lixpi/debug-tools', async importOriginal => ({
    ...await importOriginal<typeof import('@lixpi/debug-tools')>(),
    warn: mocks.warn,
}))

const template: ChartTemplateDefinition = {
    id: 'brand-trend',
    revision: 2,
    kind: 'line',
    name: 'Brand trend',
    description: 'A line chart in the brand colors.',
    data: 'An ordered label followed by one or more numeric series.',
    sample: {
        kind: 'line',
        title: 'Orders by month',
        columns: ['Month', 'Orders'],
        rows: [['Jan', 23], ['Feb', 35]],
    },
    instructions: 'Draw a line chart of orders by month.',
    useCases: ['Show a trend in a branded report.'],
    interpretation: 'Follow the line from left to right.',
    style: {
        colors: ['#0057b8'],
        smooth: true,
    },
}
const example: ChartExampleDefinition = {
    id: 'doc-example/line',
    name: 'Line example',
    category: 'line',
    revision: 1,
    guidance: 'Use a line chart.',
    url: 'https://echarts.apache.org/examples/en/editor.html?c=doc-example/line',
    description: 'A basic line.',
    useCases: ['Show a trend.'],
    instructions: 'Provide a label and a value.',
    columns: ['Month', 'Orders'],
    rows: [['Jan', 23]],
    interpretation: 'Follow the line.',
}
const index = {
    templates: [{
        id: template.id,
        revision: template.revision,
        kind: template.kind,
        name: template.name,
        description: template.description,
        keywords: 'branded report',
    }],
    examples: [{
        id: example.id,
        name: example.name,
        category: example.category,
        revision: example.revision,
        guidance: example.guidance,
        url: example.url,
    }],
}

const listen = async (server: Server): Promise<string> => {
    const ready = Promise.withResolvers<void>()
    server.listen(
        0,
        '127.0.0.1',
        ready.resolve,
    )
    await ready.promise

    return `http://127.0.0.1:${(server.address() as AddressInfo).port}`
}

describe('public chart registry route', () => {
    const servers: Server[] = []
    const requests: string[] = []
    let published: Map<string, unknown>
    let library: string
    let charts: string

    beforeEach(async () => {
        requests.length = 0
        published = new Map<string, unknown>([
            ['index', index],
            ['templates/brand-trend/2', template],
            ['examples/doc-example/line/1', example],
        ])
        const catalog = createServer((request, response) => {
            requests.push(request.url!)
            const path = /^\/compositions\/charts\/(.+)\.json$/.exec(request.url!)?.[1]

            if (path === 'templates/moved/1') {
                response.writeHead(302, { Location: '/compositions/charts/templates/brand-trend/2.json' }).end()

                return
            }

            if (
                !path
                || !published.has(path)
            ) {
                response.writeHead(404).end()

                return
            }

            response.end(
                JSON.stringify(published.get(path)),
            )
        })
        const app = express()
        app.use('/api/public/shape-library/compositions/charts', publicChartRoutes)
        const api = createServer(app)
        servers.push(catalog, api)
        vi.stubEnv('COMPOSITION_CATALOG_URL', await listen(catalog))
        library = `${await listen(api)}/api/public/shape-library/`
        charts = `${library}compositions/charts`
    })

    afterEach(() => {
        for (const server of servers.splice(0)) {
            server.close()
            server.closeAllConnections()
        }

        vi.unstubAllEnvs()
        mocks.warn.mockReset()
    })

    it('serves the same client that reads the shape library directly', async () => {
        const client = new ChartRegistryClient({ baseUrl: new URL(library) })

        expect(await client.index()).toEqual(index)
        expect(await client.template('brand-trend', 2)).toEqual(template)
        expect(await client.example('doc-example/line', 1)).toEqual(example)
    })

    it('makes browsers revalidate the index and lets them reuse a revision', async () => {
        const first = await fetch(`${charts}/index.json`)
        expect(first.headers.get('cache-control')).toBe('public, no-cache')
        expect(first.headers.get('x-content-type-options')).toBe('nosniff')

        const repeated = await fetch(`${charts}/index.json`, { headers: {
            'Cache-Control': 'max-age=0',
            'If-None-Match': first.headers.get('etag')!,
        } })
        expect(repeated.status).toBe(304)

        const revision = await fetch(`${charts}/templates/brand-trend/2.json`)
        expect(revision.headers.get('cache-control')).toMatch(/^public, max-age=\d+$/)
    })

    it.each([
        '/',
        '/digests.json',
        '/templates/brand-trend.json',
        '/templates/brand-trend/02.json',
        '/templates/brand-trend/99999999999999999999.json',
        '/templates/brand-trend/2.json/more',
        '/templates/..%2F..%2F..%2Fcatalog/1.json',
        '/examples/one/two/three/1.json',
        '/examples/https:%2F%2Fother.example/1.json',
    ])('refuses %s without asking the catalog', async path => {
        const response = await fetch(`${charts}${path}`)

        expect(response.status).toBe(404)
        expect(await response.json()).toEqual({ error: 'CHART_NOT_FOUND' })
        expect(response.headers.get('cache-control')).toBe('no-store')
        expect(requests).toEqual([])
    })

    it('accepts no writes', async () => {
        const response = await fetch(`${charts}/index.json`, { method: 'POST' })

        expect(response.status).toBe(404)
        expect(requests).toEqual([])
    })

    it('reports a revision that was never published', async () => {
        const response = await fetch(`${charts}/templates/brand-trend/3.json`)

        expect(response.status).toBe(404)
        expect(await response.json()).toEqual({ error: 'CHART_NOT_FOUND' })
    })

    it('never passes on a redirect, another revision or invalid data', async () => {
        published.set('templates/wrong/1', template)
        published.set('templates/broken/1', { secret: 'internal' })

        for (const id of ['moved', 'wrong', 'broken']) {
            const response = await fetch(`${charts}/templates/${id}/1.json`)

            expect(response.status).toBe(503)
            expect(response.headers.get('cache-control')).toBe('no-store')
            expect(await response.json()).toEqual({ error: 'CHART_REGISTRY_UNAVAILABLE' })
        }

        expect(requests).not.toContain('/compositions/charts/templates/brand-trend/2.json')
        expect(mocks.warn).toHaveBeenCalledTimes(3)
    })
})
