import {
    type NodeRegistration,
} from '@lixpi/canvas-engine/frontend/runtime'
import {
    type EngineNode,
} from '@lixpi/canvas-engine/shared'
import {
    createBasicNodeRegistration,
    type CanvasBasicNodeRegistrationOptions,
} from './basic-node.ts'
import {
    CompositionView,
    type CompositionContent,
    type CompositionHost,
} from './composition-renderer.ts'

// Measures each mounted composition before canvas transforms. Its natural height
// is independent of the frame, so shorter content can also shrink the node.
class CompositionNodeSizing {
    private readonly ids = new Map<Element, string>()
    private readonly heights = new Map<string, number>()
    private observer?: ResizeObserver

    constructor(private readonly onChange: (heights: ReadonlyMap<string, number>) => void) {}

    observe(
        element: HTMLElement,
        id: string,
    ): () => void {
        this.observer ??= new ResizeObserver(this.measure)
        this.ids.set(element, id)
        this.observer.observe(element, { box: 'border-box' })

        return () => {
            this.observer?.unobserve(element)
            this.ids.delete(element)
            this.heights.delete(id)

            if (!this.ids.size) {
                this.observer?.disconnect()
                this.observer = undefined
            }
        }
    }

    private measure = (entries: ResizeObserverEntry[]): void => {
        let changed = false

        for (const entry of entries) {
            const id = this.ids.get(entry.target)
            const frame = entry.target.parentElement
            const size = entry.borderBoxSize[0]?.blockSize ?? entry.contentRect.height

            if (
                !id
                || !frame
                || size <= 0
            )
                continue

            const height = Math.ceil(size + frame.offsetHeight - frame.clientHeight)

            if (height === this.heights.get(id))
                continue

            this.heights.set(id, height)
            changed = true
        }

        if (changed)
            this.onChange(
                new Map(this.heights),
            )
    }
}

export type CompositionNodeOptions<Data> = Omit<CanvasBasicNodeRegistrationOptions<Data>, 'content'> & {
    getContent: (node: EngineNode<Data>) => CompositionContent
    host?: CompositionHost
    // Natural frame heights in canvas units, keyed by node ID.
    onHeightsChange: (heights: ReadonlyMap<string, number>) => void
}

// Mounts any registry composition inside a basic node frame. The manifest defines
// the content; the caller owns geometry, frame appearance and scene layout.
export const createCompositionNodeRegistration = <Data>(options: CompositionNodeOptions<Data>): NodeRegistration<Data> => {
    const {
        getContent,
        host: compositionHost,
        onHeightsChange,
        ...frame
    } = options
    const sizing = new CompositionNodeSizing(onHeightsChange)

    return createBasicNodeRegistration<Data>({
        ...frame,
        content: (
            host,
            node,
            context,
        ) => {
            const view = new CompositionView({
                document: context.contentRoot.ownerDocument,
                host: compositionHost,
                ...getContent(node),
            })
            host.append(view.element)
            const unobserve = sizing.observe(view.element, node.nodeId)

            return {
                update: next => view.update(
                    getContent(next),
                ),
                destroy: () => {
                    unobserve()
                    view.destroy()
                },
            }
        },
    })
}
