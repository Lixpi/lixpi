import {
    applyStyle,
    createDocumentHtml,
} from '@lixpi/ui-primitives/dom'
import {
    type CanvasEngineRect,
} from '../../shared/index.ts'
import {
    layoutConnectorLabels,
    type ConnectorLabelRoute,
} from './connector-label-layout.ts'

type LabelFrame = {
    routes: ConnectorLabelRoute[]
    nodes: CanvasEngineRect[]
    scale: {
        markerSize: number
        strokeWidth: number
    }
}

// The world layer inherits the same transform as the nodes. Reuse label
// elements so pan, zoom and endpoint motion never recreate their text.
export class ConnectorLabels {
    private readonly elements = new Map<string, HTMLElement>()
    private readonly resize: ResizeObserver
    private frame?: LabelFrame

    constructor(private readonly world: HTMLElement) {
        this.resize = new ResizeObserver(() => this.place())
    }

    render(
        labels: ReadonlyMap<string, string>,
        frame: LabelFrame,
    ): void {
        this.frame = frame
        const html = createDocumentHtml(this.world.ownerDocument)
        const visible = new Set<string>()

        for (const { id } of frame.routes) {
            const text = labels.get(id)

            if (!text)
                continue

            visible.add(id)
            let element = this.elements.get(id)

            if (!element) {
                element = html`<span className="canvas-connector-label"></span>` as HTMLElement
                this.elements.set(id, element)
                this.world.append(element)
                this.resize.observe(element)
            }

            if (element.textContent !== text)
                element.textContent = text
        }

        for (const [id, element] of this.elements)
            if (!visible.has(id)) {
                this.resize.unobserve(element)
                element.remove()
                this.elements.delete(id)
            }

        this.place()
    }

    private place(): void {
        if (!this.frame)
            return

        const {
            routes,
            nodes,
            scale,
        } = this.frame

        // Read unscaled text sizes together, including after a font change.
        for (const route of routes) {
            const element = this.elements.get(route.id)

            if (element)
                route.label = {
                    width: element.offsetWidth,
                    height: element.offsetHeight,
                }
        }

        const placements = layoutConnectorLabels(
            routes,
            nodes,
            scale,
        )

        for (const [id, element] of this.elements) {
            const position = placements.get(id)
            applyStyle(
                element,
                {
                    visibility: position ? 'visible' : 'hidden',
                    transform: position ? `translate(${position.x}px, ${position.y}px)` : '',
                },
            )
        }
    }

    destroy(): void {
        this.frame = undefined
        this.resize.disconnect()

        for (const element of this.elements.values())
            element.remove()

        this.elements.clear()
    }
}
