// @vitest-environment happy-dom
import { describe, expect, it } from 'vitest'
import { type ComponentContext } from '@lixpi/canvas-engine/frontend/runtime'
import { type EngineNode } from '@lixpi/canvas-engine/shared'
import {
    createServiceNodeRegistration,
    serviceNodeDimensions,
    type ServiceCardData,
} from './service-node.ts'

describe('Service node', () => {
    it('uses the visible card bounds for connectors, collisions and hit testing', () => {
        const registration = createServiceNodeRegistration<ServiceCardData>({ getContent: node => node.data })
        const node: EngineNode<ServiceCardData> = {
            nodeId: 'api',
            type: 'service-node',
            data: {
                title: 'API',
                subtitle: 'AWS · ECS / Fargate',
                description: 'Authorizes operations and commits state.',
                metadata: [{
                    label: 'Placement',
                    value: 'Private subnet',
                }, {
                    label: 'Authority',
                    value: 'Per operation',
                }],
            },
            position: {
                x: 80,
                y: 120,
            },
            dimensions: { ...serviceNodeDimensions },
            ports: [],
        }
        const bounds = {
            x: 80,
            y: 120,
            width: 320,
            height: 168,
        }
        const geometry = registration.geometry.measure(node)
        expect(geometry).toMatchObject({
            visualBounds: bounds,
            connectorBounds: bounds,
            collisionBounds: bounds,
            hitBounds: bounds,
        })
        const contentRoot = document.createElement('div')
        const view = registration.mount(node, { contentRoot } as unknown as ComponentContext)
        view.setGeometry(bounds, {
            x: 0,
            y: 0,
            zoom: 1,
        })
        const frame = contentRoot.querySelector<HTMLElement>('.canvas-basic-node')!
        expect(frame.style.width).toBe('320px')
        expect(frame.style.height).toBe('168px')
        expect(frame.querySelector('article')?.getAttribute('aria-label')).toBe('API')
        expect(frame.textContent).toContain(node.data.description)
        expect(Array.from(frame.querySelectorAll('dl > div'), row => ({
            label: row.querySelector('dt')?.textContent,
            value: row.querySelector('dd')?.textContent,
        }))).toEqual(node.data.metadata)
        view.update({
            ...node,
            data: { title: 'Updated API' },
        })
        expect(frame.textContent).toContain('Updated API')
        expect(frame.querySelector('dl')?.hidden).toBe(true)
        view.destroy()
        expect(contentRoot.childNodes.length).toBe(0)
    })
})
