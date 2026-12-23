import {
    LoadingStatus,
    type ChartCanvasNode,
    type ChartSpec,
} from '@lixpi/constants'
import {
    afterEach,
    describe,
    expect,
    it,
    vi,
} from 'vitest'

import { workspaceStore } from '$src/stores/workspaceStore.ts'
import { workspaceChartSources } from './editor-services.ts'

const source: ChartCanvasNode = {
    nodeId: 'chart-source',
    type: 'chart',
    position: {
        x: 0,
        y: 0,
    },
    dimensions: {
        width: 400,
        height: 300,
    },
    chart: {
        kind: 'line',
        title: 'Source',
        columns: ['Day', 'Value'],
        rows: [['Mon', 10]],
    },
}

const spec: ChartSpec = {
    ...source.chart,
    title: 'Linked',
    source: { nodeId: source.nodeId },
}

const load = (
    workspaceId: string,
    node: ChartCanvasNode,
): void => {
    workspaceStore.beginWorkspaceLoad(workspaceId)
    workspaceStore.completeWorkspaceLoad({
        workspaceId,
        canvasState: {
            ...workspaceStore.getData('canvasState'),
            nodes: [node],
        },
    })
}

afterEach(() => workspaceStore.resetStore())

describe('workspace chart source port', () => {
    it('reads changes only from the loaded workspace and releases its subscription', () => {
        load('original-workspace', source)
        const port = workspaceChartSources('original-workspace')!
        const changed = vi.fn()
        const unsubscribe = port.subscribe(changed)

        expect(port.resolve(spec)).toEqual(spec)

        workspaceStore.updateCanvasState({
            ...workspaceStore.getData('canvasState'),
            nodes: [{
                ...source,
                chart: {
                    ...source.chart,
                    rows: [['Mon', 29]],
                },
            }],
        })
        expect(changed).toHaveBeenCalledOnce()
        expect(port.resolve(spec)?.rows).toEqual([['Mon', 29]])

        workspaceStore.beginWorkspaceLoad('different-workspace')
        expect(workspaceStore.getMeta('loadingStatus')).toBe(LoadingStatus.loading)
        expect(port.resolve(spec)).toBeNull()
        expect(changed).toHaveBeenCalledTimes(2)

        load('different-workspace', source)
        expect(port.resolve(spec)).toBeNull()
        expect(changed).toHaveBeenCalledTimes(2)

        unsubscribe()
        load('original-workspace', source)
        expect(changed).toHaveBeenCalledTimes(2)
    })
})
