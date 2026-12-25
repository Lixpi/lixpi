// @vitest-environment happy-dom
import {
    afterEach,
    beforeEach,
    describe,
    expect,
    it,
    vi,
} from 'vitest'
import {
    type ComponentContext,
} from '@lixpi/canvas-engine/frontend/runtime'
import {
    type EngineNode,
    type NodeGeometryPolicy,
} from '@lixpi/canvas-engine/shared'
import { createCompositionNodeRegistration } from './composition-node.ts'
import { compositionFixture } from './composition-renderer.fixture.ts'

type FixtureData = {
    title: string
    description?: string
    metadata?: {
        label: string
        value: string
    }[]
}

const geometry: NodeGeometryPolicy<FixtureData> = {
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
}

const makeNode = (data: FixtureData): EngineNode<FixtureData> => ({
    nodeId: 'entry',
    type: 'fixture-composition',
    data,
    position: {
        x: 80,
        y: 120,
    },
    dimensions: {
        width: 240,
        height: 100,
    },
    ports: [],
})

describe('Composition node registration', () => {
    let notify: ResizeObserverCallback
    const observe = vi.fn()
    const unobserve = vi.fn()
    const disconnect = vi.fn()

    beforeEach(() => {
        vi.clearAllMocks()
        vi.stubGlobal('ResizeObserver', class {
            constructor(callback: ResizeObserverCallback) {
                notify = callback
            }

            observe = observe
            unobserve = unobserve
            disconnect = disconnect
        })
    })

    afterEach(() => void vi.unstubAllGlobals())

    const mount = (node: EngineNode<FixtureData>) => {
        const onHeightsChange = vi.fn()
        const registration = createCompositionNodeRegistration<FixtureData>({
            type: node.type,
            geometry,
            getAppearance: ({ data }) => ({ radius: data.description ? 6 : 3 }),
            getContent: ({ data }) => ({
                manifest: compositionFixture,
                configuration: data,
            }),
            onHeightsChange,
        })
        const contentRoot = document.createElement('div')
        const view = registration.mount(node, { contentRoot } as unknown as ComponentContext)

        return {
            contentRoot,
            onHeightsChange,
            registration,
            view,
        }
    }

    it('reports natural heights for longer and shorter content and stops after disposal', () => {
        const node = makeNode({ title: 'Headless document engine' })
        const {
            contentRoot,
            onHeightsChange,
            view,
        } = mount(node)
        const target = contentRoot.querySelector('.ui-composition')!
        Object.defineProperties(target.parentElement!, {
            offsetHeight: { value: 124 },
            clientHeight: { value: 122 },
        })
        const measure = (blockSize: number) => notify([{
            target,
            borderBoxSize: [{ blockSize }],
        } as unknown as ResizeObserverEntry], {} as ResizeObserver)

        expect(observe).toHaveBeenCalledWith(target, { box: 'border-box' })
        measure(142.3)
        expect(onHeightsChange).toHaveBeenCalledWith(new Map([['entry', 145]]))
        measure(142.3)
        measure(0)
        expect(onHeightsChange).toHaveBeenCalledTimes(1)
        view.update({
            ...node,
            data: { title: 'Engine' },
        })
        measure(80)
        expect(onHeightsChange).toHaveBeenLastCalledWith(new Map([['entry', 82]]))
        view.destroy()
        expect(unobserve).toHaveBeenCalledWith(target)
        expect(disconnect).toHaveBeenCalledOnce()
        measure(100)
        expect(onHeightsChange).toHaveBeenCalledTimes(2)
    })

    it('uses the caller geometry and appearance and updates the mounted manifest content', () => {
        const node = makeNode({
            title: 'API',
            description: 'Authorizes operations and commits state.',
            metadata: [{
                label: 'Placement',
                value: 'Private subnet',
            }],
        })
        const {
            contentRoot,
            registration,
            view,
        } = mount(node)
        const bounds = {
            ...node.position,
            ...node.dimensions,
        }

        expect(registration.type).toBe('fixture-composition')
        expect(registration.geometry).toBe(geometry)
        view.setGeometry(bounds, {
            x: 0,
            y: 0,
            zoom: 1,
        })
        const frame = contentRoot.querySelector<HTMLElement>('.canvas-basic-node')!
        expect(frame.style.width).toBe('240px')
        expect(frame.style.height).toBe('100px')
        expect(frame.style.getPropertyValue('--canvas-basic-node-radius')).toBe('6px')
        expect(frame.style.getPropertyValue('--canvas-basic-node-fill')).toBe('')
        expect(frame.querySelector('article')?.getAttribute('aria-label')).toBe('API')
        expect(frame.textContent).toContain(node.data.description)
        expect(frame.querySelector('dd')?.textContent).toBe('Private subnet')

        view.update({
            ...node,
            data: { title: 'Updated API' },
        })
        expect(frame.textContent).toContain('Updated API')
        expect(frame.querySelector('dl')?.hidden).toBe(true)
        expect(frame.style.getPropertyValue('--canvas-basic-node-radius')).toBe('3px')
        view.destroy()
        expect(contentRoot.childNodes.length).toBe(0)
    })
})
