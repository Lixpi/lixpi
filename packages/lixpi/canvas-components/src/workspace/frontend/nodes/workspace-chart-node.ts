import {
    resolveCanvasChart,
    type CanvasNode,
    type ChartCanvasNode,
} from '@lixpi/constants'
import { mountChart } from '@lixpi/ui-kit/components/chart'
import { createDocumentHtml } from '@lixpi/ui-primitives/dom'
import {
    type WorkspaceNodeShells,
} from './workspace-node-shells.ts'

export class WorkspaceChartNode {
    readonly element: HTMLElement
    private readonly header: HTMLElement
    private readonly host: HTMLElement
    private mounted?: ReturnType<typeof mountChart>
    private contentKey?: string

    constructor(
        node: ChartCanvasNode,
        shells: WorkspaceNodeShells,
        private readonly readNodes: () => readonly CanvasNode[],
    ) {
        const elements = shells.create(node, 'workspace-chart-node')
        this.element = elements.nodeEl
        const html = createDocumentHtml(this.element.ownerDocument)
        this.header = html`<div className="workspace-chart-header"></div>` as HTMLElement
        this.host = html`<div className="workspace-chart-content nopan"></div>` as HTMLElement
        elements.dragOverlay.className = 'canvas-node-drag-overlay chart-drag-overlay nopan'
        elements.frame.setContent([this.header, this.host])
        elements.own(() => this.destroy())
        this.update(node)
    }

    update(node: ChartCanvasNode): void {
        const spec = resolveCanvasChart(
            node.chart,
            this.readNodes(),
        )
        const key = JSON.stringify([node.chart.source, node.chart.title, spec])

        if (key === this.contentKey)
            return

        this.contentKey = key
        this.mounted?.destroy()
        this.mounted = undefined
        this.host.replaceChildren()
        this.header.textContent = node.chart.source ? 'Live data' : 'Snapshot'

        if (spec) {
            this.mounted = mountChart(this.host, spec)

            return
        }

        const html = createDocumentHtml(this.element.ownerDocument)
        const message = html`
            <div
                className="workspace-chart-unavailable"
                role="status"
            >
                <strong>${node.chart.title}</strong>
                <span>${node.chart.source ? 'Live chart data unavailable' : 'Chart data unavailable'}</span>
            </div>
        ` as HTMLElement
        this.host.append(message)
    }

    destroy(): void {
        this.mounted?.destroy()
        this.mounted = undefined
    }
}
