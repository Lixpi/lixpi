import {
    type WorkspaceArtifact,
    type WorkspaceArtifactRequest,
} from '@lixpi/constants'
import { createDocumentHtml } from '@lixpi/ui-primitives/dom'
import {
    fileIcon,
    plusIcon,
    verticalTrippleDots,
    pencilIcon,
    trashBinIcon,
} from '@lixpi/ui-kit/svg'
import { WorkspaceTabs } from './workspace-tabs.ts'
import {
    type ProseMirrorJsonNode,
} from '@lixpi/prosemirror/shared/thread-doc'
import {
    type WorkspaceCanvasHost,
} from './workspace-canvas-host.ts'
import {
    type WorkspaceConversationController,
} from './workspace-conversation-controller.ts'
import {
    type WorkspaceConversationLayout,
} from './workspace-conversation-layout.ts'

type Mode = 'aiThreads' | 'artifacts'
type Selection = WorkspaceArtifact | null
const catalogError = 'Could not load workspace artifacts.'

export class WorkspaceBrowser {
    private readonly html
    private readonly documentPane: HTMLElement
    private readonly editorHost: HTMLElement
    private readonly heading: HTMLElement
    private readonly status: HTMLElement
    private readonly timer: number
    private readonly unsubscribe: () => void
    private readonly lifetime = new AbortController()
    private readonly tabs: WorkspaceTabs
    private editor?: { destroy: () => void }
    private selected: Selection = null
    private records: WorkspaceArtifact[] = []
    private page?: {
        mode: Mode
        list: HTMLElement
        error: HTMLElement
    }
    private request = 0
    private navigation = 0
    private navigating = false
    private busy = false
    private loading = false
    private listKey = ''
    private cardKey = ''
    private error = ''
    private editing = false
    private retryDeletion?: WorkspaceArtifact

    constructor(
        private readonly root: HTMLElement,
        private readonly host: WorkspaceCanvasHost,
        private readonly controller: WorkspaceConversationController,
        private readonly cards: HTMLElement,
        private readonly layout: WorkspaceConversationLayout,
        private readonly createCanvasDocument?: (title: string) => Promise<void>,
    ) {
        this.html = createDocumentHtml(root.ownerDocument)
        this.tabs = new WorkspaceTabs(
            root,
            item => this.select(item),
            this.host.settings?.aiChatThread.panelSwitch,
        )
        this.heading = this.html`<h2 className="workspace-document-name"></h2>` as HTMLElement
        this.status = this.html`<span role="status"></span>` as HTMLElement
        this.editorHost = this.html`<div className="workspace-document-body"></div>` as HTMLElement
        this.documentPane = this.html`
            <section
                className="workspace-artifact-document"
                aria-label="Workspace document"
                hidden
            >
                <header className="workspace-document-heading">
                    ${this.heading}${this.status}
                </header>
                ${this.editorHost}
            </section>
        ` as HTMLElement
        root.append(this.documentPane)
        this.unsubscribe = controller.onChange(this.render)
        this.timer = root.ownerDocument.defaultView!.setInterval(
            () => {
                if (
                    !root.ownerDocument.hidden
                    && (this.page || this.controller.current || this.selected)
                )
                    void this.refresh()
            },
            5000,
        )
        void this.refresh()
    }

    private button(
        label: string,
        action: () => void,
        className = 'workspace-browser-action',
    ): HTMLButtonElement {
        return this.html`
            <button
                type="button"
                className=${className}
                onclick=${action}
            >${label}</button>
        ` as HTMLButtonElement
    }

    private section(
        title: string,
        action: string,
        create: () => void,
    ): HTMLElement {
        return this.html`
            <div className="workspace-browser-section">
                <h3>${title}</h3>
                <button
                    type="button"
                    className="workspace-browser-icon-button"
                    aria-label=${action}
                    data-help-tooltip="aria-label"
                    onclick=${create}
                    innerHTML=${plusIcon}
                ></button>
            </div>
        ` as HTMLElement
    }

    private row(entry: WorkspaceArtifact): HTMLElement {
        const button = this.html`
            <button
                type="button"
                className="workspace-browser-open"
                data-artifact-id=${entry.id}
                aria-current=${String(this.selected?.id === entry.id)}
                onclick=${() => void this.select(entry)}
            >
                <span
                    className="workspace-browser-icon"
                    aria-hidden="true"
                    innerHTML=${fileIcon}
                ></span>
                <span className="workspace-browser-name">${entry.title}</span>
            </button>
        ` as HTMLButtonElement
        const row = this.html`<div className="workspace-browser-row">${button}</div>` as HTMLElement

        if (entry.deletionRequested) {
            const keep = this.button(
                'Keep',
                () => void this.mutate({
                    action: 'cancelDelete',
                    id: entry.id,
                }),
            )
            const confirm = this.button(
                'Confirm deletion',
                () => this.remove(entry),
                'workspace-browser-action workspace-browser-confirm',
            )
            row.append(this.html`<div className="workspace-browser-actions">${keep}${confirm}</div>` as HTMLElement)

            return row
        }

        const toggle = this.html`
            <button
                type="button"
                className="workspace-browser-icon-button workspace-browser-more"
                aria-label=${`Actions for ${entry.title}`}
                aria-expanded="false"
                innerHTML=${verticalTrippleDots}
            ></button>
        ` as HTMLButtonElement
        const rename = this.button('Rename', () => this.name(entry.kind, entry))
        const remove = this.button(
            'Delete',
            () => this.remove(entry),
            'workspace-browser-action workspace-browser-confirm',
        )
        rename.prepend(this.html`
            <span
                aria-hidden="true"
                innerHTML=${pencilIcon}
            ></span>
        ` as HTMLElement)
        remove.prepend(this.html`
            <span
                aria-hidden="true"
                innerHTML=${trashBinIcon}
            ></span>
        ` as HTMLElement)
        const menu = this.html`
            <div
                className="workspace-browser-menu"
                role="group"
                aria-label="Artifact actions"
                hidden
            >
                ${rename}${remove}
            </div>
        ` as HTMLElement
        // WebKit blurs the focused action before a pointer click on a button.
        // Keep focus inside the group until the click has run.
        row.addEventListener('mousedown', event => {
            if (
                !menu.hidden
                && (menu.contains(event.target as Node) || toggle.contains(event.target as Node))
            )
                event.preventDefault()
        })
        const collapse = () => {
            toggle.setAttribute('aria-expanded', 'false')
            menu.hidden = true
        }
        toggle.addEventListener('click', () => {
            if (!menu.hidden) {
                collapse()

                return
            }

            toggle.setAttribute('aria-expanded', 'true')
            menu.hidden = false
            const list = row.parentElement!
            const bounds = list.getBoundingClientRect()
            const target = row.getBoundingClientRect()
            const space = bounds.bottom - target.bottom
            menu.classList.toggle('opens-above', space < menu.offsetHeight && target.top - bounds.top > space)
            rename.focus({ preventScroll: true })
        })
        row.addEventListener('focusout', event => {
            if (!row.contains(event.relatedTarget as Node | null))
                collapse()
        })
        row.addEventListener('keydown', event => {
            if (
                event.key === 'Escape'
                && !menu.hidden
            ) {
                event.stopPropagation()
                collapse()
                toggle.focus()
            }
        })
        row.append(toggle, menu)

        return row
    }

    get mountedMode(): Mode | undefined {
        return this.page?.mode
    }

    mount(
        host: HTMLElement,
        mode: Mode,
    ): () => void {
        const list = this.html`<div className="workspace-browser-list"></div>` as HTMLElement
        const error = this.html`
            <p
                role="alert"
                hidden
            ></p>
        ` as HTMLElement
        const page = this.html`
            <section className="workspace-browser">
                ${error}${list}
            </section>
        ` as HTMLElement
        host.append(page)
        this.page = {
            mode,
            list,
            error,
        }
        this.editing = false
        this.listKey = ''
        this.render()

        if (mode === 'artifacts')
            void this.refresh()
        else
            void this.controller.refreshList()

        return () => {
            if (this.page?.list === list)
                this.page = undefined

            page.remove()
        }
    }

    private name(
        kind: WorkspaceArtifact['kind'],
        artifact?: WorkspaceArtifact,
    ): void {
        const input = this.html`
            <input
                type="text"
                aria-label=${`${kind} name`}
                maxlength="280"
                required
            />
        ` as HTMLInputElement
        input.value = artifact?.title ?? ''
        const createInside = this.createCanvasDocument
        const canvases = this.records.filter(item => item.kind === 'canvas' && !item.deletionRequested)
        const destination = !artifact
            && kind === 'document'
            && createInside
            && canvases.length
            ? this.html`
                <select aria-label="Document location">
                    <option value="">Standalone document</option>
                    ${canvases.map(item => this.html`<option value=${item.id}>Inside ${item.title}</option>`)}
                </select>
            ` as HTMLSelectElement
            : null
        const cancel = () => this.endEdit()
        const submit = this.button(artifact ? 'Rename' : 'Create', () => {
            if (!input.value.trim()) {
                input.focus()

                return
            }

            const title = input.value.trim()
            cancel()

            const canvas = canvases.find(item => item.id === destination?.value)

            if (
                canvas
                && createInside
            ) {
                void this.perform(async () => {
                    if (await this.open(canvas))
                        await createInside(title)
                })

                return
            }

            void this.mutate(
                artifact
                    ? {
                        action: 'rename',
                        kind,
                        id: artifact.id,
                        title,
                    }
                    : {
                        action: 'create',
                        kind,
                        title,
                        requestId: this.host.createId(),
                    },
            )
        })
        input.addEventListener('keydown', event => {
            if (event.key === 'Escape')
                cancel()
            else if (event.key === 'Enter')
                submit.click()
        })
        const form = this.html`
            <div className="workspace-browser-actions">
                <h3>${artifact ? 'Rename' : 'New'} ${kind}</h3>
                ${input}${destination}${submit}${this.button('Cancel', cancel)}
            </div>
        ` as HTMLElement
        this.editing = true
        this.page?.list.replaceChildren(form)
        input.focus()
        input.select()
    }

    private endEdit(): void {
        this.editing = false
        this.listKey = ''
        this.render()
    }

    private async perform(work: () => Promise<unknown>): Promise<void> {
        if (
            this.busy
            || this.lifetime.signal.aborted
        )
            return

        this.busy = true
        this.error = ''

        try {
            await work()
        } catch (error) {
            this.error = error instanceof Error ? error.message : 'Could not update the workspace.'
        } finally {
            this.busy = false
            this.render()
        }
    }

    private async refresh(): Promise<void> {
        if (
            this.loading
            || this.busy
        )
            return

        this.loading = true
        const request = ++this.request

        try {
            const result = await this.host.workspace.artifacts!({
                workspaceId: this.controller.workspaceId,
                action: 'list',
            })

            if (
                request !== this.request
                || this.lifetime.signal.aborted
            )
                return

            this.records = result.artifacts
            this.tabs.reconcile(this.records)

            if (this.error === catalogError)
                this.error = ''

            this.render()

            if (
                this.selected
                && !this.records.some(item => item.id === this.selected?.id)
            )
                this.close()
        } catch {
            if (request === this.request) {
                this.error = catalogError
                this.render()
            }
        } finally {
            this.loading = false
        }
    }

    private async mutate(request: Omit<WorkspaceArtifactRequest, 'workspaceId'>): Promise<void> {
        await this.perform(async () => {
            this.request += 1

            if (
                request.action === 'delete'
                && request.id === this.selected?.id
            )
                await this.open(null)

            if (this.lifetime.signal.aborted)
                return

            const result = await this.host.workspace.artifacts!({
                ...request,
                workspaceId: this.controller.workspaceId,
            })

            if (this.lifetime.signal.aborted)
                return

            if (request.action === 'delete')
                this.retryDeletion = undefined

            this.records = result.artifacts
            this.tabs.reconcile(this.records)
            this.render()

            if (
                request.action === 'create'
                && result.artifact
            )
                await this.open(result.artifact)
        })
    }

    private remove(artifact: WorkspaceArtifact): void {
        const message = artifact.kind === 'canvas'
            ? `Delete “${artifact.title}” and the documents inside it?`
            : `Delete “${artifact.title}”?`
        const cancel = this.button('Cancel', () => this.endEdit())
        const confirm = this.button(
            'Delete permanently',
            () => {
                this.endEdit()
                this.retryDeletion = artifact
                void this.mutate({
                    action: 'delete',
                    kind: artifact.kind,
                    id: artifact.id,
                    confirmed: true,
                })
            },
            'workspace-browser-action workspace-browser-confirm',
        )
        const prompt = this.html`
            <div
                role="group"
                aria-label="Confirm deletion"
            >
                <p>${message}</p>
                <div className="workspace-browser-actions">${cancel}${confirm}</div>
            </div>
        ` as HTMLElement
        prompt.addEventListener('keydown', event => {
            if (event.key === 'Escape')
                this.endEdit()
        })
        this.editing = true
        this.page?.list.replaceChildren(prompt)
        cancel.focus()
    }

    private async open(artifact: Selection): Promise<boolean> {
        if (this.lifetime.signal.aborted)
            return false

        const revision = ++this.navigation
        const current = () => revision === this.navigation && !this.lifetime.signal.aborted
        this.navigating = true
        this.error = ''
        this.tabs.begin(artifact)

        try {
            await this.host.workspace.openArtifact!(this.controller.workspaceId, artifact)

            return current() && this.host.workspace.activeArtifact?.()?.id === artifact?.id
        } finally {
            if (current()) {
                this.navigating = false
                this.tabs.finish(this.selected)
            }
        }
    }

    private async select(artifact: Selection): Promise<boolean> {
        const pending = this.open(artifact)
        const revision = this.navigation

        try {
            return await pending
        } catch {
            if (
                revision !== this.navigation
                || this.lifetime.signal.aborted
            )
                return false

            this.error = artifact ? `Could not open “${artifact.title}”. Try again.` : 'Could not return to chat. Try again.'

            if (
                this.selected
                && !this.page
            )
                this.tabs.report(this.error)

            this.layout.setArtifactOpen(
                Boolean(this.selected),
            )

            return false
        } finally {
            this.render()
        }
    }

    close = (): void => void this.select(null)

    private openConversation(id?: string): void {
        void this.perform(async () => {
            if (
                (this.selected || this.navigating)
                && !(await this.select(null))
            )
                return

            if (id)
                await this.controller.select(id)
            else
                await this.controller.create()
        })
    }

    sync(): void {
        const selected = this.host.workspace.activeArtifact?.() ?? null

        if (selected?.id === this.selected?.id)
            return

        this.editor?.destroy()
        this.editor = undefined
        this.editorHost.replaceChildren()
        this.status.textContent = ''
        this.selected = selected
        this.tabs.finish(selected)
        this.documentPane.hidden = selected?.kind !== 'document'

        if (selected)
            this.root.dataset.artifactKind = selected.kind
        else
            delete this.root.dataset.artifactKind

        this.layout.setArtifactOpen(
            Boolean(selected),
        )

        if (this.page?.mode === 'artifacts') {
            for (const button of this.page.list.querySelectorAll<HTMLButtonElement>('[data-artifact-id]'))
                button.setAttribute(
                    'aria-current',
                    String(button.dataset.artifactId === selected?.id),
                )
        }

        if (selected?.kind === 'document') {
            this.heading.textContent = selected.title
            const asset = this.host.assets.read(selected.id)
            const body = this.host.assets.readDocument(selected.id, 'content')

            if (
                !asset
                || !body
            )
                this.status.textContent = 'Document unavailable.'
            else
                this.editor = this.host.editors.mountAsset({
                    host: this.editorHost,
                    documentType: 'assetContent',
                    content: body.doc as ProseMirrorJsonNode,
                    signal: this.lifetime.signal,
                    onChange: () => {},
                    authority: {
                        assetId: selected.id,
                        organizationId: asset.organizationId,
                        workspaceId: this.controller.workspaceId,
                        role: 'content',
                        baseVersion: body.version,
                        onLeaseStateChange: state => {
                            if (selected.id === this.selected?.id)
                                this.status.textContent = state.readOnly ? 'Read only' : ''
                        },
                    },
                })
        }

        this.render()
    }

    private readonly render = (): void => {
        if (this.lifetime.signal.aborted)
            return

        const current = this.controller.current?.conversationAssetId
        const selected = this.selected?.id
        const items = this.records.filter(row => row.conversationAssetId && row.conversationAssetId === current)
        const cardKey = JSON.stringify([items, this.error])

        if (this.cardKey !== cardKey) {
            this.cardKey = cardKey
            this.cards.replaceChildren(
                ...items.map(
                    item => this.button(
                        `${item.kind === 'canvas' ? 'Canvas' : 'Document'} · ${item.title}`,
                        () => void this.select(item),
                        'workspace-artifact-card',
                    ),
                ),
            )

            if (
                this.error
                && !this.page
            )
                this.cards.append(this.html`<span role="alert">${this.error}</span>` as HTMLElement)
        }

        const active = this.records.find(row => row.id === selected)

        if (active?.kind === 'document')
            this.heading.textContent = active.title

        if (!this.page)
            return

        const {
            mode,
            list,
            error,
        } = this.page
        error.hidden = !this.error
        error.textContent = this.error
        const threads = this.controller.conversations.map(
            thread => ({
                id: thread.conversationAssetId,
                title: thread.title || 'New conversation',
                state: thread.run?.state,
                unread: this.controller.isUnread(thread),
            }),
        )
        const key = mode === 'artifacts'
            ? JSON.stringify(this.records)
            : JSON.stringify([selected, current, threads])

        if (
            this.editing
            || this.listKey === key
        )
            return

        this.listKey = key
        list.replaceChildren()

        if (mode === 'aiThreads') {
            list.append(
                this.section(
                    'Conversations',
                    'Start a conversation',
                    () => this.openConversation(),
                ),
            )

            for (const thread of threads) {
                const running = thread.state && !['completed', 'failed', 'stopped'].includes(thread.state)
                const button = this.button(
                    thread.title,
                    () => this.openConversation(thread.id),
                    'workspace-browser-open',
                )
                button.setAttribute(
                    'aria-current',
                    String(!selected && current === thread.id),
                )
                button.replaceChildren(this.html`<span className="workspace-browser-name">${thread.title}</span>` as HTMLElement)

                if (
                    running
                    || thread.unread
                )
                    button.append(this.html`<span className="workspace-browser-state">${running ? 'Working' : 'Unread'}</span>` as HTMLElement)

                list.append(button)
            }

            if (!threads.length)
                list.append(this.html`<p>No conversations yet.</p>` as HTMLElement)

            return
        }

        const retry = this.retryDeletion

        if (
            retry
            && !this.busy
            && !this.records.some(row => row.id === retry.id)
        )
            list.append(
                this.button(`Retry deletion of “${retry.title}”`, () => this.remove(retry)),
            )

        for (const kind of ['canvas', 'document'] as const) {
            const entries = this.records.filter(row => row.kind === kind)
            list.append(
                this.section(
                    kind === 'canvas' ? 'Canvases' : 'Documents',
                    `New ${kind}`,
                    () => this.name(kind),
                ),
            )

            if (!entries.length)
                list.append(this.html`<p>${kind === 'canvas' ? 'No canvases yet.' : 'No standalone documents yet.'}</p>` as HTMLElement)

            for (const entry of entries)
                list.append(
                    this.row(entry),
                )
        }
    }

    destroy(): void {
        this.lifetime.abort()
        this.unsubscribe()
        this.root.ownerDocument.defaultView!.clearInterval(this.timer)
        this.editor?.destroy()
        this.tabs.destroy()
        this.documentPane.remove()
        delete this.root.dataset.artifactKind
        this.cards.replaceChildren()
    }
}
