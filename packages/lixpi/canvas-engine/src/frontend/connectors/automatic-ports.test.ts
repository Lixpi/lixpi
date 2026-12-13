import {
    describe,
    expect,
    it,
} from 'vitest'
import { createCanvasSidePorts } from '../../shared/graph-layout/graph-layout.ts'
import { validateScene } from '../../shared/scene/validation.ts'
import {
    type EngineEdge,
    type EngineNode,
    type SceneSnapshot,
} from '../../shared/scene/types.ts'
import {
    computeConnectorRoutePoints,
    registeredConnectorAnchor,
} from './connector-datum.ts'
import { planOrthogonalPorts } from './automatic-ports.ts'

const style = {
    markerOffset: {
        source: 8,
        target: 8,
    },
    worldMarkerSize: 20,
    markerBodyLengthFraction: 0.6,
}

const makeNode = (
    nodeId: string,
    x: number,
    y: number,
    width = 100,
    height = 100,
): EngineNode<string> => {
    const dimensions = {
        width,
        height,
    }

    return {
        nodeId,
        type: 'test',
        position: {
            x,
            y,
        },
        dimensions,
        data: nodeId,
        ports: createCanvasSidePorts(dimensions),
    }
}

const makeEdge = (
    source: string,
    target: string,
): EngineEdge<string> => ({
    edgeId: `${source}-${target}`,
    source: {
        nodeId: source,
        portId: 'right',
    },
    target: {
        nodeId: target,
        portId: 'left',
    },
    path: 'orthogonal',
    data: `Label for ${source} to ${target}`,
})

const getPort = (
    scene: SceneSnapshot,
    endpoint: EngineEdge['source'],
) => scene.nodes.find(node => node.nodeId === endpoint.nodeId)!.ports.find(port => port.id === endpoint.portId)!

const getRoute = (
    scene: SceneSnapshot,
    edge: EngineEdge,
) => {
    const bounds = new Map(scene.nodes.map(node => [
        node.nodeId,
        {
            id: node.nodeId,
            shape: 'rect' as const,
            ...node.position,
            ...node.dimensions,
        },
    ]))
    const anchor = (endpoint: EngineEdge['source']) => registeredConnectorAnchor(
        scene.nodes.find(node => node.nodeId === endpoint.nodeId)!,
        getPort(scene, endpoint),
    )

    return computeConnectorRoutePoints(
        {
            id: edge.edgeId,
            source: anchor(edge.source),
            target: anchor(edge.target),
            pathType: 'orthogonal',
            marker: 'arrowhead',
            markerStart: 'arrowhead',
        },
        bounds,
        style,
    )!
}

describe('planOrthogonalPorts', () => {
    it('aligns opposing ports for a straight route between offset nodes', () => {
        const edge = makeEdge('left', 'right')
        const before = {
            sceneKey: 'offset',
            revision: '1',
            nodes: [
                makeNode('left', 0, 0),
                makeNode('right', 240, 30),
            ],
            edges: [edge],
        }
        const planned = planOrthogonalPorts(before, style)
        const route = getRoute(planned, planned.edges[0])

        expect(new Set(route.map(point => point.y)).size).toBe(1)
        expect(planned.edges[0].data).toBe(edge.data)
        expect(before.nodes[0].ports).toHaveLength(4)
        expect(before.edges[0].source.portId).toBe('right')
        expect(() => validateScene(planned)).not.toThrow()
        expect(planOrthogonalPorts(before, style)).toEqual(planned)
    })

    it('mirrors the branches of a split and join even when the arrowhead needs extra clearance', () => {
        const nodes = [
            makeNode('start', 0, 138, 320, 168),
            makeNode('upper', 440, 0, 320, 168),
            makeNode('lower', 440, 276, 320, 168),
            makeNode('end', 880, 138, 320, 168),
        ]
        const edges = [
            makeEdge('start', 'upper'),
            makeEdge('start', 'lower'),
            makeEdge('upper', 'end'),
            makeEdge('lower', 'end'),
        ]

        for (const order of [edges, [...edges].reverse()]) {
            const planned = planOrthogonalPorts({
                sceneKey: 'split-and-join',
                revision: '1',
                nodes,
                edges: order,
            }, {
                markerOffset: {
                    source: 25,
                    target: 25,
                },
                worldMarkerSize: 23,
                markerBodyLengthFraction: 0.7,
            }, () => false)
            const directions = Object.fromEntries(planned.edges.map(edge => [
                edge.edgeId,
                [getPort(planned, edge.source).direction, getPort(planned, edge.target).direction],
            ]))

            expect(directions).toEqual({
                'start-upper': ['top', 'left'],
                'start-lower': ['bottom', 'left'],
                'upper-end': ['right', 'top'],
                'lower-end': ['right', 'bottom'],
            })
        }
    })

    it('uses the clear one-turn path when a node blocks a mirrored branch', () => {
        const scene = {
            sceneKey: 'blocked-branch',
            revision: '1',
            nodes: [
                makeNode('left', 0, 0),
                makeNode('right', 400, 0),
                makeNode('join', 200, 300),
                makeNode('blocker', 0, 150),
            ],
            edges: [makeEdge('left', 'join'), makeEdge('right', 'join')],
        }
        const planned = planOrthogonalPorts(scene, style)
        const [left, right] = planned.edges

        expect(getPort(planned, left.target).direction).toBe('top')
        expect(getPort(planned, right.target).direction).toBe('right')
        expect(getRoute(planned, left)).toHaveLength(3)
        expect(getRoute(planned, right)).toHaveLength(3)
    })

    it('uses separate bottom ports for one-turn routes around neighboring nodes', () => {
        const before = {
            sceneKey: 'admission',
            revision: '1',
            nodes: [
                makeNode('identity', 0, 0, 320, 148),
                makeNode('dispatcher', 440, 0, 320, 148),
                makeNode('local', 880, 0, 320, 148),
                makeNode('grant', 0, 256, 320, 148),
                makeNode('peer', 880, 256, 320, 148),
            ],
            edges: [
                makeEdge('identity', 'dispatcher'),
                makeEdge('dispatcher', 'local'),
                makeEdge('dispatcher', 'peer'),
                makeEdge('dispatcher', 'grant'),
            ],
        }
        const planned = planOrthogonalPorts(before, style)
        const peer = planned.edges[2]
        const grant = planned.edges[3]
        const peerPort = getPort(planned, peer.source)
        const grantPort = getPort(planned, grant.source)

        expect(peerPort.direction).toBe('bottom')
        expect(grantPort.direction).toBe('bottom')
        expect(grantPort.anchor.x).toBeLessThan(peerPort.anchor.x)
        expect(getPort(planned, peer.target).direction).toBe('left')
        expect(getPort(planned, grant.target).direction).toBe('right')
        expect(getRoute(planned, peer)).toHaveLength(3)
        expect(getRoute(planned, grant)).toHaveLength(3)
        expect(() => validateScene(planned)).not.toThrow()
    })

    it('slides the opposite port to leave a full run behind a one-turn arrow', () => {
        const scene = {
            sceneKey: 'close-corner',
            revision: '1',
            nodes: [
                makeNode('source', 0, 0),
                makeNode('target', 240, 75),
            ],
            edges: [makeEdge('source', 'target')],
        }
        const planned = planOrthogonalPorts(scene, style)
        const route = getRoute(planned, planned.edges[0])

        expect(route).toHaveLength(3)
        expect(route[2].y - route[1].y).toBeGreaterThanOrEqual(16)
    })

    it('uses a longer clear route when facing arrowheads have no straight lead', () => {
        const scene = {
            sceneKey: 'narrow',
            revision: '1',
            nodes: [
                makeNode('a', 0, 0),
                makeNode('b', 125, 0),
            ],
            edges: [makeEdge('a', 'b')],
        }
        const planned = planOrthogonalPorts(scene, style)
        const edge = planned.edges[0]
        const route = getRoute(planned, edge)

        expect(getPort(planned, edge.source).direction).not.toBe('right')
        expect(getPort(planned, edge.target).direction).not.toBe('left')
        expect(route.length).toBeGreaterThan(2)
    })

    it('keeps a straight vertical route when an unmarked source has no gap', () => {
        const scene = {
            sceneKey: 'plain-source',
            revision: '1',
            nodes: [
                makeNode('above', 0, 0),
                makeNode('below', 0, 145),
            ],
            edges: [makeEdge('above', 'below')],
        }
        const planned = planOrthogonalPorts(
            scene,
            {
                ...style,
                markerOffset: {
                    ...style.markerOffset,
                    source: 0,
                },
            },
            () => false,
        )

        expect(getPort(planned, planned.edges[0].source).direction).toBe('bottom')
        expect(getPort(planned, planned.edges[0].target).direction).toBe('top')
    })

    it('preserves explicit waypoints and port assignments', () => {
        const edge = {
            ...makeEdge('a', 'b'),
            bendPoints: [{
                x: 170,
                y: 50,
            }],
        }
        const scene = {
            sceneKey: 'manual',
            revision: '1',
            nodes: [
                makeNode('a', 0, 0),
                makeNode('b', 250, 0),
            ],
            edges: [edge],
        }

        expect(planOrthogonalPorts(scene, style).edges[0]).toBe(edge)
    })
})
