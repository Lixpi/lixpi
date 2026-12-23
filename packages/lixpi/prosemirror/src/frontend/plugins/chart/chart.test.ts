// @vitest-environment happy-dom
import {
    afterEach,
    describe,
    expect,
    it,
    vi,
} from 'vitest'
import { mountChart } from '@lixpi/ui-kit/components/chart'
import { EditorState } from 'prosemirror-state'
import { EditorView } from 'prosemirror-view'

import {
    chartFeature,
    handleChartPaste,
} from './chart.ts'
import {
    type EditorChartSources,
} from '../../editor/editor-services.ts'
import { formatChartMarkdown } from '../../../shared/chart.ts'
import {
    DOCUMENT_TYPE,
    createCoreDocumentKindRegistry,
} from '../../../shared/document-kinds.ts'

vi.mock('@lixpi/ui-kit/components/chart', () => ({ mountChart: vi.fn(() => ({ destroy: vi.fn() })) }))

const spec = {
    kind: 'bar',
    title: 'Run totals',
    columns: ['Run', 'Cost'],
    rows: [['First', 23], ['Second', 47]],
}

const registry = createCoreDocumentKindRegistry()
const schema = registry.schema(DOCUMENT_TYPE.ASSET_CONTENT)
const views: EditorView[] = []

const createView = (
    editable = true,
    chartSources?: EditorChartSources,
): EditorView => {
    const feature = chartFeature.create({
        schema,
        context: { services: { chartSources } },
    })
    const view = new EditorView(
        document.createElement('div'),
        {
            state: EditorState.create({
                doc: schema.topNodeType.create(
                    null,
                    schema.nodes.paragraph!.create(),
                ),
                plugins: feature.plugins,
            }),
            editable: () => editable,
            nodeViews: feature.nodeViews,
        },
    )
    views.push(view)

    return view
}

const pasteEvent = (text: string): ClipboardEvent => {
    const data = new DataTransfer()
    data.setData(
        'text/plain',
        text,
    )

    return new ClipboardEvent('paste', {
        clipboardData: data,
        cancelable: true,
    })
}

afterEach(() => {
    for (const view of views.splice(0))
        view.destroy()

    vi.clearAllMocks()
})

describe('chart editor feature', () => {
    it('pastes chart Markdown as a persistent chart, mounts it, and destroys the rendering with the editor', () => {
        const view = createView()

        expect(handleChartPaste(view, pasteEvent(formatChartMarkdown(spec)))).toBe(true)
        expect(view.state.doc.firstChild?.type.name).toBe('chart')
        expect(view.state.doc.firstChild?.attrs.spec).toEqual(spec)
        expect(mountChart).toHaveBeenCalledWith(expect.any(HTMLElement), spec)

        const instance = vi.mocked(mountChart).mock.results[0]?.value
        view.destroy()
        views.pop()

        expect(instance?.destroy).toHaveBeenCalledOnce()
    })

    it('keeps the pinned definition of pasted and linked charts and leaves chart buttons to the chart', () => {
        const pinnedSpec = {
            ...spec,
            definition: {
                id: 'bar-soft',
                revision: 3,
            },
            source: { nodeId: 'data-chart' },
        }
        const view = createView(
            true,
            {
                resolve: linked => ({
                    ...linked,
                    rows: [['First', 99]],
                }),
                subscribe: () => () => {},
            },
        )

        expect(handleChartPaste(view, pasteEvent(formatChartMarkdown(pinnedSpec)))).toBe(true)
        expect(view.state.doc.firstChild?.attrs.spec).toEqual(pinnedSpec)
        expect(mountChart).toHaveBeenLastCalledWith(
            expect.any(HTMLElement),
            {
                ...pinnedSpec,
                rows: [['First', 99]],
            },
        )

        const figure = view.dom.querySelector('figure')!
        const button = document.createElement('button')
        figure.append(button)
        const handled = vi.fn(() => true)
        view.setProps({ handleKeyDown: handled })
        const press = (target: HTMLElement) => target.dispatchEvent(new KeyboardEvent('keydown', {
            key: 'Enter',
            bubbles: true,
        }))

        press(button)
        expect(handled).not.toHaveBeenCalled()
        press(figure)
        expect(handled).toHaveBeenCalledOnce()
    })

    it('updates referenced chart data, clears missing sources and unsubscribes without changing the saved node', () => {
        const linkedSpec = {
            ...spec,
            source: { nodeId: 'data-chart' },
        }
        let data = linkedSpec
        let changed: () => void
        const resolve = vi.fn<EditorChartSources['resolve']>(() => data)
        const unsubscribe = vi.fn()
        const view = createView(
            true,
            {
                resolve,
                subscribe: listener => {
                    changed = listener

                    return unsubscribe
                },
            },
        )

        expect(handleChartPaste(view, pasteEvent(formatChartMarkdown(linkedSpec)))).toBe(true)
        expect(mountChart).toHaveBeenCalledWith(expect.any(HTMLElement), linkedSpec)

        data = {
            ...data,
            rows: [['First', 99]],
        }
        changed!()
        expect(mountChart).toHaveBeenLastCalledWith(expect.any(HTMLElement), data)
        expect(view.state.doc.firstChild?.attrs.spec).toEqual(linkedSpec)

        resolve.mockReturnValue(null)
        changed!()
        expect(view.dom.textContent).toContain('Chart source unavailable')

        view.destroy()
        views.pop()
        expect(unsubscribe).toHaveBeenCalledOnce()
    })

    it('leaves malformed fences and read-only documents to their normal paste handling', () => {
        const editable = createView()
        const readOnly = createView(false)

        expect(handleChartPaste(editable, pasteEvent('```chart\n{}\n```'))).toBe(false)
        expect(handleChartPaste(readOnly, pasteEvent(formatChartMarkdown(spec)))).toBe(false)
        expect(mountChart).not.toHaveBeenCalled()
    })
})
