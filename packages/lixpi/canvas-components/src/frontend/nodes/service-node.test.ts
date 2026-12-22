// @vitest-environment happy-dom
import {
    describe,
    expect,
    it,
    vi,
} from 'vitest'
import { type ComponentContext } from '@lixpi/canvas-engine/frontend/runtime'
import { type EngineNode } from '@lixpi/canvas-engine/shared'
import {
    createCompositionNodeRegistration,
    layoutServiceNodes,
    serviceNodeDimensions,
    serviceNodePosition,
} from './service-node.ts'
import { compositionFixture } from './composition-renderer.fixture.ts'

type FixtureData = {
    title: string
    description?: string
    subtitle?: string
    metadata?: {
        label: string
        value: string
    }[]
}

describe('Service node', () => {
    it('places adjacent frames with space for their connections', () => {
        const next = serviceNodePosition({
            column: 1,
            row: 1,
        })
        expect(next.x - serviceNodeDimensions.width).toBe(120)
        expect(next.y - serviceNodeDimensions.height).toBe(92)
    })

    it('fits each grid card and centers branches between unequal rows', () => {
        const frames = layoutServiceNodes([
            {
                id: 'a',
                grid: {
                    column: 0,
                    row: 0,
                },
            },
            {
                id: 'b',
                grid: {
                    column: 0,
                    row: 1,
                },
            },
            {
                id: 'branch',
                grid: {
                    column: 1,
                    row: 0.5,
                },
            },
        ], new Map([
            ['a', 161],
            ['b', 103],
            ['branch', 85],
        ]))
        const center = (id: string) => {
            const frame = frames.get(id)!

            return frame.position.y + frame.dimensions.height / 2
        }

        expect(frames.get('b')!.position.y).toBe(161 + 92)
        expect(frames.get('branch')!.dimensions.height).toBe(85)
        expect(center('branch')).toBe((center('a') + center('b')) / 2)
    })

    it('retains a manually chosen width and minimum height while allowing long content to grow', () => {
        const items = [{
            id: 'a',
            position: {
                x: 24,
                y: 56,
            },
            width: 356,
            minimumHeight: 120,
        }]
        const frame = (height: number) => layoutServiceNodes(items, new Map([['a', height]])).get('a')!

        expect(frame(86).dimensions).toEqual({
            width: 356,
            height: 120,
        })
        expect(frame(184).dimensions).toEqual({
            width: 356,
            height: 184,
        })
        expect(frame(184).position).toEqual(items[0].position)
        expect(frame(184).ports.find(port => port.id === 'right')?.anchor).toEqual({
            x: 356,
            y: 92,
        })
    })

    it('updates the frame for wrapped and shorter content without applying canvas zoom', () => {
        let notify: ResizeObserverCallback
        const observe = vi.fn()
        const unobserve = vi.fn()
        const disconnect = vi.fn()

        vi.stubGlobal('ResizeObserver', class {
            constructor(callback: ResizeObserverCallback) {
                notify = callback
            }

            observe = observe
            unobserve = unobserve
            disconnect = disconnect
        })

        try {
            const onHeightsChange = vi.fn()
            const registration = createCompositionNodeRegistration<FixtureData>({
                getContent: node => ({
                    manifest: compositionFixture,
                    configuration: node.data,
                }),
                onHeightsChange,
            })
            const contentRoot = document.createElement('div')
            const node = {
                nodeId: 'engine',
                type: 'service-node',
                data: { title: 'Headless document engine' },
                position: {
                    x: 0,
                    y: 0,
                },
                dimensions: { ...serviceNodeDimensions },
                ports: [],
            }
            const view = registration.mount(node, { contentRoot } as unknown as ComponentContext)
            const target = contentRoot.querySelector('.ui-composition')!
            const frame = target.parentElement!
            Object.defineProperties(frame, {
                offsetHeight: { value: 124 },
                clientHeight: { value: 122 },
            })
            const measure = (blockSize: number) => notify([{
                target,
                borderBoxSize: [{ blockSize }],
            } as unknown as ResizeObserverEntry], {} as ResizeObserver)

            expect(observe).toHaveBeenCalledWith(target, { box: 'border-box' })
            measure(142.3)
            expect(onHeightsChange).toHaveBeenCalledWith(new Map([['engine', 145]]))
            measure(142.3)
            measure(0)
            expect(onHeightsChange).toHaveBeenCalledTimes(1)
            view.update({
                ...node,
                data: { title: 'Engine' },
            })
            measure(80)
            expect(onHeightsChange).toHaveBeenLastCalledWith(new Map([['engine', 82]]))
            view.destroy()
            expect(unobserve).toHaveBeenCalledWith(target)
            expect(disconnect).toHaveBeenCalledOnce()
            measure(100)
            expect(onHeightsChange).toHaveBeenCalledTimes(2)
        } finally {
            vi.unstubAllGlobals()
        }
    })

    it('uses the visible card bounds for connectors, collisions and hit testing', () => {
        const registration = createCompositionNodeRegistration<FixtureData>({
            getContent: node => ({
                manifest: compositionFixture,
                configuration: node.data,
            }),
            onHeightsChange: vi.fn(),
        })
        const node: EngineNode<FixtureData> = {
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
            ...serviceNodeDimensions,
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
        expect(frame.style.width).toBe(`${serviceNodeDimensions.width}px`)
        expect(frame.style.height).toBe(`${serviceNodeDimensions.height}px`)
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
