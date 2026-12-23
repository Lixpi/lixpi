// @vitest-environment happy-dom
import {
    afterEach,
    describe,
    expect,
    it,
    vi,
} from 'vitest'
import {
    parseChartSpec,
    type ChartSpec,
} from '@lixpi/constants'
import {
    chartCatalog,
    chartExamples,
} from '@lixpi/constants/chart-catalog'
import {
    chartOptions,
    mountChart,
} from '@lixpi/ui-kit/components/chart'

const sampleOf = (kind: string): ChartSpec =>
    structuredClone(chartCatalog.find(entry => entry.kind === kind)!.sample)

const descriptionOf = (spec: ChartSpec): string =>
    (chartOptions(spec).aria as { label: { description: string } }).label.description

afterEach(() => {
    vi.unstubAllGlobals()
    document.body.replaceChildren()
})

describe('Apache ECharts catalog',()=>{
    it('matches the pinned catalog and links only to the official examples',()=>{
        expect(new Set(chartExamples.map(entry=>entry.id)).size).toBe(436)
        expect(chartExamples.every(entry=>entry.name && new URL(entry.url).origin==='https://echarts.apache.org')).toBe(true)
        expect(chartExamples.every(entry=>Boolean(entry.guidance))).toBe(true)
        expect(chartExamples.some(entry=>entry.category==='globe')).toBe(true)
    })
    it.each(chartCatalog)('constructs $kind from the data provided to agents',({sample})=>{
        const spec=parseChartSpec(structuredClone(sample))
        expect(spec).toEqual(sample)
        expect(chartOptions(spec)).toMatchObject({
            title:{text:sample.title},
            tooltip:{renderMode:'richText'},
        })
        expect(()=>parseChartSpec({
            ...spec,
            rows:[['x']],
        })).toThrow()
    })
    it('rejects invalid prices, cyclic flows, invalid sources and oversized data',()=>{
        const sample=chartCatalog[0]!.sample
        expect(()=>parseChartSpec({
            ...sample,
            source:{nodeId:''},
        })).toThrow()
        expect(()=>parseChartSpec({
            ...sample,
            rows:Array(5000).fill(['Long category',1,2]),
        })).toThrow()
        expect(()=>parseChartSpec({
            ...sample,
            kind:'sankey',
            rows:[['a','b',1],['b','a',2]],
        })).toThrow()
        expect(()=>parseChartSpec({
            ...sample,
            kind:'candlestick',
            columns:['Day','Open','Close','Low','High'],
            rows:[['Mon',9,3,5,8]],
        })).toThrow()
        expect(()=>parseChartSpec({
            ...sample,
            kind:'scatter',
            columns:['x','y'],
            rows:[['oops',2]],
        })).toThrow()
    })
})

// =============================================================================
// ACCESSIBLE DESCRIPTIONS
// =============================================================================

describe('Chart accessible descriptions', () => {
    it.each(chartCatalog)('describes $kind with its title, labels and values', ({ sample }) => {
        const description = descriptionOf(sample)
        expect(description.startsWith(`${sample.title}: `)).toBe(true)
        expect(description).toContain(String(sample.rows[0]![0]))
        expect(description).toContain(`${sample.columns.at(-1)} ${sample.rows[0]!.at(-1)}`)
        expect(description).not.toMatch(/NaN|undefined|null/)
    })

    it.each([
        {
            kind: 'stackedBar',
            expected: 'Orders by channel: stacked bar chart, 6 rows. Jan: Online 23, Retail 14; Feb: Online 35, Retail 19; Mar: Online 30, Retail 25; Apr: Online 58, Retail 34; May: Online 47, Retail 28; Jun: Online 71, Retail 42.',
        },
        {
            kind: 'sankey',
            expected: 'Trial conversion: sankey chart, 4 rows. Search to Trial: Count 22; Referral to Trial: Count 13; Trial to Paid: Count 25; Trial to Free: Count 10.',
        },
        {
            kind: 'graph',
            expected: 'Customer journeys: network chart, 4 rows. Search to Trial: Count 22; Referral to Trial: Count 13; Trial to Paid: Count 25; Trial to Free: Count 10.',
        },
    ])('exposes the $kind description through ECharts', async ({
        kind,
        expected,
    }) => {
        const host = document.createElement('div')
        document.body.append(host)
        let resize = () => {}
        vi.stubGlobal('ResizeObserver', class {
            constructor(callback: () => void) {
                resize = callback
            }

            observe = vi.fn()
            disconnect = vi.fn()
        })
        // A chart without a pin draws without the registry.
        vi.stubGlobal('fetch', vi.fn(async () => new Response(null, { status: 404 })))
        const chart = mountChart(host, sampleOf(kind))
        const plot = host.querySelector('[role="img"]')!
        // Happy DOM has no layout, and a chart draws only into a sized plot.
        Object.defineProperties(plot, {
            clientWidth: { value: 640 },
            clientHeight: { value: 360 },
        })
        resize()

        try {
            await vi.waitFor(() => expect(plot.getAttribute('aria-label')).toBe(expected), { timeout: 10000 })
            expect(plot.querySelector('svg')).not.toBeNull()
        } finally {
            chart.destroy()
        }
    }, 15000)

    it.each(['line', 'bar', 'stackedBar', 'area'])('reports gaps in %s and leaves them in the plotted data', kind => {
        const spec = parseChartSpec({
            kind,
            title: 'Orders',
            columns: ['Month', 'Online', 'Retail'],
            rows: [['Jan', null, 14], ['Feb', 0, null]],
        })
        expect(descriptionOf(spec)).toContain('Jan: Online no data, Retail 14; Feb: Online 0, Retail no data.')
        expect(chartOptions(spec).series).toMatchObject([
            { data: [null, 0] },
            { data: [14, null] },
        ])
    })

    it('bounds long and wide data without shortening the plotted data', () => {
        const spec = parseChartSpec({
            kind: 'line',
            title: 'T'.repeat(256),
            columns: Array.from({ length: 32 }, (_, i) => `${i} ${'column'.repeat(20)}`),
            rows: Array.from({ length: 200 },(_, i) => [`${i} ${'label'.repeat(20)}`, ...Array(31).fill(i)]),
        })
        const description = descriptionOf(spec)
        expect(description.length).toBeLessThan(1500)
        expect(description).toContain('25 more values')
        expect(description).toMatch(/\d+ more rows\.$/)
        expect((chartOptions(spec).series as { data: unknown[] }[]).map(series => series.data.length)).toEqual(Array(31).fill(200))
    })

    it('passes markup and template tokens through as plain text', () => {
        const label = '<img src=x onerror=alert(1)> {name}'
        const spec = parseChartSpec({
            ...sampleOf('pie'),
            rows: [[label, 1]],
        })
        expect(descriptionOf(spec)).toBe(`Cloud costs: pie chart, 1 row. ${label}: Cost 1.`)
    })
})
