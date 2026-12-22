import {
    createCanvasSidePorts,
    type EngineNode,
    type NodeGeometryPolicy,
} from '@lixpi/canvas-engine/shared'
import {
    createBasicNodeRegistration,
    type CanvasBasicNodeAppearance,
} from './basic-node.ts'
import {
    CompositionView,
    type CompositionContent,
    type CompositionHost,
} from './composition-renderer.ts'

// The first layout reserves a provisional footprint until the mounted cards report their sizes.
export const serviceNodeDimensions = {
    width: 284,
    height: 124,
} as const

type ServiceCell = {
    column: number
    row: number
}

export const serviceNodePosition = (
    cell: ServiceCell,
    heights: ReadonlyMap<number, number> = new Map(),
    height: number = serviceNodeDimensions.height,
) => {
    const rowHeight = (index: number) => heights.get(index) ?? serviceNodeDimensions.height
    const row = Math.floor(cell.row)
    let center = row * (serviceNodeDimensions.height + 92) + rowHeight(row) / 2

    for (const [index, measured] of heights)
        if (index < row)
            center += measured - serviceNodeDimensions.height

    // A branch between two rows stays halfway between their centers.
    const pitch = (rowHeight(row) + rowHeight(row + 1)) / 2 + 92

    return {
        x: cell.column * (serviceNodeDimensions.width + 120),
        y: center + (cell.row - row) * pitch - height / 2,
    }
}

type ServiceNodePlacement = {
    id: string
    grid?: ServiceCell
    position?: {
        x: number
        y: number
    }
    width?: number
    minimumHeight?: number
}

// The tallest card sets each row's clearance. Shorter neighbors keep their
// natural height and share its center line for straight horizontal connections.
export const layoutServiceNodes = (
    items: readonly ServiceNodePlacement[],
    heights: ReadonlyMap<string, number> = new Map(),
) => {
    const rows = new Map<number, number>()
    const frames = items.map(item => {
        const dimensions = {
            width: item.width ?? serviceNodeDimensions.width,
            height: Math.max(heights.get(item.id) ?? serviceNodeDimensions.height, item.minimumHeight ?? 0),
        }

        if (item.grid) {
            const { row } = item.grid

            for (const index of [Math.floor(row), Math.ceil(row)])
                rows.set(
                    index,
                    Math.max(rows.get(index) ?? 0, dimensions.height),
                )
        }

        return {
            item,
            dimensions,
        }
    })

    return new Map(
        frames.map(
            ({
                item,
                dimensions,
            }) => [
                item.id,
                {
                    position: item.grid
                        ? serviceNodePosition(
                            item.grid,
                            rows,
                            dimensions.height,
                        )
                        : item.position ?? {
                            x: 0,
                            y: 0,
                        },
                    dimensions,
                    ports: createCanvasSidePorts(dimensions),
                },
            ],
        ),
    )
}

// Measure the real card before canvas transforms. Its natural height is independent
// of the frame, so a narrower title or a shorter description can also shrink it.
class ServiceNodeSizing {
    private readonly ids = new Map<Element, string>()
    private readonly heights = new Map<string, number>()
    private observer?: ResizeObserver

    constructor(private readonly onChange: (heights: ReadonlyMap<string, number>) => void) {}

    observe(
        card: HTMLElement,
        id: string,
    ): () => void {
        this.observer ??= new ResizeObserver(this.measure)
        this.ids.set(card, id)
        this.observer.observe(card, { box: 'border-box' })

        return () => {
            this.observer?.unobserve(card)
            this.ids.delete(card)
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

// Content fills the declared rectangle. Ports, hit testing, collision and
// drawing therefore share one footprint with no invisible icon padding.
export const createServiceNodeGeometry = <Data>(options: {
    movable?: boolean
    resizable?: boolean
} = {}): NodeGeometryPolicy<Data> => ({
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
    movable: options.movable ?? true,
    ...(options.resizable === false ? {} : {
        resize: {
            min: {
                width: 260,
                height: 1,
            },
            preserveAspectRatio: false,
        },
    }),
})

export type CompositionNodeOptions<Data> = {
    type?: string
    onHeightsChange: (heights: ReadonlyMap<string, number>) => void
    getContent: (node: EngineNode<Data>) => CompositionContent
    host?: CompositionHost
    getAppearance?: (node: EngineNode<Data>) => CanvasBasicNodeAppearance
    movable?: boolean
    resizable?: boolean
}

export const createCompositionNodeRegistration = <Data>(options: CompositionNodeOptions<Data>) => {
    const sizing = new ServiceNodeSizing(options.onHeightsChange)

    return createBasicNodeRegistration<Data>({
        type: options.type ?? 'composition',
        geometry: createServiceNodeGeometry(options),
        getAppearance: node => ({
            radius: 12,
            fill: 'var(--canvas-surface-raised)',
            border: {
                width: 1,
                color: 'var(--canvas-border)',
            },
            shadow: null,
            ...options.getAppearance?.(node),
        }),
        content: (
            host,
            node,
            context,
        ) => {
            const view = new CompositionView({
                document: context.contentRoot.ownerDocument,
                host: options.host,
                ...options.getContent(node),
            })
            host.append(view.element)
            const unobserve = sizing.observe(view.element, node.nodeId)

            return {
                update: next => view.update(
                    options.getContent(next),
                ),
                destroy: () => {
                    unobserve()
                    view.destroy()
                },
            }
        },
    })
}
