import { readFileSync } from 'node:fs'
import {
    describe,
    expect,
    it,
    vi,
} from 'vitest'
import {
    chartKinds,
    parseChartSpec,
} from '../chart.ts'
import {
    chartCatalog,
    chartExamples,
} from './catalog.ts'
import { chartExampleDetails } from './index.ts'
import {
    ChartRegistryClient,
    chartSearchKeywords,
    chartSearchText,
    matchesChartSearch,
    parseChartExampleDefinition,
    parseChartRegistryIndex,
    parseChartTemplateDefinition,
    type ChartExampleDefinition,
    type ChartTemplateDefinition,
} from './registry.ts'

const baseUrl = new URL('https://assets.example/shape-library')

const makeTemplate = (overrides: Partial<ChartTemplateDefinition> = {}): ChartTemplateDefinition => ({
    id: 'smooth-trend',
    revision: 1,
    kind: 'line',
    name: 'Smooth trend',
    description: 'A line chart with rounded lines.',
    data: 'A date and one numeric series.',
    sample: {
        kind: 'line',
        title: 'Orders',
        columns: ['Month', 'Orders'],
        rows: [['Jan', 2], ['Feb', null]],
    },
    instructions: 'Draw a smooth line chart of orders by month.',
    useCases: ['Follow orders.'],
    interpretation: 'Follow the line from left to right.',
    ...overrides,
})

const makeExample = (overrides: Partial<ChartExampleDefinition> = {}): ChartExampleDefinition => ({
    id: 'doc-example/line',
    revision: 1,
    name: 'Line',
    category: 'line',
    guidance: 'Show changes over time.',
    url: 'https://echarts.apache.org/examples/en/editor.html?c=line',
    description: 'A plain line.',
    useCases: ['Follow orders.'],
    instructions: 'Use one row for each month.',
    columns: ['Month', 'Orders'],
    rows: [['Jan', 2], ['Feb', null]],
    interpretation: 'Follow the line from left to right.',
    ...overrides,
})

const makeClient = (respond: () => Response | Promise<Response>) => {
    const fetcher = vi.fn<typeof fetch>(async () => respond())

    return {
        fetcher,
        client: new ChartRegistryClient({
            baseUrl,
            fetch: fetcher,
        }),
    }
}

// =============================================================================
// CHART SPECS
// =============================================================================

describe('chart parser', () => {
    it('accepts the sample of every kind without importing the catalog', () => {
        expect(chartCatalog.map(entry => entry.kind)).toEqual(chartKinds)

        for (const { sample } of chartCatalog)
            expect(parseChartSpec(sample)).toEqual(sample)

        const source = readFileSync(new URL('../chart.ts', import.meta.url), 'utf8')
        expect(/^import /m.test(source), 'chart.ts should not import other modules').toBe(false)
    })

    it('keeps a valid definition pin and drops anything else on it', () => {
        const { sample } = makeTemplate()
        const definition = {
            id: 'smooth-trend',
            revision: 3,
        }

        expect(parseChartSpec({
            ...sample,
            definition: {
                ...definition,
                script: 'alert(1)',
            },
        }).definition).toEqual(definition)
    })

    it.each([
        null,
        {},
        { id: 'smooth-trend' },
        {
            id: '../index',
            revision: 1,
        },
        {
            id: 'smooth-trend',
            revision: 0,
        },
        {
            id: 'smooth-trend',
            revision: 1.5,
        },
    ])('rejects the definition pin %j', definition => {
        expect(() => parseChartSpec({
            ...makeTemplate().sample,
            definition,
        })).toThrow('Invalid chart definition')
    })

    it('rejects kinds named after object members', () => {
        expect(() => parseChartSpec({
            ...makeTemplate().sample,
            kind: 'constructor',
        })).toThrow('Choose a supported chart')
    })
})

// =============================================================================
// REGISTRY DATA
// =============================================================================

describe('chart registry data', () => {
    it('accepts a preset that styles an existing kind', () => {
        const template = makeTemplate({
            style: {
                colors: ['#123abc'],
                smooth: true,
                showSymbol: false,
            },
        })

        expect(parseChartTemplateDefinition(template)).toEqual(template)
    })

    it('copies only known fields', () => {
        const template = makeTemplate({ style: { smooth: true } })

        expect(parseChartTemplateDefinition({
            ...template,
            script: 'alert(1)',
            style: {
                ...template.style,
                formatter: '() => alert(1)',
            },
        })).toEqual(template)
    })

    it.each([
        { style: { colors: ['url(https://other.example)'] } },
        { style: { colors: [] } },
        { style: { smooth: 'yes' } },
        { kind: 'bar' },
        { kind: 'unknown' },
        { id: '../secret' },
        { revision: 0 },
        { useCases: [] },
        { sample: {
            ...makeTemplate().sample,
            source: { nodeId: 'node' },
        } },
        { sample: {
            ...makeTemplate().sample,
            definition: {
                id: 'another',
                revision: 1,
            },
        } },
    ])('rejects a template with %j', overrides => {
        expect(() => parseChartTemplateDefinition({
            ...makeTemplate(),
            ...overrides,
        })).toThrow()
    })

    it.each([
        { url: 'javascript:alert(1)' },
        { url: '/relative' },
        { id: 'doc-example/../secret' },
        { columns: ['Month', 'Month'] },
        { rows: [['Jan']] },
        { rows: [['Jan', { value: 1 }]] },
    ])('rejects an example with %j', overrides => {
        expect(() => parseChartExampleDefinition({
            ...makeExample(),
            ...overrides,
        })).toThrow('Invalid chart registry field')
    })

    it('keeps index entries small, hides kinds it cannot draw and rejects repeated IDs', () => {
        const index = parseChartRegistryIndex({
            templates: [
                makeTemplate(),
                makeTemplate({
                    id: 'future',
                    kind: 'hologram',
                }),
            ],
            examples: [makeExample()],
        })

        expect(index.templates).toEqual([{
            id: 'smooth-trend',
            revision: 1,
            kind: 'line',
            name: 'Smooth trend',
            description: 'A line chart with rounded lines.',
        }])
        expect(Object.keys(index.examples[0]!).toSorted()).toEqual(['category', 'guidance', 'id', 'name', 'revision', 'url'])
        expect(() => parseChartRegistryIndex({
            templates: [makeTemplate(), makeTemplate()],
            examples: [],
        })).toThrow('id')
    })
})

// =============================================================================
// SEARCH
// =============================================================================

describe('chart search', () => {
    it('adds only words that the summary lacks, once and without common words', () => {
        expect(chartSearchKeywords(makeExample({
            description: 'The Michelson experiment is a line of PM2.5 changes.',
            useCases: ['Compare experiments', 'Compare the Michelson runs'],
        }))).toBe('michelson pm2.5 compare experiments runs')
        expect(chartSearchKeywords(makeExample({
            description: 'A line over time.',
            useCases: ['Show changes'],
        }))).toBeUndefined()
    })

    it('limits the bytes of long or non-Latin text without cutting a word', () => {
        const words = Array.from({ length: 200 }, (_, i) => `данные${i + 100}`)
        const keywords = chartSearchKeywords(makeExample({ description: words.join(' ') }))!

        expect(new TextEncoder().encode(keywords).length).toBeLessThan(1000)
        expect(keywords.split(' ').every(word => words.includes(word))).toBe(true)
    })

    it('finds an example by any word of its description and use cases', () => {
        const example = makeExample({
            ...chartExamples.find(entry => entry.id === 'boxplot-light-velocity')!,
            ...chartExampleDetails['boxplot-light-velocity']!,
        })
        const { examples } = parseChartRegistryIndex({
            templates: [],
            examples: [{
                ...example,
                keywords: chartSearchKeywords(example),
            }],
        })
        const text = chartSearchText(examples[0]!)

        for (const query of ['', 'Michelson', 'speed of light', 'repeated outliers', 'boxplot chart'])
            expect(matchesChartSearch(text, query), query).toBe(true)

        expect(matchesChartSearch(text, 'Michelson sankey')).toBe(false)
    })

    it('reads an index with or without keywords and rejects malformed ones', () => {
        const parse = (keywords?: unknown) => parseChartRegistryIndex({
            templates: [{
                ...makeTemplate(),
                keywords,
            }],
            examples: [],
        }).templates[0]!

        expect(matchesChartSearch(chartSearchText(parse()), 'smooth line')).toBe(true)
        expect(parse('orders').keywords).toBe('orders')

        for (const keywords of [['orders'], '', 'a'.repeat(1001)])
            expect(() => parse(keywords)).toThrow('keywords')
    })

    it('leaves keywords out of full definitions', () => {
        expect(parseChartExampleDefinition({
            ...makeExample(),
            keywords: 'orders',
        })).toEqual(makeExample())
    })
})

// =============================================================================
// CLIENT
// =============================================================================

describe('ChartRegistryClient', () => {
    it('makes no request until used and reads below the shape library', async () => {
        const {
            client,
            fetcher,
        } = makeClient(() => Response.json(makeExample()))
        expect(fetcher).not.toHaveBeenCalled()

        await client.example('doc-example/line', 1)
        expect(String(fetcher.mock.calls[0]![0])).toBe('https://assets.example/shape-library/compositions/charts/examples/doc-example/line/1.json')
    })

    it('loads a revision once and gives every caller its own copy', async () => {
        const {
            client,
            fetcher,
        } = makeClient(() => Response.json(makeTemplate()))
        const [first, second] = await Promise.all([
            client.template('smooth-trend', 1),
            client.template('smooth-trend', 1),
        ])
        first.sample.rows[0]![1] = 99

        expect(second).toEqual(makeTemplate())
        expect(await client.template('smooth-trend', 1)).toEqual(makeTemplate())
        expect(fetcher).toHaveBeenCalledTimes(1)
    })

    it('serves preloaded revisions without a request and still requests others', async () => {
        const {
            client,
            fetcher,
        } = makeClient(() => new Response(null, { status: 404 }))
        client.preload([makeTemplate()])

        expect(await client.template('smooth-trend', 1)).toEqual(makeTemplate())
        expect(fetcher).not.toHaveBeenCalled()

        await expect(client.template('smooth-trend', 2)).rejects.toMatchObject({ status: 404 })
        expect(() => client.preload([makeTemplate({ style: { colors: ['url(https://other.example)'] } })])).toThrow('colors')
    })

    it('requests a revision again after a failure', async () => {
        const responses = [
            new Response(null, { status: 503 }),
            Response.json(makeTemplate()),
        ]
        const {
            client,
            fetcher,
        } = makeClient(() => responses.shift()!)

        await expect(client.template('smooth-trend', 1)).rejects.toMatchObject({
            name: 'ChartRegistryError',
            status: 503,
        })
        expect(await client.template('smooth-trend', 1)).toEqual(makeTemplate())
        expect(fetcher).toHaveBeenCalledTimes(2)
    })

    it('revalidates the index on each call and shares a running request', async () => {
        const {
            client,
            fetcher,
        } = makeClient(() => Response.json({
            templates: [],
            examples: [],
        }))
        await Promise.all([client.index(), client.index()])
        expect(fetcher).toHaveBeenCalledTimes(1)
        expect(fetcher.mock.calls[0]![1]?.cache).toBe('no-cache')

        await client.index()
        expect(fetcher).toHaveBeenCalledTimes(2)
    })

    it('rejects a response for another revision', async () => {
        const { client } = makeClient(() => Response.json(makeTemplate({ revision: 2 })))
        await expect(client.template('smooth-trend', 1)).rejects.toThrow('another revision')
    })

    it('rejects invalid references before requesting them', async () => {
        const {
            client,
            fetcher,
        } = makeClient(() => Response.json(makeTemplate()))

        await expect(client.template('../index', 1)).rejects.toThrow('Invalid chart template reference')
        await expect(client.template('line', 0)).rejects.toThrow('Invalid chart template reference')
        await expect(client.example('a/b/c', 1)).rejects.toThrow('Invalid chart example reference')
        expect(fetcher).not.toHaveBeenCalled()
    })
})
