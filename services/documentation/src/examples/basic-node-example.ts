import { createDocumentHtml } from '@lixpi/ui-primitives/dom'
import {
    applyNodeGeometry,
    type CanvasIntent,
    type EngineNode,
    type NodeGeometryPolicy,
    type SceneSnapshot,
} from '@lixpi/canvas-engine/shared'
import {
    CanvasController,
    Lifetime,
    NodeRegistry,
} from '@lixpi/canvas-engine/frontend/runtime'
import {
    createBasicNodeRegistration,
    getCanvasBasicNodeProperties,
    type CanvasBasicNodeAppearance,
    type CanvasBasicNodeBorder,
} from '@lixpi/canvas-components/nodes/basic'
import { ExampleFrame } from './example-frame.ts'
import '@lixpi/canvas-components/styles/basic-node'

type BasicNodeData = {
    title: string
    detail: string
    appearance: CanvasBasicNodeAppearance
}

type ShadowMode = 'theme' | 'none' | 'custom'

const geometry: NodeGeometryPolicy<BasicNodeData> = {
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
    resize: {
        min: {
            width: 24,
            height: 24,
        },
        preserveAspectRatio: false,
    },
    movable: true,
}

// One configurable frame beside a frame that takes every part from the theme.
// The content inside both is ordinary DOM the host supplies.
export class BasicNodeExample {
    private readonly lifetime = new Lifetime()
    readonly frame: ExampleFrame
    readonly canvas: CanvasController
    private nodes: EngineNode<BasicNodeData>[]
    private revision = 0
    private shape: 'rectangle' | 'ellipse' = 'rectangle'
    private radius: number
    private fill = true
    private fillColor: string
    private border = true
    private borderWidth: number
    private borderStyle: NonNullable<CanvasBasicNodeBorder['style']> = 'solid'
    private borderColor: string
    private shadow: ShadowMode = 'custom'
    private shadowOffsetX = 0
    private shadowOffsetY = 2
    private shadowBlur = 8
    private shadowSpread = 0
    private shadowColor: string
    private textColor: string

    constructor(host: HTMLElement) {
        try {
            this.frame = new ExampleFrame(
                host,
                'The left frame is configured by the controls below; the right frame leaves every part to the canvas theme. Both hold ordinary DOM content. Turn a part off to remove it, and drag or resize either frame.',
            )
            this.lifetime.own(() => this.frame.destroy())
            const theme = this.frame.theme.value
            this.radius = theme.shape.nodeRadius
            this.fillColor = theme.colors.surface
            this.borderWidth = theme.shape.borderWidth
            this.borderColor = theme.colors.border
            this.shadowColor = theme.colors.text
            this.textColor = theme.colors.text
            this.nodes = [
                this.createNode(
                    'configured',
                    'Configured frame',
                    'Shape, radius, fill, border and shadow come from the controls.',
                    60,
                    this.appearance(),
                ),
                this.createNode(
                    'theme',
                    'Theme frame',
                    'No appearance is set, so the canvas theme supplies every part.',
                    380,
                    {},
                ),
            ]
            this.canvas = new CanvasController({
                root: this.frame.stage,
                registry: new NodeRegistry().register(
                    createBasicNodeRegistration<BasicNodeData>({
                        type: 'basic',
                        geometry,
                        className: 'documentation-basic-node',
                        getAppearance: node => node.data.appearance,
                        content: (frameElement, node) => {
                            const html = createDocumentHtml(frameElement.ownerDocument)
                            const title = html`<strong></strong>` as HTMLElement
                            const detail = html`<p></p>` as HTMLParagraphElement
                            const body = html`<div className="canvas-example-basic-node-content">${title}${detail}</div>` as HTMLDivElement
                            const update = (current: EngineNode<BasicNodeData>): void => {
                                title.textContent = current.data.title
                                detail.textContent = current.data.detail
                            }
                            update(node)
                            frameElement.append(body)

                            return {
                                update,
                                destroy: () => body.remove(),
                            }
                        },
                    }),
                ),
                scene: this.scene(),
                viewport: {
                    x: 0,
                    y: 0,
                    zoom: 1,
                },
                interaction: {},
                autoFit: true,
                onIntent: this.handleIntent,
                onError: this.frame.error,
            })
            this.lifetime.own(() => this.canvas.destroy())
            this.frame.attachCanvas(this.canvas)
            this.frame.select(
                'Shape',
                this.shape,
                {
                    rectangle: 'Rectangle',
                    ellipse: 'Ellipse',
                },
                shape => this.configure(() => void (this.shape = shape as 'rectangle' | 'ellipse')),
            )
            this.frame.number(
                'Corner radius',
                { value: this.radius },
                radius => {
                    getCanvasBasicNodeProperties({ radius })
                    this.configure(() => void (this.radius = radius))
                },
            )
            this.frame.toggle(
                'Fill',
                this.fill,
                fill => this.configure(() => void (this.fill = fill)),
            )
            this.frame.text(
                'Fill color',
                this.fillColor,
                color => this.configure(() => void (this.fillColor = color)),
            )
            this.frame.toggle(
                'Border',
                this.border,
                border => this.configure(() => void (this.border = border)),
            )
            this.frame.number(
                'Border width',
                { value: this.borderWidth },
                width => {
                    getCanvasBasicNodeProperties({ border: {
                        width,
                        color: this.borderColor,
                    } })
                    this.configure(() => void (this.borderWidth = width))
                },
            )
            this.frame.select(
                'Border style',
                this.borderStyle,
                {
                    solid: 'Solid',
                    dashed: 'Dashed',
                    dotted: 'Dotted',
                },
                style => this.configure(() => void (this.borderStyle = style as NonNullable<CanvasBasicNodeBorder['style']>)),
            )
            this.frame.text(
                'Border color',
                this.borderColor,
                color => this.configure(() => void (this.borderColor = color)),
            )
            this.frame.select(
                'Shadow',
                this.shadow,
                {
                    theme: 'Theme',
                    none: 'None',
                    custom: 'Custom',
                },
                shadow => this.configure(() => void (this.shadow = shadow as ShadowMode)),
            )
            this.frame.number(
                'Shadow offset X',
                { value: this.shadowOffsetX },
                value => this.configure(() => void (this.shadowOffsetX = value)),
            )
            this.frame.number(
                'Shadow offset Y',
                { value: this.shadowOffsetY },
                value => this.configure(() => void (this.shadowOffsetY = value)),
            )
            this.frame.number(
                'Shadow blur',
                { value: this.shadowBlur },
                value => {
                    getCanvasBasicNodeProperties({ shadow: {
                        offsetX: 0,
                        offsetY: 0,
                        blur: value,
                        spread: 0,
                        color: this.shadowColor,
                    } })
                    this.configure(() => void (this.shadowBlur = value))
                },
            )
            this.frame.number(
                'Shadow spread',
                { value: this.shadowSpread },
                value => this.configure(() => void (this.shadowSpread = value)),
            )
            this.frame.text(
                'Shadow color',
                this.shadowColor,
                color => this.configure(() => void (this.shadowColor = color)),
            )
            this.frame.text(
                'Text color',
                this.textColor,
                color => this.configure(() => void (this.textColor = color)),
            )
            this.frame.code(() => this.source())
        } catch (error) {
            this.lifetime.destroy()

            throw error
        }
    }

    private createNode(
        nodeId: string,
        title: string,
        detail: string,
        x: number,
        appearance: CanvasBasicNodeAppearance,
    ): EngineNode<BasicNodeData> {
        return {
            nodeId,
            type: 'basic',
            position: {
                x,
                y: 60,
            },
            dimensions: {
                width: 260,
                height: 180,
            },
            ports: [],
            data: {
                title,
                detail,
                appearance,
            },
        }
    }

    private appearance(): CanvasBasicNodeAppearance {
        return {
            shape: this.shape,
            radius: this.radius,
            fill: this.fill ? this.fillColor : null,
            border: this.border
                ? {
                    width: this.borderWidth,
                    style: this.borderStyle,
                    color: this.borderColor,
                }
                : null,
            ...(this.shadow === 'theme' ? {} : {
                shadow: this.shadow === 'none'
                    ? null
                    : {
                        offsetX: this.shadowOffsetX,
                        offsetY: this.shadowOffsetY,
                        blur: this.shadowBlur,
                        spread: this.shadowSpread,
                        color: this.shadowColor,
                    },
            }),
            textColor: this.textColor,
        }
    }

    private configure(change: () => void): void {
        change()
        this.nodes = this.nodes.map(
            node => node.nodeId === 'configured'
                ? {
                    ...node,
                    data: {
                        ...node.data,
                        appearance: this.appearance(),
                    },
                }
                : node,
        )
        this.canvas.setScene(
            this.scene(),
        )
    }

    private scene(): SceneSnapshot {
        return {
            sceneKey: 'documentation-basic-node',
            revision: String(++this.revision),
            nodes: this.nodes,
            edges: [],
        }
    }

    private handleIntent = (intent: CanvasIntent): void => {
        if (intent.kind !== 'geometry')
            return

        const changes = new Map(
            intent.changes.map(change => [change.nodeId, change]),
        )
        this.nodes = this.nodes.map(node => {
            const change = changes.get(node.nodeId)

            return change ? applyNodeGeometry(node, change).node as EngineNode<BasicNodeData> : node
        })
        this.canvas.setScene(
            this.scene(),
        )
    }

    private source(): string {
        return [
            "import { CanvasController, NodeRegistry } from '@lixpi/canvas-engine/frontend/runtime'",
            "import { createBasicNodeRegistration } from '@lixpi/canvas-components/nodes/basic'",
            "import '@lixpi/canvas-components/styles/basic-node'",
            '',
            'const registry = new NodeRegistry().register(createBasicNodeRegistration({',
            "    type: 'basic',",
            '    geometry,',
            '    // Leave a field out to use the theme; set it to null to remove it.',
            '    getAppearance: node => node.data.appearance,',
            '    content: (frame, node) => mountContent(frame, node),',
            '}))',
            '',
            `const appearance = ${JSON.stringify(
                this.appearance(),
                null,
                4,
            )}`,
            '',
            'const canvas = new CanvasController({ root, registry, scene, viewport, onIntent, onError })',
        ].join('\n')
    }

    destroy(): void {
        this.lifetime.destroy()
    }
}
