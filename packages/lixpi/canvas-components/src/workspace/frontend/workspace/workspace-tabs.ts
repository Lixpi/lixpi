import { select } from 'd3-selection'
import {
    type WorkspaceArtifact,
} from '@lixpi/constants'
import { fileIcon } from '@lixpi/ui-kit/svg'
import { createDocumentHtml } from '@lixpi/ui-primitives/dom'
import {
    createSlidingTabsSwitch,
    type SlidingTabsSwitchInstance,
} from '@lixpi/ui-kit/components/sliding-tabs-switch'
import {
    type WorkspaceCanvasHost,
} from './workspace-canvas-host.ts'

type Selection = WorkspaceArtifact | null
type SwitchSettings = WorkspaceCanvasHost['settings']['aiChatThread']['panelSwitch']
const chat = 'chat'
const tabWidth = 144

// Only the host's active artifact owns an editor. Opening another tab waits
// for that editor's writes, but selects the destination immediately.
export class WorkspaceTabs {
    private readonly strip: HTMLElement
    private readonly svg: SVGSVGElement
    private readonly status: HTMLElement
    private switcher?: SlidingTabsSwitchInstance
    private items: WorkspaceArtifact[] = []
    private active = chat
    private pending?: string

    constructor(
        private readonly root: HTMLElement,
        private readonly navigate: (item: Selection) => Promise<boolean>,
        private readonly settings: SwitchSettings,
    ) {
        const html = createDocumentHtml(root.ownerDocument)
        this.strip = html`
            <div
                className="workspace-tabs nopan nowheel"
                hidden
            ></div>
        ` as HTMLElement
        this.status = html`
            <div
                className="workspace-tab-status"
                role="status"
                hidden
            ></div>
        ` as HTMLElement
        this.svg = select(this.strip)
            .append<SVGSVGElement>('svg:svg')
            .attr('aria-label', 'Workspace tabs')
            .node()!
        this.strip.addEventListener('keydown', event => {
            if (event.key !== 'Delete')
                return

            const tab = (event.target as Element).closest('[role="tab"]')
            const id = tab?.getAttribute('data-value')

            if (
                id
                && id !== chat
            ) {
                event.stopPropagation()
                event.preventDefault()
                void this.close(id)
            }
        })
        root.append(this.strip, this.status)
    }

    begin(item: Selection): void {
        this.status.textContent = item ? `Opening ${item.title}…` : 'Opening chat…'
        this.status.hidden = false
        this.root.dataset.tabLoading = 'true'
        this.show(item, true)
    }

    finish(item: Selection): void {
        this.status.hidden = true
        delete this.root.dataset.tabLoading
        this.show(item, false)
    }

    report(message: string): void {
        this.status.textContent = message
        this.status.hidden = false
    }

    private show(
        item: Selection,
        preview: boolean,
    ): void {
        const id = item?.id ?? chat
        const previous = this.active
        this.active = id
        let changed = false

        if (
            this.pending
            && this.pending !== id
        ) {
            this.items = this.items.filter(row => row.id !== this.pending)
            changed = true
        }

        if (
            !preview
            || this.pending !== id
        )
            this.pending = undefined

        if (
            item
            && !this.items.some(row => row.id === id)
        ) {
            this.items.push(item)
            this.pending = preview ? id : undefined
            changed = true
        }

        if (changed)
            this.build()
        else if (previous !== id) {
            if (this.switcher?.getValue() !== id)
                this.switcher?.setValue(id)

            this.reveal()
        }
    }

    private reveal(): void {
        const selected = this.svg.querySelector<SVGElement>('[role="tab"][aria-selected="true"]')
        selected?.scrollIntoView?.({
            block: 'nearest',
            inline: 'nearest',
        })

        if (this.strip.contains(this.root.ownerDocument.activeElement))
            selected?.focus?.({ preventScroll: true })
    }

    private async close(id: string): Promise<void> {
        const index = this.items.findIndex(row => row.id === id)

        if (index < 0)
            return

        if (id === this.active) {
            const next = this.items[index + 1]
                ?? this.items[index - 1]
                ?? null

            if (!(await this.navigate(next)))
                return
        }

        this.items = this.items.filter(row => row.id !== id)
        this.build()
        this.svg.querySelector<SVGElement>('[role="tab"][aria-selected="true"]')?.focus?.()
    }

    reconcile(records: WorkspaceArtifact[]): void {
        const next: WorkspaceArtifact[] = []

        for (const row of this.items) {
            const item = records.find(record => record.id === row.id)

            if (item)
                next.push(item)
            else if (row.id === this.active)
                next.push(row)
        }

        if (
            next.length === this.items.length
            && next.every((item, i) => item.title === this.items[i].title)
        )
            return

        this.items = next
        this.build()
    }

    private label(title: string): string {
        // Leave room for the icon, close target and insets. Keep the full
        // accessible name when the visible title needs an ellipsis.
        const probe = select(this.svg).append('text').attr('font-size', 12).text(title)
        const text = probe.node()!

        try {
            const available = tabWidth - 62

            if (
                !text.getComputedTextLength
                || text.getComputedTextLength() <= available
            )
                return title

            const letters = Array.from(title)
            let limit = Math.min(letters.length, 32)

            while (limit > 0) {
                const label = `${letters.slice(0, limit).join('')}…`
                probe.text(label)

                if (text.getComputedTextLength() <= available)
                    return label

                limit -= 1
            }

            return '…'
        } finally {
            probe.remove()
        }
    }

    private build(): void {
        this.switcher?.destroy()
        this.switcher = undefined
        this.strip.hidden = !this.items.length

        if (this.strip.hidden)
            return

        const width = (this.items.length + 1) * tabWidth + 4
        this.strip.style.maxWidth = `${width}px`
        const timing = this.settings
        this.switcher = createSlidingTabsSwitch<string>(
            select(this.svg),
            {
                id: `workspace-tabs-${crypto.randomUUID()}`,
                x: 0,
                y: 0,
                width,
                height: timing?.height ?? 28,
                minTabWidth: tabWidth,
                trackBackgroundColor: 'var(--canvas-surface-hover)',
                indicatorBackgroundColor: 'var(--canvas-surface)',
                unselectedOptionColor: 'var(--canvas-text-muted)',
                hoveredOptionColor: 'var(--canvas-text)',
                selectedOptionColor: 'var(--canvas-text)',
                closeVisibility: 'always',
                selectedValue: this.active,
                tabs: [
                    {
                        label: 'Chat',
                        value: chat,
                    },
                    ...this.items.map(
                        row => ({
                            value: row.id,
                            label: this.label(row.title),
                            icon: fileIcon,
                            ariaLabel: row.title,
                            closable: true,
                            closeAriaLabel: `Close ${row.title}`,
                        }),
                    ),
                ],
                transition: timing ? {
                    durationMs: timing.transitionDurationMs,
                    minDurationMs: timing.transitionMinDurationMs,
                    distanceSpeedupFactor: timing.transitionDistanceSpeedupFactor,
                } : undefined,
                onChange: id => void this.navigate(this.items.find(row => row.id === id) ?? null),
                onClose: id => void this.close(id),
            },
        )
        this.reveal()
    }

    destroy(): void {
        this.switcher?.destroy()
        delete this.root.dataset.tabLoading
        this.strip.remove()
        this.status.remove()
    }
}
