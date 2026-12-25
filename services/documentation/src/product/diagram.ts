import {
    CanvasController,
    Lifetime,
    NodeRegistry,
} from '@lixpi/canvas-engine/frontend/runtime'
import {
    type EngineNode,
} from '@lixpi/canvas-engine/shared'
import { createBasicNodeRegistration } from '@lixpi/canvas-components/nodes/basic'
import { createCompositionNodeRegistration } from '@lixpi/canvas-components/nodes/composition-node'
import { compositionPinKey } from '@lixpi/svg-shapes-library/compositions'
import {
    type CompositionGraph,
} from '@lixpi/svg-shapes-library/composition-graph'
import {
    documentationShapeClient,
    documentationCompositionHost,
    serviceCardPin,
} from '../shapes/compositions.ts'
import { createBranchMarkerConnectionPolicy } from '@lixpi/canvas-components/workspace/connectors'
import {
    applyWorkspaceCanvasTheme,
    createLixpiCanvasSettings,
    resolveLixpiCanvasTheme,
} from '@lixpi/canvas-components/workspace/settings'
import { bindCanvasTheme } from '@lixpi/canvas-components/theme'
import {
    arrowRightMarkerBodyLengthFraction,
    createArrowRightMarker,
    lixpiLogo,
    inlineCodeIcon,
} from '@lixpi/ui-kit/svg'
import { html } from '@lixpi/ui-primitives/dom'
import { getExampleTheme } from '../examples/example-theme.ts'
import {
    arrangeProductDiagramScene,
    type ProductDiagramSceneNode,
} from './scene.ts'
import {
    serviceDescription,
    type ProductDiagram,
    type ProductDiagramNode,
} from './document.ts'

// Every diagram node fills its declared rectangle, so ports, hit testing and
// drawing share one footprint.
const measureNode = (node: Pick<EngineNode, 'position' | 'dimensions'>) => {
    const bounds = {
        ...node.position,
        ...node.dimensions,
    }

    return {
        visualBounds: bounds,
        hitBounds: bounds,
        selectionBounds: bounds,
        collisionBounds: bounds,
        connectorBounds: bounds,
    }
}

export class ProductDiagramView {
    private readonly lifetime = new Lifetime()
    private readonly root: HTMLElement
    private readonly error = html`
        <p
            className="documentation-product-error"
            role="status"
            hidden
        ></p>
    ` as HTMLElement
    private canvas: CanvasController | null = null
    private destroyed = false

    constructor(
        host: HTMLElement,
        diagram: ProductDiagram,
    ) {
        const surface = html`
            <div
                className="documentation-product-canvas"
                aria-label=${diagram.title}
            ></div>
        ` as HTMLElement
        this.root = html`
            <figure className="documentation-product-figure">
                <figcaption>
                    <h3>${diagram.title}</h3>
                    <p>${diagram.description}</p>
                </figcaption>
                ${surface}
                ${this.error}
            </figure>
        ` as HTMLElement
        host.append(this.root)

        try {
            const theme = getExampleTheme(surface)
            this.lifetime.own(
                bindCanvasTheme(surface, theme),
            )
            const defaults = createLixpiCanvasSettings()
            const settings = resolveLixpiCanvasTheme(theme.value, defaults)
            applyWorkspaceCanvasTheme(surface, settings)
            const sceneKey = `product-${crypto.randomUUID()}`
            const padding = 24
            let connector = settings.connector
            let heights: ReadonlyMap<string, number> | undefined
            let revision = 0
            const layout = () => {
                const {
                    scene,
                    bounds,
                } = arrangeProductDiagramScene(
                    diagram,
                    sceneKey,
                    connector,
                    heights,
                )
                surface.style.aspectRatio = `${bounds.width + 2 * padding} / ${bounds.height + 2 * padding}`
                surface.style.maxHeight = `${bounds.height + 2 * padding}px`

                return {
                    ...scene,
                    revision: String(++revision),
                }
            }
            const client = documentationShapeClient()
            const endpoint = client.baseUrl
            const request = new AbortController()
            this.lifetime.own(() => request.abort())
            let graph: CompositionGraph | undefined

            this.canvas = new CanvasController({
                root: surface,
                registry: new NodeRegistry().register(
                    createCompositionNodeRegistration<ProductDiagramSceneNode>({
                        type: 'product-service-node',
                        geometry: {
                            measure: measureNode,
                            movable: false,
                        },
                        getAppearance: () => ({
                            radius: 12,
                            fill: 'var(--canvas-surface-raised)',
                            border: {
                                width: 1,
                                color: 'var(--canvas-border)',
                            },
                            shadow: null,
                        }),
                        host: documentationCompositionHost(client, () => graph),
                        onHeightsChange: next => {
                            heights = next
                            this.canvas?.setScene(
                                layout(),
                            )
                        },
                        getContent: ({ data }) => ({
                            manifest: data.compositionPin ? graph?.manifests.get(
                                compositionPinKey(data.compositionPin),
                            ) : undefined,
                            configuration: Object.fromEntries(
                                Object.entries({
                                    title: data.title,
                                    subtitle: data.service?.provider,
                                    description: serviceDescription(data.summary),
                                    detail: data.detail,
                                    metadata: data.service?.metadata,
                                    icon: data.shapeId
                                        ? {
                                            url: new URL(`assets/${data.shapeId}.svg`, endpoint).href,
                                            label: data.title,
                                        }
                                        : data.icon
                                            ? {
                                                svg: data.icon === 'lixpi' ? lixpiLogo : inlineCodeIcon,
                                                label: data.title,
                                            }
                                            : undefined,
                                }).filter(([, value]) => value !== undefined),
                            ),
                        }),
                    }),
                ).register(
                    createBasicNodeRegistration<ProductDiagramNode>({
                        type: 'product-diagram-node',
                        geometry: {
                            measure: measureNode,
                            movable: false,
                            resize: {
                                min: {
                                    width: 1,
                                    height: 1,
                                },
                                preserveAspectRatio: true,
                            },
                        },
                        className: 'documentation-product-node',
                        getAppearance: () => ({
                            radius: 0,
                            shadow: null,
                            fill: null,
                            border: null,
                        }),
                        content: (host, { data }) => {
                            host.setAttribute('aria-description', data.detail)
                            const title = html`<span className="documentation-product-node-title">${data.title}</span>` as HTMLElement
                            host.append(title)

                            if (data.shapeId) {
                                const url = new URL(`assets/${data.shapeId}.svg`, endpoint)
                                host.append(html`
                                    <img
                                        alt=""
                                        width="104"
                                        height="104"
                                        loading="lazy"
                                        src=${url.href}
                                    />
                                ` as HTMLImageElement)
                            }

                            return { destroy: () => host.replaceChildren() }
                        },
                    }),
                ),
                scene: layout(),
                viewport: {
                    x: 0,
                    y: 0,
                    zoom: 1,
                },
                connectors: {
                    settings: settings.connector,
                    renderer: {
                        marker: createArrowRightMarker(),
                        zoomScaling: settings.connector.scaling.zoomScaling,
                    },
                    markerBodyLengthFraction: arrowRightMarkerBodyLengthFraction,
                    policy: {
                        ...createBranchMarkerConnectionPolicy(),
                        sourceMarker: (
                            _node,
                            _selected,
                            edge,
                        ) => (edge.data as { bidirectional?: boolean } | undefined)?.bidirectional ? 'arrowhead' : 'none',
                    },
                },
                interaction: {},
                locked: true,
                autoFit: true,
                fit: {
                    padding,
                    minZoom: 0.01,
                    maxZoom: 1,
                },
                scrollCapture: 'on-activate',
                layout: false,
                onIntent: () => {},
                onError: this.showError,
            })
            this.lifetime.own(() => this.canvas?.destroy())

            if (diagram.nodes.some(node => node.service))
                void (async () => {
                    try {
                        graph = await client.resolveComposition(serviceCardPin, request.signal)

                        if (!request.signal.aborted)
                            this.canvas?.setScene(
                                layout(),
                            )
                    } catch (error) {
                        if (!request.signal.aborted)
                            this.showError(error)
                    }
                })()

            this.lifetime.own(
                theme.subscribe(next => {
                    const resolved = resolveLixpiCanvasTheme(next, defaults)
                    applyWorkspaceCanvasTheme(surface, resolved)
                    connector = resolved.connector
                    this.canvas?.setConnectionSettings(connector)
                    this.canvas?.setScene(
                        layout(),
                    )
                }),
            )
            void this.checkReady()
        } catch (error) {
            this.showError(error)
        }
    }

    private showError = (error: unknown): void => {
        if (this.destroyed)
            return

        this.error.hidden = false
        this.error.textContent = `The diagram could not render. ${error instanceof Error ? error.message : String(error)}`
    }

    private async checkReady(): Promise<void> {
        try {
            if (!(await this.canvas?.ready))
                this.showError('Canvas initialization failed.')
        } catch (error) {
            this.showError(error)
        }
    }

    destroy(): void {
        if (this.destroyed)
            return

        this.destroyed = true
        this.lifetime.destroy()
        this.root.remove()
    }
}
