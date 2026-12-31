// @vitest-environment happy-dom
import {
    afterEach,
    beforeEach,
    describe,
    expect,
    it,
    vi,
} from 'vitest'
import {
    type ChartSpec,
    type ChartTemplateDefinition,
} from '@lixpi/constants'
import { chartCatalog } from '@lixpi/constants/chart-catalog'
import {
    getInstanceByDom,
    graphic,
    init,
    type ECharts,
} from 'echarts'

import {
    chartOptions,
    completeCharts,
    fitCategoryLabels,
    mountChart,
} from './index.ts'

const registry = vi.hoisted(() => ({ template: vi.fn() }))

vi.mock('@lixpi/constants', async importOriginal => ({
    ...await importOriginal<typeof import('@lixpi/constants')>(),
    browserChartRegistry: () => registry,
}))

const messageWidth = 433
const plotHeight = 280
// A browser draws 12px text in a box of up to 15px, while ECharts measures 12px.
const lineBoxOverhang = 1.5

const population: ChartSpec = {
    kind: 'line',
    title: 'Human Population Growth: 2000 Years of History & 100-Year Projections',
    columns: ['Year', 'Population (millions)'],
    rows: [['0', 190], ['1000', 295], ['1500', 461], ['1800', 990], ['1900', 1650], ['2000', 6148], ['2025', 8232], ['2100', 10180]],
}

const drawPlot = (
    spec: ChartSpec,
    width: number,
    plotInset?: number,
) => {
    const chart = init(
        null,
        undefined,
        {
            renderer: 'svg',
            ssr: true,
            width,
            height: plotHeight,
        },
    )
    chart.setOption({
        ...chartOptions(spec, plotInset),
        // The description is written to a page element, which this drawing lacks.
        aria: { enabled: false },
    })
    fitCategoryLabels(
        chart,
        spec,
        text => new graphic.Text({ style: { text } }).getBoundingRect().width,
    )

    return chart
}

type DrawnText = {
    text: string
    font: string
}

const visibleTexts = (chart: ECharts) => chart.getZr().storage.getDisplayList(true)
    .filter(element => element.type === 'tspan' && !element.invisible)

const drawnText = (element: { style: unknown }): DrawnText => element.style as DrawnText

const markupOf = (
    spec: ChartSpec,
    width: number,
    plotInset?: number,
): string => {
    const chart = drawPlot(
        spec,
        width,
        plotInset,
    )

    try {
        // ECharts keeps its own bookkeeping in these attributes.
        return chart.renderToSVGString().replaceAll(/ecmeta_\w+="[^"]*"/g, '')
    } finally {
        chart.dispose()
    }
}

const sampleOf = (kind: string): ChartSpec => chartCatalog.find(entry => entry.kind === kind)!.sample

// Space between the bottom of the axis area and the bottom of the chart.
const spaceBelowAxis = (
    spec: ChartSpec,
    plotInset?: number,
): number => {
    const chart = drawPlot(
        spec,
        messageWidth,
        plotInset,
    )

    try {
        return plotHeight - Number(chart.convertToPixel({ yAxisIndex: 0 }, 0))
    } finally {
        chart.dispose()
    }
}

// The edges of the browser's box around every visible text in the chart.
const textEdges = (
    spec: ChartSpec,
    width: number,
    plotInset: number,
) => {
    const chart = drawPlot(
        spec,
        width,
        plotInset,
    )

    try {
        return visibleTexts(chart)
            .map(element => {
                const rect = element.getBoundingRect().clone()

                if (element.transform)
                    rect.applyTransform(element.transform)

                return {
                    text: drawnText(element).text,
                    left: rect.x,
                    top: rect.y - lineBoxOverhang,
                    right: rect.x + rect.width,
                    bottom: rect.y + rect.height + lineBoxOverhang,
                }
            })
    } finally {
        chart.dispose()
    }
}

beforeEach(() => {
    registry.template.mockReset()
    registry.template.mockRejectedValue(new Error('Registry unavailable'))
})

afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
    document.body.replaceChildren()
})

// =============================================================================
// PLOT LAYOUT
// =============================================================================

describe('Chart plot layout', () => {
    it('gives the plot most of a chat message and leaves only the axis labels below it', () => {
        const chart = drawPlot(population, messageWidth, 0)

        try {
            const first = Number(chart.convertToPixel({ xAxisIndex: 0 }, 0))
            const last = Number(chart.convertToPixel({ xAxisIndex: 0 }, population.rows.length - 1))
            const baseline = Number(chart.convertToPixel({ yAxisIndex: 0 }, 0))

            // The line itself, from its first point to its last.
            expect((last - first) / messageWidth).toBeGreaterThan(0.82)
            expect(messageWidth - last).toBeLessThan(10)
            expect(plotHeight - baseline).toBeLessThan(40)
        } finally {
            chart.dispose()
        }
    })

    it.each([
        {
            kind: 'line',
            spans: true,
        },
        {
            kind: 'area',
            spans: true,
        },
        {
            kind: 'bar',
            spans: false,
        },
        {
            kind: 'stackedBar',
            spans: false,
        },
    ])('keeps every $kind category and removes the edge gap only from lines and areas', ({
        kind,
        spans,
    }) => {
        const spec = {
            ...population,
            kind,
        }
        const axis = chartOptions(spec).xAxis as {
            boundaryGap?: boolean
            data: string[]
        }

        expect(axis.boundaryGap === false).toBe(spans)
        expect(axis.data).toEqual(spec.rows.map(row => row[0]))
    })

    it.each([180, 240, messageWidth, 900])('labels both ends of a line without overlap at %i pixels', width => {
        const names = [
            'Alpha (first recorded year)',
            ...Array.from({ length: 11 }, (_, i) => `Mid ${i + 1}`),
            'Omega (last projected year)',
        ]
        const labels = textEdges(
            {
                ...population,
                rows: names.map((name, i) => [name, i * 100]),
            },
            width,
            0,
        )
            .filter(({ text }) => /^(?:Alpha|Mid|Omega)/.test(text))
            .toSorted((a, b) => a.left - b.left)

        expect(labels.at(0)!.text.startsWith('Alpha')).toBe(true)
        expect(labels.at(-1)!.text.startsWith('Omega')).toBe(true)
        expect(labels.at(0)!.left).toBeGreaterThanOrEqual(0)
        expect(labels.at(-1)!.right).toBeLessThanOrEqual(width)
        expect(labels.slice(1).filter(({ left }, i) => left <= labels[i]!.right)).toEqual([])

        if (width === 900)
            expect(labels.length).toBeGreaterThan(2)
    })

    it.each([
        {
            name: 'an unlabeled line',
            spec: population,
        },
        {
            name: 'bars with a legend',
            spec: sampleOf('bar'),
        },
    ])('gives $name more height without an inset', ({ spec }) =>
        void expect(spaceBelowAxis(spec, 0)).toBeLessThan(spaceBelowAxis(spec)))

    it.each(
        [
            population,
            ...['bar', 'stackedBar', 'area', 'scatter', 'candlestick', 'boxplot', 'heatmap', 'funnel', 'sankey'].map(sampleOf),
        ].flatMap(spec => [240, messageWidth].map(
            width => ({
                kind: spec.kind,
                spec,
                width,
            }),
        )),
    )('keeps every $kind label inside a $width pixel chart without an inset', ({
        spec,
        width,
    }) => {
        const edges = textEdges(
            spec,
            width,
            0,
        )

        expect(edges.length).toBeGreaterThan(0)
        expect(edges.filter(({
            left,
            top,
            right,
            bottom,
        }) => left < 0 || top < 0 || right > width || bottom > plotHeight)).toEqual([])
    })

    it.each(
        chartCatalog.flatMap(({ sample }) => [180, messageWidth, 900].flatMap(
            width => [undefined, 0].map(
                plotInset => ({
                    kind: sample.kind,
                    sample,
                    width,
                    plotInset,
                }),
            ),
        )),
    )('draws $kind at $width pixels with inset $plotInset without repeating the title', ({
        sample,
        width,
        plotInset,
    }) => {
        const title = 'Title shown above the plot'
        const markup = markupOf(
            {
                ...sample,
                title,
            },
            width,
            plotInset,
        )

        expect(markup.startsWith('<svg')).toBe(true)
        expect(/NaN|undefined|Infinity/.test(markup)).toBe(false)
        expect(markup.includes(title)).toBe(false)
    })

    it('shortens long category and legend names in the drawing', () => {
        const category = 'A category name that is much longer than its share of the axis'
        const series = 'A series name that is much longer than a narrow legend can show'
        const markup = markupOf(
            {
                kind: 'bar',
                title: 'Long names',
                columns: ['Group', series, 'Short'],
                rows: [[category, 4, 7]],
            },
            messageWidth,
        )

        expect(markup.includes(category)).toBe(false)
        expect(markup.includes(series)).toBe(false)
        expect(markup.includes('A category name')).toBe(true)
        expect(markup.includes('A series name')).toBe(true)
        expect(markup.includes('Short')).toBe(true)
    })
})

// =============================================================================
// TITLE AND RESIZING
// =============================================================================

describe('Mounted chart', () => {
    it('keeps the complete title as wrapping text and redraws the plot when its size changes', async () => {
        const disconnect = vi.fn()
        let resize = () => {}
        vi.stubGlobal('ResizeObserver', class {
            constructor(callback: () => void) {
                resize = callback
            }

            observe = vi.fn()
            disconnect = disconnect
        })
        const host = document.createElement('div')
        document.body.append(host)
        const chart = mountChart(host, population)
        const plot = host.querySelector<HTMLElement>('[role="img"]')!
        const title = host.querySelector<HTMLElement>('[aria-hidden="true"]')!
        let width = messageWidth
        // Happy DOM has no layout, so the test supplies the plot's size.
        Object.defineProperties(plot, {
            clientWidth: { get: () => width },
            clientHeight: { value: plotHeight },
        })
        const drawnWidth = () => Number.parseFloat(plot.querySelector('svg')?.getAttribute('width') ?? '')

        expect(title.textContent).toBe(population.title)
        expect(title.style.whiteSpace).toBe('normal')
        expect(plot.contains(title)).toBe(false)

        resize()
        await vi.waitFor(() => expect(drawnWidth()).toBe(messageWidth), { timeout: 10000 })

        width = 240
        resize()
        await vi.waitFor(() => expect(drawnWidth()).toBe(240))
        expect(title.textContent).toBe(population.title)

        chart.destroy()
        expect(disconnect).toHaveBeenCalledOnce()
        expect(host.childElementCount).toBe(0)
    }, 15000)

    it.each([
        {
            source: 'the host style',
            value: '0',
            inset: 0,
        },
        {
            source: 'its default',
            value: '',
            inset: undefined,
        },
    ])('takes the plot inset from $source and lets the wheel scroll the page', async ({
        value,
        inset,
    }) => {
        let resize = () => {}
        vi.stubGlobal('ResizeObserver', class {
            constructor(callback: () => void) {
                resize = callback
            }

            observe = vi.fn()
            disconnect = vi.fn()
        })
        const host = document.createElement('div')
        document.body.append(host)
        const chart = mountChart(host, population)
        const plot = host.querySelector<HTMLElement>('[role="img"]')!
        plot.style.setProperty('--chart-plot-inset', value)
        Object.defineProperties(plot, {
            clientWidth: { value: messageWidth },
            clientHeight: { value: plotHeight },
        })
        resize()

        try {
            await vi.waitFor(() => expect(plot.querySelector('svg')).not.toBeNull(), { timeout: 10000 })
            const { grid } = getInstanceByDom(plot)!.getOption() as { grid: { left: number }[] }
            expect(grid[0]).toMatchObject(chartOptions(population, inset).grid as object)
            expect(plot.querySelector('svg text[fill*="--theme-text-muted"]')).not.toBeNull()

            // The shared styles set overscroll-behavior: none on every element,
            // so a scroll container that keeps it would stop the wheel.
            const blocking = [...host.querySelectorAll<HTMLElement>('div')].filter(
                ({ style }) => /auto|hidden|scroll/.test(`${style.overflow} ${style.overflowX} ${style.overflowY}`)
                    && style.overscrollBehavior !== 'auto',
            )
            expect(blocking.map(element => element.style.cssText)).toEqual([])
        } finally {
            chart.destroy()
        }
    }, 15000)

    it('waits for the host font and uses it for ticks, legend and tooltip', async () => {
        const fontFamily = 'Chart Test Font'
        let resize = () => {}
        let finishLoading = () => {}
        const load = vi.fn(() => new Promise<void>(resolve => {
            const finishEarlier = finishLoading
            finishLoading = () => {
                finishEarlier()
                resolve()
            }
        }))
        vi.stubGlobal('ResizeObserver', class {
            constructor(callback: () => void) {
                resize = callback
            }

            observe = vi.fn()
            disconnect = vi.fn()
        })
        const fonts = Object.getOwnPropertyDescriptor(document, 'fonts')
        Object.defineProperty(document, 'fonts', {
            configurable: true,
            value: { load },
        })
        const host = document.createElement('div')
        document.body.append(host)
        const mounted = mountChart(host, sampleOf('line'))
        const plot = host.querySelector<HTMLElement>('[role="img"]')!
        plot.style.fontFamily = fontFamily
        Object.defineProperties(plot, {
            clientWidth: { value: messageWidth },
            clientHeight: { value: plotHeight },
        })
        resize()

        try {
            expect(load).toHaveBeenCalledWith(expect.stringContaining(fontFamily))
            expect(plot.querySelector('svg')).toBeNull()

            finishLoading()
            await vi.waitFor(() => expect(plot.querySelector('svg')).not.toBeNull(), { timeout: 10000 })

            const chart = getInstanceByDom(plot)!
            const before = visibleTexts(chart).length
            chart.dispatchAction({
                type: 'showTip',
                seriesIndex: 0,
                dataIndex: 1,
            })
            await vi.waitFor(() => expect(visibleTexts(chart).length).toBeGreaterThan(before))

            const otherFonts = visibleTexts(chart).map(drawnText).filter(({ font }) => !font.includes(fontFamily))
            expect(otherFonts.map(({ text }) => text)).toEqual([])
        } finally {
            mounted.destroy()

            if (fonts)
                Object.defineProperty(document, 'fonts', fonts)
            else
                Reflect.deleteProperty(document, 'fonts')
        }
    }, 15000)

    it('shows markup in a title as plain text', () => {
        const title = '<img src=x onerror=alert(1)> {name}'
        const host = document.createElement('div')
        const chart = mountChart(
            host,
            {
                ...population,
                title,
            },
        )

        expect(host.querySelector('img')).toBeNull()
        expect(host.textContent).toBe(title)
        chart.destroy()
    })
})

// =============================================================================
// REGISTRY DEFINITIONS
// =============================================================================

describe('Chart registry definitions', () => {
    const pin = {
        id: 'line-soft',
        revision: 2,
    }
    const pinned: ChartSpec = {
        ...population,
        definition: pin,
    }

    const definitionOf = (overrides: Partial<ChartTemplateDefinition> = {}): ChartTemplateDefinition => ({
        ...pin,
        kind: 'line',
        name: 'Soft line',
        description: 'Show a trend with a smooth line.',
        data: 'A label followed by numbers.',
        sample: population,
        instructions: 'Use for trends.',
        useCases: ['Trends'],
        interpretation: 'Read from left to right.',
        style: {
            colors: ['#123456', '#abcdef'],
            smooth: true,
            showSymbol: false,
        },
        ...overrides,
    })

    const mountSized = (spec: ChartSpec) => {
        let resize = () => {}
        vi.stubGlobal('ResizeObserver', class {
            constructor(callback: () => void) {
                resize = callback
            }

            observe = vi.fn()
            disconnect = vi.fn()
        })
        const host = document.createElement('div')
        document.body.append(host)
        const chart = mountChart(host, spec)
        const plot = host.querySelector<HTMLElement>('[role="img"]')!
        Object.defineProperties(plot, {
            clientWidth: { value: messageWidth },
            clientHeight: { value: plotHeight },
        })
        resize()

        return {
            chart,
            host,
            plot,
            resize: () => resize(),
            drawn: () => vi.waitFor(() => expect(plot.querySelector('svg')).not.toBeNull(), { timeout: 10000 }),
            missing: () => vi.waitFor(() => expect(host.querySelector('[role="status"]')?.textContent).toMatch(/unavailable/), { timeout: 10000 }),
            series: () => (getInstanceByDom(plot)!.getOption() as { series: Record<string, unknown>[] }).series[0]!,
        }
    }

    it('draws a second preset of the same kind with its own style each time it is mounted', async () => {
        registry.template.mockImplementation(async (id: string) => definitionOf(
            id === pin.id
                ? {}
                : {
                    id,
                    revision: 1,
                    style: undefined,
                },
        ))

        for (const spec of [pinned, pinned]) {
            const mounted = mountSized(spec)
            await mounted.drawn()
            expect(mounted.series()).toMatchObject({
                smooth: true,
                showSymbol: false,
            })
            expect((getInstanceByDom(mounted.plot)!.getOption() as { color: string[] }).color).toEqual(['#123456', '#abcdef'])
            mounted.chart.destroy()
            expect(mounted.host.childElementCount).toBe(0)
        }

        expect(registry.template.mock.calls).toEqual([[pin.id, pin.revision], [pin.id, pin.revision]])

        const plain = mountSized(population)
        await plain.drawn()
        expect(registry.template).toHaveBeenLastCalledWith('line', 1)
        expect(plain.series().smooth).not.toBe(true)
        plain.chart.destroy()
    }, 30000)

    it.each([
        {
            name: 'the registry fails',
            load: () => Promise.reject(new Error('Offline')),
        },
        {
            name: 'the definition has another kind',
            load: async () => definitionOf({ kind: 'bar' }),
        },
    ])('draws an unpinned chart without a definition when $name', async ({ load }) => {
        registry.template.mockImplementation(load)
        const mounted = mountSized(population)

        try {
            await mounted.drawn()
            expect(mounted.host.querySelector('button')).toBeNull()
            expect(mounted.series().smooth).not.toBe(true)
        } finally {
            mounted.chart.destroy()
        }
    }, 15000)

    it('draws an unpinned chart when the registry never answers', async () => {
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
        registry.template.mockReturnValue(new Promise(() => {}))
        const mounted = mountSized(population)

        // Ends the wait for the registry without waiting in real time.
        await vi.runAllTimersAsync()
        vi.useRealTimers()

        try {
            await mounted.drawn()
        } finally {
            mounted.chart.destroy()
        }
    }, 15000)

    it.each([
        {
            name: 'the revision is missing',
            load: () => Promise.reject(new Error('Not found')),
        },
        {
            name: 'the definition has another kind',
            load: async () => definitionOf({ kind: 'bar' }),
        },
    ])('reports a pinned chart when $name and draws it only after a successful retry', async ({ load }) => {
        registry.template.mockImplementation(load)
        const mounted = mountSized(pinned)

        try {
            await mounted.missing()
            const notice = mounted.host.querySelector<HTMLElement>('[role="group"]')!
            const retry = notice.querySelector('button')!

            expect(notice.getAttribute('aria-label')).toBe(pinned.title)
            expect(notice.textContent).toContain('line-soft revision 2')
            expect(mounted.plot.contains(notice)).toBe(false)
            expect(mounted.plot.querySelector('svg')).toBeNull()

            // Resizing must not request the missing revision again.
            mounted.resize()
            expect(registry.template).toHaveBeenCalledTimes(1)

            retry.click()
            expect(notice.textContent).toContain('Loading chart definition')
            await mounted.missing()
            expect(mounted.host.querySelector('button')).toBe(retry)

            registry.template.mockImplementation(async () => definitionOf())
            retry.click()
            await mounted.drawn()
            expect(mounted.host.querySelector('button')).toBeNull()
            expect(mounted.plot.style.visibility).toBe('')
            expect(registry.template.mock.calls).toEqual(Array(3).fill([pin.id, pin.revision]))
        } finally {
            mounted.chart.destroy()
        }

        expect(mounted.host.childElementCount).toBe(0)
    }, 30000)

    it('completes the visible charts of an element before it is exported', async () => {
        const definition = Promise.withResolvers<ChartTemplateDefinition>()
        registry.template.mockReturnValue(definition.promise)
        const mounted = mountSized(pinned)
        // This chart never gets a size, so it must not hold up the export.
        const hidden = mountChart(mounted.host, pinned)
        const completed = vi.fn()
        const completion = (async () => {
            await completeCharts(document.body)
            completed()
        })()

        try {
            await new Promise(resolve => setTimeout(resolve))
            expect(completed).not.toHaveBeenCalled()

            definition.resolve(definitionOf())
            await completion
            expect(mounted.plot.querySelector('svg')).not.toBeNull()
            expect(mounted.series().smooth).toBe(true)
        } finally {
            hidden.destroy()
            mounted.chart.destroy()
        }
    }, 15000)

    it('rejects the export of a chart whose pinned definition is unavailable', async () => {
        const mounted = mountSized(pinned)

        try {
            await expect(completeCharts(document.body)).rejects.toThrow('Chart is unavailable')
            expect(registry.template).toHaveBeenCalledTimes(1)
        } finally {
            mounted.chart.destroy()
        }

        await expect(completeCharts(document.body)).resolves.toBeUndefined()
    }, 15000)

    it('draws nothing when it is destroyed before its definition arrives', async () => {
        let finish = (_definition: ChartTemplateDefinition) => {}
        registry.template.mockReturnValue(new Promise<ChartTemplateDefinition>(resolve => void (finish = resolve)))
        const mounted = mountSized(pinned)
        mounted.chart.destroy()
        finish(definitionOf())
        await import('echarts')
        await new Promise(resolve => setTimeout(resolve))

        expect(mounted.plot.querySelector('svg')).toBeNull()
        expect(mounted.host.childElementCount).toBe(0)
    }, 15000)

    it('uses only the supported style fields and plain colors', () => {
        const style = {
            colors: ['#123456', 'rgb(1, 2, 3)', 'teal', 'url(https://example.com/a.svg#b)', '#12'],
            smooth: 'yes',
            showSymbol: false,
            tooltip: { formatter: '<b>{b}</b>' },
        } as unknown as ChartTemplateDefinition['style']
        const options = chartOptions(
            population,
            undefined,
            undefined,
            style,
        )
        const [series] = options.series as Record<string, unknown>[]

        expect(options.color).toEqual(['#123456', 'rgb(1, 2, 3)', 'teal'])
        expect(options.tooltip).toEqual(chartOptions(population).tooltip)
        expect(series).not.toHaveProperty('smooth')
        expect(series!.showSymbol).toBe(false)
    })

    it('keeps the symbol of a single point and applies colors to a heatmap scale', () => {
        const style = {
            colors: ['#ffffff', '#123456'],
            showSymbol: false,
        }
        const [point] = chartOptions(
            {
                ...population,
                rows: [['2000', 6148]],
            },
            undefined,
            undefined,
            style,
        ).series as Record<string, unknown>[]

        expect(point).not.toHaveProperty('showSymbol')
        expect(chartOptions(
            sampleOf('heatmap'),
            undefined,
            undefined,
            style,
        ).visualMap).toMatchObject({ inRange: { color: style.colors } })
    })
})
