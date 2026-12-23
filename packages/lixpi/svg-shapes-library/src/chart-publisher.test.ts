import {
    mkdtemp,
    readFile,
    rm,
} from 'node:fs/promises'
import {
    type AddressInfo,
} from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
    afterEach,
    beforeEach,
    describe,
    expect,
    it,
} from 'vitest'
import {
    ChartRegistryClient,
    type ChartExampleDefinition,
    type ChartTemplateDefinition,
} from '../../constants/ts/chart-example-details/registry.ts'
import {
    publishCharts,
    stageChartRevision,
} from './chart-publisher.ts'
import { createShapeAssetServer } from './http-server.ts'
import { writeJson } from './publisher.ts'

type TemplateContent = Omit<ChartTemplateDefinition, 'revision'>
type ExampleContent = Omit<ChartExampleDefinition, 'revision'>

const makeTemplate = (overrides: Partial<TemplateContent> = {}): TemplateContent => ({
    id: 'line',
    kind: 'line',
    name: 'Line',
    description: 'Shows changes over time.',
    data: 'A date and one numeric series.',
    sample: {
        kind: 'line',
        title: 'Orders',
        columns: ['Month', 'Orders'],
        rows: [['Jan', 2], ['Feb', 4]],
    },
    instructions: 'Draw a line chart of orders by month.',
    useCases: ['Follow orders.'],
    interpretation: 'Follow the line from left to right.',
    ...overrides,
})

const makeExample = (overrides: Partial<ExampleContent> = {}): ExampleContent => ({
    id: 'doc-example/line',
    name: 'Line',
    category: 'line',
    guidance: 'Show changes over time.',
    url: 'https://echarts.apache.org/examples/en/editor.html?c=line',
    description: 'A plain line.',
    useCases: ['Follow orders.'],
    instructions: 'Use one row for each month.',
    columns: ['Month', 'Orders'],
    rows: [['Jan', 2]],
    interpretation: 'Follow the line from left to right.',
    ...overrides,
})

describe('chart publication', () => {
    let root: string

    const chartPath = (path: string): string => join(root, 'compositions/charts', path)

    beforeEach(async () => void (root = await mkdtemp(join(tmpdir(), 'chart-library-'))))

    afterEach(async () => {
        await rm(
            root,
            {
                recursive: true,
                force: true,
            },
        )
    })

    it('serves a preset published as data to a client that is already running', async () => {
        await stageChartRevision(
            root,
            'templates',
            makeTemplate(),
        )
        await stageChartRevision(
            root,
            'examples',
            makeExample(),
        )
        await publishCharts(root)
        const server = createShapeAssetServer(root)
        await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
        const endpoint = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`
        const client = new ChartRegistryClient({ baseUrl: new URL(endpoint) })

        try {
            expect((await client.index()).templates.map(entry => entry.id)).toEqual(['line'])

            const preset = {
                ...makeTemplate({
                    id: 'brand-trend',
                    name: 'Brand trend',
                    style: {
                        colors: ['#0057b8'],
                        smooth: true,
                    },
                }),
                revision: 1,
            }
            await writeJson(chartPath('templates/brand-trend/1.json'), preset)
            await publishCharts(root)

            expect((await client.index()).templates.map(entry => entry.id)).toEqual(['line', 'brand-trend'])
            expect(await client.template('brand-trend', 1)).toEqual(preset)
            expect(await client.example('doc-example/line', 1)).toEqual({
                ...makeExample(),
                revision: 1,
            })

            const revision = await fetch(`${endpoint}compositions/charts/templates/line/1.json`)
            expect(revision.headers.get('cache-control')).toContain('immutable')
            const index = await fetch(`${endpoint}compositions/charts/index.json`)
            expect(index.headers.get('cache-control')).toBe('public, no-cache')

            for (const path of ['digests.json', 'templates/line/0.json', 'templates/%2e%2e%2findex.json', 'templates/line/2.json'])
                expect((await fetch(`${endpoint}compositions/charts/${path}`)).status).toBe(404)
        } finally {
            server.closeAllConnections()
            await new Promise<void>(resolve => server.close(() => resolve()))
        }
    })

    it('adds a revision only when the content is new', async () => {
        const stage = (overrides: Partial<TemplateContent> = {}): Promise<boolean> => stageChartRevision(
            root,
            'templates',
            makeTemplate(overrides),
        )
        expect(await stage()).toBe(true)
        expect(await stage()).toBe(false)
        const original = await readFile(chartPath('templates/line/1.json'), 'utf8')

        expect(await stage({ name: 'Trend' })).toBe(true)
        expect(await stage()).toBe(false)
        expect(await readFile(chartPath('templates/line/1.json'), 'utf8')).toBe(original)
        expect((await publishCharts(root)).templates).toMatchObject([{
            name: 'Trend',
            revision: 2,
        }])
    })

    it('keeps the requested order in later publications', async () => {
        for (const id of ['alpha', 'beta', 'gamma'])
            await stageChartRevision(
                root,
                'templates',
                makeTemplate({ id }),
            )

        await publishCharts(
            root,
            {
                templates: ['gamma', 'beta'],
                examples: [],
            },
        )
        const index = await publishCharts(root)
        expect(index.templates.map(entry => entry.id)).toEqual(['gamma', 'beta', 'alpha'])
    })

    it('adds search keywords to an older index without touching revisions', async () => {
        await stageChartRevision(
            root,
            'examples',
            makeExample({ description: 'Runs of the Michelson experiment.' }),
        )
        const index = await publishCharts(root)
        const revision = await readFile(chartPath('examples/doc-example/line/1.json'), 'utf8')
        await writeJson(
            chartPath('index.json'),
            {
                ...index,
                examples: index.examples.map(entry => ({
                    ...entry,
                    keywords: undefined,
                })),
            },
        )

        expect((await publishCharts(root)).examples).toMatchObject([{ keywords: 'runs michelson experiment follow orders' }])
        expect(JSON.parse(await readFile(chartPath('index.json'), 'utf8'))).toEqual(index)
        expect(await readFile(chartPath('examples/doc-example/line/1.json'), 'utf8')).toBe(revision)
    })

    it('refuses to publish over a changed or removed revision', async () => {
        await stageChartRevision(
            root,
            'templates',
            makeTemplate(),
        )
        await publishCharts(root)
        const index = await readFile(chartPath('index.json'), 'utf8')
        await writeJson(
            chartPath('templates/line/1.json'),
            {
                ...makeTemplate({ name: 'Changed' }),
                revision: 1,
            },
        )
        await expect(publishCharts(root)).rejects.toThrow('Published chart revision changed')

        await rm(chartPath('templates/line/1.json'))
        await expect(publishCharts(root)).rejects.toThrow('Published chart revision is missing')
        expect(await readFile(chartPath('index.json'), 'utf8')).toBe(index)
    })

    it('rejects misplaced files and unsupported fields', async () => {
        const definition = {
            ...makeTemplate(),
            revision: 1,
        }
        await writeJson(chartPath('templates/other/1.json'), definition)
        await expect(publishCharts(root)).rejects.toThrow('Invalid chart definition path')

        await rm(chartPath('templates/other'), { recursive: true })
        await writeJson(
            chartPath('templates/line/1.json'),
            {
                ...definition,
                formatter: '() => alert(1)',
            },
        )
        await expect(publishCharts(root)).rejects.toThrow('unsupported field')
    })
})
