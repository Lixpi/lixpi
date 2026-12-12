import {
    ServiceCard,
    type ServiceCardData,
    type ServiceCardAppearance,
} from './service-card.ts'
import {
    type EngineNode,
    type NodeGeometryPolicy,
} from '@lixpi/canvas-engine/shared'
import {
    createBasicNodeRegistration,
    type CanvasBasicNodeAppearance,
} from './basic-node.ts'

export {
    ServiceCard,
    type ServiceCardData,
    type ServiceCardAppearance,
}
export type {
    ServiceCardIcon,
    ServiceCardOptions,
} from './service-card.ts'

export const serviceNodeDimensions = {
    width: 320,
    height: 168,
} as const

export type ServiceNodeOptions<Data> = {
    type?: string
    getContent: (node: EngineNode<Data>) => ServiceCardData
    getAppearance?: (node: EngineNode<Data>) => CanvasBasicNodeAppearance
    getContentAppearance?: (node: EngineNode<Data>) => ServiceCardAppearance
    movable?: boolean
    resizable?: boolean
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
                height: 148,
            },
            preserveAspectRatio: false,
        },
    }),
})

export const createServiceNodeRegistration = <Data>(options: ServiceNodeOptions<Data>) =>
    createBasicNodeRegistration<Data>({
        type: options.type ?? 'service-node',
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
            const card = new ServiceCard({
                document: context.contentRoot.ownerDocument,
                data: options.getContent(node),
                appearance: options.getContentAppearance?.(node),
            })
            host.append(card.element)

            return {
                update: next => {
                    card.update(
                        options.getContent(next),
                    )
                    card.setAppearance(options.getContentAppearance?.(next) ?? {})
                },
                destroy: () => card.destroy(),
            }
        },
    })
