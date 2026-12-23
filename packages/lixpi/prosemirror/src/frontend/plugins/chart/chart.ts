import {
    parseChartSpec,
    type ChartSpec,
} from '@lixpi/constants'
import { mountChart } from '@lixpi/ui-kit/components/chart'
import { html } from '@lixpi/ui-primitives/dom'
import {
    type Node as ProseMirrorNode,
} from 'prosemirror-model'
import { Plugin } from 'prosemirror-state'
import {
    type EditorView,
    type NodeView,
} from 'prosemirror-view'

import {
    chartNodeType,
    parseChartMarkdown,
} from '../../../shared/chart.ts'
import {
    type DocumentViewFeature,
} from '../../document-view.ts'
import {
    type EditorChartSources,
    type EditorServices,
} from '../../editor/editor-services.ts'

type ChartFeatureContext = {
    services?: Pick<EditorServices, 'chartSources'>
}

class ChartNodeView implements NodeView {
    readonly dom: HTMLElement
    private readonly spec: ChartSpec
    private readonly unsubscribe?: () => void
    private chart?: ReturnType<typeof mountChart>
    private renderedKey?: string

    constructor(
        node: ProseMirrorNode,
        private readonly sources?: EditorChartSources,
    ) {
        this.dom = html`
            <figure
                className="prosemirror-chart"
                contenteditable="false"
            ></figure>
        ` as HTMLElement
        this.spec = parseChartSpec(node.attrs.spec)
        this.refresh()

        if (this.spec.source)
            this.unsubscribe = this.sources?.subscribe(this.refresh)
    }

    private readonly refresh = (): void => {
        const spec = this.spec.source ? (this.sources?.resolve(this.spec) ?? null) : this.spec
        const key = JSON.stringify(spec)

        if (key === this.renderedKey)
            return

        this.renderedKey = key
        this.chart?.destroy()
        this.chart = undefined
        this.dom.replaceChildren()

        if (spec)
            this.chart = mountChart(this.dom, spec)
        else
            this.dom.textContent = 'Chart source unavailable'
    }

    // The chart's own buttons, such as Retry, work without selecting the block or
    // sending their keys to the editor.
    stopEvent(event: Event): boolean {
        return Boolean((event.target as HTMLElement | null)?.closest?.('button'))
    }

    ignoreMutation(): boolean {
        return true
    }

    destroy(): void {
        this.unsubscribe?.()
        this.chart?.destroy()
    }
}

export const handleChartPaste = (
    view: EditorView,
    event: ClipboardEvent,
): boolean => {
    if (
        !view.editable
        || view.state.selection.$from.parent.type.spec.code
    )
        return false

    const chartType = view.state.schema.nodes[chartNodeType]
    const spec = parseChartMarkdown(event.clipboardData?.getData('text/plain') ?? '')

    if (
        !chartType
        || !spec
    )
        return false

    const tr = view.state.tr.replaceSelectionWith(
        chartType.create({ spec }),
    ).scrollIntoView()

    if (!tr.docChanged)
        return false

    event.preventDefault()
    view.dispatch(tr)

    return true
}

export const chartFeature: DocumentViewFeature<ChartFeatureContext> = {
    id: 'chart',
    create: ({
        schema,
        context,
    }) => {
        if (!schema.nodes[chartNodeType])
            return {}

        return {
            nodeViews: {
                [chartNodeType]: node => new ChartNodeView(node, context.services?.chartSources),
            },
            plugins: schema.topNodeType.spec.content === 'block+'
                ? [
                    new Plugin({
                        props: { handlePaste: handleChartPaste },
                    }),
                ]
                : [],
        }
    },
}
