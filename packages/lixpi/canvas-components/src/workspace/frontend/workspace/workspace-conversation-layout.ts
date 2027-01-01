import {
    applyStyle,
    createDocumentHtml,
    ElementStyleLease,
} from '@lixpi/ui-primitives/dom'
import {
    BubbleMenu,
    BubbleMenuDropdown,
} from '@lixpi/ui-kit/components/bubble-menu'
import {
    createSidePanel,
    type SidePanelInstance,
} from '@lixpi/ui-kit/components/side-panel'
import { uiKitSettings } from '@lixpi/ui-kit'
import {
    alignCenterIcon,
    alignLeftIcon,
    alignRightIcon,
} from '@lixpi/ui-kit/svg'
import {
    type WorkspaceRightPanelSettings,
} from './workspace-right-panel.ts'

export type WorkspaceConversationLayoutMode = 'center' | 'left' | 'right'

type LayoutState = {
    mode: WorkspaceConversationLayoutMode
    width: number
}

type LayoutOptions = {
    // The canvas and chat share a parent with the workspace tabs.
    pane: HTMLElement
    element: HTMLElement
    storage: Pick<Storage, 'getItem' | 'setItem'>
    settings: Pick<WorkspaceRightPanelSettings, 'dimensions'>
}

const storageKey = 'lixpi:conversation-layout'
const changeEvent = 'lixpi:conversation-layout-change'
const defaultWidth = 760
const centerInset = 24
const modes: {
    mode: WorkspaceConversationLayoutMode
    label: string
    icon: string
}[] = [
    {
        mode: 'center',
        label: 'Center',
        icon: alignCenterIcon,
    },
    {
        mode: 'left',
        label: 'Left',
        icon: alignLeftIcon,
    },
    {
        mode: 'right',
        label: 'Right',
        icon: alignRightIcon,
    },
]

const defaultState = (): LayoutState => ({
    mode: 'center',
    width: defaultWidth,
})

export class WorkspaceConversationLayout {
    private readonly window: Window
    private readonly root: HTMLElement
    private readonly header: HTMLElement
    private readonly selector: BubbleMenuDropdown<WorkspaceConversationLayoutMode>
    private readonly toolbar: BubbleMenu
    private readonly resizeHandles = new Map<'left' | 'right', SidePanelInstance>()
    private readonly borrowedElements: {
        element: HTMLElement
        parent: ParentNode
        next: ChildNode | null
    }[] = []
    private readonly observer: ResizeObserver
    private readonly styles: ElementStyleLease
    private readonly releaseListeners: (() => void)[] = []
    private readonly paneWasInert: boolean
    private readonly chatWasInert: boolean
    private state: LayoutState
    private artifactOpen = false
    private renderedWidth = defaultWidth
    private destroyed = false

    constructor(private readonly options: LayoutOptions) {
        const {
            pane,
            element,
            settings,
        } = options

        if (!pane.parentElement)
            throw new Error('The conversation layout needs a mounted canvas pane')

        const document = element.ownerDocument
        this.window = document.defaultView!
        this.root = pane.parentElement
        this.paneWasInert = pane.inert
        this.chatWasInert = element.inert
        this.state = this.readState()
        this.styles = new ElementStyleLease(
            element,
            Object.fromEntries(
                ['width', 'max-width', 'max-height'].map(
                    property => [
                        property,
                        element.style.getPropertyValue(property),
                    ],
                ),
            ),
        )
        const html = createDocumentHtml(document)
        this.selector = new BubbleMenuDropdown({
            document,
            label: 'Chat layout',
            value: this.state.mode,
            options: modes.map(
                ({
                    mode,
                    label,
                    icon,
                }) => ({
                    value: mode,
                    label,
                    icon,
                }),
            ),
            onChange: mode => this.setMode(mode),
            getBounds: () => this.root.getBoundingClientRect(),
        })
        this.header = html`<div className="workspace-conversation-layout-header"></div>` as HTMLElement
        this.toolbar = new BubbleMenu({
            parentEl: this.header,
            inline: true,
            label: 'Chat layout controls',
            items: [
                {
                    element: this.selector.element,
                    context: ['layout'],
                },
            ],
        })

        this.borrow(element)
        pane.before(element)

        this.root.classList.add('workspace-conversation-layout-root')
        element.classList.add('workspace-conversation-layout')
        element.prepend(this.header)
        this.listen(
            element,
            'pointerdown',
            this.stopPropagation,
        )
        this.listen(
            element,
            'wheel',
            this.handleChatWheel,
        )
        this.listen(
            this.window,
            'storage',
            this.onStorage,
        )
        this.listen(
            this.window,
            changeEvent,
            this.readGlobalChange,
        )

        for (const edge of ['left', 'right'] as const) {
            const handle = createSidePanel({
                root: element,
                side: edge === 'left' ? 'right' : 'left',
                ...uiKitSettings.applicationPanel.resizeHandle,
                className: 'workspace-conversation-layout-resize',
                minWidth: settings.dimensions.minWidth,
                defaultWidth,
                getMaxWidth: this.getMaxWidth,
                mapResizeDelta: delta => delta * (this.state.mode === 'center' ? 2 : 1),
                onResizeStart: () => this.selector.hide(),
                onResize: width => this.resize(width),
                onResizeEnd: () => this.persist(),
            })
            handle.element.role = 'separator'
            handle.element.ariaOrientation = 'vertical'
            handle.element.ariaLabel = `Resize chat from ${edge}`
            handle.element.tabIndex = 0
            this.listen(
                handle.element,
                'keydown',
                event => this.resizeWithKeyboard(edge, event as KeyboardEvent),
            )
            this.resizeHandles.set(edge, handle)
            element.append(handle.element)
        }

        this.observer = new ResizeObserver(() => this.refresh())
        this.observer.observe(this.root)

        this.refresh()
    }

    setMode(mode: WorkspaceConversationLayoutMode): void {
        if (
            this.destroyed
            || !modes.some(option => option.mode === mode)
        )
            return

        this.selector.hide()
        this.state.mode = mode

        this.refresh()
        this.persist()
    }

    // Set `data-artifact-kind` on the root first. Call this again when the kind
    // changes while content stays open.
    setArtifactOpen(open: boolean): void {
        if (this.destroyed)
            return

        if (open !== this.artifactOpen)
            this.selector.hide()

        this.artifactOpen = open
        this.refresh()
    }

    refresh(): void {
        if (this.destroyed)
            return

        const {
            element,
            pane,
            settings,
        } = this.options
        const { mode } = this.state
        const maxWidth = this.getMaxWidth()
        const paneActive = this.artifactOpen && this.root.dataset.artifactKind !== 'document'
        this.renderedWidth = Math.min(
            Math.max(settings.dimensions.minWidth, this.state.width),
            maxWidth,
        )
        this.root.dataset.conversationLayout = mode
        this.root.dataset.artifactOpen = String(this.artifactOpen)
        element.dataset.conversationLayout = mode
        element.inert = this.chatWasInert || this.artifactOpen
        pane.inert = this.paneWasInert || !paneActive
        pane.classList.toggle('workspace-pane-inactive', !paneActive)
        applyStyle(
            element,
            {
                width: `${this.renderedWidth}px`,
                maxWidth: 'none',
                maxHeight: 'none',
            },
        )

        for (const [edge, handle] of this.resizeHandles) {
            handle.setWidth(this.renderedWidth, { silent: true })
            handle.element.hidden = mode === edge
            handle.element.ariaValueMin = String(
                Math.round(
                    Math.min(settings.dimensions.minWidth, maxWidth),
                ),
            )
            handle.element.ariaValueMax = String(
                Math.round(maxWidth),
            )
            handle.element.ariaValueNow = String(
                Math.round(this.renderedWidth),
            )
        }

        this.selector.setValue(mode)

        if (this.selector.isOpen)
            this.selector.reposition()
    }

    // The root's inline padding is the space a docked browser panel claims.
    private getAvailableWidth(): number {
        const {
            paddingLeft,
            paddingRight,
        } = this.window.getComputedStyle(this.root)

        return Math.max(0, this.root.clientWidth - (Number.parseFloat(paddingLeft) || 0) - (Number.parseFloat(paddingRight) || 0))
    }

    private getMaxWidth = (): number => Math.max(0, this.getAvailableWidth() - centerInset * 2)

    private resize(width: number): void {
        this.state.width = width
        this.refresh()
    }

    private resizeWithKeyboard(
        edge: 'left' | 'right',
        event: KeyboardEvent,
    ): void {
        if (!['ArrowLeft', 'ArrowRight'].includes(event.key))
            return

        event.preventDefault()
        event.stopPropagation()
        const direction = (event.key === 'ArrowRight' ? 1 : -1) * (edge === 'right' ? 1 : -1)
        const width = Math.min(
            this.getMaxWidth(),
            Math.max(this.options.settings.dimensions.minWidth, this.renderedWidth + direction * 10),
        )
        this.resize(width)
        this.persist()
    }

    private borrow(element: HTMLElement): void {
        if (element.parentNode)
            this.borrowedElements.push({
                element,
                parent: element.parentNode,
                next: element.nextSibling,
            })
    }

    private listen(
        target: EventTarget,
        type: string,
        listener: (event: Event) => void,
    ): void {
        target.addEventListener(type, listener)
        this.releaseListeners.push(() => target.removeEventListener(type, listener))
    }

    private handleChatWheel = (event: Event): void => {
        event.stopPropagation()

        // Trackpad pinch uses Ctrl+wheel. The canvas is no longer under the
        // chat, so an unhandled pinch would zoom the whole page.
        if ((event as WheelEvent).ctrlKey)
            event.preventDefault()
    }

    private stopPropagation = (event: Event): void => void event.stopPropagation()

    private readState(): LayoutState {
        try {
            const value = JSON.parse(this.options.storage.getItem(storageKey) ?? 'null')

            if (!value)
                return defaultState()

            return {
                mode: modes.find(option => option.mode === value.mode)?.mode ?? 'center',
                width: Number.isFinite(value.width)
                    && value.width > 0
                    ? value.width
                    : defaultWidth,
            }
        } catch {
            return defaultState()
        }
    }

    private persist(): void {
        try {
            this.options.storage.setItem(
                storageKey,
                JSON.stringify(this.state),
            )
            this.window.dispatchEvent(
                new Event(changeEvent),
            )
        } catch {}
    }

    private onStorage = (event: Event): void => {
        const { key } = event as StorageEvent

        if (
            key === storageKey
            || key === null
        )
            this.readGlobalChange()
    }

    // The preference is shared between workspaces. Open content is not, so a
    // chat centered elsewhere leaves the content here open.
    private readGlobalChange = (): void => {
        const next = this.readState()

        if (JSON.stringify(next) === JSON.stringify(this.state))
            return

        this.state = next
        this.refresh()
    }

    destroy(): void {
        if (this.destroyed)
            return

        this.destroyed = true
        this.observer.disconnect()

        for (const release of this.releaseListeners)
            release()

        this.selector.destroy()
        this.toolbar.destroy()

        for (const handle of this.resizeHandles.values()) {
            handle.destroy()
            handle.element.remove()
        }

        for (const {
            element,
            parent,
            next,
        } of this.borrowedElements.reverse()) {
            if (next?.parentNode === parent)
                next.before(element)
            else
                parent.append(element)
        }

        const {
            element,
            pane,
        } = this.options
        this.header.remove()
        element.classList.remove('workspace-conversation-layout')
        delete element.dataset.conversationLayout
        element.inert = this.chatWasInert
        pane.inert = this.paneWasInert
        pane.classList.remove('workspace-pane-inactive')
        this.root.classList.remove('workspace-conversation-layout-root')
        delete this.root.dataset.conversationLayout
        delete this.root.dataset.artifactOpen
        this.styles.destroy()
    }
}
