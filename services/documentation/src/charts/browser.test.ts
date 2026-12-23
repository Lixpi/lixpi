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
    ChartRegistryClient,
    chartSearchKeywords,
    type ChartExampleDefinition,
    type ChartExampleSummary,
    type ChartRegistryIndex,
    type ChartSpec,
    type ChartTemplateDefinition,
    type ChartTemplateSummary,
} from '@lixpi/constants'
import {
    chartCatalog,
    chartExamples,
} from '@lixpi/constants/chart-catalog'
import { chartExampleDetails } from '@lixpi/constants/chart-example-details'
import { mountChart } from '@lixpi/ui-kit/components/chart'
import {
    mountCharts,
    type ChartBrowser,
    type ChartRegistry,
} from './browser.ts'
import {
    chartInterpretations,
    templateGuides,
} from './guidance.ts'
import { tableRowLimit } from './guide.ts'
import { usesSamplePreview } from './previews.ts'

vi.mock('@lixpi/ui-kit/components/chart', () => ({ mountChart: vi.fn(() => ({ destroy: vi.fn() })) }))

// =============================================================================
// REGISTRY FIXTURE
// =============================================================================

// Differs from the first revision, so a hard-coded one shows up.
const publishedRevision = 3

const builtInTemplates: ChartTemplateDefinition[] = chartCatalog.map(template => {
    const guide = templateGuides[template.kind]!

    return {
        ...template,
        id: template.kind,
        revision: publishedRevision,
        instructions: guide.instructions,
        useCases: [...guide.useCases],
        interpretation: chartInterpretations[template.kind]!,
    }
})

// A preset the application has never heard of, drawn by an existing kind.
const preset: ChartTemplateDefinition = {
    ...builtInTemplates.find(template => template.kind === 'line')!,
    id: 'quarterly-forecast',
    revision: 7,
    name: 'Quarterly forecast',
    description: 'Show a forecast as smooth lines.',
    style: {
        colors: ['#123456'],
        smooth: true,
    },
}

const templates = [...builtInTemplates, preset]

const examples: ChartExampleDefinition[] = chartExamples.map(
    example => ({
        ...example,
        ...chartExampleDetails[example.id]!,
        revision: publishedRevision,
        interpretation: chartInterpretations[example.category]!,
    }),
)

const templateSummary = ({
    id,
    revision,
    kind,
    name,
    description,
}: ChartTemplateDefinition): ChartTemplateSummary => ({
    id,
    revision,
    kind,
    name,
    description,
})

const exampleSummary = ({
    id,
    name,
    category,
    revision,
    guidance,
    url,
}: ChartExampleDefinition): ChartExampleSummary => ({
    id,
    name,
    category,
    revision,
    guidance,
    url,
})

const publishedIndex = (): ChartRegistryIndex => ({
    templates: templates.map(templateSummary),
    examples: examples.map(exampleSummary),
})

const find = <Definition extends {
    id: string
    revision: number
}>(
    definitions: readonly Definition[],
    id: string,
    revision: number,
): Definition => {
    const definition = definitions.find(item => item.id === id && item.revision === revision)

    if (!definition)
        throw new Error(`No definition ${id} revision ${revision}`)

    return definition
}

const createRegistry = () => ({
    index: vi.fn<ChartRegistry['index']>(async () => publishedIndex()),
    template: vi.fn<ChartRegistry['template']>(async (id, revision) => find(
        templates,
        id,
        revision,
    )),
    example: vi.fn<ChartRegistry['example']>(async (id, revision) => find(
        examples,
        id,
        revision,
    )),
})

const pinned = ({
    id,
    revision,
    sample,
}: ChartTemplateDefinition): ChartSpec => ({
    ...sample,
    definition: {
        id,
        revision,
    },
})

// =============================================================================
// PAGE HELPERS
// =============================================================================

// Nothing scrolls into view until a test says so.
const waiting = new Map<Element, () => void>()

class ManualIntersectionObserver {
    private element: Element | null = null

    constructor(private readonly callback: IntersectionObserverCallback) {}

    observe = (element: Element): void => {
        this.element = element
        waiting.set(
            element,
            () => this.callback(
                [{ isIntersecting: true } as IntersectionObserverEntry],
                this as unknown as IntersectionObserver,
            ),
        )
    }

    disconnect = (): void => {
        if (this.element)
            waiting.delete(this.element)
    }
}

let browser: ChartBrowser | undefined
let registry: ReturnType<typeof createRegistry>

const visible = (selector: string): HTMLElement[] =>
    [...document.querySelectorAll<HTMLElement>(selector)].filter(element => !element.closest('[hidden], [inert]'))

const findButton = (label: string): HTMLButtonElement | undefined =>
    visible('button').find(element => element.textContent?.trim() === label) as HTMLButtonElement | undefined

const button = (label: string): HTMLButtonElement => findButton(label)!

const exampleTile = (id: string): HTMLButtonElement => document.querySelector<HTMLButtonElement>(`button[data-example="${id}"]`)!

const templateTile = (id: string): HTMLButtonElement => document.querySelector<HTMLButtonElement>(`button[data-template="${id}"]`)!

const openedChart = (): HTMLElement => document.querySelector<HTMLElement>('.chart-editor')!

const pageStatus = (): string => document.querySelector('.chart-gallery-heading [role="status"]')!.textContent!

const openedStatus = (): string => document.querySelector('.chart-opened-status')!.textContent!

const search = (query: string): void => {
    const input = document.querySelector<HTMLInputElement>('input[type="search"]')!
    input.value = query
    input.dispatchEvent(new Event('input'))
}

const showGallery = async (exampleId?: string): Promise<void> => {
    browser = mountCharts(
        document.body,
        exampleId,
        registry,
    )
    await vi.waitFor(() => expect(document.querySelector('.chart-section')).not.toBeNull())
}

const openTile = async (tile: HTMLElement): Promise<void> => {
    tile.click()
    // One test opens every example, so the default polling interval adds up.
    await vi.waitFor(() => expect(openedChart()).not.toBeNull(), { interval: 1 })
}

const bringIntoView = (tile: HTMLElement): void => void waiting.get(tile.querySelector('.chart-tile-canvas')!)!()

const tableText = (): string[][] =>
    [...openedChart().querySelectorAll('tr')].map(row => [...row.children].map(cell => cell.textContent ?? ''))

const expectedTable = (
    columns: readonly string[],
    rows: ChartSpec['rows'],
): string[][] => [[...columns], ...rows.slice(0, tableRowLimit).map(row => row.map(cell => cell === null ? 'No data' : String(cell)))]

const mockClipboard = () => {
    const writeText = vi.fn(async () => undefined)
    Object.defineProperty(
        navigator,
        'clipboard',
        {
            configurable: true,
            value: { writeText },
        },
    )

    return writeText
}

beforeEach(() => {
    waiting.clear()
    registry = createRegistry()
    vi.stubGlobal('IntersectionObserver', ManualIntersectionObserver)
    vi.mocked(mountChart).mockClear()
})

afterEach(() => {
    browser?.destroy()
    browser = undefined
    document.body.replaceChildren()
    vi.unstubAllGlobals()
})

// =============================================================================
// GALLERY
// =============================================================================

describe('Chart gallery', () => {
    it('lists every published template and example as a local tile, with attribution and no filter buttons', async () => {
        await showGallery()
        expect(visible('button[data-example]')).toHaveLength(examples.length)
        expect(visible('button[data-template]')).toHaveLength(templates.length)
        expect(visible('button')).toHaveLength(examples.length + templates.length)
        expect(visible('.chart-grid a')).toHaveLength(0)
        expect(document.querySelector('footer')?.textContent).toContain('The Apache Software Foundation')
        expect(document.querySelector('footer a[href="https://www.apache.org/licenses/LICENSE-2.0"]')).not.toBeNull()
    })

    it('requests only the index until a chart is needed', async () => {
        await showGallery()
        expect(registry.index).toHaveBeenCalledTimes(1)
        expect(registry.template).not.toHaveBeenCalled()
        expect(registry.example).not.toHaveBeenCalled()
        expect(mountChart).not.toHaveBeenCalled()
    })

    it.each([undefined, 'charts-bar'])('credits Apache ECharts in the heading before and after a search (%s)', async exampleId => {
        await showGallery(exampleId)

        for (const query of ['', 'unpublished chart']) {
            search(query)
            const [credit] = visible('.chart-gallery-heading a[href="https://echarts.apache.org/"]')
            expect(credit?.textContent).toBe('Apache ECharts')
            expect(credit?.parentElement?.textContent).toContain('Powered by Apache ECharts · ')
            expect(pageStatus()).not.toBe('')
        }
    })

    it('shows only one type on its page, with the templates that belong to it', async () => {
        await showGallery('charts-bar')
        expect(document.querySelector('h1')?.textContent).toBe('Bar')
        expect(visible('button[data-example]')).toHaveLength(examples.filter(example => example.category === 'bar').length)
        expect(visible('button[data-template]').map(tile => tile.dataset.template)).toEqual(['bar', 'stackedBar'])
    })

    it('lists a new preset on the page of the kind that draws it', async () => {
        await showGallery('charts-line')
        expect(templateTile(preset.id).textContent).toContain(preset.name)
        expect(templateTile(preset.id).dataset.kind).toBe('line')
    })

    it('shows examples from a category without a page under All charts', async () => {
        const example = {
            ...examples[0]!,
            id: 'violin-simple',
            name: 'Basic violin',
            category: 'violin',
        }
        registry.index.mockResolvedValueOnce({
            templates: [],
            examples: [exampleSummary(example)],
        })
        registry.example.mockResolvedValueOnce(example)
        await showGallery()
        expect(visible('.chart-section h2').map(title => title.textContent)).toEqual(['More charts'])
        await openTile(exampleTile(example.id))
        expect(openedChart().querySelector('header')?.textContent).toContain('violin')
    })

    it('searches the current page and restores it when the query is cleared', async () => {
        await showGallery()
        search('sankey')
        const matches = visible('.chart-tile').length
        expect(matches).toBeGreaterThan(0)
        expect(matches).toBeLessThan(examples.length)
        expect(visible('.chart-section').every(section => section.querySelector('.chart-tile:not([hidden])'))).toBe(true)

        search('unpublished chart')
        expect(visible('.chart-tile')).toHaveLength(0)
        expect(pageStatus()).toContain('No matching charts')

        search('')
        expect(visible('.chart-tile')).toHaveLength(examples.length + templates.length)
    })

    it('finds an example by words from its description without requesting it', async () => {
        const index = publishedIndex()
        registry.index.mockResolvedValueOnce({
            ...index,
            examples: examples.map(example => ({
                ...exampleSummary(example),
                keywords: chartSearchKeywords(example),
            })),
        })
        await showGallery()

        for (const query of ['Michelson', 'speed of  Michelson']) {
            search(query)
            expect(visible('.chart-tile').map(tile => tile.dataset.example)).toEqual(['boxplot-light-velocity'])
        }

        expect(registry.example).not.toHaveBeenCalled()
    })

    it('requests only shipped images and labels every other preview as a sample', async () => {
        await showGallery()
        const sources = visible('.chart-tile img').map(image => image.getAttribute('src'))
        const withImage = examples.filter(example => !usesSamplePreview(example.id))
        expect(sources.toSorted()).toEqual(withImage.map(example => `/chart-examples/${example.id}.webp`).toSorted())

        for (const tile of visible('button[data-example]')) {
            const sampled = usesSamplePreview(tile.dataset.example!)
            const sample = tile.querySelector('.chart-tile-preview .chart-sample-preview')
            expect(sample !== null).toBe(sampled)
            expect(tile.getAttribute('aria-label')?.includes('illustrative sample')).toBe(sampled)

            if (sample)
                expect(sample.getAttribute('aria-label')).not.toContain('unavailable')
        }

        expect(document.querySelector('footer')?.textContent).toContain('drawn by Lixpi')
    })

    it('leaves the sample credit out of a page without samples', async () => {
        await showGallery('charts-sankey')
        expect(document.querySelector('footer')?.textContent).not.toContain('drawn by Lixpi')
    })

    it('releases every waiting preview with the page, including an opened one', async () => {
        await showGallery('charts-other')
        await openTile(exampleTile('doc-example/bar-large'))
        expect(waiting.size).toBeGreaterThan(1)
        browser!.destroy()
        browser = undefined
        expect(waiting.size).toBe(0)
    })

    it('names an image that fails to load', async () => {
        await showGallery('charts-bar')
        const tile = exampleTile('bar-simple')
        tile.querySelector('img')!.dispatchEvent(new Event('error'))
        expect(tile.querySelector('img')).toBeNull()
        expect(tile.querySelector('.chart-tile-preview')?.textContent).toBe('Preview not available')
    })
})

describe('Chart registry index', () => {
    it('shows a published preset through the shared client', async () => {
        const files: Record<string, unknown> = {
            'index.json': publishedIndex(),
            [`templates/${preset.id}/${preset.revision}.json`]: preset,
        }
        const root = 'https://library.example/shapes/compositions/charts/'
        const request = vi.fn<typeof fetch>(async input => {
            const file = files[String(input).slice(root.length)]

            return file ? Response.json(file) : new Response(null, { status: 404 })
        })
        browser = mountCharts(
            document.body,
            'charts-line',
            new ChartRegistryClient({
                baseUrl: new URL('https://library.example/shapes/'),
                fetch: request,
            }),
        )
        await vi.waitFor(() => expect(templateTile(preset.id)).not.toBeNull())
        await openTile(
            templateTile(preset.id),
        )
        expect(mountChart).toHaveBeenLastCalledWith(expect.any(HTMLElement), pinned(preset))
        expect(request.mock.calls.map(([input]) => String(input))).toEqual(Object.keys(files).map(file => `${root}${file}`))
    })

    it('keeps a search typed while the index is loading', async () => {
        const slow = Promise.withResolvers<ChartRegistryIndex>()
        registry.index.mockReturnValueOnce(slow.promise)
        browser = mountCharts(
            document.body,
            undefined,
            registry,
        )
        expect(pageStatus()).toBe('Loading charts...')
        search('quarterly')
        expect(pageStatus()).toBe('Loading charts...')
        slow.resolve(
            publishedIndex(),
        )
        await vi.waitFor(() => expect(visible('.chart-tile').map(tile => tile.dataset.template)).toEqual([preset.id]))
    })

    it('reports a failure without its internals and loads again on Retry', async () => {
        registry.index.mockRejectedValueOnce(new Error('GET http://internal:3004 failed'))
        browser = mountCharts(
            document.body,
            undefined,
            registry,
        )
        await vi.waitFor(() => expect(findButton('Retry')).toBeDefined())
        expect(pageStatus()).toBe('The chart library is unavailable.')
        expect(document.body.textContent).not.toContain('internal')

        button('Retry').click()
        expect(document.activeElement).toBe(document.querySelector('input[type="search"]'))
        await vi.waitFor(() => expect(visible('.chart-tile')).toHaveLength(examples.length + templates.length))
        expect(findButton('Retry')).toBeUndefined()
        expect(registry.index).toHaveBeenCalledTimes(2)
    })

    it('says when nothing is published', async () => {
        registry.index.mockResolvedValueOnce({
            templates: [],
            examples: [],
        })
        await showGallery()
        expect(pageStatus()).toBe('No charts are published here.')
    })

    it('ignores an index that arrives after the page closed', async () => {
        const slow = Promise.withResolvers<ChartRegistryIndex>()
        registry.index.mockReturnValueOnce(slow.promise)
        browser = mountCharts(
            document.body,
            undefined,
            registry,
        )
        browser.destroy()
        browser = undefined
        slow.resolve(
            publishedIndex(),
        )
        await slow.promise
        expect(waiting.size).toBe(0)
        expect(document.body.childElementCount).toBe(0)
    })
})

describe('Template tiles', () => {
    it('draws a template once it comes into view, with its pinned definition', async () => {
        await showGallery('charts-line')
        const tile = templateTile(preset.id)
        const canvas = tile.querySelector('.chart-tile-canvas')
        bringIntoView(tile)
        await vi.waitFor(() => expect(mountChart).toHaveBeenCalledTimes(1))
        expect(registry.template.mock.calls).toEqual([[preset.id, preset.revision]])
        expect(mountChart).toHaveBeenCalledWith(canvas, pinned(preset))
    })

    it('says when a preview fails and still opens the template', async () => {
        await showGallery('charts-line')
        registry.template.mockRejectedValueOnce(new Error('offline'))
        const tile = templateTile('line')
        bringIntoView(tile)
        await vi.waitFor(() => expect(tile.querySelector('.chart-tile-preview')?.textContent).toBe('Preview not available'))
        await openTile(tile)
        expect(openedChart().querySelector('h1')?.textContent).toBe('Line')
    })

    it('draws nothing when the template arrives after the page closed', async () => {
        const slow = Promise.withResolvers<ChartTemplateDefinition>()
        registry.template.mockReturnValueOnce(slow.promise)
        await showGallery('charts-line')
        bringIntoView(
            templateTile('line'),
        )
        browser!.destroy()
        browser = undefined
        slow.resolve(preset)
        await slow.promise
        expect(mountChart).not.toHaveBeenCalled()
    })
})

// =============================================================================
// OPENED CHARTS
// =============================================================================

describe('Opening a chart', () => {
    it('offers the way back while the definition is loading', async () => {
        const slow = Promise.withResolvers<ChartExampleDefinition>()
        registry.example.mockReturnValueOnce(slow.promise)
        await showGallery('charts-bar')
        exampleTile('bar-simple').click()
        expect(registry.example).toHaveBeenCalledWith('bar-simple', publishedRevision)
        expect(openedStatus()).toBe('Loading Basic Bar...')
        expect(document.activeElement).toBe(
            button('Back to charts'),
        )

        slow.resolve(
            find(
                examples,
                'bar-simple',
                publishedRevision,
            ),
        )
        await vi.waitFor(() => expect(openedChart()).not.toBeNull())
        expect(openedStatus()).toBe('')
        expect(document.activeElement).toBe(
            button('Back to charts'),
        )
    })

    it('reports a failed definition and loads it again on Retry', async () => {
        registry.example.mockRejectedValueOnce(new Error('GET http://internal:3004 failed'))
        await showGallery('charts-bar')
        exampleTile('bar-simple').click()
        await vi.waitFor(() => expect(openedStatus()).toBe('Basic Bar could not be loaded.'))
        expect(document.body.textContent).not.toContain('internal')

        button('Retry').click()
        expect(document.activeElement).toBe(
            button('Back to charts'),
        )
        await vi.waitFor(() => expect(openedChart()).not.toBeNull())
        expect(findButton('Retry')).toBeUndefined()
    })

    it('ignores a definition that arrives after another chart was opened', async () => {
        const slow = Promise.withResolvers<ChartTemplateDefinition>()
        registry.template.mockReturnValueOnce(slow.promise)
        await showGallery('charts-line')
        templateTile('area').click()
        button('Back to charts').click()
        await openTile(
            templateTile(preset.id),
        )
        const draws = vi.mocked(mountChart).mock.calls.length

        slow.resolve(
            find(
                templates,
                'area',
                publishedRevision,
            ),
        )
        await slow.promise
        await new Promise(resolve => setTimeout(resolve))
        expect(document.querySelectorAll('.chart-editor')).toHaveLength(1)
        expect(openedChart().querySelector('h1')?.textContent).toBe(preset.name)
        expect(mountChart).toHaveBeenCalledTimes(draws)
    })

    // Happy DOM has no layout and keeps any scroll offset it is given, so this
    // checks what makes a browser keep it: the gallery keeps its layout box and
    // its content, and nothing writes its offset.
    it.each([
        {
            chart: 'an example',
            tileOf: () => exampleTile('bar-simple'),
        },
        {
            chart: 'a template',
            tileOf: () => templateTile('bar'),
        },
    ])('opens $chart in its own scroller and returns to the untouched gallery', async ({ tileOf }) => {
        await showGallery()
        search('bar')
        const matches = visible('.chart-tile').length
        const gallery = document.querySelector<HTMLElement>('.chart-gallery')!
        const content = [...gallery.childNodes]
        const writeScrollTop = vi.fn()
        Object.defineProperty(
            gallery,
            'scrollTop',
            {
                get: () => 219.5,
                set: writeScrollTop,
            },
        )
        const tile = tileOf()

        // Opening twice covers the state the first visit leaves behind.
        for (let visit = 0; visit < 2; visit += 1) {
            await openTile(tile)
            expect(visible('.chart-tile')).toHaveLength(0)
            expect(gallery.hidden).toBe(false)
            expect(gallery.contains(openedChart())).toBe(false)
            expect(openedChart().closest('.chart-gallery-opened')?.scrollTop).toBe(0)
            expect(document.activeElement).toBe(
                button('Back to charts'),
            )

            button('Back to charts').click()
            expect(document.querySelector('.chart-gallery-opened')).toBeNull()
            expect(visible('.chart-tile')).toHaveLength(matches)
            expect(document.querySelector<HTMLInputElement>('input[type="search"]')!.value).toBe('bar')
            expect(document.activeElement).toBe(tile)
        }

        expect(gallery.childNodes).toHaveLength(content.length)
        expect(content.every((node, i) => node === gallery.childNodes[i])).toBe(true)
        expect(writeScrollTop).not.toHaveBeenCalled()
    })
})

describe('Apache example details', () => {
    it('opens all examples locally with their full guidance and one separate source link', async () => {
        await showGallery()

        for (const example of examples) {
            await openTile(
                exampleTile(example.id),
            )
            const text = openedChart().textContent
            expect(openedChart().querySelector('h1')?.textContent).toBe(example.name)
            const image = openedChart().querySelector('img')

            if (usesSamplePreview(example.id)) {
                expect(image).toBeNull()
                expect(openedChart().querySelector('.chart-editor-preview .chart-sample-preview')).not.toBeNull()
                expect(text).toContain('Illustrative sample drawn by Lixpi')
            } else {
                expect(image?.getAttribute('src')).toBe(`/chart-examples/${example.id}.webp`)
                expect(image?.getAttribute('alt')).toContain(example.name)
                expect(text).not.toContain('Illustrative sample')
            }

            for (const passage of [
                example.description,
                example.instructions,
                example.interpretation,
                ...example.useCases,
            ])
                expect(text).toContain(passage)

            expect(tableText()).toEqual(
                expectedTable(example.columns, example.rows),
            )
            const links = [...openedChart().querySelectorAll('a')]
            expect(links).toHaveLength(1)
            expect(links[0]!.getAttribute('href')?.startsWith(example.url)).toBe(true)
            expect(links[0]!.getAttribute('target')).toBe('_blank')
            document.querySelector<HTMLButtonElement>('.chart-gallery-opened > button')!.click()
        }

        expect(document.querySelector('.chart-editor')).toBeNull()
    }, 60000)

    it('releases the opened sample on the way back and keeps the ones in the gallery', async () => {
        await showGallery('charts-other')
        const inGallery = waiting.size
        expect(inGallery).toBeGreaterThan(0)
        await openTile(exampleTile('doc-example/bar-large'))
        expect(waiting.size).toBe(inGallery + 1)
        button('Back to charts').click()
        expect(waiting.size).toBe(inGallery)
    })

    it('offers the table to keyboard and screen reader users', async () => {
        await showGallery('charts-bar')
        await openTile(exampleTile('bar-simple'))
        const region = openedChart().querySelector('[role="region"]')!
        expect(region.getAttribute('aria-label')).toBe('Sample data for Basic Bar')
        expect(region.getAttribute('tabindex')).toBe('0')
        expect([...region.querySelectorAll('th')].every(heading => heading.getAttribute('scope') === 'col')).toBe(true)
    })

    it('copies the agent instructions and reports a refused clipboard', async () => {
        const writeText = mockClipboard()
        await showGallery('charts-bar')
        await openTile(exampleTile('bar-simple'))
        const feedback = openedChart().querySelector('[role="status"]')!
        button('Copy instructions').click()
        await vi.waitFor(() => expect(feedback.textContent).toBe('Instructions copied.'))
        expect(writeText).toHaveBeenCalledWith(chartExampleDetails['bar-simple']!.instructions)

        writeText.mockRejectedValueOnce(new Error('denied'))
        button('Copy instructions').click()
        await vi.waitFor(() => expect(feedback.textContent).toContain('Could not copy'))
    })
})

describe('Chart template editor', () => {
    it.each(templates)('opens $id with its pinned preview, table and full guidance', async template => {
        await showGallery()
        await openTile(
            templateTile(template.id),
        )
        const text = openedChart().textContent

        for (const passage of [
            template.description,
            template.instructions,
            template.data,
            template.interpretation,
            ...template.useCases,
        ])
            expect(text).toContain(passage)

        expect(tableText()).toEqual(
            expectedTable(template.sample.columns, template.sample.rows),
        )
        expect(mountChart).toHaveBeenLastCalledWith(
            openedChart().querySelector('.chart-editor-preview'),
            pinned(template),
        )
    })

    it('updates the preview and table, rejects invalid data, copies a pinned chart block and returns to its tile', async () => {
        const writeText = mockClipboard()
        await showGallery('charts-line')
        const tile = templateTile(preset.id)
        await openTile(tile)
        expect(visible('.chart-tile')).toHaveLength(0)
        const field = openedChart().querySelector('textarea')!
        const feedback = openedChart().querySelector('.chart-editor-pane [role="status"]')!
        const changed: ChartSpec = {
            ...pinned(preset),
            title: 'Changed title',
            rows: [['Changed month', 12, null]],
        }

        field.value = JSON.stringify(changed)
        button('Update preview').click()
        expect(mountChart).toHaveBeenLastCalledWith(expect.any(HTMLElement), changed)
        expect(tableText()).toEqual([preset.sample.columns, ['Changed month', '12', 'No data']])

        button('Copy for document').click()
        await vi.waitFor(() => expect(writeText).toHaveBeenCalledTimes(1))
        const [block] = writeText.mock.calls[0] as unknown as [string]
        expect(JSON.parse(block.replace(/^```chart\n/, '').replace(/\n```$/, ''))).toEqual(changed)

        const draws = vi.mocked(mountChart).mock.calls.length

        for (const invalid of ['{', JSON.stringify({
            ...changed,
            kind: 'bar',
        })]) {
            field.value = invalid
            button('Update preview').click()
            expect(mountChart).toHaveBeenCalledTimes(draws)
            expect(tableText()[1]).toEqual(['Changed month', '12', 'No data'])
            expect(field.getAttribute('aria-invalid')).toBe('true')
            expect(feedback.textContent).not.toBe('')
        }

        button('Back to charts').click()
        expect(document.querySelector('.chart-editor')).toBeNull()
        expect(visible('.chart-tile').length).toBeGreaterThan(0)
        expect(document.activeElement).toBe(tile)
    })

    it('marks gaps in the table and says when it shows only the first rows', async () => {
        await showGallery('charts-line')
        await openTile(templateTile('line'))
        const total = tableRowLimit + 1
        openedChart().querySelector('textarea')!.value = JSON.stringify({
            kind: 'line',
            title: 'Orders',
            columns: ['Day', 'Orders'],
            rows: Array.from({ length: total }, (_, i) => [`Day ${i}`, null]),
        })
        button('Update preview').click()
        expect(tableText()).toHaveLength(tableRowLimit + 1)
        expect(tableText()[1]).toEqual(['Day 0', 'No data'])
        expect(openedChart().textContent).toContain(`Showing the first ${tableRowLimit} of ${total} rows.`)
    })

    it('releases every chart with the page', async () => {
        await showGallery('charts-line')
        bringIntoView(
            templateTile('line'),
        )
        await vi.waitFor(() => expect(mountChart).toHaveBeenCalledTimes(1))
        await openTile(templateTile('line'))
        const charts = vi.mocked(mountChart).mock.results.map(result => result.value)
        expect(charts).toHaveLength(2)
        browser!.destroy()
        browser = undefined

        for (const chart of charts)
            expect(chart.destroy).toHaveBeenCalledTimes(1)

        expect(document.querySelector('.chart-gallery')).toBeNull()
    })
})
