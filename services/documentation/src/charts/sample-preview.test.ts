// @vitest-environment happy-dom
import {
    afterEach,
    beforeAll,
    beforeEach,
    describe,
    expect,
    it,
    vi,
} from 'vitest'
import {
    mountSamplePreview,
    renderSamplePreview,
    samplePreviewIds,
} from './sample-preview.ts'

const invalidValue = /NaN|undefined|Infinity|\bnull\b|\[object /

// Lists only the broken attributes and text, so a failure does not print the
// whole drawing. ECharts keeps its own bookkeeping in `ecmeta_` attributes,
// which draw nothing.
const invalidParts = (markup: string): string[] =>
    [...markup.matchAll(/([\w:-]+)="([^"]*)"|>([^<]+)</g)]
        .filter(([, name, value, text]) => !name?.startsWith('ecmeta_') && invalidValue.test(value ?? text ?? ''))
        .map(([part]) => part.slice(0, 160))

const countOf = (
    markup: string,
    snippet: string,
): number => markup.split(snippet).length - 1

// ECharts reports rejected options through the console and then carries on.
let messages: string[] = []

// The first import of ECharts is slow, so it does not count against a sample.
beforeAll(
    async () => void await import('echarts'),
    60000,
)

beforeEach(() => {
    messages = []

    for (const level of ['warn', 'error'] as const)
        vi.spyOn(console, level).mockImplementation((...values: unknown[]) => void messages.push(values.map(String).join(' ')))
})

afterEach(() => {
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
    document.body.replaceChildren()
})

// =============================================================================
// DRAWINGS
// =============================================================================

describe('Sample preview drawings', () => {
    it('covers the 89 examples without an Apache thumbnail', () => void expect(samplePreviewIds).toHaveLength(89))

    it.each(samplePreviewIds)('draws %s with ECharts and no invalid values', async id => {
        const markup = await renderSamplePreview(id)
        expect(messages).toEqual([])
        expect(markup.startsWith('<svg')).toBe(true)
        expect(markup.endsWith('</svg>')).toBe(true)
        expect(invalidParts(markup)).toEqual([])
        // The background is a rect, so these are parts of the chart itself.
        expect(markup.match(/<(?:path|circle|polyline|polygon|text)\b/g)?.length ?? 0).toBeGreaterThan(1)
    }, 15000)

    // ECharts can drop these parts without an error or an invalid value.
    it.each([
        {
            id: 'matrix-mini-bar-data-collection',
            part: 'bars in the matrix cells',
            snippet: 'fill="#5470c6"',
            count: 30,
        },
        {
            id: 'doc-example/matrix-graph-box',
            part: 'links between matrix cells',
            snippet: 'stroke="#667085"',
            count: 3,
        },
        {
            id: 'doc-example/axisPointer-handle-image',
            part: 'the axis pointer line',
            snippet: 'stroke="#ee6666"',
            count: 1,
        },
        {
            id: 'doc-example/candlestick-axisPointer',
            part: 'an axis pointer line in each grid',
            snippet: 'stroke="#475467"',
            count: 2,
        },
        {
            id: 'doc-example/pictorialBar-patternSize',
            part: 'a pattern for each bar',
            snippet: '<pattern',
            count: 5,
        },
    ])('includes $part in $id', async ({
        id,
        snippet,
        count,
    }) => {
        const markup = await renderSamplePreview(id)
        expect(countOf(markup, snippet)).toBeGreaterThanOrEqual(count)
    }, 15000)

    it('rejects an unknown example', async () => void (await expect(renderSamplePreview('no-such-example')).rejects.toThrow('no-such-example')))
})

// =============================================================================
// MOUNTING
// =============================================================================

describe('Sample preview mounting', () => {
    const disconnect = vi.fn()
    let approach: () => void

    beforeEach(() => {
        disconnect.mockClear()
        vi.stubGlobal('IntersectionObserver', class {
            constructor(callback: IntersectionObserverCallback) {
                approach = () => callback(
                    [{ isIntersecting: true } as IntersectionObserverEntry],
                    this as unknown as IntersectionObserver,
                )
            }

            observe = vi.fn()
            disconnect = disconnect
        })
    })

    it('waits for the viewport, then shows a labeled sample image', async () => {
        const destroy = mountSamplePreview(document.body, 'doc-example/getting-started')
        const preview = document.querySelector('[role="img"]')!
        expect(preview.getAttribute('aria-label')).toMatch(/^Representative sample: /)
        expect(preview.children).toHaveLength(0)

        approach()
        await vi.waitFor(() => expect(preview.querySelector('img')).not.toBeNull(), { timeout: 10000 })
        expect(preview.querySelector('img')!.getAttribute('src')?.startsWith('data:image/svg+xml')).toBe(true)
        expect(preview.textContent).toContain('Sample')

        destroy()
        expect(document.body.children).toHaveLength(0)
    }, 15000)

    it('stays empty when it is removed while drawing', async () => {
        const destroy = mountSamplePreview(document.body, 'doc-example/getting-started')
        const preview = document.querySelector('[role="img"]')!
        approach()
        destroy()
        // A second drawing starts later, so the first one has settled by now.
        await renderSamplePreview('doc-example/getting-started')
        await new Promise(resolve => setTimeout(resolve))
        expect(preview.children).toHaveLength(0)
        expect(document.body.children).toHaveLength(0)
        expect(disconnect).toHaveBeenCalled()
    }, 15000)

    it('says when an example has no sample', () => {
        const destroy = mountSamplePreview(document.body, 'no-such-example')
        const preview = document.querySelector('[role="img"]')!
        expect(preview.getAttribute('aria-label')).toBe('Sample preview unavailable')
        expect(preview.textContent).toBe('Sample preview unavailable')
        destroy()
        expect(document.body.children).toHaveLength(0)
    })
})
