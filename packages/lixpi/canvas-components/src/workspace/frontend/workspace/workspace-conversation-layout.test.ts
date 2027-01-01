// @vitest-environment happy-dom
import {
    afterEach,
    describe,
    expect,
    it,
    vi,
} from 'vitest'
import { WorkspaceConversationLayout } from './workspace-conversation-layout.ts'

type LayoutStorage = ConstructorParameters<typeof WorkspaceConversationLayout>[0]['storage']
type PointerAction = 'pointerdown' | 'pointermove' | 'pointerup'

const storageKey = 'lixpi:conversation-layout'
const fixtures: {
    layout: WorkspaceConversationLayout
    root: HTMLElement
}[] = []

const createFixture = (storage: LayoutStorage = window.localStorage) => {
    const root = document.createElement('div')
    root.className = 'workspace-canvas'
    const pane = document.createElement('main')
    pane.className = 'workspace-pane'
    const viewport = document.createElement('div')
    const composer = document.createElement('section')
    composer.style.width = '42rem'
    const transcript = document.createElement('div')
    const input = document.createElement('textarea')
    composer.append(
        transcript,
        input,
    )
    pane.append(
        viewport,
        composer,
    )
    const leading = document.createElement('div')
    const trailing = document.createElement('div')
    root.append(
        leading,
        trailing,
        pane,
    )
    document.body.append(root)

    let rootWidth = 1200
    Object.defineProperty(
        root,
        'clientWidth',
        { get: () => rootWidth },
    )
    const layout = new WorkspaceConversationLayout({
        pane,
        element: composer,
        storage,
        settings: {
            dimensions: {
                minWidth: 320,
                maxPaneMargin: 48,
            },
        },
    })
    fixtures.push({
        layout,
        root,
    })
    const dropdown = composer.querySelector<HTMLElement>('.bubble-menu-inline .bubble-menu-dropdown')!

    return {
        layout,
        root,
        pane,
        viewport,
        composer,
        transcript,
        input,
        originalRootOrder: [leading, trailing, pane],
        trigger: dropdown.querySelector<HTMLButtonElement>('.bubble-menu-dropdown-toggle')!,
        menu: dropdown.querySelector<HTMLElement>('.bubble-menu-vertical[role="menu"]')!,
        options: [...dropdown.querySelectorAll<HTMLButtonElement>('.bubble-menu-dropdown-item')],
        leftResize: composer.querySelector<HTMLElement>('.workspace-conversation-layout-resize.side-panel-resize-handle-right')!,
        rightResize: composer.querySelector<HTMLElement>('.workspace-conversation-layout-resize.side-panel-resize-handle-left')!,
        setRootWidth: (width: number) => {
            rootWidth = width
            layout.refresh()
        },
    }
}

const pointer = (
    target: EventTarget,
    type: PointerAction,
    clientX: number,
): void => {
    target.dispatchEvent(new PointerEvent(type, {
        bubbles: true,
        cancelable: true,
        button: 0,
        pointerId: 1,
        clientX,
    }))
}

const keydown = (
    target: HTMLElement,
    key: string,
): void => {
    target.dispatchEvent(new KeyboardEvent('keydown', {
        bubbles: true,
        cancelable: true,
        key,
    }))
}

const dragResize = (
    handle: HTMLElement,
    from: number,
    to: number,
): void => {
    pointer(handle, 'pointerdown', from)
    pointer(document, 'pointermove', to)
    pointer(document, 'pointerup', to)
}

afterEach(() => {
    for (const {
        layout,
        root,
    } of fixtures.splice(0).reverse()) {
        layout.destroy()
        root.remove()
    }

    window.localStorage.clear()
    vi.restoreAllMocks()
})

// =============================================================================
// CHAT AND CONTENT
// =============================================================================

describe('WorkspaceConversationLayout content', () => {
    it('starts on chat with an inert, hidden canvas', () => {
        const {
            root,
            pane,
            composer,
        } = createFixture()

        expect(composer.parentElement).toBe(root)
        expect(pane.contains(composer)).toBe(false)
        expect(root.classList.contains('workspace-conversation-layout-root')).toBe(true)
        expect(root.dataset.conversationLayout).toBe('center')
        expect(root.dataset.artifactOpen).toBe('false')
        expect(pane.inert).toBe(true)
        expect(pane.classList.contains('workspace-pane-inactive')).toBe(true)
    })

    it('switches between chat and canvas without changing the chat alignment', () => {
        const {
            layout,
            root,
            pane,
            composer,
        } = createFixture()

        layout.setArtifactOpen(true)
        expect(root.dataset.conversationLayout).toBe('center')
        expect(composer.inert).toBe(true)
        expect(root.dataset.artifactOpen).toBe('true')
        expect(pane.inert).toBe(false)
        expect(pane.classList.contains('workspace-pane-inactive')).toBe(false)

        layout.setArtifactOpen(false)
        expect(root.dataset.conversationLayout).toBe('center')
        expect(pane.inert).toBe(true)
        expect(composer.inert).toBe(false)
    })

    it.each(['left', 'right'] as const)('keeps a chat docked %s when content opens', side => {
        const {
            layout,
            root,
            pane,
        } = createFixture()
        layout.setMode(side)
        expect(pane.inert).toBe(true)

        layout.setArtifactOpen(true)
        expect(root.dataset.conversationLayout).toBe(side)
        expect(pane.inert).toBe(false)
    })

    it('keeps the canvas inactive behind a standalone document', () => {
        const {
            layout,
            root,
            pane,
        } = createFixture()
        root.dataset.artifactKind = 'document'
        layout.setArtifactOpen(true)
        expect(root.dataset.conversationLayout).toBe('center')
        expect(pane.inert).toBe(true)
        expect(pane.classList.contains('workspace-pane-inactive')).toBe(true)

        root.dataset.artifactKind = 'canvas'
        layout.setArtifactOpen(true)
        expect(pane.inert).toBe(false)
        expect(pane.classList.contains('workspace-pane-inactive')).toBe(false)
    })

    it('keeps the draft and its focus across layout changes', () => {
        const {
            layout,
            input,
        } = createFixture()
        input.value = 'Unsent draft'
        input.focus()

        layout.setMode('right')
        layout.setMode('center')
        expect(document.activeElement).toBe(input)
        expect(input.value).toBe('Unsent draft')
    })
})

// =============================================================================
// RESIZING
// =============================================================================

describe('WorkspaceConversationLayout resizing', () => {
    it('grows a centered chat equally on both sides', () => {
        const {
            composer,
            leftResize,
            rightResize,
        } = createFixture()
        expect(composer.style.width).toBe('760px')
        expect(leftResize.hidden).toBe(false)
        expect(rightResize.hidden).toBe(false)

        dragResize(rightResize, 980, 1020)
        expect(composer.style.width).toBe('840px')
        dragResize(leftResize, 180, 160)
        expect(composer.style.width).toBe('880px')
    })

    it('resizes a docked chat from its inner edge', () => {
        const {
            layout,
            composer,
            leftResize,
            rightResize,
        } = createFixture()

        layout.setMode('left')
        expect(leftResize.hidden).toBe(true)
        expect(rightResize.hidden).toBe(false)
        dragResize(rightResize, 760, 800)
        expect(composer.style.width).toBe('800px')

        layout.setMode('right')
        expect(leftResize.hidden).toBe(false)
        expect(rightResize.hidden).toBe(true)
        dragResize(leftResize, 400, 380)
        expect(composer.style.width).toBe('820px')
    })

    it('resizes from the keyboard and saves the width', () => {
        const {
            composer,
            rightResize,
        } = createFixture()
        keydown(rightResize, 'ArrowRight')
        expect(composer.style.width).toBe('770px')
        expect(JSON.parse(window.localStorage.getItem(storageKey)!)).toEqual({
            mode: 'center',
            width: 770,
        })
    })

    it('leaves room for the docked browser panel', () => {
        const {
            layout,
            root,
            composer,
            rightResize,
            setRootWidth,
        } = createFixture()
        dragResize(rightResize, 760, 1160)
        expect(composer.style.width).toBe('1152px')

        root.style.paddingRight = '300px'
        layout.refresh()
        expect(composer.style.width).toBe('852px')
        setRootWidth(800)
        expect(composer.style.width).toBe('452px')
    })
})

// =============================================================================
// PREFERENCES, CONTROLS AND TEARDOWN
// =============================================================================

describe('WorkspaceConversationLayout preferences and controls', () => {
    it('shares mode and width with live and newly mounted workspaces', () => {
        const first = createFixture()
        const second = createFixture()

        first.layout.setMode('right')
        expect(second.composer.dataset.conversationLayout).toBe('right')
        dragResize(first.leftResize, 440, 400)
        expect(second.composer.style.width).toBe('800px')

        const reopened = createFixture()
        expect(reopened.composer.dataset.conversationLayout).toBe('right')
        expect(reopened.composer.style.width).toBe('800px')
    })

    it('leaves content open when another workspace centers its chat', () => {
        const first = createFixture()
        const second = createFixture()
        first.layout.setMode('right')
        second.layout.setArtifactOpen(true)

        first.layout.setMode('center')
        expect(second.root.dataset.artifactOpen).toBe('true')
        expect(second.root.dataset.conversationLayout).toBe('center')
    })

    it.each([
        '{invalid',
        JSON.stringify({
            mode: 'floating',
            width: -1,
        }),
    ])('falls back to the centered default for the stored preference %s', stored => {
        window.localStorage.setItem(storageKey, stored)
        const { composer } = createFixture()
        expect(composer.dataset.conversationLayout).toBe('center')
        expect(composer.style.width).toBe('760px')
    })

    it('allows layout changes when storage reads and writes fail', () => {
        const unavailable = () => {
            throw new DOMException('Storage is unavailable', 'SecurityError')
        }
        const {
            layout,
            composer,
        } = createFixture({
            getItem: unavailable,
            setItem: unavailable,
        })

        expect(composer.dataset.conversationLayout).toBe('center')
        layout.setMode('left')
        expect(composer.dataset.conversationLayout).toBe('left')
    })

    it('navigates the layout menu with the keyboard and returns focus to its trigger', () => {
        const {
            composer,
            trigger,
            menu,
            options,
        } = createFixture()
        const [center, left, right] = options
        expect(trigger.getAttribute('aria-label')).toBe('Chat layout')
        expect(options.map(option => option.getAttribute('aria-label'))).toEqual(['Center', 'Left', 'Right'])
        trigger.focus()

        keydown(trigger, 'ArrowDown')
        expect(menu.classList.contains('bubble-menu')).toBe(true)
        expect(trigger.ariaExpanded).toBe('true')
        expect(document.activeElement).toBe(center)

        keydown(center, 'ArrowDown')
        expect(document.activeElement).toBe(left)
        keydown(left, 'End')
        expect(document.activeElement).toBe(right)
        right.click()

        expect(composer.dataset.conversationLayout).toBe('right')
        expect(options.filter(option => option.ariaChecked === 'true')).toEqual([right])
        expect(trigger.ariaExpanded).toBe('false')
        expect(document.activeElement).toBe(trigger)
    })

    it('keeps chat scrolling and pinches away from the canvas and the page', () => {
        const {
            root,
            input,
        } = createFixture()
        const onRootWheel = vi.fn()
        root.addEventListener('wheel', onRootWheel)
        const scroll = new WheelEvent('wheel', {
            bubbles: true,
            cancelable: true,
        })
        const pinch = new WheelEvent('wheel', {
            bubbles: true,
            cancelable: true,
        })
        Object.defineProperty(
            pinch,
            'ctrlKey',
            { value: true },
        )

        input.dispatchEvent(scroll)
        input.dispatchEvent(pinch)
        expect(scroll.defaultPrevented).toBe(false)
        expect(pinch.defaultPrevented).toBe(true)
        expect(onRootWheel).not.toHaveBeenCalled()
    })

    it('restores borrowed elements, attributes and listeners on destroy', () => {
        const getItem = vi.fn((key: string) => window.localStorage.getItem(key))
        const setItem = vi.fn((
            key: string,
            value: string,
        ) => window.localStorage.setItem(key, value))
        const {
            layout,
            root,
            pane,
            viewport,
            composer,
            originalRootOrder,
        } = createFixture({
            getItem,
            setItem,
        })
        const onPointerDown = vi.fn()
        root.addEventListener('pointerdown', onPointerDown)
        pointer(composer, 'pointerdown', 0)
        expect(onPointerDown).not.toHaveBeenCalled()
        layout.setMode('right')
        getItem.mockClear()
        setItem.mockClear()

        layout.destroy()
        expect([...root.children]).toEqual(originalRootOrder)
        expect([...pane.children]).toEqual([viewport, composer])
        expect(pane.inert).toBe(false)
        expect(pane.className).toBe('workspace-pane')
        expect(root.className).toBe('workspace-canvas')
        expect(root.dataset.conversationLayout).toBeUndefined()
        expect(root.dataset.artifactOpen).toBeUndefined()
        expect(composer.style.width).toBe('42rem')
        expect(composer.style.maxHeight).toBe('')
        expect(composer.querySelector('.side-panel-resize-handle')).toBeNull()
        expect(composer.querySelector('.bubble-menu-dropdown')).toBeNull()

        pointer(composer, 'pointerdown', 0)
        expect(onPointerDown).toHaveBeenCalledOnce()
        window.dispatchEvent(new StorageEvent('storage', { key: storageKey }))
        expect(getItem).not.toHaveBeenCalled()
        expect(setItem).not.toHaveBeenCalled()
        layout.setArtifactOpen(true)
        expect(pane.inert).toBe(false)
    })
})
