import {
    parseChartSpec,
    type ChartSpec,
} from './chart.ts'
import {
    type CanvasNode,
} from './types.ts'

// Source IDs are relative to this canvas. The caller supplies the canvas it
// already has permission to read. Cycles and missing sources never fall back
// to potentially stale data.
export const resolveCanvasChart = (
    spec: ChartSpec,
    nodes: readonly CanvasNode[],
): ChartSpec | null => {
    const seen = new Set<string>()
    const byId = new Map(
        nodes.map(node => [node.nodeId, node]),
    )
    let current = spec

    while (current.source) {
        const nodeId = current.source.nodeId

        if (seen.has(nodeId))
            return null

        seen.add(nodeId)
        const source = byId.get(nodeId)

        if (source?.type !== 'chart')
            return null

        current = source.chart
    }

    try {
        return parseChartSpec({
            ...spec,
            columns: current.columns,
            rows: current.rows,
        })
    } catch {
        return null
    }
}
