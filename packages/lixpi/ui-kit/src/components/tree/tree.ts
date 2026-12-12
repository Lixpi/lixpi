import { createDocumentHtml } from '@lixpi/ui-primitives/dom'

export type TreeItem = {
    id: string
    label: string
    iconUrl?: string
    children?: TreeItem[]
}
export type TreeOptions = {
    document: Document
    label: string
    items: TreeItem[]
    selected: string
    expanded?: string[]
    onSelect: (id: string) => void
}

export class Tree {
    readonly element: HTMLElement
    private readonly expanded: Set<string>
    private selected: string
    private focusId: string

    constructor(private readonly options: TreeOptions) {
        const html = createDocumentHtml(options.document)
        this.element = html`
            <div
                role="tree"
                aria-label=${options.label}
                className="ui-tree"
            ></div>
        ` as HTMLElement
        this.selected = options.selected
        this.focusId = options.selected
        this.expanded = new Set(options.expanded)
        this.render(false)
    }

    private render(focus: boolean): void {
        const html = createDocumentHtml(this.options.document)
        const rows: HTMLElement[] = []
        const visit = (
            items: TreeItem[],
            level: number,
            parent?: string,
        ): void => {
            for (const [index, item] of items.entries()) {
                const branch = Boolean(item.children?.length)
                const open = this.expanded.has(item.id)
                const row = html`
                    <div
                        className="ui-tree-row"
                        role="treeitem"
                        aria-label=${item.label}
                        aria-level=${level}
                        aria-posinset=${index + 1}
                        aria-setsize=${items.length}
                        aria-selected=${String(this.selected === item.id)}
                        aria-expanded=${branch ? String(open) : null}
                    >
                    <span
                        aria-hidden="true"
                        className="ui-tree-disclosure"
                    ></span>${
                        item.iconUrl ? html`
                            <img
                                className="ui-tree-icon"
                                src=${item.iconUrl}
                                alt=""
                                width="20"
                                height="20"
                                loading="lazy"
                            />
                        ` : ''
                    }<span>${item.label}</span>
                </div>
                ` as HTMLElement
                row.style.setProperty(
                    '--tree-depth',
                    String(level - 1),
                )
                row.tabIndex = this.focusId === item.id ? 0 : -1
                const toggle = () => {
                    if (open)
                        this.expanded.delete(item.id)
                    else
                        this.expanded.add(item.id)

                    this.render(true)
                }
                const select = () => {
                    this.selected = item.id
                    this.render(true)
                    this.options.onSelect(item.id)
                }
                row.onfocus = () => {
                    this.focusId = item.id

                    for (const sibling of rows)
                        sibling.tabIndex = sibling === row ? 0 : -1
                }
                row.onclick = event => {
                    this.focusId = item.id

                    if (
                        branch
                        && (event.target as Element).closest('.ui-tree-disclosure')
                    )
                        toggle()
                    else
                        select()
                }
                row.onkeydown = event => {
                    const position = rows.indexOf(row)

                    switch (event.key) {
                        case 'ArrowDown':
                            rows[position + 1]?.focus()

                            break
                        case 'ArrowUp':
                            rows[position - 1]?.focus()

                            break
                        case 'Home':
                            rows[0]?.focus()

                            break
                        case 'End':
                            rows.at(-1)?.focus()

                            break
                        case 'ArrowRight':
                            if (
                                branch
                                && !open
                            )
                                toggle()
                            else if (branch)
                                rows[position + 1]?.focus()

                            break
                        case 'ArrowLeft':
                            if (
                                branch
                                && open
                            )
                                toggle()
                            else
                                rows.find(candidate => candidate.dataset.treeId === parent)?.focus()

                            break
                        case 'Enter':
                        case ' ':
                            select()

                            break
                        default:
                            return
                    }

                    event.preventDefault()
                }
                row.dataset.treeId = item.id
                rows.push(row)

                if (
                    branch
                    && open
                )
                    visit(
                        item.children!,
                        level + 1,
                        item.id,
                    )
            }
        }
        visit(this.options.items, 1)

        if (
            !rows.some(row => row.tabIndex === 0)
            && rows[0]
        )
            rows[0].tabIndex = 0

        this.element.replaceChildren(...rows)

        if (focus)
            rows.find(row => row.tabIndex === 0)?.focus()
    }

    destroy(): void {
        this.element.replaceChildren()
        this.element.remove()
    }
}
