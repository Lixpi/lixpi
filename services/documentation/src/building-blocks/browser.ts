import { documentationAuth } from '../auth.ts'
import {
    WorkspaceCatalogClient,
    blockMetadata,
    blockScope,
    type BlockMetadata,
    type DocumentationAccount,
} from './registry.ts'
import { scopeControl } from './scope.ts'
import { blockFacts } from './details.ts'
import { createButton } from '@lixpi/ui-kit/components/button'
import { createTextInput } from '@lixpi/ui-kit/components/text-input'
import { createPureDropdown } from '@lixpi/ui-kit/components/dropdown'
import '@lixpi/ui-kit/styles/button'
import '@lixpi/ui-kit/styles/text-input'
import '@lixpi/ui-kit/styles/dropdown'
import './browser.scss'
import { html } from '@lixpi/ui-primitives/dom'
import {
    type ShapeRegistryClient,
} from '@lixpi/svg-shapes-library'
import { PublicCompositionClient } from '@lixpi/svg-shapes-library/public-composition-client'
import {
    compositionPinKey,
    type CompositionManifest,
    type CompositionSummary,
} from '@lixpi/svg-shapes-library/compositions'
import { compareCompositionRevisions } from '@lixpi/svg-shapes-library/composition-compatibility'
import { CompositionView } from '@lixpi/canvas-components/nodes/composition'
import {
    documentationCompositionHost,
    documentationShapeClient,
    documentationPublicCompositionClient,
} from '../shapes/compositions.ts'

export const mountBuildingBlocks = (host: HTMLElement) => {
    const browser = new CompositionBrowser(
        documentationShapeClient(),
        documentationPublicCompositionClient(),
        documentationAuth,
    )
    host.append(browser.element)

    return {
        frames: [],
        destroy: () => browser.destroy(),
    }
}

const choice = (
    label: string,
    options: {
        title: string
        value: string
    }[],
    initial: string,
    signal: AbortSignal,
    change: (value: string) => void,
) => {
    let value = initial
    const control = createPureDropdown({
        id: label.toLowerCase().replaceAll(' ', '-'),
        triggerLabel: label,
        selectedValue: options.find(option => option.value === initial) ?? options[0]!,
        options,
        renderTitleForSelectedValue: true,
        mountToBody: true,
        onSelect: option => {
            value = option.value
            change(value)
        },
    })
    signal.addEventListener(
        'abort',
        () => control.destroy(),
        { once: true },
    )

    return {
        element: control.dom,
        get value() { return value },
    }
}

const category = (entry: CompositionSummary): string => {
    if (entry.lifecycles.length)
        return entry.lifecycles.map(kind => (kind === 'job' ? 'Background job' : 'Persistent service')).join(' · ')

    if (entry.operations.length)
        return 'Workflow'

    if (entry.tags.includes('architecture'))
        return 'Service node'

    if (entry.ports.length)
        return 'Connected node'

    return entry.tags.includes('custom-interface') ? 'Interactive interface' : 'Canvas node'
}

export class CompositionBrowser {
    readonly element: HTMLElement
    private readonly thumbnails = new Set<CompositionView>()
    private readonly thumbnailArtwork = new Map<string, string>()
    private readonly previews = new Map<Element, () => void>()
    private readonly observer = typeof IntersectionObserver === 'function'
        ? new IntersectionObserver(
            entries => {
                for (const entry of entries) {
                    if (!entry.isIntersecting)
                        continue

                    this.observer?.unobserve(entry.target)
                    this.previews.get(entry.target)?.()
                    this.previews.delete(entry.target)
                }
            },
            { rootMargin: '200px' },
        )
        : undefined
    private previewRequest = new AbortController()
    private readonly gallery = document.createElement('div')
    private readonly back = createButton({
        label: 'Back to all blocks',
        variant: 'secondary',
        size: 'x-small',
    }).element
    private origin?: HTMLButtonElement
    private readonly lifetime = new AbortController()
    private readonly search = createTextInput({
        type: 'search',
        placeholder: 'Search by name or tag',
    })
    private readonly lifecycle = choice(
        'Lifecycle',
        [
            {
                title: 'All blocks',
                value: '',
            },
            {
                title: 'Job',
                value: 'job',
            },
            {
                title: 'Service',
                value: 'service',
            },
        ],
        '',
        this.lifetime.signal,
        () => void this.load(),
    )
    private readonly status = html`
        <p
            role="status"
            aria-live="polite"
        ></p>
    ` as HTMLElement
    private readonly results = html`<ul className="composition-browser-results"></ul>` as HTMLUListElement
    private readonly details = html`
        <section
            className="composition-browser-details"
            aria-label="Block details"
        ></section>
    ` as HTMLElement
    private request?: AbortController
    private detailRequest?: AbortController
    private views: CompositionView[] = []
    private readonly session = html`<div className="block-session"></div>` as HTMLElement
    private readonly sessionStatus = html`<p role="alert"></p>` as HTMLElement
    private readonly artwork = new Map<string, string>()

    constructor(
        private readonly bundledClient: ShapeRegistryClient,
        private readonly publicClient?: PublicCompositionClient,
        private readonly account?: DocumentationAccount,
    ) {
        const refresh = createButton({
            label: 'Refresh',
            variant: 'secondary',
        }).element
        this.element = html`
            <section className="composition-browser">
                <div className="block-browser-heading">
                    <h1>Building Blocks</h1>
                    ${this.session}
                </div>
                ${this.sessionStatus}
                <p>Canvas nodes, interfaces and workflows. Open one to try it and see what it connects to or runs.</p>
                <div className="composition-browser-controls">
                    <label>Search blocks ${this.search.element}</label>
                    <div>Included workload ${this.lifecycle.element}</div>
                    ${refresh}
                </div>
                ${this.status}
                ${this.results}
                ${this.details}
            </section>
        ` as HTMLElement
        const options = { signal: this.lifetime.signal }
        this.gallery.append(...Array.from(this.element.children).filter(child => child !== this.details))
        this.element.prepend(this.gallery)
        this.details.hidden = true
        this.back.addEventListener(
            'click',
            () => {
                this.clearDetails()
                this.details.hidden = true
                this.gallery.hidden = false
                this.origin?.focus()
            },
            options,
        )
        this.search.element.addEventListener(
            'input',
            () => void this.load(),
            options,
        )
        refresh.addEventListener(
            'click',
            () => void this.load(),
            options,
        )

        if (account) {
            const unsubscribe = account.subscribe(() => {
                this.renderAccount()
                void this.load()
            })
            this.lifetime.signal.addEventListener(
                'abort',
                unsubscribe,
                { once: true },
            )
            this.renderAccount()
        }

        void this.load()
    }

    private renderAccount(): void {
        const { account } = this

        if (!account)
            return

        const signedIn = account.isSignedIn()
        this.sessionStatus.textContent = ''
        const toggle = createButton({
            label: signedIn ? 'Sign out' : 'Sign in to see workspace blocks',
            variant: 'secondary',
            size: 'x-small',
            onClick: async () => {
                toggle.disabled = true

                try {
                    if (signedIn)
                        await account.signOut()
                    else
                        await account.signIn()
                } catch {
                    this.sessionStatus.textContent = signedIn ? 'Could not sign out. Try again.' : 'Could not sign in. Try again.'
                    toggle.disabled = false
                }
            },
        }).element
        this.session.replaceChildren(toggle)
    }

    private async load(message = ''): Promise<void> {
        this.request?.abort()
        const request = new AbortController()
        this.request = request
        this.clearThumbnails()
        this.results.replaceChildren()
        this.origin = undefined
        this.clearDetails()
        this.details.hidden = true
        this.gallery.hidden = false
        this.status.textContent = 'Searching blocks…'

        const clients: ShapeRegistryClient[] = []

        if (this.account?.isSignedIn())
            clients.push(
                new WorkspaceCatalogClient(this.account),
            )

        if (this.publicClient)
            clients.push(this.publicClient)

        clients.push(this.bundledClient)
        const failures: string[] = []
        const shown = new Set<string>()

        for (const client of clients) {
            const cursors = new Set<string>()
            let cursor: string | undefined

            try {
                do {
                    const result = await client.searchCompositions(
                        {
                            text: this.search.getValue().replace(/^service node$/iu, 'service-card'),
                            ...(this.lifecycle.value ? { lifecycle: this.lifecycle.value as 'job' | 'service' } : {}),
                            cursor,
                        },
                        request.signal,
                    )

                    if (request.signal.aborted)
                        return

                    if (
                        'bundledUnavailable' in result
                        && result.bundledUnavailable
                    )
                        failures.push('Built-in blocks unavailable. Refresh to try again.')

                    for (const entry of result.entries) {
                        if (shown.has(entry.pin.entryId))
                            continue

                        shown.add(entry.pin.entryId)
                        const reader = client instanceof WorkspaceCatalogClient ? client.forEntry(
                            blockMetadata(entry),
                        ) : client
                        this.results.append(
                            this.row(entry, reader),
                        )
                    }

                    cursor = result.cursor

                    if (cursor) {
                        if (cursors.has(cursor))
                            throw new Error('Repeated catalog page')

                        cursors.add(cursor)
                    }
                } while (cursor)

                break
            } catch {
                if (request.signal.aborted)
                    return

                failures.push(
                    client instanceof WorkspaceCatalogClient
                        ? 'Workspace blocks unavailable. Refresh or sign in again.'
                        : client instanceof PublicCompositionClient
                            ? 'Public publications unavailable.'
                            : 'Bundled blocks unavailable.',
                )
            }
        }

        const count = this.results.childElementCount
        const summary = !count
            ? 'No matching blocks. Try another search or workload.'
            : count === 1
                ? '1 block shown.'
                : `${count} blocks shown.`
        this.status.textContent = [message, summary, ...failures].filter(Boolean).join(' ')
    }

    private row(
        entry: CompositionSummary,
        client: ShapeRegistryClient,
    ): HTMLElement {
        const button = createButton({
            label: 'View block',
            ariaLabel: `View block ${entry.name}`,
            variant: 'secondary',
            size: 'x-small',
            onClick: () => {
                this.origin = button
                this.gallery.hidden = true
                this.details.hidden = false
                this.element.scrollTop = 0
                void this.open(
                    client,
                    entry.pin.entryId,
                    entry.pin.revision,
                    blockMetadata(entry),
                )
            },
        }).element
        const image = html`
            <div
                className="block-sample"
                aria-hidden="true"
            ></div>
        ` as HTMLElement
        image.inert = true
        const meta = html`<span>Revision ${entry.pin.revision}</span>` as HTMLElement
        const title = entry.name
        const card = html`
            <li className="block-card">
                ${image}
                <div className="block-copy">
                    <small>${category(entry)}</small>
                    <h2>${title}</h2>
                    <div className="block-scope">${blockScope(
                        blockMetadata(entry),
                    )}</div>
                    <p>${entry.description}</p>
                    <footer>${meta}${button}</footer>
                </div>
            </li>
        ` as HTMLElement

        const showPreview = () => void this.renderPreview(
            client,
            entry,
            image,
            meta,
            this.previewRequest.signal,
        )

        if (
            this.observer
            && this.results.childElementCount >= 12
        ) {
            this.previews.set(image, showPreview)
            this.observer.observe(image)
        } else
            showPreview()

        return card
    }

    private async renderPreview(
        client: ShapeRegistryClient,
        entry: CompositionSummary,
        image: HTMLElement,
        meta: HTMLElement,
        signal: AbortSignal,
    ): Promise<void> {
        try {
            const graph = await client.resolveComposition(entry.pin, signal)

            if (signal.aborted)
                return

            const manifest = graph.manifests.get(
                compositionPinKey(graph.root),
            )!
            const example = manifest.examples[0]
            meta.textContent = [manifest.provenance?.publisher, `Revision ${entry.pin.revision}`].filter(Boolean).join(' · ')

            if (!example) {
                image.textContent = category(entry)

                return
            }

            if (client instanceof PublicCompositionClient)
                await this.loadArtwork(
                    client,
                    graph,
                    signal,
                    this.thumbnailArtwork,
                )

            if (signal.aborted)
                return

            const view = new CompositionView({
                document,
                manifest,
                configuration: example.configuration,
                inputs: example.inputs,
                host: documentationCompositionHost(
                    client,
                    () => graph,
                    this.thumbnailArtwork,
                ),
            })
            this.thumbnails.add(view)
            image.replaceChildren(view.element)
        } catch {
            if (!signal.aborted)
                image.textContent = 'Preview unavailable'
        }
    }

    private clearThumbnails(): void {
        this.observer?.disconnect()
        this.previews.clear()
        this.previewRequest.abort()
        this.previewRequest = new AbortController()
        this.thumbnails.forEach(view => view.destroy())
        this.thumbnails.clear()

        for (const url of this.thumbnailArtwork.values())
            URL.revokeObjectURL(url)

        this.thumbnailArtwork.clear()
    }

    private clearDetails(): void {
        this.detailRequest?.abort()
        this.views.forEach(view => view.destroy())
        this.views = []

        for (const url of this.artwork.values())
            URL.revokeObjectURL(url)

        this.artwork.clear()
        this.details.replaceChildren()
    }

    private async open(
        client: ShapeRegistryClient,
        entryId: string,
        revision: number,
        metadata: BlockMetadata,
    ): Promise<void> {
        this.clearDetails()
        const request = new AbortController()
        this.detailRequest = request
        this.details.replaceChildren(this.back, 'Loading block revision…')

        try {
            const [history, graph] = await Promise.all([
                client.compositionHistory(entryId, request.signal),
                client.resolveComposition(
                    {
                        entryId,
                        revision,
                    },
                    request.signal,
                ),
            ])

            if (request.signal.aborted)
                return

            const manifest = graph.manifests.get(
                compositionPinKey(graph.root),
            )!
            const revisions = history.revisions.map(
                candidate => ({
                    title: String(candidate.revision),
                    value: String(candidate.revision),
                }),
            )
            const versions = choice(
                'Revision',
                revisions,
                String(revision),
                request.signal,
                value => void this.open(
                    client,
                    entryId,
                    Number(value),
                    metadata,
                ),
            )
            const comparison = html`<p role="status"></p>` as HTMLElement
            const compare = choice(
                'Compare with revision',
                [
                    {
                        title: 'Select revision',
                        value: '',
                    },
                    ...revisions.filter(item => item.value !== String(revision)),
                ],
                '',
                request.signal,
                async selected => {
                    if (!selected) {
                        comparison.textContent = ''

                        return
                    }

                    try {
                        const other = await client.composition(
                            {
                                entryId,
                                revision: Number(selected),
                            },
                            { signal: request.signal },
                        )

                        if (
                            !request.signal.aborted
                            && compare.value === selected
                        )
                            comparison.textContent = this.compare(manifest, other)
                    } catch {
                        if (
                            !request.signal.aborted
                            && compare.value === selected
                        )
                            comparison.textContent = 'Revision comparison unavailable.'
                    }
                },
            )

            const preview = html`<section><h4>Examples</h4></section>` as HTMLElement

            for (const example of manifest.examples) {
                const view = new CompositionView({
                    document,
                    manifest,
                    configuration: example.configuration,
                    inputs: example.inputs,
                    host: documentationCompositionHost(
                        client,
                        () => graph,
                        this.artwork,
                    ),
                })
                this.views.push(view)
                preview.append(html`<h5>${example.name}</h5>` as HTMLElement, view.element)
            }

            this.details.replaceChildren(
                html`
                    <div>
                    ${this.back}
                    <h1>${manifest.name}</h1>
                    <p className="block-scope">${blockScope(metadata)}</p>
                    ${client instanceof WorkspaceCatalogClient
                        && metadata.canMakeGlobal
                        ? scopeControl(
                            client,
                            entryId,
                            metadata,
                            request.signal,
                            () => void this.load(`${manifest.name} is now global in ${metadata.organizationName}.`),
                        )
                        : null}
                    <p>${manifest.description}</p>
                    <p>Published revision ${revision} · ${manifest.provenance?.publisher ?? entryId}</p>
                    <div className="composition-browser-controls">
                        <div>Revision ${versions.element}</div>
                        ${revisions.length > 1 ? html`<div>Compare with revision ${compare.element}</div>` : ''}
                    </div>
                    ${comparison}
                    ${manifest.operations?.length
                        && !manifest.workloads?.length
                        ? html`
                            <p>This block calls external operations. It does not deploy its own job or service. The preview leaves those calls disabled.</p>
                        `
                        : null}
                    <div className="block-layout">${preview}${blockFacts(manifest)}</div>
                </div>
                ` as HTMLElement,
            )
            this.back.focus({ preventScroll: true })

            if (client instanceof PublicCompositionClient) {
                await this.loadArtwork(
                    client,
                    graph,
                    request.signal,
                    this.artwork,
                )

                if (!request.signal.aborted)
                    this.views.forEach(
                        (view, index) => view.update({
                            manifest,
                            configuration: manifest.examples[index].configuration,
                            inputs: manifest.examples[index].inputs,
                        }),
                    )
            }
        } catch (error) {
            if (!request.signal.aborted)
                this.details.replaceChildren(this.back, error instanceof Error ? error.message : 'Block unavailable.')
        }
    }

    private async loadArtwork(
        client: PublicCompositionClient,
        graph: Awaited<ReturnType<ShapeRegistryClient['resolveComposition']>>,
        signal: AbortSignal,
        artwork: Map<string, string>,
    ): Promise<void> {
        const used = new Set<string>()
        const walk = (value: unknown): void => {
            if (Array.isArray(value))
                value.forEach(walk)
            else if (
                value
                && typeof value === 'object'
            ) {
                const record = value as Record<string, unknown>

                if (typeof record.shapeId === 'string')
                    used.add(record.shapeId)

                Object.values(record).forEach(walk)
            }
        }

        for (const manifest of graph.manifests.values()) {
            walk(manifest.layout)
            walk(manifest.configuration)
        }

        walk(graph.manifests.get(
            compositionPinKey(graph.root),
        )?.examples)

        for (const [key, manifest] of graph.manifests) {
            for (const shape of used) {
                const path = `assets/${shape}.svg`
                const id = `${key}:${shape}`

                if (
                    artwork.has(id)
                    || !manifest.artifacts?.some(artifact => artifact.path === path)
                    || signal.aborted
                )
                    continue

                try {
                    const bytes = await client.compositionArtifact(
                        manifest,
                        path,
                        signal,
                    )

                    if (
                        !signal.aborted
                        && !artwork.has(id)
                    )
                        artwork.set(
                            id,
                            URL.createObjectURL(
                                new Blob([new Uint8Array(bytes).buffer], { type: 'image/svg+xml' }),
                            ),
                        )
                } catch {
                    // A revoked or missing artifact has no fallback.
                }
            }
        }
    }

    private compare(
        current: CompositionManifest,
        other: CompositionManifest,
    ): string {
        const [previous, next] = [current, other].sort((a, b) => a.pin.revision - b.pin.revision)
        const result = compareCompositionRevisions({
            current: previous,
            candidate: next,
            configuration: previous.examples[0]?.configuration ?? {},
            connections: {},
        })

        return [result.status, ...result.issues.map(issue => `${issue.path}: ${issue.message}`)].join('\n')
    }

    destroy(): void {
        this.clearThumbnails()
        this.search.destroy()
        this.lifetime.abort()
        this.request?.abort()
        this.clearDetails()
        this.element.remove()
    }
}
