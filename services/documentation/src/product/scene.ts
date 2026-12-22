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
import { layoutServiceNodes } from '@lixpi/canvas-components/nodes/service'
import {
    createCanvasSidePorts,
    layoutCanvasGraph,
    unionRectangles,
    type SceneSnapshot,
} from '@lixpi/canvas-engine/shared'
import {
    type ProductDiagram,
    type ProductDiagramNode,
} from './document.ts'
import {
    type CompositionPin,
} from '@lixpi/svg-shapes-library/compositions'
import { serviceCardPin } from '../shapes/compositions.ts'

export type ProductDiagramSceneNode = ProductDiagramNode & { compositionPin?: CompositionPin }

type ProductEdgeData = {
    kind: ProductDiagram['edges'][number]['kind']
    bidirectional: boolean
}

export const createProductDiagramScene = (
    diagram: ProductDiagram,
    sceneKey: string,
    heights: ReadonlyMap<string, number> = new Map(),
): SceneSnapshot<ProductDiagramSceneNode, ProductEdgeData> => {
    const frames = layoutServiceNodes(
        diagram.nodes.filter(node => node.service).map(
            node => ({
                id: node.id,
                grid: node.grid,
                position: node.position,
                width: node.dimensions?.width,
            }),
        ),
        heights,
    )
    const nodes = diagram.nodes.map(node => {
        const frame = frames.get(node.id)

        if (frame)
            return {
                nodeId: node.id,
                type: 'product-service-node',
                ...frame,
                data: {
                    ...node,
                    compositionPin: serviceCardPin,
                },
            }

        const dimensions = node.dimensions ?? {
            width: 180,
            height: node.shapeId ? 144 : 72,
        }

        return {
            nodeId: node.id,
            type: 'product-diagram-node',
            position: node.position ?? {
                x: 0,
                y: 0,
            },
            dimensions,
            ports: createCanvasSidePorts(dimensions),
            data: node,
        }
    })

    return {
        sceneKey,
        revision: '1',
        nodes,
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
    }
}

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
    heights?: ReadonlyMap<string, number>,
) => {
    const initial = createProductDiagramScene(
        diagram,
        sceneKey,
        heights,
    )
    const largest = getConnectorWorldSizes(connector, connector.scaling.zoomScaling.minZoom)
    const result = diagram.nodes[0].position
        || diagram.nodes[0].grid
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
