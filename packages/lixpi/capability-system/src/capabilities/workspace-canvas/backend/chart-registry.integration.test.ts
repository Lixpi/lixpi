import {
    createServer,
    type Server,
} from 'node:http'
import {
    type AddressInfo,
} from 'node:net'
import {
    parseChartSpec,
    type ChartSpec,
    type ChartTemplateDefinition,
    type ChartTemplateSummary,
} from '@lixpi/constants'
import {
    afterEach,
    beforeEach,
    describe,
    expect,
    it,
    vi,
} from 'vitest'
import { createChartCatalogTool } from './chart-agent-catalog.ts'

const chartsPath = '/compositions/charts/'

const makeTemplate = (overrides: Partial<ChartTemplateDefinition> = {}): ChartTemplateDefinition => ({
    id: 'line',
    revision: 1,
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

const makePreset = (overrides: Partial<ChartTemplateDefinition> = {}): ChartTemplateDefinition => makeTemplate({
    id: 'brand-trend',
    name: 'Brand trend',
    style: {
        colors: ['#0057b8'],
        smooth: true,
    },
    ...overrides,
})

// Serves registry JSON over loopback and records every requested path.
class ChartRegistryServer {
    readonly requests: string[] = []
    private readonly files = new Map<string, unknown>()
    private readonly current = new Map<string, ChartTemplateSummary>()
    private readonly server: Server = createServer((request, response) => {
        const path = new URL(request.url ?? '/', 'http://127.0.0.1').pathname
        const body = this.files.get(path)
        this.requests.push(path)
        response.writeHead(body === undefined ? 404 : 200, { 'content-type': 'application/json' })
        response.end(JSON.stringify(body ?? null))
    })

    async listen(): Promise<string> {
        await new Promise<void>((resolve, reject) => {
            this.server.once('error', reject)
            this.server.listen(0, '127.0.0.1', resolve)
        })

        return `http://127.0.0.1:${(this.server.address() as AddressInfo).port}/`
    }

    // Earlier revisions stay available, and the index lists the latest one.
    publish(template: ChartTemplateDefinition): void {
        const {
            id,
            revision,
            kind,
            name,
            description,
        } = template
        this.current.set(id, {
            id,
            revision,
            kind,
            name,
            description,
        })
        this.files.set(`${chartsPath}templates/${id}/${revision}.json`, template)
        this.files.set(`${chartsPath}index.json`, {
            templates: [...this.current.values()],
            examples: [],
        })
    }

    async close(): Promise<void> {
        if (!this.server.listening)
            return

        await new Promise<void>((resolve, reject) => {
            this.server.close(error => error ? reject(error) : resolve())
            this.server.closeAllConnections()
        })
    }
}

const openChartTool = () => {
    const tool = createChartCatalogTool()

    if (
        tool.kind !== 'tool'
        || !('execute' in tool)
    )
        throw new Error('Expected executable chart tool')

    const read = async <Data>(input: Record<string, unknown>): Promise<Data> => {
        const result = await tool.execute(input, {} as never) as {
            status: string
            data: Data
        }
        expect(result).toMatchObject({ status: 'completed' })

        return result.data
    }

    return {
        search: async (query: string): Promise<ChartTemplateSummary[]> =>
            (await read<{ templates: ChartTemplateSummary[] }>({ query })).templates,
        lookup: async (
            templateId: string,
            revision?: number,
        ): Promise<ChartTemplateDefinition> => (await read<{ template: ChartTemplateDefinition }>({
            templateId,
            ...(revision === undefined ? {} : { revision }),
        })).template,
    }
}

// Follows the tool's instructions: keep the sample's kind and definition, and
// replace its data.
const buildChart = (sample: ChartSpec): ChartSpec => parseChartSpec({
    ...sample,
    title: 'Revenue',
    columns: ['Quarter', 'Revenue'],
    rows: [['Q1', 12], ['Q2', 18]],
})

describe('chart catalog tool with a live registry', () => {
    let registry: ChartRegistryServer

    beforeEach(async () => {
        registry = new ChartRegistryServer()
        registry.publish(makeTemplate())
        vi.stubEnv('COMPOSITION_CATALOG_URL', await registry.listen())
    })

    afterEach(async () => {
        vi.unstubAllEnvs()
        await registry.close()
    })

    it('finds a template published while running and keeps its old revision readable', async () => {
        const tool = openChartTool()
        expect(await tool.search('brand')).toEqual([])

        const original = makePreset()
        registry.publish(original)
        const [found] = await tool.search('brand')
        expect(found).toMatchObject({
            id: 'brand-trend',
            revision: 1,
        })

        const chart = buildChart((await tool.lookup(found!.id)).sample)
        expect(chart).toMatchObject({
            kind: 'line',
            title: 'Revenue',
            definition: {
                id: 'brand-trend',
                revision: 1,
            },
        })

        const updated = makePreset({
            revision: 2,
            instructions: 'Draw a straight line chart of orders by month.',
            style: {
                colors: ['#b80057'],
                smooth: false,
            },
        })
        registry.publish(updated)
        expect(await tool.search('brand')).toMatchObject([{ revision: 2 }])

        const current = await tool.lookup('brand-trend')
        expect(current).toMatchObject({
            revision: 2,
            instructions: updated.instructions,
            style: updated.style,
        })
        expect(buildChart(current.sample).definition).toEqual({
            id: 'brand-trend',
            revision: 2,
        })

        // The chart built before the update still resolves to its own revision.
        const {
            id,
            revision,
        } = chart.definition!
        expect(await tool.lookup(id, revision)).toEqual({
            ...original,
            sample: {
                ...original.sample,
                definition: chart.definition,
            },
        })
    })

    it('requests each template revision once for the lifetime of the tool', async () => {
        registry.publish(makePreset())
        const tool = openChartTool()
        await tool.lookup('brand-trend')
        await tool.lookup('brand-trend', 1)
        registry.publish(makePreset({ revision: 2 }))
        await tool.lookup('brand-trend')
        await tool.lookup('brand-trend', 2)
        await tool.lookup('brand-trend', 1)

        expect(registry.requests.filter(path => path.startsWith(`${chartsPath}templates/`))).toEqual([
            `${chartsPath}templates/brand-trend/1.json`,
            `${chartsPath}templates/brand-trend/2.json`,
        ])
    })
})
