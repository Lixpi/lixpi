import {
    CanvasController,
    Lifetime,
    NodeRegistry,
} from '@lixpi/canvas-engine/frontend/runtime'
import { createBasicNodeRegistration } from '@lixpi/canvas-components/nodes/basic'
import { createServiceNodeRegistration } from '@lixpi/canvas-components/nodes/service'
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
import {
    html,
    applyStyle,
} from '@lixpi/ui-primitives/dom'
import { getExampleTheme } from '../examples/example-theme.ts'
import { arrangeProductDiagramScene } from './scene.ts'
import {
    type ProductDiagram,
    type ProductDiagramNode,
} from './document.ts'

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
            const {
                scene,
                bounds,
            } = arrangeProductDiagramScene(diagram, `product-${crypto.randomUUID()}`)
            const runtime = window as Window & { LIXPI_SHAPES_BASE_URL?: string }
            const endpoint = new URL(runtime.LIXPI_SHAPES_BASE_URL ?? '/shape-library/', window.location.href)

            if (!endpoint.pathname.endsWith('/'))
                endpoint.pathname += '/'

            surface.style.aspectRatio = `${bounds.width} / ${bounds.height}`
            this.canvas = new CanvasController({
                root: surface,
                registry: new NodeRegistry().register(
                    createServiceNodeRegistration<ProductDiagramNode>({
                        type: 'product-service-node',
                        movable: false,
                        resizable: false,
                        getContent: ({ data }) => ({
                            title: data.title,
                            subtitle: data.service?.provider,
                            description: data.summary,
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
                        }),
                    }),
                ).register(
                    createBasicNodeRegistration<ProductDiagramNode>({
                        type: 'product-diagram-node',
                        geometry: {
                            measure: node => {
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
                            },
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
                extensions: [{
                    id: 'product-diagram-annotations',
                    mount: context => {
                        const annotations = html`<div className="documentation-product-annotations"></div>` as HTMLElement

                        for (const { label } of diagram.edges) {
                            if (!label)
                                continue

                            const caption = html`<span className="documentation-product-connection-label">${label.text}</span>` as HTMLElement
                            applyStyle(
                                caption,
                                {
                                    left: `${label.x}px`,
                                    top: `${label.y}px`,
                                    width: `${label.width}px`,
                                },
                            )
                            annotations.append(caption)
                        }

                        return context.mountOverlay(annotations, 'world')
                    },
                }],
                scene,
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
                    minZoom: 0.01,
                    maxZoom: 1,
                },
                scrollCapture: 'on-activate',
                layout: false,
                onIntent: () => {},
                onError: this.showError,
            })
            this.lifetime.own(() => this.canvas?.destroy())
            this.lifetime.own(
                theme.subscribe(next => {
                    const resolved = resolveLixpiCanvasTheme(next, defaults)
                    applyWorkspaceCanvasTheme(surface, resolved)
                    this.canvas?.setConnectionSettings(resolved.connector)
                    this.canvas?.setScene(scene)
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
