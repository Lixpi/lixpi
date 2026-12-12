// @vitest-environment happy-dom

import {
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
import {
    CanvasBasicNode,
    createBasicNodeRegistration,
    getCanvasBasicNodeProperties,
    type CanvasBasicNodeAppearance,
} from './basic-node.ts'

type NodeData = {
    label: string
    appearance: CanvasBasicNodeAppearance
}

const createNode = (data: NodeData): EngineNode<NodeData> => ({
    nodeId: 'node-1',
    type: 'basic',
    data,
    position: {
        x: 12,
        y: 24,
    },
    dimensions: {
        width: 160,
        height: 90,
    },
    ports: [],
})

const geometry: NodeGeometryPolicy<NodeData> = {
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
            width: 1,
            height: 1,
        },
        preserveAspectRatio: false,
    },
    movable: true,
}

const createContext = () => ({ contentRoot: document.createElement('div') }) as unknown as ComponentContext

const property = (element: HTMLElement, name: string): string => element.style.getPropertyValue(`--canvas-basic-node-${name}`)

describe('getCanvasBasicNodeProperties', () => {
    it('leaves every absent field to the theme', () => void expect(getCanvasBasicNodeProperties({})).toEqual({}))

    it('resolves configured radius, fill, border, shadow and text color', () => {
        expect(getCanvasBasicNodeProperties({
            radius: 12,
            fill: '#ffeeaa',
            border: {
                width: 2,
                style: 'dashed',
                color: '#112233',
            },
            shadow: {
                offsetX: 1,
                offsetY: 2,
                blur: 3,
                spread: 4,
                color: '#00000080',
            },
            textColor: '#101010',
        })).toEqual({
            radius: '12px',
            fill: '#ffeeaa',
            borderWidth: '2px',
            borderStyle: 'dashed',
            borderColor: '#112233',
            shadow: '1px 2px 3px 4px #00000080',
            textColor: '#101010',
        })
    })

    it('removes fill, border and shadow when they are null', () => {
        expect(getCanvasBasicNodeProperties({
            fill: null,
            border: null,
            shadow: null,
        })).toEqual({
            fill: 'transparent',
            borderWidth: '0px',
            shadow: 'none',
        })
    })

    it('draws an ellipse whatever radius is configured', () => {
        expect(getCanvasBasicNodeProperties({
            shape: 'ellipse',
            radius: 4,
        }).radius).toBe('50%')
    })

    it.each([
        { radius: -1 },
        { radius: Number.NaN },
        { border: {
            width: -1,
            color: '#000000',
        } },
        { shadow: {
            offsetX: 0,
            offsetY: 0,
            blur: -1,
            spread: 0,
            color: '#000000',
        } },
    ])('rejects invalid numeric appearance without changing an adopted host', appearance => {
        const host = document.createElement('div')
        host.className = 'host'
        expect(() => new CanvasBasicNode({
            element: host,
            appearance,
        })).toThrow()
        expect(host.className).toBe('host')
        expect(host.dataset.basicNodeShape).toBeUndefined()
    })

    it('passes a theme shadow value through unchanged', () => void expect(getCanvasBasicNodeProperties({ shadow: 'var(--canvas-shadow)' }).shadow).toBe('var(--canvas-shadow)'))
})

describe('CanvasBasicNode', () => {
    it('creates a frame with its appearance and arbitrary content', () => {
        const child = document.createElement('p')
        const node = new CanvasBasicNode({
            document,
            className: 'host-frame',
            appearance: {
                fill: '#abcdef',
                radius: 6,
            },
            content: [child],
        })

        expect(node.element.classList.contains('canvas-basic-node')).toBe(true)
        expect(node.element.classList.contains('host-frame')).toBe(true)
        expect(property(node.element, 'fill')).toBe('#abcdef')
        expect(property(node.element, 'radius')).toBe('6px')
        expect(node.element.dataset.basicNodeShape).toBe('rectangle')
        expect(child.parentElement).toBe(node.element)

        node.destroy()
        expect(child.parentElement).toBeNull()
    })

    it('clears properties a later appearance no longer sets', () => {
        const node = new CanvasBasicNode({
            document,
            appearance: {
                fill: '#abcdef',
                border: {
                    width: 1,
                    color: '#000000',
                },
            },
        })
        node.setAppearance({ shape: 'ellipse' })

        expect(property(node.element, 'fill')).toBe('')
        expect(property(node.element, 'border-width')).toBe('')
        expect(property(node.element, 'radius')).toBe('50%')
        expect(node.element.dataset.basicNodeShape).toBe('ellipse')
    })

    it('replaces only the content it was given', () => {
        const host = document.createElement('div')
        const handle = document.createElement('span')
        host.append(handle)
        const node = new CanvasBasicNode({ element: host })
        const first = document.createElement('p')
        const second = document.createElement('p')
        node.setContent([first])
        node.setContent([second])

        expect(Array.from(host.children)).toEqual([handle, second])
    })

    it('restores an adopted element when destroyed', () => {
        const host = document.createElement('div')
        host.className = 'existing'
        document.body.append(host)
        const node = new CanvasBasicNode({
            element: host,
            className: 'existing added',
            appearance: { fill: '#123456' },
        })

        expect(host.className).toBe('existing canvas-basic-node added')

        node.destroy()
        expect(host.className).toBe('existing')
        expect(property(host, 'fill')).toBe('')
        expect(host.dataset.basicNodeShape).toBeUndefined()
        expect(host.isConnected).toBe(true)
        host.remove()
    })

    it('restores existing host appearance and selection after adoption', () => {
        const host = document.createElement('div')
        host.style.setProperty('--canvas-basic-node-fill', '#fedcba', 'important')
        host.dataset.basicNodeShape = 'host-shape'
        host.classList.add('is-selected')
        const node = new CanvasBasicNode({
            element: host,
            appearance: { fill: '#123456' },
        })
        node.setSelected(false)
        node.destroy()

        expect(property(host, 'fill')).toBe('#fedcba')
        expect(host.style.getPropertyPriority('--canvas-basic-node-fill')).toBe('important')
        expect(host.dataset.basicNodeShape).toBe('host-shape')
        expect(host.classList.contains('is-selected')).toBe(true)
    })

    it('toggles selection and ignores calls after destroy', () => {
        const node = new CanvasBasicNode({ document })
        node.setSelected(true)
        expect(node.element.classList.contains('is-selected')).toBe(true)

        node.destroy()
        node.setAppearance({ fill: '#ffffff' })
        node.setSelected(false)
        expect(property(node.element, 'fill')).toBe('')
    })
})

describe('createBasicNodeRegistration', () => {
    it('mounts a frame that follows the node appearance, geometry and content', () => {
        const context = createContext()
        const content = {
            update: vi.fn(),
            destroy: vi.fn(),
        }
        const mountContent = vi.fn((host: HTMLElement, node: EngineNode<NodeData>) => {
            host.append(document.createTextNode(node.data.label))

            return content
        })
        const registration = createBasicNodeRegistration<NodeData>({
            type: 'basic',
            geometry,
            className: 'example-frame',
            getAppearance: node => node.data.appearance,
            content: mountContent,
        })
        const view = registration.mount(
            createNode({
                label: 'First',
                appearance: { fill: '#ff0000' },
            }),
            context,
        )
        const element = context.contentRoot.querySelector<HTMLElement>('.canvas-basic-node.example-frame')!

        expect(registration.type).toBe('basic')
        expect(registration.geometry).toBe(geometry)
        expect(element.textContent).toBe('First')
        expect(property(element, 'fill')).toBe('#ff0000')

        const next = createNode({
            label: 'First',
            appearance: { fill: null },
        })
        view.update(next)
        expect(property(element, 'fill')).toBe('transparent')
        expect(content.update).toHaveBeenCalledWith(next)

        view.setGeometry(
            {
                x: 0,
                y: 0,
                width: 200,
                height: 120,
            },
            {
                x: 0,
                y: 0,
                zoom: 1,
            },
        )
        expect(element.style.width).toBe('200px')
        expect(element.style.height).toBe('120px')

        view.setSelected(true)
        expect(element.classList.contains('is-selected')).toBe(true)
        view.setVisible(false)
        expect(element.hidden).toBe(true)

        view.destroy()
        expect(content.destroy).toHaveBeenCalledOnce()
        expect(element.parentElement).toBeNull()
        expect(context.contentRoot.children).toHaveLength(0)
    })
})
