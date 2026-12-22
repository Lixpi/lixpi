import { createDocumentHtml } from '@lixpi/ui-primitives/dom'
import { createButton } from '@lixpi/ui-kit/components/button'
import {
    type CanvasState,
    type CompositionCanvasNode,
    type WorkspaceEdge,
} from '@lixpi/constants'
import {
    resolveCompositionConfiguration,
    validateCompositionConnection,
    type CompositionManifest,
    type CompositionPin,
} from '@lixpi/svg-shapes-library/compositions'
import { checkCompositionPortPayload } from '@lixpi/svg-shapes-library/composition-compatibility'

type Placement = {
    resolve: (
        pin: CompositionPin,
        signal: AbortSignal,
    ) => Promise<CompositionManifest>
    read: () => CanvasState
    place: (
        node: CompositionCanvasNode,
        edges: WorkspaceEdge[],
        signal: AbortSignal,
    ) => Promise<void>
}

const availablePosition = (
    state: CanvasState,
    edges: WorkspaceEdge[],
    dimensions: CompositionCanvasNode['dimensions'],
) => {
    const anchor = state.nodes.find(node => node.nodeId === edges[0]?.sourceNodeId)
    const {
        x,
        y,
        zoom,
    } = state.viewport
    const position = anchor
        ? {
            x: anchor.position.x + anchor.dimensions.width + 80,
            y: anchor.position.y,
        }
        : {
            x: (80 - x) / zoom,
            y: (144 - y) / zoom,
        }

    for (const node of [...state.nodes].sort((a, b) => a.position.y - b.position.y))
        if (
            position.x < node.position.x + node.dimensions.width
            && position.x + dimensions.width > node.position.x
            && position.y < node.position.y + node.dimensions.height
            && position.y + dimensions.height > node.position.y
        )
            position.y = node.position.y + node.dimensions.height + 40

    return position
}

type Selection = { kind: 'entry' } | {
    kind: 'revisions'
    revisions: number[]
}
type Audience = { kind: 'workspace' | 'public' } | {
    kind: 'selected'
    workspaceIds: string[]
}
type Entry = {
    bundled?: boolean
    entryId: string
    latestRevision: number
    summary: {
        name: string
        description: string
    }
}
type SearchResult = {
    items: Entry[]
    cursor?: string
}
type PruneImpact = {
    digest: string
    revisions: number[]
    removesEntry: boolean
    logicalBytes: number
    reclaimableBytes: number | null
    direct: unknown[]
    indirect: unknown[]
    unknowns: string[]
    images: unknown[]
    hasReferences: boolean
    runtime: {
        status: 'clear' | 'conflict' | 'unknown'
        conflicts: unknown[]
    }
}
type AudienceImpact = {
    digest: string
    entryVersion: number
    before: Audience
    after: Audience
    revisions: unknown[]
    addedWorkspaceIds: string[]
    removedWorkspaceIds: string[]
    losingAccess: unknown[]
    hasUndisclosedLosses: boolean
    blockedDependencies: unknown[]
}
export type CompositionManagementRequest =
    | {
        action: 'search'
        query: string
        cursor?: string
    }
    | {
        action: 'pruneImpact'
        entryId: string
        selection: Selection
    }
    | {
        action: 'prune'
        entryId: string
        selection: Selection
        digest: string
        force: boolean
        requestId: string
    }
    | {
        action: 'audienceImpact'
        entryId: string
        audience: Audience
    }
    | {
        action: 'visibility'
        entryId: string
        audience: Audience
        digest: string
        expectedVersion: number
        requestId: string
    }

export type CompositionManagementPort = (
    request: CompositionManagementRequest,
    signal: AbortSignal,
) => Promise<unknown>

export class WorkspaceCompositionManagement {
    readonly element: HTMLElement
    private readonly html: ReturnType<typeof createDocumentHtml>
    private readonly dialog: HTMLDialogElement
    private readonly openButton: HTMLButtonElement
    private readonly searchInput: HTMLInputElement
    private readonly results: HTMLElement
    private readonly status: HTMLElement
    private readonly editor: HTMLElement
    private readonly lifetime = new AbortController()
    private searchRequest?: AbortController
    private entryRequest?: AbortController
    private request?: AbortController

    constructor(
        document: Document,
        private readonly port: CompositionManagementPort,
        private readonly placement?: Placement,
    ) {
        this.html = createDocumentHtml(document)
        this.searchInput = this.html`<input type="search" />` as HTMLInputElement
        this.results = this.html`<ul className="workspace-composition-management-results"></ul>` as HTMLElement
        this.editor = this.html`<section aria-label="Entry management"></section>` as HTMLElement
        this.status = this.html`
            <p
                role="status"
                aria-live="polite"
            ></p>
        ` as HTMLElement
        this.openButton = createButton({
            document,
            label: 'Compositions',
            onClick: () => this.open(),
        }).element
        const close = createButton({
            document,
            label: 'Close',
            onClick: () => this.dialog.close(),
        }).element
        const search = createButton({
            document,
            label: 'Search',
            onClick: () => void this.search(),
        }).element
        this.dialog = this.html`
            <dialog
                className="workspace-composition-management-dialog"
                aria-label="Manage compositions"
            >
            <div className="workspace-composition-management-heading"><h2>Manage compositions</h2>${close}</div>
            <label>Search entries ${this.searchInput}</label>${search}
            ${this.status}${this.results}${this.editor}
        </dialog>
        ` as HTMLDialogElement
        this.element = this.html`<div className="workspace-composition-management">${this.openButton}${this.dialog}</div>` as HTMLElement
        this.dialog.addEventListener(
            'close',
            () => {
                this.searchRequest?.abort()
                this.entryRequest?.abort()
                this.request?.abort()
                this.openButton.focus()
            },
            { signal: this.lifetime.signal },
        )
        this.searchInput.addEventListener(
            'keydown',
            event => {
                if (event.key === 'Enter') {
                    event.preventDefault()
                    void this.search()
                }
            },
            { signal: this.lifetime.signal },
        )
    }

    private open(): void {
        this.dialog.showModal()
        this.searchInput.focus()
        void this.search()
    }

    private async search(cursor?: string): Promise<void> {
        this.searchRequest?.abort()
        const current = new AbortController()
        this.searchRequest = current
        this.status.textContent = 'Searching compositions…'

        if (!cursor) {
            this.results.replaceChildren()
            this.entryRequest?.abort()
            this.request?.abort()
            this.editor.replaceChildren()
        }

        try {
            const page = (await this.port(
                {
                    action: 'search',
                    query: this.searchInput.value,
                    cursor,
                },
                current.signal,
            )) as SearchResult

            if (current.signal.aborted)
                return

            for (const entry of page.items) {
                const button = createButton({
                    label: `${entry.summary.name} (${entry.entryId})`,
                    onClick: () => this.select(entry),
                }).element
                this.results.append(this.html`<li>${button}<span>Latest revision ${entry.latestRevision}</span></li>` as HTMLElement)
            }

            if (page.cursor) {
                const more = createButton({
                    label: 'More results',
                    onClick: () => {
                        more.remove()
                        void this.search(page.cursor)
                    },
                }).element
                this.results.append(more)
            }

            this.status.textContent = `${this.results.querySelectorAll('li').length} entries shown.`
        } catch (error) {
            this.error(error, current.signal)
        }
    }

    private async preparePlacement(
        entry: Entry,
        container: HTMLElement,
        signal: AbortSignal,
        placement: Placement,
    ): Promise<void> {
        const pin = {
            entryId: entry.entryId,
            revision: entry.latestRevision,
        }
        const manifest = await placement.resolve(pin, signal)
        signal.throwIfAborted()

        if (
            manifest.pin.entryId !== pin.entryId
            || manifest.pin.revision !== pin.revision
        )
            throw new Error('Composition revision unavailable.')

        const config = this.html`<textarea rows="5"></textarea>` as HTMLTextAreaElement
        config.value = JSON.stringify(
            manifest.examples[0]?.configuration ?? {},
            null,
            2,
        )
        const inputs = manifest.ports.filter(port => port.direction === 'input')
        const state = placement.read()
        const sources = inputs.length ? state.nodes.filter(node => node.type === 'composition') : []
        const lookup = new Map<string, Promise<CompositionManifest | undefined>>()
        const manifests = await Promise.all(
            sources.map(node => {
                const sourcePin = node.composition.pin
                const key = JSON.stringify(sourcePin)

                if (!lookup.has(key))
                    lookup.set(
                        key,
                        placement.resolve(sourcePin, signal).catch(() => undefined),
                    )

                return lookup.get(key)
            }),
        )
        signal.throwIfAborted()
        const controls = inputs.map(target => {
            const required = manifest.requiredInputs?.includes(target.id)
            const select = this.html`<select><option value="">No connection</option></select>` as HTMLSelectElement
            select.required = !!required
            const choices = sources.flatMap((node, index) => {
                const sourceManifest = manifests[index]

                if (!sourceManifest)
                    return []

                return sourceManifest.ports.filter(
                    source => source.direction === 'output' && !validateCompositionConnection({
                        source,
                        target,
                        sourceConnections: state.edges.filter(edge => edge.sourceNodeId === node.nodeId && edge.sourcePortId === source.id).length,
                        targetConnections: 0,
                    }).length && checkCompositionPortPayload({
                        sourceManifest,
                        source,
                        targetManifest: manifest,
                        target,
                    }).status === 'compatible',
                ).map(
                    source => ({
                        node,
                        source,
                        name: sourceManifest.name,
                    }),
                )
            })

            for (const {
                node,
                source,
                name,
            } of choices)
                select.append(this.html`<option>${name} · ${node.nodeId} · ${source.id}</option>` as HTMLOptionElement)

            const label = this.html`<label>${target.id} (${target.dataType}) ${required ? 'required' : ''} ${select}</label>` as HTMLElement

            return {
                target,
                select,
                choices,
                label,
            }
        })
        const save = async () => {
            const configuration = resolveCompositionConfiguration(
                manifest,
                JSON.parse(config.value),
            )
            const nodeId = crypto.randomUUID()
            const current = placement.read()
            const edges: WorkspaceEdge[] = []

            for (const {
                target,
                select,
                choices,
            } of controls) {
                const choice = choices[select.selectedIndex - 1]

                if (!choice) {
                    if (select.required)
                        throw new Error(`Connect a compatible source to ${target.id} first.`)

                    continue
                }

                const {
                    node,
                    source,
                } = choice
                const live = current.nodes.find(candidate => candidate.nodeId === node.nodeId)

                if (
                    live?.type !== 'composition'
                    || live.composition.pin.entryId !== node.composition.pin.entryId
                    || live.composition.pin.revision !== node.composition.pin.revision
                    || (!source.multiple && [...current.edges, ...edges].some(
                        edge => edge.sourceNodeId === node.nodeId && edge.sourcePortId === source.id,
                    ))
                )
                    throw new Error(`Source unavailable for ${target.id}. Select another output.`)

                edges.push({
                    edgeId: crypto.randomUUID(),
                    sourceNodeId: node.nodeId,
                    sourcePortId: source.id,
                    targetNodeId: nodeId,
                    targetPortId: target.id,
                    sourceHandle: 'right',
                    targetHandle: 'left',
                    pathType: 'bezier',
                })
            }

            const dimensions = {
                width: 340,
                height: 360,
            }
            await placement.place(
                {
                    nodeId,
                    type: 'composition',
                    composition: {
                        pin,
                        configuration,
                    },
                    dimensions,
                    position: availablePosition(
                        current,
                        edges,
                        dimensions,
                    ),
                },
                edges,
                signal,
            )

            if (!signal.aborted)
                this.dialog.close()
        }
        const add = createButton({
            document: container.ownerDocument,
            label: 'Add to canvas',
            onClick: async () => {
                add.disabled = true

                try {
                    await save()
                } catch (error) {
                    this.error(error, signal)
                } finally {
                    add.disabled = false
                }
            },
        }).element
        container.replaceChildren(
            this.html`
                <fieldset><legend>Revision ${entry.latestRevision}</legend><label>Configuration (JSON) ${config}</label>${controls.map(
                    control => control.label,
                )}${add}</fieldset>
            ` as HTMLElement,
        )
    }

    private select(entry: Entry): void {
        this.entryRequest?.abort()
        this.request?.abort()
        this.entryRequest = new AbortController()
        const signal = this.entryRequest.signal
        const placement = this.html`<div></div>` as HTMLElement
        const header = this.html`<div><h3>${entry.summary.name}</h3><p>${entry.summary.description}</p>${placement}</div>` as HTMLElement

        const loadPlacement = async () => {
            try {
                if (this.placement)
                    await this.preparePlacement(
                        entry,
                        placement,
                        signal,
                        this.placement,
                    )
            } catch (error) {
                this.error(error, signal)
            }
        }
        void loadPlacement()

        if (entry.bundled) {
            this.editor.replaceChildren(header)

            return
        }

        const selection = this.html`<select><option value="revisions">Selected revisions</option><option value="entry">Whole entry</option></select>` as HTMLSelectElement
        const revisions = this.html`<input type="text" />` as HTMLInputElement
        revisions.value = String(entry.latestRevision)
        const audienceKind = this.html`
            <select><option value="workspace">Workspace</option><option value="selected">Selected workspaces</option><option value="public">Public</option></select>
        ` as HTMLSelectElement
        const workspaces = this.html`<input type="text" />` as HTMLInputElement
        const report = this.html`<section aria-label="Impact preview"></section>` as HTMLElement
        const prune = createButton({
            label: 'Preview deletion impact',
            onClick: () => {
                const values = revisions.value.split(',').map(
                    value => Number(
                        value.trim(),
                    ),
                )

                if (
                    selection.value !== 'entry'
                    && (!values.length || values.some(value => !Number.isSafeInteger(value) || value < 1))
                ) {
                    this.status.textContent = 'Enter valid revision numbers separated by commas.'

                    return
                }

                void this.pruneImpact(
                    entry.entryId,
                    selection.value === 'entry' ? { kind: 'entry' } : {
                        kind: 'revisions',
                        revisions: [...new Set(values)],
                    },
                    report,
                )
            },
        }).element
        const visibility = createButton({
            label: 'Preview audience change',
            onClick: () => {
                const kind = audienceKind.value as Audience['kind']
                const audience: Audience = kind === 'selected'
                ? {
                    kind,
                    workspaceIds: [...new Set(
                        workspaces.value.split(',').map(value => value.trim()).filter(Boolean),
                    )],
                }
                : { kind }

                void this.audienceImpact(
                    entry.entryId,
                    audience,
                    report,
                )
            },
        }).element

        for (const control of [selection, revisions, audienceKind, workspaces])
            control.addEventListener(
                'input',
                () => {
                    this.request?.abort()
                    report.replaceChildren()
                },
                { signal },
            )

        this.editor.replaceChildren(
            this.html`
                <div>
                ${header}
                <fieldset><legend>Prune revisions</legend><label>Selection ${selection}</label><label>Revision numbers ${revisions}</label>${prune}</fieldset>
                <fieldset><legend>Change visibility for the entire retained history</legend><label>Audience ${audienceKind}</label><label>Workspace IDs (comma-separated) ${workspaces}</label>${visibility}</fieldset>
                ${report}
            </div>
            ` as HTMLElement,
        )
        selection.focus()
    }

    private async pruneImpact(
        entryId: string,
        selection: Selection,
        report: HTMLElement,
    ): Promise<void> {
        this.request?.abort()
        const request = new AbortController()
        this.request = request
        report.textContent = 'Checking deletion impact…'

        try {
            const impact = (await this.port(
                {
                    action: 'pruneImpact',
                    entryId,
                    selection,
                },
                request.signal,
            )) as PruneImpact

            if (request.signal.aborted)
                return

            const details = this.html`
                <pre>${JSON.stringify(
                    {
                        revisions: impact.revisions,
                        direct: impact.direct,
                        indirect: impact.indirect,
                        runtime: impact.runtime,
                        unknowns: impact.unknowns,
                        images: impact.images,
                    },
                    null,
                    2,
                )}</pre>
            ` as HTMLElement
            const blocked = impact.runtime.status !== 'clear'
            const confirm = createButton({
                label: impact.hasReferences ? 'Force delete referenced revisions' : 'Confirm deletion',
                disabled: blocked,
                onClick: () => void this.commit(
                    {
                        action: 'prune',
                        entryId,
                        selection,
                        digest: impact.digest,
                        force: impact.hasReferences,
                        requestId: crypto.randomUUID(),
                    },
                    report,
                ),
            }).element
            report.replaceChildren(
                this.html`
                    <div>
                    <h4>Deletion impact</h4>
                    <p>${impact.removesEntry ? 'The whole entry will be removed.' : 'Selected revisions will be removed.'} Logical bytes ${impact.logicalBytes}. Reclaimable bytes ${impact.reclaimableBytes ?? 'unknown'}.</p>
                    ${details}
                    ${blocked
                        ? this.html`<p>Deletion is blocked. Resolve the listed deployment or job conflicts and check impact again.</p>`
                        : impact.hasReferences
                            ? this.html`<p>Existing ordinary references can be broken. Force deletion requires explicit authorization.</p>`
                            : null}
                    ${confirm}
                </div>
                ` as HTMLElement,
            )
        } catch (error) {
            if (!request.signal.aborted)
                report.textContent = error instanceof Error ? error.message : 'Could not check impact.'
        }
    }

    private async audienceImpact(
        entryId: string,
        audience: Audience,
        report: HTMLElement,
    ): Promise<void> {
        this.request?.abort()
        const request = new AbortController()
        this.request = request
        report.textContent = 'Checking audience impact…'

        try {
            const impact = (await this.port(
                {
                    action: 'audienceImpact',
                    entryId,
                    audience,
                },
                request.signal,
            )) as AudienceImpact

            if (request.signal.aborted)
                return

            const confirm = createButton({
                label: 'Confirm audience change',
                disabled: impact.blockedDependencies.length > 0,
                onClick: () => void this.commit(
                    {
                        action: 'visibility',
                        entryId,
                        audience,
                        digest: impact.digest,
                        expectedVersion: impact.entryVersion,
                        requestId: crypto.randomUUID(),
                    },
                    report,
                ),
            }).element
            report.replaceChildren(
                this.html`
                    <div>
                    <h4>Audience impact</h4><p>This audience applies to ${impact.revisions.length} retained revisions.</p>
                    <pre>${JSON.stringify(
                        impact,
                        null,
                        2,
                    )}</pre>${confirm}
                </div>
                ` as HTMLElement,
            )
        } catch (error) {
            if (!request.signal.aborted)
                report.textContent = error instanceof Error ? error.message : 'Could not check audience.'
        }
    }

    private async commit(
        action: CompositionManagementRequest,
        report: HTMLElement,
    ): Promise<void> {
        this.request?.abort()
        const request = new AbortController()
        this.request = request
        report.textContent = 'Submitting confirmed change…'

        try {
            await this.port(action, request.signal)

            if (!request.signal.aborted) {
                await this.search()
                this.status.textContent = 'Composition change completed.'
            }
        } catch (error) {
            if (!request.signal.aborted)
                report.textContent = `${error instanceof Error ? error.message : 'Change failed.'} Check impact again before retrying.`
        }
    }

    private error(
        error: unknown,
        signal: AbortSignal,
    ): void {
        if (!signal.aborted)
            this.status.textContent = error instanceof Error ? error.message : 'Registry unavailable.'
    }

    destroy(): void {
        this.lifetime.abort()
        this.searchRequest?.abort()
        this.entryRequest?.abort()
        this.request?.abort()
        this.dialog.close()
        this.element.remove()
    }
}
