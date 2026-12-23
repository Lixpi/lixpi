import {
    chartDefinitionPin,
    resolveCanvasChart,
    type CanvasNode,
    type ChartDefinitionPin,
    type ChartSpec,
} from '@lixpi/constants'
import {
    canvasRenderLimits,
    type CanvasRenderAsset,
} from '../shared/canvas-render-contract.ts'

type DocumentNode = {
    type?: unknown
    attrs?: { spec?: unknown }
    content?: unknown
}

const collectDocumentCharts = (value: unknown): unknown[] => {
    if (
        typeof value !== 'object'
        || value === null
    )
        return []

    const {
        type,
        attrs,
        content,
    } = value as DocumentNode

    if (type === 'chart')
        return [attrs?.spec]

    return Array.isArray(content) ? content.flatMap(child => collectDocumentCharts(child)) : []
}

// Lists the chart definitions a capture can need, each once. Charts on the
// captured nodes come first, so the limit drops document charts before them.
export const collectRenderChartPins = (
    capturedNodes: readonly CanvasNode[],
    canvasNodes: readonly CanvasNode[],
    assets: readonly CanvasRenderAsset[],
): ChartDefinitionPin[] => {
    const specs = [
        ...capturedNodes.flatMap(node => node.type === 'chart' ? [node.chart] : []),
        ...assets.flatMap(({ documents }) => Object.values(documents).flatMap(document => collectDocumentCharts(document?.doc))),
    ]
    const pins = new Map<string, ChartDefinitionPin>()

    for (const spec of specs) {
        // A chart without usable data shows a message instead of a drawing.
        const chart = typeof spec === 'object'
            && spec !== null
            ? resolveCanvasChart(spec as ChartSpec, canvasNodes)
            : null

        if (!chart)
            continue

        const pin = chartDefinitionPin(chart)
        pins.set(`${pin.id}/${pin.revision}`, pin)
    }

    return [...pins.values()].slice(0, canvasRenderLimits.maxCharts)
}
