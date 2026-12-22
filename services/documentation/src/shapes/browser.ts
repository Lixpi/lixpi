import { html } from '@lixpi/ui-primitives/dom'
import { ShapeRegistryClient } from '@lixpi/svg-shapes-library'
import {
    shapePathParts,
    shapeDirectories,
    isShapeId,
    type ShapeCollection,
    type ShapeRecord,
} from '@lixpi/svg-shapes-library/contracts'
import { createButton } from '@lixpi/ui-kit/components/button'
import {
    Tree,
    type TreeItem,
} from '@lixpi/ui-kit/components/tree'
import '@lixpi/ui-kit/styles/tree'
import './browser.scss'

export class ShapeBrowser {
    readonly frames = []
    private readonly root: HTMLElement
    private readonly folders = document.createElement('nav')
    private readonly more = document.createElement('div')
    private readonly painted = new WeakMap<HTMLImageElement, ShapeRecord>()
    private tree?: Tree
    private selected = ''
    private busy = false
    private readonly grid: HTMLElement
    private readonly status: HTMLElement
    private readonly retry: HTMLButtonElement
    private readonly client: ShapeRegistryClient
    private readonly lifetime = new AbortController()
    private request: AbortController | null = null
    private readonly observer: IntersectionObserver
    private collections: ShapeCollection[] = []
    private shapes: ShapeRecord[] = []
    private folderPages: {
        collection: ShapeCollection
        index: number
    }[] = []
    private pageIndex = 0

    constructor(host: HTMLElement) {
        const runtime = window as Window & { LIXPI_SHAPES_BASE_URL?: string }
        this.client = new ShapeRegistryClient({
            baseUrl: new URL(runtime.LIXPI_SHAPES_BASE_URL ?? '/shape-library/', window.location.href),
        })
        this.grid = html`<div className="shape-browser-grid"></div>` as HTMLElement
        this.status = html`
            <p
                role="status"
                aria-live="polite"
            >Loading collections...</p>
        ` as HTMLElement
        this.retry = createButton({ label: 'Retry' }).element
        this.retry.hidden = true
        this.folders.className = 'shape-browser-folders'
        this.folders.setAttribute('aria-label', 'Folders')
        const gallery = html`<div className="shape-browser-gallery">${this.status}${this.retry}${this.grid}${this.more}</div>` as HTMLElement
        const layout = html`<div className="shape-browser-layout">${this.folders}${gallery}</div>` as HTMLElement
        this.root = html`
            <section className="shape-browser">
                <h1>SVG shapes library</h1>
                ${layout}
            </section>
        ` as HTMLElement
        host.append(this.root)
        this.observer = new IntersectionObserver(
            entries => {
                for (const entry of entries) {
                    if (!entry.isIntersecting)
                        continue

                    if (entry.target === this.more) {
                        void this.loadMore()

                        continue
                    }

                    const image = entry.target as HTMLImageElement
                    const painted = this.painted.get(image)

                    if (painted)
                        image.replaceWith(
                            this.client.paintedSvg(
                                painted,
                                image.ownerDocument,
                                image.width,
                            ),
                        )
                    else
                        image.src = image.dataset.src!

                    delete image.dataset.src
                    this.observer.unobserve(image)
                }
            },
            { root: gallery },
        )

        const listenerOptions = { signal: this.lifetime.signal }
        this.retry.addEventListener(
            'click',
            () => {
                if (this.collections.length)
                    void this.loadMore()
                else
                    void this.loadCatalog()
            },
            listenerOptions,
        )
        void this.loadCatalog()
    }

    private async loadCatalog(): Promise<void> {
        this.retry.hidden = true
        this.status.textContent = 'Loading collections...'

        try {
            const catalog = await this.client.catalog(this.lifetime.signal)

            if (this.lifetime.signal.aborted)
                return

            this.collections = catalog.collections
            this.renderTree()
            this.openFolder('')
        } catch (error) {
            if (!this.lifetime.signal.aborted)
                this.showError(error)
        }
    }

    private paths(collection: ShapeCollection): string[] {
        const provider = collection.provider === 'aws'
            ? 'AWS icons'
            : collection.provider === 'synadia'
                ? 'Synadia'
                : collection.provider

        return (collection.directories ?? ['']).map(directory => [provider, ...shapePathParts(collection.provider, directory)].join('/'))
    }

    private renderTree(): void {
        const directories = this.collections.flatMap(collection => this.paths(collection))
        const artwork = (id: string) => new URL(`assets/${id}.svg`, this.client.baseUrl).href
        const icons = new Map<string, string>([
            ['AWS icons', artwork('cloud/aws/architecture-group-icons/aws-cloud-logo_32')],
        ])

        for (const collection of this.collections) {
            for (const [directory, id] of Object.entries(collection.categoryShapes ?? {})) {
                if (isShapeId(id)) {
                    const [path] = this.paths({
                        ...collection,
                        directories: [directory],
                    })
                    icons.set(
                        path,
                        artwork(id),
                    )
                }
            }
        }

        const branch = (parent: string): TreeItem[] => {
            const prefix = parent ? `${parent}/` : ''
            const names = new Set(
                directories.filter(path => path.startsWith(prefix) && path !== parent).map(path => path.slice(prefix.length).split('/')[0]),
            )

            return [...names].sort().map(name => {
                const id = prefix + name
                const label = name.replace(/_\d{8}$/, '').replace(/^(Arch|Res)_/, '').replace(/[-_]/g, ' ').replace(/\s+icons?$/i, '')

                return {
                    id,
                    label,
                    iconUrl: icons.get(id),
                    children: branch(id),
                }
            })
        }
        this.tree?.destroy()
        this.tree = new Tree({
            document: this.root.ownerDocument,
            label: 'Shape categories',
            selected: '',
            expanded: ['AWS icons'],
            items: [{
                id: '',
                label: 'All shapes',
            }, ...branch('')],
            onSelect: path => this.openFolder(path),
        })
        this.folders.replaceChildren(this.tree.element)
    }

    private openFolder(path: string): void {
        this.request?.abort()
        this.request = new AbortController()
        this.selected = path
        this.grid.replaceChildren()
        this.observer.disconnect()
        this.shapes = []
        this.pageIndex = 0
        this.busy = false
        const matches = this.collections.filter(
            collection => this.paths(collection).some(directory => !path || directory === path || directory.startsWith(`${path}/`)),
        )
        this.folderPages = matches.flatMap(
            collection => collection.pages.map(
                (_, index) => ({
                    collection,
                    index,
                }),
            ),
        )
        void this.loadMore()
    }

    private async loadMore(): Promise<void> {
        const request = this.request

        if (
            !request
            || this.busy
            || this.pageIndex >= this.folderPages.length
        )
            return

        this.busy = true
        this.retry.hidden = true
        this.observer.unobserve(this.more)

        try {
            const start = this.grid.childElementCount

            while (
                this.pageIndex < this.folderPages.length
                && this.grid.childElementCount - start < 96
            ) {
                const entry = this.folderPages[this.pageIndex]
                const page = await this.client.page(
                    entry.collection,
                    entry.index,
                    request.signal,
                )

                if (request.signal.aborted)
                    return

                this.pageIndex++
                const root = this.paths({
                    ...entry.collection,
                    directories: [''],
                })[0]
                this.shapes = page.shapes.filter(shape => {
                    return shapeDirectories(shape).some(directory => {
                        const path = [root, directory].filter(Boolean).join('/')

                        return !this.selected || path === this.selected || path.startsWith(`${this.selected  }/`)
                    })
                })
                this.renderShapes()
                this.status.textContent = `${this.grid.childElementCount} shapes`
            }

            if (this.pageIndex < this.folderPages.length)
                this.observer.observe(this.more)
        } catch (error) {
            if (!request.signal.aborted)
                this.showError(error)
        } finally {
            if (!request.signal.aborted)
                this.busy = false
        }
    }

    private renderShapes = (): void => {
        this.grid.append(
            ...this.shapes.map(shape => {
                const image = html`
                    <img
                        alt=${shape.name}
                        width="80"
                        height="80"
                        decoding="async"
                        data-src=${this.client.assetUrl(shape)}
                    />
                ` as HTMLImageElement
                const card = html`
                    <figure className="shape-browser-card">
                        <div className="shape-browser-artwork">${image}</div>
                        <figcaption>
                            ${shape.name}
                            ${shape.categoryDirectories ? html`<small>Category icon</small>` : ''}
                        </figcaption>
                    </figure>
                ` as HTMLElement
                image.addEventListener(
                    'error',
                    () => void image.replaceWith(html`<span>Preview unavailable</span>` as HTMLElement),
                    { once: true },
                )

                if (shape.fillControlled)
                    this.painted.set(image, shape)

                this.observer.observe(image)

                return card
            }),
        )
    }

    private showError(error: unknown): void {
        this.status.textContent = error instanceof Error ? error.message : 'The shape library is unavailable.'
        this.retry.hidden = false
    }

    destroy(): void {
        this.lifetime.abort()
        this.request?.abort()
        this.observer.disconnect()
        this.tree?.destroy()
        this.root.remove()
    }
}
