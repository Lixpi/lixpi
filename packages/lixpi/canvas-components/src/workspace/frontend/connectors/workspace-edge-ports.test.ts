import {
    describe,
    expect,
    it,
} from 'vitest'
import {
    type CanvasNode,
    type WorkspaceEdge,
} from '@lixpi/constants'
import {
    type EngineNode,
} from '@lixpi/canvas-engine/shared'
import {
    WorkspaceEdgePorts,
    type WorkspaceEdgePortSettings,
} from './workspace-edge-ports.ts'
import {
    type WorkspaceConnectionNodeData,
} from './workspace-connection-manager.ts'

const node = (nodeId: string, type: CanvasNode['type'] = 'document'): EngineNode<WorkspaceConnectionNodeData> => {
    const wire = {
        type,
        nodeId,
        position: {
            x: 10,
            y: 20,
        },
        dimensions: {
            width: 100,
            height: 200,
        },
    } as CanvasNode

    return {
        ...wire,
        ports: [],
        data: { node: wire },
    }
}

const at = (
    nodeId: string,
    x: number,
    y: number,
): EngineNode<WorkspaceConnectionNodeData> => ({
    ...node(nodeId),
    position: {
        x,
        y,
    },
})

const nodes = [node('source'), node('target'), node('other', 'image')]
const edge: WorkspaceEdge = {
    edgeId: 'edge/a:b',
    sourceNodeId: 'source',
    targetNodeId: 'target',
    sourceHandle: 'right',
    targetHandle: 'left',
    sourceT: 0.2,
    targetT: 0.8,
    sourceMessageId: 'message',
    pathType: 'orthogonal',
}

describe('WorkspaceEdgePorts', () => {
    it('keeps distinct stored attachments on the same node and stable IDs across layout changes', () => {
        const ports = new WorkspaceEdgePorts({ lineCurve: 'straight' })
        const second = {
            ...edge,
            edgeId: 'second',
            sourceT: 0.7,
            targetT: 0.3,
        }
        const first = ports.project(nodes, [edge, second])
        const sourcePorts = first.nodes[0]!.ports.filter(port => port.id.startsWith('edge:'))
        expect(sourcePorts.map(port => port.anchor.y)).toEqual([40, 140])
        expect(first.edges.map(edge => edge.source.portId)[0]).not.toBe(first.edges[1]!.source.portId)
        expect(first.edges[0]!.data).toBe(edge)
        expect(first.edges[0]!.path).toBe('orthogonal')
        const moved = ports.project(nodes.map(node => ({
            ...node,
            dimensions: {
                width: 200,
                height: 400,
            },
        })), [edge, second])
        expect(moved.edges[0]!.source).toEqual(first.edges[0]!.source)
        expect(moved.nodes[0]!.ports.find(port => port.id === moved.edges[0]!.source.portId)?.anchor).toEqual({
            x: 200,
            y: 80,
        })
    })

    it('accepts live message/layout anchors without rewriting untouched persisted attachments', () => {
        const ports = new WorkspaceEdgePorts({ lineCurve: 'straight' })
        const graph = ports.project(nodes, [edge], new Map([[edge.edgeId, {
            sourceT: 0.9,
            targetT: 0.1,
        }]]))
        const projected = graph.edges[0]!
        expect(ports.resolve(projected.source)?.t).toBe(0.9)
        expect(ports.reconnect(edge, projected.source, projected.target)).toEqual(edge)
        const changed = ports.reconnect(edge, projected.source, {
            nodeId: 'other',
            portId: 'left',
        })!
        expect(changed).toEqual({
            ...edge,
            targetNodeId: 'other',
            targetHandle: 'left',
            targetT: 0.5,
        })
        expect(changed.sourceMessageId).toBe('message')
    })

    it('uses the media target policy for unstated handles and does not accept ports belonging to another node', () => {
        const ports = new WorkspaceEdgePorts({ lineCurve: 'horizontal-bezier' })
        const graph = ports.project(nodes, [{
            edgeId: 'defaults',
            sourceNodeId: 'source',
            targetNodeId: 'other',
        }])
        expect(ports.resolve(graph.edges[0]!.target)).toEqual({
            nodeId: 'other',
            handle: 'left',
            t: 0.5,
        })
        expect(ports.resolve({
            nodeId: 'source',
            portId: graph.edges[0]!.target.portId,
        })).toBeUndefined()
        expect(graph.edges[0]!.path).toBe('horizontal-bezier')
    })

    it('chooses facing sides from current geometry and reads the live path setting', () => {
        const settings: WorkspaceEdgePortSettings = { lineCurve: 'orthogonal' }
        const ports = new WorkspaceEdgePorts(settings)
        const plain: WorkspaceEdge = {
            edgeId: 'plain',
            sourceNodeId: 'source',
            targetNodeId: 'target',
        }
        const below = ports.project([at('source', 0, 0), at('target', 0, 500)], [plain])
        expect(ports.resolve(below.edges[0]!.source)?.handle).toBe('bottom')
        expect(ports.resolve(below.edges[0]!.target)?.handle).toBe('top')
        expect(below.edges[0]!.path).toBe('orthogonal')
        const beside = ports.project([at('source', 0, 0), at('target', 500, 0)], [plain])
        expect(ports.resolve(beside.edges[0]!.source)?.handle).toBe('right')
        expect(ports.resolve(beside.edges[0]!.target)?.handle).toBe('left')
        settings.lineCurve = 'bezier'
        expect(ports.project([at('source', 0, 0), at('target', 0, 500)], [plain]).edges[0]!.path).toBe('bezier')
        expect(ports.project([at('source', 0, 0), at('target', 0, 500)], [{
            ...plain,
            pathType: 'straight',
        }]).edges[0]!.path).toBe('straight')
    })

    it('keeps stored top and bottom handles and fractions', () => {
        const ports = new WorkspaceEdgePorts({ lineCurve: 'straight' })
        const graph = ports.project(nodes, [{
            ...edge,
            sourceHandle: 'bottom',
            targetHandle: 'top',
        }])
        const source = graph.nodes[0]!.ports.find(port => port.id === graph.edges[0]!.source.portId)
        const target = graph.nodes[1]!.ports.find(port => port.id === graph.edges[0]!.target.portId)
        expect(source?.direction).toBe('bottom')
        expect(source?.anchor).toEqual({
            x: 20,
            y: 200,
        })
        expect(target?.direction).toBe('top')
        expect(target?.anchor).toEqual({
            x: 80,
            y: 0,
        })
        expect(ports.resolve(graph.edges[0]!.source)).toEqual({
            nodeId: 'source',
            handle: 'bottom',
            t: 0.2,
        })
        expect(graph.edges[0]!.path).toBe('orthogonal')
    })

    it('leaves valid bindings intact after rejected projection and clears only its own instance', () => {
        const a = new WorkspaceEdgePorts({ lineCurve: 'straight' })
        const b = new WorkspaceEdgePorts({ lineCurve: 'straight' })
        const graph = a.project(nodes, [edge])
        b.project(nodes, [edge])
        expect(() => a.project(nodes, [{
            ...edge,
            targetNodeId: 'missing',
        }])).toThrow('an endpoint is missing')
        expect(a.resolve(graph.edges[0]!.source)?.t).toBe(0.2)
        a.clear()
        expect(a.resolve(graph.edges[0]!.source)).toBeUndefined()
        expect(b.resolve(graph.edges[0]!.source)?.t).toBe(0.2)
    })
})
