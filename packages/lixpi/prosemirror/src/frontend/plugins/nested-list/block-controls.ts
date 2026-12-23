import {
    applyStyle,
    html,
} from '@lixpi/ui-primitives/dom'
import { BubbleMenu } from '@lixpi/ui-kit/components/bubble-menu'
import {
    heading1Icon,
    heading2Icon,
    heading3Icon,
    paragraphIcon,
    plusIcon,
    dragIcon,
    verticalTrippleDots,
} from '@lixpi/ui-kit/svg'
import {
    type EditorView,
} from 'prosemirror-view'
import {
    changeNestedListBlockStyle,
    insertNestedListBlockAfter,
    type NestedListBlockStyle,
} from './block-commands.ts'
import { findNestedListEntry } from './commands.ts'
import {
    type NestedListBlockContext,
    type NestedListBlockMenuItem,
    type NestedListPluginOptions,
} from './types.ts'

export type NestedListBlockTarget = NestedListBlockContext & { element: HTMLElement }
type Target = NestedListBlockTarget
const styles = [
    {
        label: 'Text',
        icon: paragraphIcon,
        style: { type: 'paragraph' },
    },
    {
        label: 'Heading 1',
        icon: heading1Icon,
        style: {
            type: 'heading',
            level: 1,
        },
    },
    {
        label: 'Heading 2',
        icon: heading2Icon,
        style: {
            type: 'heading',
            level: 2,
        },
    },
    {
        label: 'Heading 3',
        icon: heading3Icon,
        style: {
            type: 'heading',
            level: 3,
        },
    },
] as const satisfies readonly {
    label: string
    icon: string
    style: NestedListBlockStyle
}[]

export const resolveNestedListBlockTarget = (
    view: EditorView,
    element: Element,
): NestedListBlockTarget | undefined => {
    const block = element.closest<HTMLElement>('p, h1, h2, h3, .nested-list-item')

    if (
        !block
        || !view.dom.contains(block)
    )
        return undefined

    let isLabel = false

    if (block.matches('p, h1, h2, h3')) {
        try {
            const position = view.state.doc.resolve(
                view.posAtDOM(block, 0),
            )
            isLabel = position.depth > 0
                && position.parent.type.name === 'paragraph'
                && ['list_item', 'section'].includes(position.node(position.depth - 1).type.name)
                && position.index(position.depth - 1) === 0
        } catch {
            return undefined
        }
    }

    const target = isLabel ? (block.closest<HTMLElement>('.nested-list-item') ?? block) : block

    if (target.matches('.nested-list-item')) {
        const entryId = target.dataset.entryId
        const entry = entryId ? findNestedListEntry(view.state.doc, entryId) : undefined

        return entry?.node.firstChild ? {
            entryId: entryId!,
            node: entry.node,
            label: entry.node.firstChild,
            isListItem: true,
            element: target,
        } : undefined
    }

    try {
        const position = view.state.doc.resolve(
            view.posAtDOM(target, 0),
        )

        for (let depth = position.depth; depth > 0; depth -= 1) {
            const node = position.node(depth)

            if (
                (node.type.name === 'paragraph' || node.type.name === 'heading')
                && node.attrs.entryId
            )
                return {
                    entryId: String(node.attrs.entryId),
                    node,
                    label: node,
                    isListItem: false,
                    element: target,
                }
        }
    } catch {
        return undefined
    }

    return undefined
}

export class NestedListBlockControls {
    private readonly trigger: HTMLButtonElement
    private readonly dragHandle: HTMLElement
    private readonly menu: BubbleMenu
    private readonly bubble: HTMLElement
    private readonly rows = html`<div className="nested-list-menu-rows"></div>` as HTMLElement
    private readonly gap = html`
        <button
            type="button"
            className="nested-list-insert"
            aria-label="Insert here"
            hidden
        ></button>
    ` as HTMLButtonElement
    private readonly footers = new Map<HTMLElement, HTMLButtonElement>()
    private opener?: HTMLElement
    private before = false
    private target?: Target
    private leaveTimer?: ReturnType<typeof setTimeout>
    private open = false

    constructor(
        private readonly view: EditorView,
        private readonly options: NestedListPluginOptions,
        private readonly onDragHandlePointerDown: (
            event: PointerEvent,
            target: Target,
        ) => void,
    ) {
        this.trigger = html`
            <button
                type="button"
                className="nested-list-block-trigger"
                aria-label="Block actions"
                aria-expanded="false"
                contenteditable="false"
                hidden
            ></button>
        ` as HTMLButtonElement
        this.trigger.innerHTML = verticalTrippleDots
        this.dragHandle = html`
            <span
                className="nested-list-block-drag-handle"
                data-nested-list-drag-handle="true"
                contenteditable="false"
                aria-hidden="true"
                hidden
            ></span>
        ` as HTMLElement
        this.dragHandle.innerHTML = dragIcon
        const parent = view.dom.parentElement as HTMLElement
        parent.append(
            this.dragHandle,
            this.trigger,
            this.gap,
        )
        this.gap.innerHTML = plusIcon
        this.gap.addEventListener('pointerenter', this.cancelLeave)
        this.gap.addEventListener('pointerleave', () => {
            if (!this.open)
                this.hide()
        })
        this.gap.addEventListener('pointerdown', this.preventFocus)
        this.gap.addEventListener('click', this.toggle)
        this.trigger.setAttribute('aria-haspopup', 'menu')
        this.menu = new BubbleMenu({
            parentEl: view.dom.ownerDocument.body,
            label: 'Block actions',
            role: 'menu',
            orientation: 'vertical',
            inline: true,
            items: [{
                element: this.rows,
                context: ['actions'],
            }],
        })
        this.bubble = this.menu.element
        this.bubble.classList.add('nested-list-block-bubble')
        this.bubble.style.position = 'fixed'
        this.bubble.hidden = true
        this.menu.hide()
        view.dom.ownerDocument.defaultView?.addEventListener('resize', this.reposition)
        this.syncFooters()

        if (options.controlOwnerId)
            this.bubble.dataset.nestedListOwner = options.controlOwnerId

        this.dragHandle.addEventListener('pointerdown', this.dragPointerDown)
        this.dragHandle.addEventListener('pointerenter', this.cancelLeave)
        this.dragHandle.addEventListener('pointerleave', this.leave)
        this.trigger.addEventListener('pointerdown', this.preventFocus)
        this.trigger.addEventListener('mousedown', this.preventFocus)
        this.trigger.addEventListener('click', this.toggle)
        this.trigger.addEventListener('pointerenter', this.cancelLeave)
        this.trigger.addEventListener('pointerleave', this.leave)
        this.trigger.addEventListener(
            'keydown',
            this.keyDown,
            true,
        )
        this.bubble.addEventListener('pointerenter', this.cancelLeave)
        this.bubble.addEventListener('pointerleave', this.leave)
        this.bubble.addEventListener(
            'keydown',
            this.keyDown,
            true,
        )
        view.dom.addEventListener('pointermove', this.hover)
        view.dom.addEventListener('pointerdown', this.touch)
        view.dom.addEventListener('pointerleave', this.leave)
        view.dom.addEventListener('focusin', this.focusIn)
        view.dom.addEventListener('focusout', this.focusOut)
        view.dom.addEventListener(
            'keydown',
            this.keyDown,
            true,
        )
        view.dom.ownerDocument.addEventListener(
            'pointerdown',
            this.outside,
            true,
        )
        view.dom.ownerDocument.addEventListener(
            'scroll',
            this.reposition,
            true,
        )
    }

    private anchor(): HTMLElement | undefined {
        if (!this.target)
            return undefined

        const entry = findNestedListEntry(this.view.state.doc, this.target.entryId)
        const label = entry
            && this.target.isListItem
            ? this.view.nodeDOM(entry.pos + 1)
            : undefined

        return label instanceof HTMLElement ? label : this.target.element
    }

    private syncFooters(): void {
        const sections = [...this.view.dom.querySelectorAll<HTMLElement>(':scope > .nested-list-section')]
        const containers = sections.length ? sections : [this.view.dom.parentElement!]

        for (const [container, button] of this.footers) {
            if (!containers.includes(container)) {
                button.remove()
                this.footers.delete(container)
            }
        }

        for (const container of containers) {
            if (this.footers.has(container))
                continue

            const button = html`
                <button
                    type="button"
                    className="nested-list-add"
                    contenteditable="false"
                    aria-haspopup="menu"
                >New block</button>
            ` as HTMLButtonElement
            button.insertAdjacentHTML('afterbegin', plusIcon)
            button.addEventListener('pointerdown', this.preventFocus)
            button.addEventListener('click', event => {
                const scope = container === this.view.dom.parentElement
                    ? this.view.dom
                    : container.querySelector('.nested-list-item-content')
                const last = scope?.lastElementChild
                const element = last?.matches('ul') ? last.lastElementChild : last

                if (!element)
                    return

                const target = resolveNestedListBlockTarget(this.view, element)

                if (
                    target?.node.type.name === 'section'
                    && target.node.childCount === 1
                )
                    this.showFor({
                        entryId: target.label.attrs.entryId,
                        node: target.label,
                        label: target.label,
                        isListItem: false,
                        element: element as HTMLElement,
                    })
                else
                    this.showFor(target)

                this.toggle(event)
            })
            container.append(button)
            this.footers.set(container, button)
        }
    }

    private positionMenu(): void {
        if (!this.opener)
            return

        const anchor = this.opener.getBoundingClientRect()
        const menu = this.bubble.getBoundingClientRect()
        const viewport = this.view.dom.ownerDocument.defaultView!
        const right = anchor.right + 4
        const left = right + menu.width <= viewport.innerWidth - 4 ? right : anchor.left - menu.width - 4
        applyStyle(
            this.bubble,
            {
                left: `${Math.max(4, left)}px`,
                top: `${Math.max(
                    4,
                    Math.min(anchor.top, viewport.innerHeight - menu.height - 4),
                )}px`,
            },
        )
    }

    private placeTrigger(): void {
        const anchor = this.anchor()

        if (!anchor)
            return

        const parent = this.view.dom.parentElement as HTMLElement
        const row = anchor.getBoundingClientRect()
        const frame = parent.getBoundingClientRect()
        const height = this.trigger.offsetHeight || 28
        this.trigger.style.top = `${row.top - frame.top + (row.height - height) / 2}px`
        this.trigger.hidden = false
    }

    private placeDragHandle(): void {
        const anchor = this.anchor()

        if (
            !anchor
            || !this.target
        ) {
            this.dragHandle.hidden = true

            return
        }

        const parent = this.view.dom.parentElement as HTMLElement
        const block = anchor.getBoundingClientRect()
        const frame = parent.getBoundingClientRect()
        const height = this.dragHandle.offsetHeight || 18
        this.dragHandle.style.top = `${block.top - frame.top + (block.height - height) / 2}px`
        this.dragHandle.hidden = false
    }

    private showFor(target: Target | undefined): void {
        if (
            !target
            || this.options.blockMenu?.(target) === null
        ) {
            this.hide()

            return
        }

        this.cancelLeave()
        this.gap.hidden = true

        if (this.target?.isListItem)
            this.target.element.removeAttribute('data-nested-list-hover')

        this.target = target

        if (target.isListItem)
            target.element.setAttribute('data-nested-list-hover', 'true')

        this.reposition()
    }

    private dragging(): boolean {
        return this.view.dom.closest<HTMLElement>('.nested-list')?.dataset.nestedListDragging === 'true'
    }

    private touch = (event: PointerEvent): void => {
        if (
            event.pointerType === 'touch'
            && event.target instanceof Element
            && !this.open
        )
            this.showFor(
                resolveNestedListBlockTarget(this.view, event.target),
            )
    }

    private hover = (event: PointerEvent): void => {
        if (
            this.open
            || this.dragging()
        )
            return

        const surface = event.target

        if (!(surface instanceof Element))
            return

        if (surface.closest('.nested-list-add')) {
            this.hide()

            return
        }

        if (
            surface !== this.view.dom
            && !surface.matches('ul, .nested-list-section')
        ) {
            this.showFor(
                resolveNestedListBlockTarget(this.view, surface),
            )

            return
        }

        const blocks = surface.querySelectorAll<HTMLElement>(':scope > li, :scope > :is(p,h1,h2,h3), :scope > .nested-list-item-content > :is(p,h1,h2,h3):not(:first-child)')

        for (const block of blocks) {
            const rect = block.getBoundingClientRect()
            const above = rect.top - event.clientY
            const below = event.clientY - rect.bottom

            if (
                !rect.height
                || !((above > 0 && above <= 4) || (below >= 0 && below < 4))
            )
                continue

            const target = resolveNestedListBlockTarget(this.view, block)

            if (
                !target
                || this.options.blockMenu?.(target) === null
            )
                continue

            this.hide()
            this.target = target
            this.before = above > 0
            const frame = this.view.dom.parentElement!.getBoundingClientRect()
            const center = this.before ? rect.top - 2 : rect.bottom + 2
            this.gap.style.top = `${center - frame.top}px`
            this.gap.hidden = false

            return
        }

        this.hide()
    }

    private focusIn = (event: FocusEvent): void => {
        if (
            !this.open
            && !this.dragging()
        )
            this.showFor(
                event.target instanceof Element
                    ? resolveNestedListBlockTarget(this.view, event.target)
                    : undefined,
            )
    }

    private focusOut = (event: FocusEvent): void => {
        const next = event.relatedTarget as Node | null

        if (
            !this.open
            && (!next || (!this.view.dom.contains(next) && !this.trigger.contains(next) && !this.bubble.contains(next)))
        )
            this.hide()
    }

    private cancelLeave = (): void => {
        if (this.leaveTimer)
            clearTimeout(this.leaveTimer)

        this.leaveTimer = undefined
    }

    private leave = (): void => {
        if (
            this.open
            || this.trigger === this.view.dom.ownerDocument.activeElement
        )
            return

        this.cancelLeave()
        this.leaveTimer = setTimeout(() => this.hide(), 120)
    }

    private closePopup(): void {
        this.open = false
        this.opener?.setAttribute('aria-expanded', 'false')
        this.opener = undefined
        this.bubble.hidden = true
        this.bubble.classList.remove('nested-list-block-panel')
        this.menu.hide()
        this.rows.replaceChildren()
    }

    hide(): void {
        this.cancelLeave()
        this.closePopup()
        this.gap.hidden = true
        this.trigger.hidden = true
        this.dragHandle.hidden = true

        if (this.target?.isListItem)
            this.target.element.removeAttribute('data-nested-list-hover')

        this.target = undefined
    }

    private genericInsert = (target: Target): NestedListBlockMenuItem[] =>
        styles.map(
            ({
                label,
                icon,
                style,
            }) => ({
                label,
                icon,
                disabled: !insertNestedListBlockAfter(
                    target.entryId,
                    style,
                    target.insertBefore,
                )(this.view.state),
                onSelect: () => {
                    if (insertNestedListBlockAfter(
                        target.entryId,
                        style,
                        target.insertBefore,
                    )(this.view.state, this.view.dispatch))
                        this.view.focus()
                },
            }),
        )

    private select(item: NestedListBlockMenuItem): void {
        if (item.disabled)
            return

        if (item.entersEdit !== false) {
            this.options.onEnterEdit?.()

            if (this.options.isEditable?.() === false)
                return
        }

        this.hide()
        void item.onSelect?.()
    }

    private render(
        items: NestedListBlockMenuItem[],
        parent?: () => void,
    ): void {
        const rows = items.map(
            item => this.button(item, () => {
                if (item.children)
                    this.render(
                        item.children(),
                        () => this.render(items, parent),
                    )
                else
                    this.select(item)
            }),
        )

        if (parent)
            rows.unshift(
                this.button({ label: 'Back' }, parent),
            )

        this.bubble.classList.toggle('nested-list-block-panel', Boolean(parent) || this.opener !== this.trigger)
        this.rows.replaceChildren(...rows)
        this.bubble.hidden = false
        this.menu.show('actions')
        this.positionMenu()
        rows.find(row => !row.disabled)?.focus({ preventScroll: true })
    }

    private menuItems(target: Target): NestedListBlockMenuItem[] {
        const extension = this.options.blockMenu?.(target)
        const insert = () => [...this.genericInsert(target), ...(extension?.insert ?? [])]

        if (this.opener !== this.trigger)
            return insert()

        const items: NestedListBlockMenuItem[] = [{
            label: 'Insert below',
            children: insert,
        }]

        if (!target.isListItem)
            items.push({
                label: 'Text style',
                children: () => styles.map(
                    ({
                        label,
                        icon,
                        style,
                    }) => ({
                        label,
                        icon,
                        checked: style.type === target.label.type.name
                            && (style.type !== 'heading' || style.level === target.label.attrs.level),
                        onSelect: () => {
                            if (changeNestedListBlockStyle(target.entryId, style)(this.view.state, this.view.dispatch))
                                this.view.focus()
                        },
                    }),
                ),
            })

        return [...items, ...(extension?.actions ?? [])]
    }

    private button(
        item: NestedListBlockMenuItem,
        action: () => void,
    ): HTMLButtonElement {
        const button = html`
            <button
                type="button"
                className="bubble-menu-text-item"
                role="menuitem"
                aria-label=${item.label}
            ></button>
        ` as HTMLButtonElement
        button.disabled = Boolean(item.disabled)

        if (item.icon)
            button.innerHTML = item.icon

        button.append(item.checked ? `✓ ${item.label}` : item.label)

        if (item.children)
            button.setAttribute('aria-haspopup', 'menu')

        button.addEventListener('pointerdown', event => event.preventDefault())
        button.addEventListener('click', event => {
            event.preventDefault()
            event.stopPropagation()
            action()
        })

        return button
    }

    private preventFocus = (event: Event): void => void event.preventDefault()

    private dragPointerDown = (event: PointerEvent): void => {
        const target = this.target

        if (target) {
            this.onDragHandlePointerDown(event, target)

            if (this.open)
                this.closePopup()
        }
    }

    private toggle = (event: Event): void => {
        event.preventDefault()
        event.stopPropagation()

        if (this.open) {
            const returnFocus = this.bubble.contains(this.view.dom.ownerDocument.activeElement)
            this.closePopup()

            if (returnFocus)
                this.trigger.focus({ preventScroll: true })

            return
        }

        const target = this.target

        if (!target)
            return

        this.cancelLeave()
        this.opener = event.currentTarget instanceof HTMLButtonElement ? event.currentTarget : this.trigger
        this.open = true
        this.opener.setAttribute('aria-expanded', 'true')
        this.reposition()
        this.render(
            this.menuItems({
                ...target,
                insertBefore: this.opener === this.gap && this.before,
            }),
        )
    }

    private reposition = (): void => {
        if (!this.target)
            return

        if (!this.view.dom.contains(this.target.element)) {
            this.hide()

            return
        }

        if (
            !this.gap.hidden
            || (this.open && this.opener !== this.trigger)
        ) {
            this.trigger.hidden = true
            this.dragHandle.hidden = true
        } else {
            this.placeTrigger()
            this.placeDragHandle()
        }

        if (this.open)
            this.positionMenu()
    }

    private outside = (event: PointerEvent): void => {
        if (
            this.open
            && !this.bubble.contains(event.target as Node)
            && !this.opener?.contains(event.target as Node)
            && !this.trigger.contains(event.target as Node)
            && !this.dragHandle.contains(event.target as Node)
        )
            this.hide()
    }

    private keyDown = (event: KeyboardEvent): void => {
        if (
            event.key === 'F10'
            && event.shiftKey
        ) {
            const target = (
                event.target instanceof Element
                    ? resolveNestedListBlockTarget(this.view, event.target)
                    : undefined
            ) ?? this.target

            if (!target)
                return

            event.preventDefault()
            event.stopImmediatePropagation()
            this.showFor(target)

            if (!this.open)
                this.toggle(event)

            return
        }

        if (
            this.open
            && event.key === 'Tab'
        ) {
            const opener = this.opener
            this.closePopup()
            opener?.focus({ preventScroll: true })

            return
        }

        if (
            this.open
            && ['ArrowUp', 'ArrowDown', 'Home', 'End'].includes(event.key)
        ) {
            event.preventDefault()
            const rows = [...this.bubble.querySelectorAll<HTMLButtonElement>('button:enabled')]
            const index = rows.indexOf(event.target as HTMLButtonElement)
            const next = index + (event.key === 'ArrowUp' ? -1 : 1)
            const position = event.key === 'Home'
                ? 0
                : event.key === 'End'
                    ? rows.length - 1
                    : (next + rows.length) % rows.length
            rows[position]?.focus()

            return
        }

        if (event.key !== 'Escape')
            return

        const editing = this.options.isEditable?.() ?? false

        if (
            !this.open
            && (!editing || !this.options.onExitEdit)
        )
            return

        event.preventDefault()
        event.stopImmediatePropagation()

        if (this.open) {
            const opener = this.opener
            this.closePopup()

            opener?.focus({ preventScroll: true })
        }

        if (editing)
            this.options.onExitEdit?.()
    }

    update(): void {
        this.syncFooters()
        this.reposition()
    }

    destroy(): void {
        this.hide()
        this.view.dom.ownerDocument.defaultView?.removeEventListener('resize', this.reposition)
        this.gap.remove()

        for (const button of this.footers.values())
            button.remove()

        this.dragHandle.removeEventListener('pointerdown', this.dragPointerDown)
        this.dragHandle.removeEventListener('pointerenter', this.cancelLeave)
        this.dragHandle.removeEventListener('pointerleave', this.leave)
        this.trigger.removeEventListener('pointerdown', this.preventFocus)
        this.trigger.removeEventListener('mousedown', this.preventFocus)
        this.trigger.removeEventListener('click', this.toggle)
        this.trigger.removeEventListener('pointerenter', this.cancelLeave)
        this.trigger.removeEventListener('pointerleave', this.leave)
        this.trigger.removeEventListener(
            'keydown',
            this.keyDown,
            true,
        )
        this.bubble.removeEventListener('pointerenter', this.cancelLeave)
        this.bubble.removeEventListener('pointerleave', this.leave)
        this.bubble.removeEventListener(
            'keydown',
            this.keyDown,
            true,
        )
        this.view.dom.removeEventListener('pointermove', this.hover)
        this.view.dom.removeEventListener('pointerdown', this.touch)
        this.view.dom.removeEventListener('pointerleave', this.leave)
        this.view.dom.removeEventListener('focusin', this.focusIn)
        this.view.dom.removeEventListener('focusout', this.focusOut)
        this.view.dom.removeEventListener(
            'keydown',
            this.keyDown,
            true,
        )
        this.view.dom.ownerDocument.removeEventListener(
            'pointerdown',
            this.outside,
            true,
        )
        this.view.dom.ownerDocument.removeEventListener(
            'scroll',
            this.reposition,
            true,
        )
        this.menu.destroy()
        this.dragHandle.remove()
        this.trigger.remove()
    }
}
