import {
    createBranchMarkerEdge,
    createBranchMarkerGraphLayout,
} from '@lixpi/canvas-components/workspace/shared'
import {
    getConnectorWorldSizes,
    planOrthogonalPorts,
} from '@lixpi/canvas-engine/frontend/connectors'
import { createLixpiCanvasSettings } from '@lixpi/canvas-components/workspace/settings'
import { arrowRightMarkerBodyLengthFraction } from '@lixpi/ui-kit/svg'
import { serviceNodeDimensions } from '@lixpi/canvas-components/nodes/service'
import {
    createCanvasSidePorts,
    layoutCanvasGraph,
    unionRectangles,
    type SceneSnapshot,
} from '@lixpi/canvas-engine/shared'
import {
    type ProductDiagram,
} from './document.ts'

type ProductEdgeData = {
    kind: ProductDiagram['edges'][number]['kind']
    bidirectional: boolean
}

export const createProductDiagramScene = (
    diagram: ProductDiagram,
    sceneKey: string,
): SceneSnapshot<ProductDiagram['nodes'][number], ProductEdgeData> => ({
    sceneKey,
    revision: '1',
    nodes: diagram.nodes.map(node => {
        const dimensions = node.dimensions ?? (node.service
            ? { ...serviceNodeDimensions }
            : node.shapeId
                ? {
                    width: 180,
                    height: 144,
                }
                : {
                    width: 180,
                    height: 72,
                })

        return {
            nodeId: node.id,
            type: node.service ? 'product-service-node' : 'product-diagram-node',
            position: node.position ?? {
                x: 0,
                y: 0,
            },
            dimensions,
            ports: createCanvasSidePorts(dimensions),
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

        return {
            ...connection,
            path: 'orthogonal',
            label: edge.label,
            data: {
                kind: edge.kind,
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
    connector = createLixpiCanvasSettings().connector,
) => {
    const initial = createProductDiagramScene(diagram, sceneKey)
    const largest = getConnectorWorldSizes(connector, connector.scaling.zoomScaling.minZoom)
    const result = diagram.nodes[0].position
        ? {
            scene: planOrthogonalPorts(
                initial,
                {
                    markerOffset: largest.markerOffset,
                    worldMarkerSize: largest.markerSize,
                    markerBodyLengthFraction: arrowRightMarkerBodyLengthFraction,
                },
                edge => edge.data.bidirectional,
            ),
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
