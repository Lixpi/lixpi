import {
    describe,
    expect,
    it,
} from 'vitest'
import {
    resolveCanvasChart,
    type CanvasCollaborationPresence,
    type CanvasState,
    type ChartCanvasNode,
    type ShapeCanvasNode,
} from '@lixpi/constants'
import {
    applyCanvasChanges,
    readCanvasPresence,
} from './canvas-collaboration-input.ts'

const playback = {
    nodeId: 'video-1',
    time: 135.75,
    paused: false,
    rate: 1.25,
    volume: 0.75,
    muted: false,
}

describe('Canvas control presence', () => {
    it('copies only the allowed menu, playback and library fields', () => {
        const input = {
            menu: {
                kind: 'model-settings',
                nodeId: 'image-1',
                controlId: 'model-id',
                text: 'private text',
            },
            playback: {
                ...playback,
                transcript: 'private transcript',
            },
            library: {
                kind: 'artifacts' as const,
                selectedId: 'artifact-1',
                scrollTop: 175,
                title: 'private title',
            },
        }

        expect(readCanvasPresence(input)).toEqual({
            menu: {
                kind: 'model-settings',
                nodeId: 'image-1',
                controlId: 'model-id',
            },
            playback,
            library: {
                kind: 'artifacts',
                selectedId: 'artifact-1',
                scrollTop: 175,
            },
        })
    })

    it('accepts closed controls and playback bounds', () => {
        const closed = {
            menu: null,
            playback: null,
            library: null,
        }

        expect(readCanvasPresence(closed)).toEqual(closed)
        expect(readCanvasPresence({
            library: {
                kind: 'media',
                selectedId: null,
            },
            playback: {
                ...playback,
                time: 0,
                rate: 0.25,
                volume: 0,
            },
        })).toMatchObject({
            library: {
                kind: 'media',
                selectedId: null,
            },
            playback: {
                time: 0,
                rate: 0.25,
                volume: 0,
            },
        })
        expect(readCanvasPresence({
            playback: {
                ...playback,
                rate: 4,
                volume: 1,
            },
        })).toMatchObject({
            playback: {
                rate: 4,
                volume: 1,
            },
        })
    })

    it.each([
        ['non-finite playback time', { playback: {
            ...playback,
            time: Infinity,
        } }],
        ['negative playback time', { playback: {
            ...playback,
            time: -1,
        } }],
        ['rate below the player range', { playback: {
            ...playback,
            rate: 0.24,
        } }],
        ['rate above the player range', { playback: {
            ...playback,
            rate: 4.01,
        } }],
        ['volume outside its range', { playback: {
            ...playback,
            volume: 1.01,
        } }],
        ['invalid playback flag', { playback: {
            ...playback,
            muted: 'false',
        } }],
        ['unsupported library kind', { library: {
            kind: 'conversations',
            selectedId: null,
        } }],
        ['unbounded library offset', { library: {
            kind: 'media',
            selectedId: null,
            scrollTop: 1e10,
        } }],
        ['invalid selected ID', { library: {
            kind: 'media',
            selectedId: 'a path',
        } }],
        ['oversized control ID', { menu: {
            kind: 'model-settings',
            controlId: 'x'.repeat(193),
        } }],
    ])('rejects %s', (_label, input) => void expect(() => readCanvasPresence(input as CanvasCollaborationPresence)).toThrow('INVALID_CANVAS_PRESENCE'))
})

const emptyState: CanvasState = {
    viewport: {
        x: 0,
        y: 0,
        zoom: 1,
    },
    nodes: [],
    edges: [],
}

const shape: ShapeCanvasNode = {
    nodeId: 'shape-a',
    type: 'shape',
    shape: 'ellipse',
    style: {
        fill: '#336699',
        border: null,
    },
    text: 'Label',
    position: {
        x: 10,
        y: 20,
    },
    dimensions: {
        width: 120,
        height: 120,
    },
}

describe('Canvas graph changes — shape nodes', () => {
    it('accepts a valid shape node', () => {
        const parentedShape: ShapeCanvasNode = {
            ...shape,
            parentId: 'parent',
            extent: [[0, 0], [500, 500]],
            expandParent: true,
        }

        expect(applyCanvasChanges(emptyState, { nodes: [parentedShape] }).nodes).toEqual([parentedShape])
    })

    it.each([
        ['an unknown shape kind', {
            ...shape,
            shape: 'triangle',
        }],
        ['a fill that is not a hex color', {
            ...shape,
            style: { fill: 'url(https://example.invalid/a.png)' },
        }],
        ['a malformed extent', {
            ...shape,
            extent: [],
        }],
        ['an invalid parent ID', {
            ...shape,
            parentId: 42,
        }],
        ['a null style', {
            ...shape,
            style: null,
        }],
        ['an Asset reference', {
            ...shape,
            assetId: 'asset',
        }],
        ['markup in an unknown field', {
            ...shape,
            svg: '<svg></svg>',
        }],
    ])('rejects a shape with %s', (_label, node) => void expect(() => applyCanvasChanges(emptyState, { nodes: [node as ShapeCanvasNode] })).toThrow('INVALID_CANVAS_CHANGES'))

    it('rejects an unknown node type', () => {
        expect(() => applyCanvasChanges(emptyState, {
            nodes: [{
                ...shape,
                type: 'circle',
            } as unknown as ShapeCanvasNode],
        })).toThrow('INVALID_CANVAS_CHANGES')
    })
})

const chartNode = (nodeId: string, sourceId?: string): ChartCanvasNode => ({
    nodeId,
    type: 'chart',
    chart: {
        kind: 'bar',
        title: nodeId,
        columns: ['Month', 'Count'],
        rows: [['Jan', 1]],
        ...(sourceId ? { source: { nodeId: sourceId } } : {}),
    },
    position: {
        x: 10,
        y: 20,
    },
    dimensions: {
        width: 400,
        height: 300,
    },
})

describe('Canvas graph changes with chart nodes', () => {
    it('persists snapshots and resolves live sources through the authorized canvas graph', () => {
        const source = chartNode('source')
        const first = chartNode('first', source.nodeId)
        const second = chartNode('second', first.nodeId)
        const initial = applyCanvasChanges(emptyState, { nodes: [source, first, second] })
        const updated = {
            ...source,
            chart: {
                ...source.chart,
                rows: [['Feb', 10]],
            },
        }
        const saved = applyCanvasChanges(initial, { nodes: [updated] })

        expect(saved.nodes).toEqual([updated, first, second])
        expect(resolveCanvasChart(second.chart, saved.nodes)).toEqual({
            ...second.chart,
            rows: updated.chart.rows,
        })
        expect(resolveCanvasChart(source.chart, saved.nodes)).toEqual(source.chart)
    })

    it('rejects a new source outside this workspace or a source that is not a chart', () => {
        const chart = chartNode('chart', 'other-workspace-node')

        expect(() => applyCanvasChanges(emptyState, { nodes: [chart] })).toThrow('CANVAS_CHART_SOURCE_NOT_FOUND')
        expect(() => applyCanvasChanges(emptyState, {
            nodes: [shape, chartNode('chart', shape.nodeId)],
        })).toThrow('CANVAS_CHART_SOURCE_NOT_FOUND')
    })

    it('rejects recursive bindings including self references', () => {
        expect(() => applyCanvasChanges(emptyState, {
            nodes: [chartNode('first', 'second'), chartNode('second', 'first')],
        })).toThrow('CANVAS_CHART_SOURCE_CYCLE')
        expect(() => applyCanvasChanges(emptyState, {
            nodes: [chartNode('first', 'first')],
        })).toThrow('CANVAS_CHART_SOURCE_CYCLE')
    })

    it('retains existing references after deleting a source without serving stale chart data', () => {
        const source = chartNode('source')
        const bound = chartNode('bound', source.nodeId)
        const initial = applyCanvasChanges(emptyState, { nodes: [source, bound] })
        const removed = applyCanvasChanges(initial, { removedNodeIds: [source.nodeId] })
        const moved = {
            ...bound,
            position: {
                x: 20,
                y: 20,
            },
        }

        expect(removed.nodes).toEqual([bound])
        expect(resolveCanvasChart(bound.chart, removed.nodes)).toBeNull()
        expect(applyCanvasChanges(removed, { nodes: [moved] }).nodes).toEqual([moved])
        expect(() => applyCanvasChanges(removed, {
            nodes: [chartNode('new-reference', source.nodeId)],
        })).toThrow('CANVAS_CHART_SOURCE_NOT_FOUND')
    })

    it('rejects malformed charts and extra executable configuration', () => {
        const node = chartNode('chart')

        expect(() => applyCanvasChanges(emptyState, {
            nodes: [{
                ...node,
                chart: {
                    ...node.chart,
                    rows: [['Jan', 'invalid']],
                },
            }],
        })).toThrow('INVALID_CANVAS_CHANGES')
        expect(() => applyCanvasChanges(emptyState, {
            nodes: [{
                ...node,
                chart: {
                    ...node.chart,
                    formatter: '() => alert(1)',
                },
            } as ChartCanvasNode],
        })).toThrow('INVALID_CANVAS_CHANGES')
    })
})
