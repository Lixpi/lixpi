import {
    createBranchMarkerEdge,
    createBranchMarkerGraphLayout,
} from '@lixpi/canvas-components/workspace/shared'
import {
    createCanvasSidePorts,
    layoutCanvasGraph,
    unionRectangles,
    type SceneSnapshot,
} from '@lixpi/canvas-engine/shared'
import {
    type ProductDiagram,
} from './document.ts'

export const createProductDiagramScene = (
    diagram: ProductDiagram,
    sceneKey: string,
): SceneSnapshot<ProductDiagram['nodes'][number]> => ({
    sceneKey,
    revision: '1',
    nodes: diagram.nodes.map(node => {
        const dimensions = node.dimensions ?? (node.service
            ? {
                width: 320,
                height: 192,
            }
            : node.shapeId
                ? {
                    width: 180,
                    height: 144,
                }
                : {
                    width: 180,
                    height: 72,
                })

        const ports = createCanvasSidePorts(dimensions)

        for (const [index, edge] of diagram.edges.entries())
            for (const endpoint of ['source', 'target'] as const) {
                const offset = edge[`${endpoint}Offset`]

                if (
                    edge[endpoint] !== node.id
                    || offset === undefined
                )
                    continue

                const direction = edge[`${endpoint}Port`] ?? (endpoint === 'source' ? 'right' : 'left')
                const side = ports.find(port => port.id === direction)!
                ports.push({
                    ...side,
                    id: `edge-${index}-${endpoint}`,
                    anchor: direction === 'left'
                        || direction === 'right'
                        ? {
                            x: side.anchor.x,
                            y: dimensions.height * offset,
                        }
                        : {
                            x: dimensions.width * offset,
                            y: side.anchor.y,
                        },
                })
            }

        return {
            nodeId: node.id,
            type: node.service ? 'product-service-node' : 'product-diagram-node',
            position: node.position ?? {
                x: 0,
                y: 0,
            },
            dimensions,
            ports,
            data: node,
        }
    }),
    edges: diagram.edges.map((edge, index) => {
        const connection = createBranchMarkerEdge(
            `edge-${index}`,
            edge.source,
            edge.target,
            edge.kind,
        )
        connection.source.portId = edge.sourceOffset === undefined ? edge.sourcePort ?? 'right' : `edge-${index}-source`
        connection.target.portId = edge.targetOffset === undefined ? edge.targetPort ?? 'left' : `edge-${index}-target`

        connection.path = 'orthogonal'

        if (edge.bendPoints?.length)
            connection.bendPoints = edge.bendPoints

        return {
            ...connection,
            data: {
                ...connection.data,
                bidirectional: edge.bidirectional ?? false,
            },
        }
    }),
})

export const createProductDiagramLayout = (diagram: ProductDiagram) =>
    createBranchMarkerGraphLayout(
        diagram.columns.map(
            column => ({
                trees: column.map(
                    rootId => ({
                        rootId,
                        children: {},
                    }),
                ),
            }),
        ),
    )

export const arrangeProductDiagramScene = (
    diagram: ProductDiagram,
    sceneKey: string,
) => {
    const initial = createProductDiagramScene(diagram, sceneKey)
    const result = diagram.nodes[0].position
        ? {
            scene: initial,
            bounds: unionRectangles(
                initial.nodes.map(
                    node => ({
                        ...node.position,
                        ...node.dimensions,
                    }),
                ),
            )!,
        }
        : layoutCanvasGraph(
            initial,
            createProductDiagramLayout(diagram),
        )

    return {
        ...result,
        scene: {
            ...result.scene,
            edges: result.scene.edges.map(
                edge => ({
                    ...edge,
                    path: 'orthogonal' as const,
                }),
            ),
        },
    }
}
