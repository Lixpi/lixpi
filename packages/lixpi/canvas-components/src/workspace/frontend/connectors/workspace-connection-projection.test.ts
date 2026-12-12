// @vitest-environment happy-dom

import {
    describe,
    expect,
    it,
    vi,
} from 'vitest'
import {
    type CanvasNode,
    type WorkspaceEdge,
} from '@lixpi/constants'
import {
    type CanvasPort,
    type EdgeEndpoint,
    type EngineEdge,
    type EngineNode,
} from '@lixpi/canvas-engine/shared'
import {
    ConnectionManager,
    type ConnectionEdge,
    type ConnectorRenderDatum,
} from '@lixpi/canvas-engine/frontend/connectors'
import { flattenSvgPath } from '@lixpi/svg-primitives'
import { arrowRightMarkerBodyLengthFraction } from '@lixpi/ui-kit/svg'
import { WorkspaceConnectionProjection } from './workspace-connection-projection.ts'
import { createCanvasConnectorSettings } from '@lixpi/canvas-components/connectors'
import {
    createWorkspaceConnectionPolicy,
    type WorkspaceConnectionNodeData,
} from './workspace-connection-manager.ts'

type ProjectedGraph = ReturnType<WorkspaceConnectionProjection<WorkspaceConnectionNodeData>['project']>

const node = (nodeId: string, type: CanvasNode['type'] = 'document'): EngineNode<WorkspaceConnectionNodeData> => {
    const data = { node: {
        nodeId,
        type,
        position: {
            x: 100,
            y: 200,
        },
        dimensions: {
            width: 300,
            height: 300,
        },
    } as CanvasNode }

    return {
        ...data.node,
        ports: [],
        data,
    }
}

const placed = (
    nodeId: string,
    type: CanvasNode['type'],
    x: number,
    y: number,
    width = 200,
    height = 100,
): EngineNode<WorkspaceConnectionNodeData> => {
    const data = { node: {
        nodeId,
        type,
        position: {
            x,
            y,
        },
        dimensions: {
            width,
            height,
        },
    } as CanvasNode }

    return {
        ...data.node,
        ports: [],
        data,
    }
}

const connect = (
    sourceNodeId: string,
    targetNodeId: string,
): WorkspaceEdge => ({
    edgeId: `${sourceNodeId}->${targetNodeId}`,
    sourceNodeId,
    targetNodeId,
})

// The screenshot layout: a main task above three subtasks, then two steps below.
const diagram = (type: CanvasNode['type']) => [
    placed('main', type, 300, 0),
    placed('subtask-a', type, 0, 400),
    placed('subtask-b', type, 300, 400),
    placed('subtask-c', type, 600, 400),
    placed('learn', type, 300, 800),
    placed('compose', type, 300, 1200),
]
const diagramEdges = [
    connect('main', 'subtask-a'),
    connect('main', 'subtask-b'),
    connect('main', 'subtask-c'),
    connect('subtask-a', 'learn'),
    connect('subtask-b', 'learn'),
    connect('subtask-c', 'learn'),
    connect('learn', 'compose'),
]

const wire: WorkspaceEdge = {
    edgeId: 'edge',
    sourceNodeId: 'source',
    targetNodeId: 'target',
    sourceHandle: 'right',
    targetHandle: 'left',
    sourceT: 0.2,
    targetT: 0.8,
    sourceMessageId: 'message',
    pathType: 'orthogonal',
}
const change = (edge: EngineEdge<WorkspaceEdge>): ConnectionEdge => {
    return {
        edgeId: edge.edgeId,
        sourceNodeId: edge.source.nodeId,
        sourceHandle: edge.source.portId,
        targetNodeId: edge.target.nodeId,
        targetHandle: edge.target.portId,
        pathType: edge.path,
        data: edge.data,
    }
}
const projection = (
    compact = false,
    settings = createCanvasConnectorSettings({ lineDefaultColor: '#000000' }),
) => {
    return new WorkspaceConnectionProjection<WorkspaceConnectionNodeData>({
        settings,
        connectorBounds: node =>
            compact
                && node.type === 'image'
                ? {
                    x: node.position.x + 100,
                    y: node.position.y + 100,
                    width: 100,
                    height: 100,
                }
                : {
                    ...node.position,
                    ...node.dimensions,
                },
    })
}

const portOf = (
    graph: ProjectedGraph,
    endpoint: EdgeEndpoint,
): CanvasPort => graph.nodes.find(node => node.nodeId === endpoint.nodeId)!.ports.find(port => port.id === endpoint.portId)!

const edgeOf = (
    graph: ProjectedGraph,
    edgeId: string,
): EngineEdge<WorkspaceEdge> => graph.edges.find(edge => edge.edgeId === edgeId)!

const sides = (
    graph: ProjectedGraph,
    edgeId: string,
): [string, string] => {
    const edge = edgeOf(graph, edgeId)

    return [portOf(graph, edge.source).direction, portOf(graph, edge.target).direction]
}

// Renders the projected scene through the engine connection manager, as the canvas controller does.
const renderProjected = (graph: ProjectedGraph) => {
    const onConnectorGeometry = vi.fn()
    const onError = vi.fn()
    const onEdgesChange = vi.fn()
    const manager = new ConnectionManager<EngineNode>({
        paneEl: document.createElement('div'),
        viewportEl: document.createElement('div'),
        getTransform: () => [0, 0, 1],
        panBy: async () => true,
        onEdgesChange,
        onError,
        onConnectorGeometry,
        settings: createCanvasConnectorSettings({ lineDefaultColor: '#000000' }),
        markerBodyLengthFraction: arrowRightMarkerBodyLengthFraction,
        ...createWorkspaceConnectionPolicy(),
    })
    manager.syncNodes(graph.nodes)
    manager.syncEdges(graph.edges.map(edge => change(edge)))
    manager.render()
    const datums = (onConnectorGeometry.mock.calls.at(-1)?.[0] ?? []) as ConnectorRenderDatum[]
    manager.destroy()

    return {
        datums,
        onError,
        onEdgesChange,
    }
}

const crossedNodeIds = (
    datum: ConnectorRenderDatum,
    nodes: readonly EngineNode[],
    endpointIds: readonly string[],
): string[] => {
    const points = flattenSvgPath(datum.svgPath)
    const samples = points.flatMap((point, index) => {
        const previous = points[index - 1]

        if (!previous)
            return [point]

        return Array.from({ length: 8 }, (_, step) => ({
            x: previous.x + (point.x - previous.x) * (step + 1) / 8,
            y: previous.y + (point.y - previous.y) * (step + 1) / 8,
        }))
    })

    return nodes
        .filter(node => !endpointIds.includes(node.nodeId))
        .filter(node => samples.some(sample =>
            sample.x > node.position.x
            && sample.x < node.position.x + node.dimensions.width
            && sample.y > node.position.y
            && sample.y < node.position.y + node.dimensions.height,
        ))
        .map(node => node.nodeId)
}

describe('WorkspaceConnectionProjection', () => {
    it('places ports on compact connector bounds without moving the visual node or losing its parent', () => {
        const adapter = projection(true)
        const parent = node('parent')
        const source = {
            ...node('source', 'image'),
            parentId: 'parent',
            position: {
                x: 10,
                y: 20,
            },
        }
        const target = node('target')
        const graph = adapter.project([parent, source, target], [wire])
        const projected = graph.nodes[1]!
        expect(projected.parentId).toBe('parent')
        expect(projected.position).toEqual({
            x: 10,
            y: 20,
        })
        expect(projected.dimensions).toEqual({
            width: 300,
            height: 300,
        })
        expect(projected.ports.find(port => port.id === graph.edges[0]!.source.portId)?.anchor).toEqual({
            x: 200,
            y: 120,
        })
        expect(graph.edges[0]!.data).toBe(wire)
        expect(source.ports).toEqual([])
        const resized = adapter.project([parent, {
            ...source,
            dimensions: {
                width: 600,
                height: 600,
            },
        }, target], [wire])
        expect(resized.edges[0]!.source).toEqual(graph.edges[0]!.source)
    })

    it('keeps hidden edges and wire metadata while applying changed endpoint positions', () => {
        const adapter = projection()
        const graph = adapter.project([node('source'), node('target'), node('other')], [wire])
        const hidden: WorkspaceEdge = {
            edgeId: 'hidden',
            sourceNodeId: 'hidden-source',
            targetNodeId: 'hidden-target',
        }
        expect(adapter.applyChanges([wire, hidden], [change(graph.edges[0]!)])).toEqual([hidden, wire])
        const reconnected = {
            ...change(graph.edges[0]!),
            targetNodeId: 'other',
            targetHandle: 'left',
            targetT: 0.3,
            sourceT: 0.5,
        }
        expect(adapter.applyChanges([wire, hidden], [reconnected])).toEqual([hidden, {
            ...wire,
            targetNodeId: 'other',
            targetT: 0.3,
        }])
        expect(adapter.applyChanges([wire, hidden], [])).toEqual([hidden])
    })

    it('preserves menu/proximity fractions for new edges and rejects unknown endpoints', () => {
        const adapter = projection()
        adapter.project([node('source'), node('target')], [])
        const created: ConnectionEdge = {
            edgeId: 'new',
            sourceNodeId: 'source',
            targetNodeId: 'target',
            sourceHandle: 'right',
            targetHandle: 'left',
            sourceT: 0.35,
            targetT: 0.65,
        }
        expect(adapter.applyChanges([], [created])).toEqual([created])
        expect(() => adapter.applyChanges([], [{
            ...created,
            targetHandle: 'missing',
        }])).toThrow('Unknown connection endpoint')
        expect(() => adapter.applyChanges([], [created, created])).toThrow('Duplicate connection change')
        expect(adapter.applyChanges([], [created])).toEqual([created])
        adapter.clear()
        expect(() => adapter.applyChanges([], [created])).toThrow('Unknown connection endpoint')
    })

    it('does not restore an edge removed from authoritative state before the callback arrives', () => {
        const adapter = projection()
        const graph = adapter.project([node('source'), node('target')], [wire])
        expect(adapter.applyChanges([], [change(graph.edges[0]!)])).toEqual([])
    })
})

describe('Workspace connector defaults', () => {
    it.each(['shape', 'document'] as const)('routes ID-only %s fan-out and fan-in around other nodes', type => {
        const nodes = diagram(type)
        const graph = projection().project(nodes, diagramEdges)

        for (const edge of diagramEdges) {
            expect(edgeOf(graph, edge.edgeId).path).toBe('orthogonal')
            expect(sides(graph, edge.edgeId)).toEqual(['bottom', 'top'])
        }

        const fanOut = ['main->subtask-a', 'main->subtask-b', 'main->subtask-c'].map(id => portOf(graph, edgeOf(graph, id).source).anchor.x)
        expect([...fanOut].sort((a, b) => a - b)).toEqual(fanOut)
        expect(new Set(fanOut).size).toBe(3)
        const fanIn = ['subtask-a->learn', 'subtask-b->learn', 'subtask-c->learn'].map(id => portOf(graph, edgeOf(graph, id).target).anchor.x)
        expect([...fanIn].sort((a, b) => a - b)).toEqual(fanIn)
        expect(fanIn.every(x => x >= 0 && x <= 200)).toBe(true)

        const rendered = renderProjected(graph)
        expect(rendered.onError).not.toHaveBeenCalled()
        expect(rendered.datums.map(datum => datum.id).sort()).toEqual(diagramEdges.map(edge => edge.edgeId).sort())

        for (const datum of rendered.datums) {
            const edge = diagramEdges.find(candidate => candidate.edgeId === datum.id)!
            expect(crossedNodeIds(datum, nodes, [edge.sourceNodeId, edge.targetNodeId]), datum.id).toEqual([])
            expect(datum.arrowEnd?.angle, datum.id).toBeCloseTo(Math.PI / 2)
        }
    })

    it('keeps explicit fractions in fan-out and fan-in and spreads only the others', () => {
        const edges = diagramEdges.map(edge => edge.edgeId === 'main->subtask-b'
            ? {
                ...edge,
                sourceT: 0.6,
            }
            : edge.edgeId === 'subtask-a->learn'
                ? {
                    ...edge,
                    targetT: 0.12,
                }
                : edge)
        const graph = projection().project(diagram('shape'), edges)
        expect(portOf(graph, edgeOf(graph, 'main->subtask-b').source).anchor.x).toBeCloseTo(120)
        expect(portOf(graph, edgeOf(graph, 'subtask-a->learn').target).anchor.x).toBeCloseTo(24)
        expect(portOf(graph, edgeOf(graph, 'main->subtask-a').source).anchor.x).toBeLessThan(portOf(graph, edgeOf(graph, 'main->subtask-c').source).anchor.x)
    })

    it('keeps explicit sides and path types', () => {
        const graph = projection().project(diagram('shape'), [{
            ...connect('main', 'subtask-a'),
            sourceHandle: 'top',
            targetHandle: 'bottom',
            sourceT: 0.25,
            pathType: 'straight',
        }])
        expect(sides(graph, 'main->subtask-a')).toEqual(['top', 'bottom'])
        expect(edgeOf(graph, 'main->subtask-a').path).toBe('straight')
        expect(portOf(graph, edgeOf(graph, 'main->subtask-a').source).anchor).toEqual({
            x: 50,
            y: 0,
        })
    })

    it('re-evaluates automatic sides when a node moves or resizes', () => {
        const adapter = projection()
        const moved = diagram('shape').map(node => node.nodeId === 'subtask-a'
            ? placed('subtask-a', 'shape', -600, 0)
            : node)
        expect(sides(adapter.project(moved, diagramEdges), 'main->subtask-a')).toEqual(['left', 'right'])
        const resized = diagram('shape').map(node => node.nodeId === 'subtask-b'
            ? placed('subtask-b', 'shape', 300, 400, 200, 2000)
            : node)
        const resizedGraph = adapter.project(resized, diagramEdges)
        const rendered = renderProjected(resizedGraph)
        const edgeId = 'subtask-b->learn'
        expect(sides(resizedGraph, edgeId)).toEqual(['right', 'right'])
        expect(crossedNodeIds(rendered.datums.find(datum => datum.id === edgeId)!, resized, ['subtask-b', 'learn'])).toEqual([])
    })

    it('applies a changed lineCurve setting to edges without a stored path', () => {
        const settings = createCanvasConnectorSettings({ lineDefaultColor: '#000000' })
        const adapter = projection(false, settings)
        const edges = [connect('main', 'subtask-a'), {
            ...connect('main', 'subtask-b'),
            pathType: 'straight' as const,
        }]
        expect(edgeOf(adapter.project(diagram('shape'), edges), 'main->subtask-a').path).toBe('orthogonal')
        settings.lineCurve = 'bezier'
        const graph = adapter.project(diagram('shape'), edges)
        expect(edgeOf(graph, 'main->subtask-a').path).toBe('bezier')
        expect(edgeOf(graph, 'main->subtask-b').path).toBe('straight')
    })

    it('keeps the left target side for media targets', () => {
        const graph = projection().project([placed('doc', 'document', 0, 0), placed('picture', 'image', 0, 500)], [connect('doc', 'picture')])
        expect(sides(graph, 'doc->picture')).toEqual(['bottom', 'left'])
    })

    it('reports a blocked route and keeps the saved connector visible', () => {
        const nodes = [
            placed('start', 'shape', 0, 0, 100, 100),
            placed('next', 'shape', 0, 300, 100, 100),
            placed('walled', 'shape', 600, 0, 100, 100),
            placed('wall-left', 'shape', 550, -50, 40, 200),
            placed('wall-right', 'shape', 710, -50, 40, 200),
            placed('wall-top', 'shape', 550, -50, 200, 40),
            placed('wall-bottom', 'shape', 550, 110, 200, 40),
        ]
        const blocked = {
            ...connect('start', 'walled'),
            edgeId: 'walled',
        }
        const graph = projection().project(nodes, [blocked, connect('start', 'next')])
        const rendered = renderProjected(graph)
        expect(rendered.onError).toHaveBeenCalledWith(expect.objectContaining({
            name: 'OrthogonalRoutingError',
            edgeId: 'walled',
        }))
        expect(rendered.datums.map(datum => datum.id)).toEqual(['walled', 'start->next'])
        expect(rendered.onEdgesChange).not.toHaveBeenCalled()
    })
})
