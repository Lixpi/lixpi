import {
    browserChartRegistry,
    chartDefinitionPin,
    type ChartDefinitionPin,
    type ChartSpec,
    type ChartTemplateDefinition,
} from '@lixpi/constants'
import { createDocumentHtml } from '@lixpi/ui-primitives/dom'
import {
    type ECharts,
    type EChartsOption,
} from 'echarts'

import {
    createButton,
    type ButtonInstance,
} from '../button/index.ts'

const chartNames: Record<string, string> = {
    boxplot: 'box plot',
    graph: 'network',
    parallel: 'parallel coordinates',
    stackedBar: 'stacked bar',
}
const describedTextLimit = 60
const describedValueLimit = 6
const describedRowLimit = 12
const describedDetailLimit = 800
const plotLabelLimit = 24
const defaultPlotInset = 8
// Heights of the one-line legend and the heatmap color scale, each with a small
// gap that separates it from the axis labels.
const legendHeight = 19
const colorScaleHeight = 27
const controlPadding = 5
// Half of a label's line and half of a scatter point. A drawing that can place
// either one on its edge needs this room even without an inset.
const labelOverhang = 8
const pointOverhang = 5
// ECharts measures a line of text shorter than the browser draws it, so text
// placed exactly on the edge would lose part of its glyphs.
const glyphClearance = 2
const axisFontSize = 12
const axisLabelGap = 12
// A font, or the definition of a chart without a pin, that never arrives must
// not keep the chart hidden.
const loadLimit = 3000

type ChartStyle = NonNullable<ChartTemplateDefinition['style']>

// ECharts copies colors into SVG attributes, so a definition can only supply
// plain color values. This excludes url() and other references.
const plainColor = /^(?:#(?:[\da-f]{3,4}|[\da-f]{6}|[\da-f]{8})|[a-z]+|(?:rgb|hsl)a?\([\d\s.,%/]+\))$/i

const loadTimeout = (): Promise<undefined> => new Promise(resolve => setTimeout(resolve, loadLimit))

const shorten = (
    text: string,
    limit: number,
): string => {
    const characters = [...text]

    return characters.length > limit
        ? `${characters.slice(0, limit - 1).join('')}…`
        : text
}

// Long names would take the room that belongs to the plot. The tooltip and the
// accessible description still carry more of the name.
const shortenLabel = (value: string | number): string => shorten(
    String(value),
    plotLabelLimit,
)

const categoryAxis = (data: string[]) => ({
    type: 'category',
    data,
    axisLabel: {
        formatter: shortenLabel,
        hideOverlap: true,
    },
})

// Lines and areas run from the first category to the last without the half
// category that bars need on each side. A single point stays centered.
const spansPlot = ({
    kind,
    rows,
}: ChartSpec): boolean => (kind === 'line' || kind === 'area') && rows.length > 1

// The first and last labels start and end with the plot. fitCategoryLabels adds
// the labels between them once the drawn width is known.
const spanningAxis = (data: string[]) => ({
    type: 'category',
    data,
    boundaryGap: false,
    axisLabel: {
        fontSize: axisFontSize,
        formatter: shortenLabel,
        interval: (index: number) => index === 0 || index === data.length - 1,
        showMinLabel: true,
        showMaxLabel: true,
        alignMinLabel: 'left',
        alignMaxLabel: 'right',
    },
})

type MeasureText = (text: string) => number

const shortenToWidth = (
    text: string,
    width: number,
    measure: MeasureText,
): string => {
    let limit = [...text].length

    while (
        limit > 1
        && measure(
            shorten(text, limit),
        ) > width
    )
        limit--

    return shorten(text, limit)
}

// ECharts can drop the last category when it thins out labels. This keeps both
// ends and fills in every nth label between them, using the smallest n that fits.
export const fitCategoryLabels = (
    plot: ECharts,
    spec: ChartSpec,
    measure: MeasureText,
): void => {
    if (!spansPlot(spec))
        return

    const names = spec.rows.map(
        row => shortenLabel(
            String(row[0]),
        ),
    )
    const last = names.length - 1
    const start = Number(
        plot.convertToPixel({ xAxisIndex: 0 }, 0),
    )
    const length = Number(
        plot.convertToPixel({ xAxisIndex: 0 }, last),
    ) - start

    if (!(length > axisLabelGap))
        return

    if (measure(names[0]!) + axisLabelGap + measure(names[last]!) > length) for (const edge of [0, last])
        names[edge] = shortenToWidth(
            names[edge]!,
            (length - axisLabelGap) / 2,
            measure,
        )

    const firstEnd = measure(names[0]!)
    const lastStart = length - measure(names[last]!)
    const interiorAt = (step: number): number[] | null => {
        const interior: number[] = []
        let end = firstEnd

        for (let i = step; i < last; i += step) {
            const center = (i / last) * length
            const half = measure(names[i]!) / 2

            if (center + half + axisLabelGap > lastStart)
                break

            if (center - half < end + axisLabelGap)
                return null

            interior.push(i)
            end = center + half
        }

        return interior
    }
    let step = 1
    let interior = interiorAt(step)

    while (!interior) {
        step++
        interior = interiorAt(step)
    }

    const shown = new Set([
        0,
        ...interior,
        last,
    ])

    plot.setOption(
        {
            xAxis: {
                axisLabel: {
                    interval: (index: number) => shown.has(index),
                    formatter: (_value: string, index: number) => names[index] ?? '',
                },
            },
        } as EChartsOption,
    )
}

const describeCount = (
    count: number,
    noun: string,
): string => `${count} ${noun}${count === 1 ? '' : 's'}`

const describeCell = (cell: string | number | null | undefined): string => {
    if (
        typeof cell !== 'string'
        && !Number.isFinite(cell)
    )
        return 'no data'

    return shorten(
        String(cell).trim().split(/\s+/).join(' '),
        describedTextLimit,
    )
}

const describeRow = (
    {
        kind,
        columns,
    }: ChartSpec,
    row: ChartSpec['rows'][number],
): string => {
    const linked = kind === 'graph' || kind === 'sankey'
    const labelCount = kind === 'scatter'
        ? 0
        : linked
            || kind === 'heatmap'
            ? 2
            : 1
    const labels = row.slice(0, labelCount).map(cell => describeCell(cell))
    const values = columns.slice(labelCount, labelCount + describedValueLimit).map(
        (name, i) => `${describeCell(name)} ${describeCell(row[labelCount + i])}`,
    )
    const hidden = columns.length - labelCount - values.length

    if (hidden > 0)
        values.push(
            describeCount(hidden, 'more value'),
        )

    const prefix = labels.length ? `${labels.join(linked ? ' to ' : ', ')}: ` : ''

    return `${prefix}${values.join(', ')}`
}

// The text ECharts generates by itself reports NaN for stacked and linked data,
// so describe the first rows of the chart data within fixed limits instead.
const describeChart = (spec: ChartSpec): string => {
    const details: string[] = []
    let length = 0

    for (const row of spec.rows.slice(0, describedRowLimit)) {
        const detail = describeRow(spec, row)

        if (
            details.length
            && length + detail.length > describedDetailLimit
        )
            break

        details.push(detail)
        length += detail.length
    }

    const hidden = spec.rows.length - details.length

    if (hidden > 0)
        details.push(
            describeCount(hidden, 'more row'),
        )

    const name = chartNames[spec.kind] ?? spec.kind
    const size = describeCount(spec.rows.length, 'row')

    return `${spec.title}: ${name} chart, ${size}. ${details.join('; ')}.`
}

// Only construct options from the shared data contract. Callers and registry
// definitions cannot supply HTML formatters, executable functions, URLs or
// ECharts extension options.
export const chartOptions = (
    spec: ChartSpec,
    requestedInset = defaultPlotInset,
    fontFamily?: string,
    style: ChartStyle = {},
): EChartsOption => {
    const colors = Array.isArray(style.colors)
        ? style.colors.filter(color => typeof color === 'string' && plainColor.test(color))
        : []
    const plotInset = Math.max(requestedInset, glyphClearance)
    // The legend and color scale sit on the bottom edge of the chart.
    const edgePadding = Math.min(plotInset, controlPadding)
    const edgeControl = {
        bottom: 0,
        padding: [controlPadding, controlPadding, edgePadding, controlPadding],
    }
    const {
        kind,
        title,
        columns,
        rows,
    } = spec
    const labels = rows.map(row => String(row[0]))
    const points = rows.map(
        row=>({
            name:String(row[0]),
            value:Number(row[1]),
        }),
    )
    const group = ['line', 'bar', 'stackedBar', 'area'].includes(kind)
    const base = {
        animation: false,
        ...(fontFamily ? { textStyle: { fontFamily } } : {}),
        ...(colors.length ? { color: colors } : {}),
        aria: {
            enabled: true,
            label: { description: describeChart(spec) },
        },
        // ECharts does not wrap titles to the chart width, so mountChart shows
        // the title as page text above the plot.
        title:{
            text:title,
            show:false,
        },
        tooltip:{
            renderMode:'richText',
            confine:true,
        },
        // These insets bound the axis labels and names as well as the plot.
        grid:{
            top:plotInset,
            left:plotInset,
            right:plotInset,
            bottom:plotInset,
            outerBoundsMode:'same',
            outerBoundsContain:'all',
        },
    }
    let config: Record<string,unknown>

    if (group) {
        const legend = columns.length > 2
        const spanning = spansPlot(spec)
        // A single point has no line, so it always keeps its symbol.
        const lineStyle = spanning
            ? {
                ...(typeof style.smooth === 'boolean' ? { smooth: style.smooth } : {}),
                ...(typeof style.showSymbol === 'boolean' ? { showSymbol: style.showSymbol } : {}),
            }
            : {}
        config = {
            grid:{
                ...base.grid,
                // The last point sits on the right edge of the plot.
                right:spanning ? Math.max(plotInset, pointOverhang) : plotInset,
                bottom:legend ? legendHeight + edgePadding + plotInset : plotInset,
            },
            legend:{
                ...edgeControl,
                show:legend,
                type:'scroll',
                formatter:shortenLabel,
            },
            xAxis:spanning ? spanningAxis(labels) : categoryAxis(labels),
            yAxis:{type:'value'},
            series:columns.slice(1).map(
                (name, i)=>({
                    name,
                    type:kind==='bar'
                        || kind==='stackedBar'
                        ? 'bar'
                        : 'line',
                    data: rows.map(row=> row[i+1]),
                    ...(kind==='area'?{areaStyle:{}}:{}),
                    ...(kind==='stackedBar'?{stack:'total'}:{}),
                    ...lineStyle,
                }),
            ),
        }
    } else if (kind === 'scatter')
        config = {
            grid: {
                ...base.grid,
                right: Math.max(plotInset, pointOverhang),
            },
            xAxis: {
                type: 'value',
                name: shortenLabel(columns[0]!),
                nameLocation: 'middle',
                nameGap: 26,
            },
            yAxis: {
                type: 'value',
                name: shortenLabel(columns[1]!),
                // Start at the axis line. A centered name would push the plot right.
                nameTextStyle: { align: 'left' },
            },
            series: [{
                type: kind,
                data: rows,
            }],
        }
    else if (
        kind === 'pie'
        || kind === 'donut'
    )
        config = { series: [{
            type: 'pie',
            center: ['50%', '50%'],
            radius: kind === 'pie' ? '70%' : ['38%', '70%'],
            data: points,
        }] }
    else if (
        kind === 'candlestick'
        || kind === 'boxplot'
    )
        config = {
            xAxis: categoryAxis(labels),
            yAxis: {
                type: 'value',
                scale: true,
            },
            series: [{
                type: kind,
                data: rows.map(row => row.slice(1)),
            }],
        }
    else if (kind === 'heatmap') {
        const x = [...new Set(labels)]
        const y = [...new Set(
            rows.map(row => String(row[1])),
        )]
        const values = rows.map(row => Number(row[2]))
        config = {
            grid:{
                ...base.grid,
                bottom:colorScaleHeight + edgePadding + plotInset,
            },
            xAxis:categoryAxis(x),
            yAxis:categoryAxis(y),
            visualMap:{
                ...edgeControl,
                min:Math.min(...values),
                max:Math.max(...values),
                orient:'horizontal',
                left:'center',
                ...(colors.length ? { inRange: { color: colors } } : {}),
            },
            series:[{
                type:kind,
                data:rows.map(
                    row=>[x.indexOf(
                        String(row[0]),
                    ),y.indexOf(
                        String(row[1]),
                    ),row[2]],
                ),
            }],
        }
    } else if (kind === 'radar')
        config = {
            radar: {
                indicator: columns.slice(1).map(name => ({ name })),
                axisName: { formatter: shortenLabel },
                radius: '62%',
                center: ['50%', '50%'],
            },
            series: [{
                type: kind,
                data: rows.map(
                    row => ({
                        name: String(row[0]),
                        value: row.slice(1),
                    }),
                ),
            }],
        }
    else if (kind === 'parallel')
        config = {
            // Names are centered above their axes, so the outer axes keep half
            // of the longest name inside the chart.
            parallel: {
                top: 34,
                left: 44,
                right: 44,
                bottom: 12,
            },
            parallelAxis: columns.slice(1).map(
                (name, dim) => ({
                    dim,
                    name,
                    nameTruncate: { maxWidth: 80 },
                }),
            ),
            series: [{
                type: kind,
                data: rows.map(
                    row => ({
                        name: String(row[0]),
                        value: row.slice(1),
                    }),
                ),
            }],
        }
    else if (
        kind === 'graph'
        || kind === 'sankey'
    ) {
        const names = [...new Set(
            rows.flatMap(row => [String(row[0]), String(row[1])]),
        )]
        config = {series:[{
            type:kind,
            // Network names are centered on their nodes. Sankey names sit to
            // the right of theirs, including the last column.
            ...(kind==='graph'?{
                top:18,
                right:46,
                left:46,
                bottom:18,
                layout:'circular',
                symbolSize:22,
            }:{
                top:Math.max(plotInset, labelOverhang),
                right:88,
                left:plotInset,
                bottom:Math.max(plotInset, labelOverhang),
            }),
            label:{
                show:true,
                width:80,
                overflow:'truncate',
            },
            data:names.map(name=> ({name})),
            links:rows.map(
                row=> ({
                    source:String(row[0]),
                    target:String(row[1]),
                    value:row[2],
                }),
            ),
        }]}
    } else if (kind === 'gauge')
        config = { series: [{
            type: kind,
            center: ['50%', '54%'],
            radius: '92%',
            data: points,
            detail: { fontSize: 20 },
        }] }
    else if (kind === 'funnel')
        config = { series: [{
            type: kind,
            // Names are centered on their stages, which can be shorter than a line.
            top: Math.max(plotInset, labelOverhang),
            left: plotInset,
            // The widest stage still needs its guide line and name beside it.
            right: 108,
            bottom: Math.max(plotInset, labelOverhang),
            label: {
                width: 80,
                overflow: 'truncate',
            },
            data: points,
        }] }
    else if (kind === 'treemap')
        config = { series: [{
            type: kind,
            top: 0,
            left: 0,
            width: '100%',
            height: '100%',
            data: points,
            roam: false,
            nodeClick: false,
            breadcrumb: { show: false },
        }] }
    else
        throw new Error('Unsupported chart type')

    return {
        ...base,
        ...config,
    } as EChartsOption
}

export type ChartInstance = {
    destroy: () => void
}

// ECharts writes these paints to the SVG. Keeping the references intact lets
// mounted charts follow their enclosing theme without reloading a definition.
const chartAxis = {
    axisLabel: { color: 'var(--theme-text-muted, currentColor)' },
    nameTextStyle: { color: 'var(--theme-text-secondary, currentColor)' },
    axisLine: { lineStyle: { color: 'var(--theme-border, currentColor)' } },
    splitLine: { lineStyle: { color: 'var(--theme-border, currentColor)' } },
}
const chartTheme = {
    textStyle: { color: 'var(--theme-text, currentColor)' },
    categoryAxis: chartAxis,
    valueAxis: chartAxis,
    timeAxis: chartAxis,
    logAxis: chartAxis,
    legend: {
        textStyle: { color: 'var(--theme-text-secondary, currentColor)' },
        pageTextStyle: { color: 'var(--theme-text-muted, currentColor)' },
        pageIconColor: 'var(--theme-text-secondary, currentColor)',
        pageIconInactiveColor: 'var(--theme-text-disabled, currentColor)',
    },
    visualMap: { textStyle: { color: 'var(--theme-text-secondary, currentColor)' } },
    tooltip: {
        backgroundColor: 'var(--theme-surface-secondary)',
        borderColor: 'var(--theme-border)',
        textStyle: { color: 'var(--theme-text, currentColor)' },
    },
}

const frameStyle = {
    display: 'flex',
    flexDirection: 'column',
    flex: '1 1 auto',
    boxSizing: 'border-box',
    width: '100%',
    height: '100%',
    minWidth: '0',
    minHeight: '0',
    overflow: 'clip',
}
// Hosts have a fixed height by default, so a long title scrolls instead of
// pushing the plot out. A host that can grow lifts that limit and gives the plot
// a minimum height.
//
// The shared scrollbar styles set overscroll-behavior: none on every element,
// which would end a wheel scroll at the title even when it has nothing to
// scroll. The whole-pixel line height keeps the plot below on whole pixels,
// because ECharts rounds a fractional height up past the visible edge.
const titleStyle = {
    flex: '0 0 auto',
    boxSizing: 'border-box',
    maxHeight: 'var(--chart-title-max-height, 50%)',
    margin: '0',
    padding: 'var(--chart-title-padding, 6px 8px 4px)',
    overflowY: 'auto',
    overscrollBehavior: 'auto',
    color: 'var(--theme-heading, currentColor)',
    fontSize: '15px',
    fontWeight: '700',
    lineHeight: '20px',
    textAlign: 'var(--chart-title-align, center)',
    whiteSpace: 'normal',
    overflowWrap: 'anywhere',
}
const plotAreaStyle = {
    position: 'relative',
    flex: '1 1 0px',
    minWidth: '0',
    minHeight: 'var(--chart-plot-min-height, 0px)',
}
// ECharts gives its drawing a pixel size. Keeping the plot out of flow stops the
// old drawing from holding the host open when it shrinks.
const plotStyle = {
    position: 'absolute',
    inset: '0',
    overflow: 'clip',
}
// Auto margins center the content and still let all of it scroll into view when
// the plot is too short for it.
const noticeStyle = {
    position: 'absolute',
    inset: '0',
    display: 'flex',
    overflowY: 'auto',
    overscrollBehavior: 'auto',
}
const noticeContentStyle = {
    display: 'flex',
    flexDirection: 'column',
    alignItems: 'center',
    gap: '8px',
    boxSizing: 'border-box',
    maxWidth: '100%',
    margin: 'auto',
    padding: '8px',
    color: 'var(--theme-text, currentColor)',
    fontSize: '14px',
    textAlign: 'center',
    whiteSpace: 'normal',
    overflowWrap: 'anywhere',
}

type DefinitionNotice = {
    element: HTMLElement
    status: HTMLElement
    retry: ButtonInstance
}

type DrawnTextStyle = {
    fontFamily?: string
    rich?: Record<string, { fontFamily?: string }>
}

// Finds the chart behind a plot element without extending the chart's lifetime.
const chartViews = new WeakMap<Element, ChartView>()

class ChartView implements ChartInstance {
    private readonly frame: HTMLElement
    private readonly plotArea: HTMLElement
    private readonly plotElement: HTMLElement
    private readonly observer?: ResizeObserver
    private plot?: ECharts
    private notice?: DefinitionNotice
    private measure: MeasureText = () => 0
    private closed = false
    private loading?: Promise<void>

    constructor(
        host: HTMLElement,
        private readonly spec: ChartSpec,
    ) {
        const html = createDocumentHtml(host.ownerDocument)
        this.plotElement = html`
            <div
                role="img"
                aria-label=${spec.title}
                style=${plotStyle}
            ></div>
        ` as HTMLElement
        this.plotArea = html`<div style=${plotAreaStyle}>${this.plotElement}</div>` as HTMLElement
        // The plot's accessible description already starts with the title.
        this.frame = html`
            <div style=${frameStyle}>
                <div
                    aria-hidden="true"
                    style=${titleStyle}
                >${spec.title}</div>
                ${this.plotArea}
            </div>
        ` as HTMLElement
        host.append(this.frame)
        chartViews.set(this.plotElement, this)

        // A title that wraps onto another line resizes the plot, so watching the
        // plot covers both host and title changes.
        if (typeof ResizeObserver !== 'undefined') {
            this.observer = new ResizeObserver(() => void this.draw())
            this.observer.observe(this.plotElement)
        }

        void this.draw()
    }

    // ECharts lays out in pixels and sets a font on every label, so the host's
    // inset and inherited font are read from its styles.
    private readHostStyles(): {
        inset?: number
        fontFamily?: string
    } {
        const styles = this.plotElement.ownerDocument.defaultView?.getComputedStyle(this.plotElement)
        const inset = Number.parseFloat(styles?.getPropertyValue('--chart-plot-inset') ?? '')

        return {
            inset: inset >= 0 ? inset : undefined,
            fontFamily: styles?.fontFamily || undefined,
        }
    }

    // ECharts measures labels once and remembers their widths, so the font has to
    // be there first. The tooltip also uses a bold weight.
    private async loadFont(fontFamily?: string): Promise<void> {
        const { fonts } = this.plotElement.ownerDocument

        if (
            !fonts
            || !fontFamily
        )
            return

        try {
            await Promise.race([
                Promise.all(
                    ['normal', 'bold'].map(weight => fonts.load(`${weight} ${axisFontSize}px ${fontFamily}`)),
                ),
                loadTimeout(),
            ])
        } catch {
            // The next font in the family draws the text instead.
        }
    }

    private async readDefinitionStyle({
        id,
        revision,
    }: ChartDefinitionPin): Promise<ChartStyle> {
        const template = await browserChartRegistry().template(id, revision)

        if (template.kind !== this.spec.kind)
            throw new Error('Chart definition has a different kind')

        return template.style ?? {}
    }

    // A pinned chart draws only with its exact revision, so null reports that the
    // revision is unavailable. A chart without a pin draws without the registry.
    private async loadStyle(): Promise<ChartStyle | null> {
        const pinned = Boolean(this.spec.definition)

        try {
            const style = this.readDefinitionStyle(
                chartDefinitionPin(this.spec),
            )

            return pinned
                ? await style
                : await Promise.race([style, loadTimeout()]) ?? {}
        } catch {
            return pinned ? null : {}
        }
    }

    // The plot is announced as an image, which hides the controls inside it, so
    // the notice sits beside it. The hidden plot keeps its size for a retry.
    private showUnavailableDefinition(): void {
        const { definition } = this.spec

        if (!this.notice) {
            const { ownerDocument } = this.plotElement
            const html = createDocumentHtml(ownerDocument)
            const status = html`<div role="status"></div>` as HTMLElement
            const retry = createButton({
                label: 'Retry',
                size: 'x-small',
                document: ownerDocument,
                onClick: () => void this.load(),
            })
            const element = html`
                <div
                    role="group"
                    aria-label=${this.spec.title}
                    style=${noticeStyle}
                >
                    <div style=${noticeContentStyle}>
                        ${status}
                        ${retry.element}
                    </div>
                </div>
            ` as HTMLElement
            this.notice = {
                element,
                status,
                retry,
            }
            this.plotElement.style.visibility = 'hidden'
            this.plotArea.append(element)
        }

        this.notice.status.textContent = `Chart definition ${definition?.id} revision ${definition?.revision} is unavailable`
    }

    private clearNotice(): void {
        this.notice?.retry.destroy()
        this.notice?.element.remove()
        this.notice = undefined
        this.plotElement.style.visibility = ''
    }

    // A drawn tooltip ignores the chart's font option. Its text is added straight
    // to the renderer, so it gets the font there, before ECharts measures it.
    private useTooltipFont(
        plot: ECharts,
        fontFamily: string,
    ): void {
        const renderer = plot.getZr()
        const add = renderer.add.bind(renderer)
        renderer.add = element => {
            if (element.type === 'text') {
                const { style } = element as unknown as { style: DrawnTextStyle }

                for (const part of [style, ...Object.values(style.rich ?? {})])
                    part.fontFamily = fontFamily
            }

            add(element)
        }
    }

    private fitLabels(plot: ECharts): void {
        fitCategoryLabels(
            plot,
            this.spec,
            this.measure,
        )
    }

    private get drawable(): boolean {
        return !this.closed && this.plotElement.clientWidth > 0 && this.plotElement.clientHeight > 0
    }

    // Finishes the drawing at the current size. A chart that has no size takes no
    // space on the page, so it has nothing to draw.
    async complete(): Promise<void> {
        await this.loading
        await this.draw()

        if (!this.drawable)
            return

        if (!this.plot)
            throw new Error('Chart is unavailable')

        // ECharts otherwise waits for the next animation frame after a resize.
        this.plot.getZr().flush()
    }

    private async draw(): Promise<void> {
        if (
            !this.drawable
            || this.loading
        )
            return

        if (this.plot) {
            this.plot.resize()
            this.fitLabels(this.plot)

            return
        }

        // Only the retry button requests an unavailable definition again.
        if (!this.notice)
            await this.load()
    }

    private async load(): Promise<void> {
        if (this.loading)
            return

        this.loading = this.loadPlot()

        try {
            await this.loading
        } finally {
            this.loading = undefined
        }
    }

    private async loadPlot(): Promise<void> {
        // Changing the text also announces a retry that fails again.
        if (this.notice)
            this.notice.status.textContent = 'Loading chart definition'

        try {
            const {
                inset,
                fontFamily,
            } = this.readHostStyles()
            const [{
                graphic,
                init,
            }, style] = await Promise.all([
                import('echarts'),
                this.loadStyle(),
                this.loadFont(fontFamily),
            ])

            if (this.closed)
                return

            if (!style) {
                this.showUnavailableDefinition()

                return
            }

            this.clearNotice()

            // The host can lose its size during loading. The next resize draws.
            if (
                !this.plotElement.clientWidth
                || !this.plotElement.clientHeight
            )
                return

            const font = `${axisFontSize}px ${fontFamily ?? 'sans-serif'}`
            this.measure = text =>
                new graphic.Text({
                    style: {
                        text,
                        font,
                    },
                }).getBoundingRect().width

            this.plot = init(
                this.plotElement,
                chartTheme,
                { renderer: 'svg' },
            )
            // ECharts hides the overflow of its drawing, which makes it a scroll
            // container that stops the wheel. Clipping looks the same and lets
            // the wheel reach the page or panel around the chart.
            this.plot.getZr().painter.getViewportRoot().style.overflow = 'clip'

            if (fontFamily)
                this.useTooltipFont(this.plot, fontFamily)

            this.plot.setOption(
                chartOptions(
                    this.spec,
                    inset,
                    fontFamily,
                    style,
                ),
            )
            this.fitLabels(this.plot)
        } catch {
            this.clearNotice()
            this.plot?.dispose()
            this.plot = undefined
            this.plotElement.textContent = 'Chart preview unavailable'
        }
    }

    destroy = (): void => {
        this.closed = true
        this.observer?.disconnect()
        this.plot?.dispose()
        this.clearNotice()
        this.frame.remove()
    }
}

export const mountChart = (
    host:HTMLElement,
    spec:ChartSpec,
): ChartInstance => new ChartView(host, spec)

// Waits until every visible chart inside the element is drawn, for a page that
// is exported as an image. It rejects when a chart cannot be drawn, for example
// because its pinned definition is unavailable.
export const completeCharts = async (root: Element): Promise<void> => {
    await Promise.all(
        [...root.querySelectorAll('[role="img"]')].map(element => chartViews.get(element)?.complete()),
    )
}
