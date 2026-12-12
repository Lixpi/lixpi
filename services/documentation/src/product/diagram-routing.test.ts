import { describe, expect, it } from 'vitest'
import {
    computeConnectorDatum,
    registeredConnectorAnchor,
    type NodeConfig,
} from '@lixpi/canvas-engine/frontend/connectors'
import { createLixpiCanvasSettings } from '@lixpi/canvas-components/workspace/settings'
import { arrowRightMarkerBodyLengthFraction } from '@lixpi/ui-kit/svg'
import { productPages } from './catalog.ts'
import { renderProductDocument } from './document.ts'
import { arrangeProductDiagramScene } from './scene.ts'

describe('Authored architecture connector routes', () => {
    for (const page of productPages)
        for (const diagram of renderProductDocument(page.markdown).diagrams)
            it(`draws every connector in ${diagram.title}`, () => {
                const { scene } = arrangeProductDiagramScene(diagram, page.id)
                const nodes = new Map(scene.nodes.map(node => [node.nodeId, node]))
                const world = new Map<string, NodeConfig>(scene.nodes.map(node => [node.nodeId, {
                    id: node.nodeId,
                    shape: 'rect',
                    ...node.position,
                    ...node.dimensions,
                }]))
                const settings = createLixpiCanvasSettings().connector

                for (const [index, edge] of scene.edges.entries()) {
                    const source = nodes.get(edge.source.nodeId)!
                    const target = nodes.get(edge.target.nodeId)!
                    const datum = computeConnectorDatum({
                        id: edge.edgeId,
                        source: registeredConnectorAnchor(source, source.ports.find(port => port.id === edge.source.portId)!),
                        target: registeredConnectorAnchor(target, target.ports.find(port => port.id === edge.target.portId)!),
                        pathType: 'orthogonal',
                        marker: 'arrowhead',
                        markerStart: diagram.edges[index].bidirectional ? 'arrowhead' : 'none',
                        bendPoints: edge.bendPoints,
                    }, world, {
                        selected: false,
                        color: settings.styles.lineDefaultColor,
                        selectedColor: settings.styles.lineFocusColor,
                        ...settings.scaling,
                        worldMarkerSize: settings.scaling.markerSize,
                        markerBodyLengthFraction: arrowRightMarkerBodyLengthFraction,
                    })
                    expect(datum?.svgPath, `${diagram.title}: ${edge.edgeId}`).toBeTruthy()
                }
            })
})
