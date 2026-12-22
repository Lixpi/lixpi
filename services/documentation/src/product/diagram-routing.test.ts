import { describe, expect, it } from 'vitest'
import {
    computeConnectorDatum,
    computeConnectorRoutePoints,
    layoutConnectorLabels,
    registeredConnectorAnchor,
    type ConnectorLabelRoute,
    type EdgeConfig,
    type NodeConfig,
} from '@lixpi/canvas-engine/frontend/connectors'
import {
    getAdaptiveBoundedZoomScalingOptions,
    getEdgeScaledSizes,
    rectangleContainsPoint,
    rectanglesOverlap,
    unionRectangles,
    type CanvasEngineRect,
} from '@lixpi/canvas-engine/shared'
import { createLixpiCanvasSettings } from '@lixpi/canvas-components/workspace/settings'
import { flattenSvgPath } from '@lixpi/svg-primitives'
import { arrowRightMarkerBodyLengthFraction } from '@lixpi/ui-kit/svg'
import { productPages } from './catalog.ts'
import { renderProductDocument } from './document.ts'
import { arrangeProductDiagramScene } from './scene.ts'

describe('Architecture connector routes and labels', () => {
    for (const page of productPages)
        for (const diagram of renderProductDocument(page.markdown).diagrams)
            it.each([0.3, 0.45, 0.65, 1, 1.5].flatMap(zoom => [
                {
                    zoom,
                    layout: 'initial',
                },
                {
                    zoom,
                    layout: 'measured',
                },
            ]))(`routes ${diagram.title} at zoom $zoom ($layout)`, ({
                zoom,
                layout,
            }) => {
                const heights = layout === 'measured'
                    ? new Map(diagram.nodes.map((node, index) => [node.id, [104, 145, 125, 166][index % 4]]))
                    : undefined
                const { scene } = arrangeProductDiagramScene(diagram, page.id, undefined, heights)
                const nodes = new Map(scene.nodes.map(node => [node.nodeId, node]))
                const world = new Map<string, NodeConfig>(scene.nodes.map(node => [node.nodeId, {
                    id: node.nodeId,
                    shape: 'rect',
                    ...node.position,
                    ...node.dimensions,
                }]))
                const settings = createLixpiCanvasSettings().connector
                const scaling = settings.scaling
                const scale = getEdgeScaledSizes(zoom, {
                    baseStrokeWidth: scaling.strokeWidth,
                    baseMarkerSize: scaling.markerSize,
                    baseMarkerOffset: scaling.markerOffset,
                    baseClickAreaWidth: scaling.clickAreaWidth,
                    zoomScaling: getAdaptiveBoundedZoomScalingOptions(scaling.zoomScaling),
                })
                const style = {
                    selected: false,
                    color: settings.styles.lineDefaultColor,
                    selectedColor: settings.styles.lineFocusColor,
                    ...scaling,
                    markerOffset: scale.markerOffset,
                    worldMarkerSize: scale.markerSize,
                    markerBodyLengthFraction: arrowRightMarkerBodyLengthFraction,
                }
                const routes: ConnectorLabelRoute[] = []
                const boxes = [...world.values()]
                const obstacles: CanvasEngineRect[] = [...boxes]

                for (const edge of scene.edges) {
                    const source = nodes.get(edge.source.nodeId)!
                    const target = nodes.get(edge.target.nodeId)!
                    const config: EdgeConfig = {
                        id: edge.edgeId,
                        source: registeredConnectorAnchor(source, source.ports.find(port => port.id === edge.source.portId)!),
                        target: registeredConnectorAnchor(target, target.ports.find(port => port.id === edge.target.portId)!),
                        pathType: 'orthogonal',
                        marker: 'arrowhead',
                        markerStart: edge.data.bidirectional ? 'arrowhead' : 'none',
                        bendPoints: edge.bendPoints,
                    }
                    const datum = computeConnectorDatum(config, world, style)!
                    const points = computeConnectorRoutePoints(config, world, style)!
                    expect(datum.svgPath, edge.label).toBeTruthy()
                    const a = world.get(source.nodeId)!
                    const b = world.get(target.nodeId)!
                    const x1 = a.x + a.width / 2
                    const y1 = a.y + a.height / 2
                    const x2 = b.x + b.width / 2
                    const y2 = b.y + b.height / 2
                    const aligned = x1 === x2 || y1 === y2
                    const blocked = boxes.some(box => rectangleContainsPoint(box, {
                        x: x1,
                        y: y2,
                    }))
                        && boxes.some(box => rectangleContainsPoint(box, {
                            x: x2,
                            y: y1,
                        }))
                    const maxTurns = aligned ? 0 : blocked ? 2 : 1
                    expect(points.length - 2, edge.label).toBeLessThanOrEqual(maxTurns)

                    for (const index of [0, points.length - 2]) {
                        const start = points[index]
                        const end = points[index + 1]
                        expect(Math.hypot(end.x - start.x, end.y - start.y), edge.label).toBeGreaterThanOrEqual(16)
                    }

                    const path = flattenSvgPath(datum.svgPath)

                    for (const [index, end] of path.entries()) {
                        if (!index)
                            continue

                        const start = path[index - 1]
                        obstacles.push({
                            x: Math.min(start.x, end.x) - scale.strokeWidth / 2,
                            y: Math.min(start.y, end.y) - scale.strokeWidth / 2,
                            width: Math.abs(end.x - start.x) + scale.strokeWidth,
                            height: Math.abs(end.y - start.y) + scale.strokeWidth,
                        })
                    }

                    for (const arrow of [datum.arrowStart, datum.arrowEnd])
                        if (arrow)
                            obstacles.push({
                                x: arrow.x - scale.markerSize,
                                y: arrow.y - scale.markerSize,
                                width: scale.markerSize * 2,
                                height: scale.markerSize * 2,
                            })

                    routes.push({
                        id: edge.edgeId,
                        points: path,
                        arrowStart: datum.arrowStart,
                        arrowEnd: datum.arrowEnd,
                        // Reserve the full seven em width and two lines even for one-word labels.
                        label: edge.label ? {
                            width: 98,
                            height: 35,
                        } : undefined,
                    })
                }

                const placements = layoutConnectorLabels(routes, boxes, scale)
                const extent = unionRectangles(boxes)!

                for (const route of routes) {
                    if (!route.label)
                        continue

                    const box = placements.get(route.id)
                    const title = scene.edges.find(edge => edge.edgeId === route.id)!.label
                    expect.soft(box, title).toBeDefined()

                    if (!box)
                        continue

                    expect.soft(obstacles.some(other => rectanglesOverlap(box, other)), title).toBe(false)
                    obstacles.push(box)
                    expect.soft(box.x, title).toBeGreaterThanOrEqual(extent.x)
                    expect.soft(box.y, title).toBeGreaterThanOrEqual(extent.y)
                    expect.soft(box.x + box.width, title).toBeLessThanOrEqual(extent.x + extent.width)
                    expect.soft(box.y + box.height, title).toBeLessThanOrEqual(extent.y + extent.height)
                }
            })
})
