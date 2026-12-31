// @vitest-environment happy-dom
import {
    afterEach,
    describe,
    expect,
    it,
    vi,
} from 'vitest'
import {
    type CanvasDrawingSurface,
} from '@lixpi/canvas-engine/frontend/rendering'
import {
    DomGlassBorder,
    type DomGlassBorderOptions,
} from './dom-glass-border.ts'

const borders = vi.hoisted(() => [] as any[])
vi.mock('./glass-border.ts', () => ({
    GlassBorder: class {
        sync = vi.fn()
        destroy = vi.fn()
        constructor() {
            borders.push(this)
        }
    },
}))

afterEach(() => {
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
    borders.length = 0
    document.body.replaceChildren()
})

describe('DomGlassBorder', () => {
    it('measures only supplied elements relative to its root and follows observed resizing', () => {
        const observers: Array<{
            callback: (entries: Pick<ResizeObserverEntry, 'target'>[]) => void
            observe: ReturnType<typeof vi.fn>
            disconnect: ReturnType<typeof vi.fn>
        }> = []
        vi.stubGlobal(
            'ResizeObserver',
            class {
                observe = vi.fn()
                disconnect = vi.fn()
                constructor(readonly callback: (entries: Pick<ResizeObserverEntry, 'target'>[]) => void) {
                    observers.push(this)
                }
            },
        )
        const root = document.createElement('div')
        const target = document.createElement('div')
        const unrelated = document.createElement('div')
        unrelated.className = 'workspace-canvas-global-composer'
        root.append(target, unrelated)
        document.body.append(root)
        target.style.borderRadius = '50%'
        vi.spyOn(root, 'getBoundingClientRect').mockReturnValue({
            left: 10,
            top: 20,
            width: 400,
            height: 300,
        } as DOMRect)
        const rect = vi.spyOn(target, 'getBoundingClientRect').mockReturnValue({
            left: 30,
            top: 40,
            width: 120,
            height: 40,
        } as DOMRect)
        const invalidate = vi.fn()
        const controller = new AbortController()
        const surface = {
            signal: controller.signal,
            invalidate,
        } as unknown as CanvasDrawingSurface
        const border = new DomGlassBorder({
            root,
            surface,
        } as DomGlassBorderOptions)
        border.setTargets([{
            id: 'toolbar',
            element: target,
        }])
        border.refresh()
        expect(borders[0].sync).toHaveBeenLastCalledWith([{
            id: 'toolbar',
            x: 20,
            y: 20,
            width: 120,
            height: 40,
            radius: 20,
            visible: true,
        }], {
            width: 400,
            height: 300,
        })
        expect(observers[0].observe).toHaveBeenCalledExactlyOnceWith(target)
        rect.mockReturnValue({
            left: 30,
            top: 40,
            width: 180,
            height: 60,
        } as DOMRect)
        observers[0].callback([{ target }])
        border.refresh()
        expect(invalidate).toHaveBeenCalledTimes(2)
        expect(borders[0].sync.mock.calls.at(-1)[0][0]).toMatchObject({
            width: 180,
            height: 60,
            radius: 30,
        })
        target.style.borderRadius = '20px'
        Object.defineProperty(target, 'offsetWidth', { value: 360 })
        observers[0].callback([{ target }])
        border.refresh()
        expect(borders[0].sync.mock.calls.at(-1)[0][0].radius).toBe(10)
        target.remove()
        border.refresh()
        expect(borders[0].sync).toHaveBeenLastCalledWith([], {
            width: 400,
            height: 300,
        })
        controller.abort()
        border.destroy()
        expect(borders[0].destroy).toHaveBeenCalledOnce()
        expect(observers[0].disconnect).toHaveBeenCalledTimes(2)
    })

    it('redraws every frame while a target slides and stops when its transitions settle', () => {
        vi.stubGlobal(
            'ResizeObserver',
            class {
                observe = vi.fn()
                disconnect = vi.fn()
            },
        )
        const frames: FrameRequestCallback[] = []
        vi.spyOn(window, 'requestAnimationFrame').mockImplementation(callback => frames.push(callback))
        const root = document.createElement('div')
        const target = document.createElement('div')
        const child = document.createElement('button')
        target.append(child)
        root.append(target)
        document.body.append(root)
        const invalidate = vi.fn()
        const surface = {
            signal: new AbortController().signal,
            invalidate,
        } as unknown as CanvasDrawingSurface
        const border = new DomGlassBorder({
            root,
            surface,
        } as DomGlassBorderOptions)
        border.setTargets([{
            id: 'toggle',
            element: target,
        }])
        invalidate.mockClear()
        const transition = (
            element: HTMLElement,
            type: string,
            propertyName: string,
        ): void => {
            const event = new Event(type, { bubbles: true })
            Object.defineProperty(event, 'propertyName', { value: propertyName })
            element.dispatchEvent(event)
        }

        transition(child, 'transitionrun', 'background-color')

        expect(frames).toHaveLength(0)

        transition(target, 'transitionrun', 'transform')
        transition(target, 'transitionrun', 'opacity')
        frames.shift()?.(0)

        expect(invalidate).toHaveBeenCalledTimes(1)
        expect(frames).toHaveLength(1)

        transition(target, 'transitionend', 'transform')
        frames.shift()?.(0)

        expect(invalidate).toHaveBeenCalledTimes(3)
        expect(frames).toHaveLength(1)

        transition(target, 'transitioncancel', 'opacity')
        frames.shift()?.(0)

        expect(invalidate).toHaveBeenCalledTimes(4)
        expect(frames).toHaveLength(0)

        border.destroy()
    })
})
