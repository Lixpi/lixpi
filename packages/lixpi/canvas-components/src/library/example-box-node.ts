import {
    type CanvasEngineRect,
    type CanvasViewport,
    type EngineNode,
} from '@lixpi/canvas-engine/shared'
import {
    Lifetime,
    type ComponentContext,
    type NodeView,
} from '@lixpi/canvas-engine/frontend/runtime'
import {
    applyStyle,
    createDocumentHtml,
} from '@lixpi/ui-primitives/dom'
import {
    type CanvasThemeSource,
} from '../frontend/theme/canvas-theme.ts'
import { CanvasBasicNode } from '../frontend/nodes/basic-node.ts'

export type ExampleBoxContent = {
    title: string
    tag?: string
    lines?: readonly string[]
    raised?: boolean
}

export type ExampleBoxViewOptions<Data> = {
    theme: CanvasThemeSource
    getContent: (node: EngineNode<Data>) => ExampleBoxContent
}

// Engine examples need a plain labeled rectangle to show dragging, resizing,
// connecting and layout. It is documentation presentation, not a product
// node; product canvases register their own node views. The rectangle is a
// basic node frame painted from the canvas theme.
export class ExampleBoxView<Data> implements NodeView<Data> {
    private readonly lifetime = new Lifetime()
    private readonly frame: CanvasBasicNode
    private readonly html: ReturnType<typeof createDocumentHtml>
    private readonly title: HTMLSpanElement
    private readonly tag: HTMLSpanElement
    private readonly heading: HTMLDivElement
    private readonly lines: HTMLDivElement[] = []
    private bounds: CanvasEngineRect
    private content: ExampleBoxContent
    private selected = false

    constructor(
        private node: EngineNode<Data>,
        context: ComponentContext,
        private readonly options: ExampleBoxViewOptions<Data>,
    ) {
        this.bounds = {
            ...node.position,
            ...node.dimensions,
        }
        this.content = options.getContent(node)
        this.html = createDocumentHtml(context.contentRoot.ownerDocument)
        this.title = this.html`<span className="canvas-example-box-title"></span>` as HTMLSpanElement
        this.tag = this.html`<span className="canvas-example-box-tag"></span>` as HTMLSpanElement
        this.heading = this.html`
            <div className="canvas-example-box-heading">
                ${this.title}
                ${this.tag}
            </div>
        ` as HTMLDivElement
        this.frame = new CanvasBasicNode({
            document: context.contentRoot.ownerDocument,
            className: 'canvas-example-box',
        })
        this.lifetime.own(() => this.frame.destroy())

        try {
            context.contentRoot.append(this.frame.element)
            this.lifetime.own(
                options.theme.subscribe(() => this.paint()),
            )
            this.update(node)
        } catch (error) {
            this.lifetime.destroy()

            throw error
        }
    }

    update(node: EngineNode<Data>): void {
        this.node = node
        this.content = this.options.getContent(node)
        const lines = this.content.lines ?? []
        this.title.textContent = this.content.title
        this.tag.textContent = this.content.tag ?? ''
        this.tag.hidden = !this.content.tag

        while (this.lines.length > lines.length)
            this.lines.pop()

        for (let index = 0; index < lines.length; index += 1) {
            this.lines[index] ??= this.html`<div className="canvas-example-box-line"></div>` as HTMLDivElement
            this.lines[index].textContent = lines[index]
        }

        this.frame.setContent([this.heading, ...this.lines])
        this.paint()
    }

    setGeometry(
        bounds: CanvasEngineRect,
        _viewport: CanvasViewport,
    ): void {
        this.bounds = bounds
        this.paint()
    }

    setSelected(selected: boolean): void {
        this.selected = selected
        this.paint()
    }

    setVisible(visible: boolean): void {
        this.frame.element.hidden = !visible
    }

    destroy = (): void => void this.lifetime.destroy()

    private paint(): void {
        if (this.lifetime.signal.aborted)
            return

        const theme = this.options.theme.value
        this.frame.setAppearance({
            radius: theme.shape.nodeRadius,
            fill: this.content.raised ? theme.colors.raised : theme.colors.surface,
            border: {
                width: theme.shape.borderWidth,
                color: theme.colors.border,
            },
            shadow: this.selected ? theme.shadows.selected : theme.shadows.node,
        })
        this.frame.setSelected(this.selected)
        applyStyle(
            this.frame.element,
            {
                width: `${this.bounds.width}px`,
                height: `${this.bounds.height}px`,
            },
        )
    }
}
