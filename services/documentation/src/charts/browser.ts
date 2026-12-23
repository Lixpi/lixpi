import {
    browserChartRegistry,
    chartSearchText,
    matchesChartSearch,
    type ChartExampleSummary,
    type ChartRegistryClient,
    type ChartRegistryIndex,
    type ChartTemplateSummary,
} from '@lixpi/constants'
import {
    createButton,
    type ButtonInstance,
} from '@lixpi/ui-kit/components/button'
import {
    createTextInput,
    type TextInputInstance,
} from '@lixpi/ui-kit/components/text-input'
import { html } from '@lixpi/ui-primitives/dom'
import { ChartExampleDetail } from './detail.ts'
import { ChartEditor } from './editor.ts'
import {
    chartFamilies,
    chartGroups,
    type ChartFamily,
} from './families.ts'
import {
    OpenedChart,
    type OpenedChartConfig,
} from './opened-chart.ts'
import {
    mountExamplePreview,
    mountTemplatePreview,
    usesSamplePreview,
} from './previews.ts'
import './browser.scss'

export type ChartRegistry = Pick<ChartRegistryClient, 'index' | 'template' | 'example'>

type Tile = {
    kind: 'template' | 'example'
    element: HTMLElement
    // Lowercase text the search field matches.
    text: string
}

type Section = {
    element: HTMLElement
    tiles: readonly Tile[]
}

// Adds the type name the gallery shows, which the registry does not know.
const tileText = (
    entry: ChartTemplateSummary | ChartExampleSummary,
    familyTitle = '',
): string => `${chartSearchText(entry)} ${familyTitle.toLowerCase()}`

const count = (
    amount: number,
    noun: string,
): string => `${amount} ${noun}${amount === 1 ? '' : 's'}`

// The chart gallery shows every family, or only the one its page names. It
// lists the registry's index and requests a definition only for a template that
// comes into view or a chart the reader opens. Tiles are built once; searching
// hides the ones that do not match. A template or an example opens in its own
// scroller over the gallery. The gallery stays laid out underneath, so its
// search and scroll position never have to be restored.
export class ChartBrowser {
    readonly frames = []
    private readonly page: HTMLElement
    private readonly gallery: HTMLElement
    private readonly search: TextInputInstance
    private readonly retry: ButtonInstance
    private readonly status = html`<span role="status"></span>` as HTMLElement
    private readonly note = html`<p className="chart-gallery-note"></p>` as HTMLElement
    private readonly content = html`<div></div>` as HTMLElement
    private readonly sampleCredit = html`<span></span>` as HTMLElement
    // Thumbnail charts are drawn at one fixed size and scaled to their tile, so
    // titles, legends and margins keep their proportions.
    private readonly thumbnailObserver = new ResizeObserver(entries => {
        for (const entry of entries) {
            const frame = entry.target as HTMLElement
            const canvas = frame.firstElementChild as HTMLElement | null

            if (
                canvas?.offsetWidth
                && entry.contentRect.width
            )
                frame.style.setProperty('--chart-thumbnail-scale', `${entry.contentRect.width / canvas.offsetWidth}`)
        }
    })
    private readonly removePreviews: (() => void)[] = []
    // Null until the registry has answered.
    private sections: readonly Section[] | null = null
    private opened: {
        chart: OpenedChart
        // The tile that takes the focus back.
        origin: HTMLElement
    } | null = null
    private destroyed = false

    constructor(
        host: HTMLElement,
        private readonly registry: ChartRegistry,
        private readonly family?: ChartFamily,
    ) {
        const title = family?.title ?? 'Apache ECharts'
        this.search = createTextInput({
            type: 'search',
            ariaLabel: family ? `Search ${title} charts` : 'Search all charts',
            placeholder: family ? `Search ${title}` : 'Search all charts',
            onInput: this.applySearch,
        })
        this.retry = createButton({
            label: 'Retry',
            className: 'chart-gallery-retry',
            onClick: this.retryIndex,
        })
        this.gallery = html`
            <section className="chart-gallery">
                <header className="chart-gallery-header">
                    <div className="chart-gallery-heading">
                        <h1 className="chart-gallery-title">${title}</h1>
                        ${this.note}
                        <p className="chart-gallery-note">Powered by <a
                                href="https://echarts.apache.org/"
                                target="_blank"
                                rel="noopener noreferrer"
                            >Apache ECharts</a> · ${this.status}</p>
                    </div>
                    <div className="chart-gallery-search">${this.search.element}</div>
                </header>
                ${this.retry.element}
                ${this.content}
                <footer className="chart-gallery-note chart-gallery-attribution">Powered by <a
                        href="https://echarts.apache.org/"
                        target="_blank"
                        rel="noopener noreferrer"
                    >Apache ECharts</a> · The Apache Software Foundation · <a
                        href="https://www.apache.org/licenses/LICENSE-2.0"
                        target="_blank"
                        rel="noopener noreferrer"
                    >Apache License 2.0</a>${this.sampleCredit}</footer>
            </section>
        ` as HTMLElement
        this.page = html`<div className="chart-browser">${this.gallery}</div>` as HTMLElement
        host.append(this.page)
        void this.loadIndex()
    }

    // The retry button disappears while loading, so it hands over the focus.
    private retryIndex = (): void => {
        this.search.element.focus({ preventScroll: true })
        void this.loadIndex()
    }

    private async loadIndex(): Promise<void> {
        this.retry.element.hidden = true
        this.status.textContent = 'Loading charts...'

        try {
            const index = await this.registry.index()

            if (this.destroyed)
                return

            this.showIndex(index)
        } catch {
            if (this.destroyed)
                return

            this.status.textContent = 'The chart library is unavailable.'
            this.retry.element.hidden = false
        }
    }

    private showIndex(index: ChartRegistryIndex): void {
        const { family } = this
        const examples = family ? index.examples.filter(example => example.category === family.category) : index.examples

        if (family)
            this.note.textContent = examples[0]?.guidance ?? ''

        if (examples.some(example => usesSamplePreview(example.id)))
            this.sampleCredit.textContent = ' · Previews marked Sample are illustrations drawn by Lixpi, not Apache images.'

        this.sections = [
            this.section(
                'Editable templates',
                index.templates.filter(template => !family || family.templates.includes(template.kind)).map(template => this.templateTile(template)),
            ),
            ...this.exampleSections(examples),
        ]
        this.content.replaceChildren(...this.sections.map(section => section.element))
        this.applySearch()
    }

    private exampleSections(examples: readonly ChartExampleSummary[]): Section[] {
        const tilesIn = (family: ChartFamily): Tile[] => examples.filter(example => example.category === family.category).map(
            example => this.exampleTile(example, family),
        )

        if (this.family)
            return [this.section(
                'Apache examples',
                tilesIn(this.family),
            )]

        const familyCategories = new Set(
            chartFamilies.map(family => family.category),
        )

        return [
            ...chartGroups.map(
                group => this.section(
                    group.title,
                    group.families.flatMap(tilesIn),
                ),
            ),
            // The registry can publish a category before the navigation has a page.
            this.section(
                'More charts',
                examples.filter(example => !familyCategories.has(example.category)).map(example => this.exampleTile(example)),
            ),
        ]
    }

    private section(
        title: string,
        tiles: readonly Tile[],
    ): Section {
        return {
            tiles,
            element: html`
                <section className="chart-section">
                    <h2 className="chart-section-title">${title}</h2>
                    <div className="chart-grid">${tiles.map(tile => tile.element)}</div>
                </section>
            ` as HTMLElement,
        }
    }

    private templateTile(template: ChartTemplateSummary): Tile {
        const load = () => this.registry.template(template.id, template.revision)
        const family = chartFamilies.find(member => member.templates.includes(template.kind))
        const canvas = html`<span className="chart-tile-canvas"></span>` as HTMLElement
        const preview = html`<span className="chart-tile-preview">${canvas}</span>` as HTMLElement
        const element = html`
            <button
                type="button"
                className="chart-tile"
                data-template=${template.id}
                data-kind=${template.kind}
                aria-label=${`Edit ${template.name} template`}
            >
                ${preview}
                <span className="chart-tile-name">${template.name}</span>
            </button>
        ` as HTMLButtonElement
        element.addEventListener(
            'click',
            () => this.open(
                {
                    name: template.name,
                    load: async () => {
                        const definition = await load()

                        return () => new ChartEditor(definition)
                    },
                },
                element,
            ),
        )
        this.removePreviews.push(
            mountTemplatePreview(canvas, load),
        )
        this.thumbnailObserver.observe(preview)

        return {
            kind: 'template',
            element,
            text: tileText(template, family?.title),
        }
    }

    private exampleTile(
        example: ChartExampleSummary,
        family?: ChartFamily,
    ): Tile {
        const familyTitle = family?.title ?? example.category
        const preview = html`<span className="chart-tile-preview"></span>` as HTMLElement
        this.removePreviews.push(
            mountExamplePreview(preview, example),
        )
        const element = html`
            <button
                type="button"
                className="chart-tile"
                data-example=${example.id}
                aria-label=${`Open ${example.name}, ${familyTitle}${usesSamplePreview(example.id) ? ', illustrative sample' : ''}`}
            >
                ${preview}
                <span className="chart-tile-name">${example.name}</span>
                ${this.family ? null : html`<span className="chart-tile-family">${familyTitle}</span>`}
            </button>
        ` as HTMLButtonElement
        element.addEventListener(
            'click',
            () => this.open(
                {
                    name: example.name,
                    load: async () => {
                        const definition = await this.registry.example(example.id, example.revision)

                        return () => new ChartExampleDetail(definition, family)
                    },
                },
                element,
            ),
        )

        return {
            kind: 'example',
            element,
            text: tileText(example, familyTitle),
        }
    }

    private applySearch = (): void => {
        if (!this.sections)
            return

        const query = this.search.getValue().trim()
        const visible = {
            template: 0,
            example: 0,
        }

        for (const section of this.sections) {
            let matches = 0

            for (const tile of section.tiles) {
                const matched = matchesChartSearch(tile.text, query)
                tile.element.hidden = !matched

                if (matched) {
                    matches += 1
                    visible[tile.kind] += 1
                }
            }

            section.element.hidden = matches === 0
        }

        const summary = [
            visible.template ? count(visible.template, 'editable template') : '',
            visible.example ? count(visible.example, 'example') : '',
        ].filter(Boolean).join(' · ')
        this.status.textContent = summary || this.emptyMessage(query)
    }

    private emptyMessage(query: string): string {
        if (!query)
            return 'No charts are published here.'

        return this.family
            ? `No match in ${this.family.title}. Open Apache ECharts in the navigation to search every type.`
            : 'No matching charts. Try a chart type, a task or a kind of data.'
    }

    private open(
        config: Omit<OpenedChartConfig, 'onBack'>,
        origin: HTMLElement,
    ): void {
        const chart = new OpenedChart({
            ...config,
            onBack: this.close,
        })
        this.opened = {
            chart,
            origin,
        }
        this.gallery.toggleAttribute('inert', true)
        this.page.append(chart.element)
        chart.focus()
    }

    private close = (): void => {
        if (!this.opened)
            return

        const {
            chart,
            origin,
        } = this.opened
        this.opened = null
        chart.destroy()
        this.gallery.toggleAttribute('inert', false)
        origin.focus({ preventScroll: true })
    }

    destroy = (): void => {
        this.destroyed = true
        this.thumbnailObserver.disconnect()

        for (const removePreview of this.removePreviews.splice(0))
            removePreview()

        this.opened?.chart.destroy()
        this.opened = null
        this.search.destroy()
        this.retry.destroy()
        this.page.remove()
    }
}

export const mountCharts = (
    host: HTMLElement,
    exampleId?: string,
    registry: ChartRegistry = browserChartRegistry(),
): ChartBrowser =>
    new ChartBrowser(
        host,
        registry,
        chartFamilies.find(family => family.id === exampleId),
    )
