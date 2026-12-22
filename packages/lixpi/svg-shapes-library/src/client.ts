import { createPaintedSvg } from '@lixpi/svg-primitives/paint'
import {
    isShapeId,
    isShapeRecord,
    type ShapeCatalog,
    type ShapeCollection,
    type ShapePage,
    type ShapeRecord,
} from './contracts.ts'
import {
    CompositionError,
    compositionLimits,
    compositionPinKey,
    isCompositionEntryId,
    isCompositionHistory,
    isCompositionIndex,
    isCompositionPage,
    isCompositionPin,
    parseCompositionManifest,
    type CompositionHistory,
    type CompositionIndex,
    type CompositionManifest,
    type CompositionPage,
    type CompositionPin,
    type CompositionPort,
    type CompositionSummary,
    type CompositionWorkload,
} from './compositions.ts'
import {
    resolveCompositionGraph,
    type CompositionGraph,
} from './composition-graph.ts'

// One search reads a bounded number of pages and returns a cursor for the rest.
const searchPageBudget = 8

export type CompositionSearch = {
    text?: string
    tags?: string[]
    port?: Partial<Pick<CompositionPort, 'direction' | 'dataType'>>
    operation?: string
    lifecycle?: CompositionWorkload['lifecycle']
    limit?: number
    cursor?: string
}

export type CompositionSearchResult = {
    entries: CompositionSummary[]
    cursor?: string
}

export class ShapeRegistryRequestError extends Error {
    readonly status: number

    constructor(status: number) {
        super(`Shape registry request failed (${status})`)
        this.name = 'ShapeRegistryRequestError'
        this.status = status
    }
}

const matchesSearch = (
    entry: CompositionSummary,
    search: CompositionSearch,
): boolean => {
    const content = [entry.pin.entryId, entry.name, entry.description, ...entry.tags].join('\n').toLowerCase()
    const terms = (search.text ?? '').toLowerCase().split(/\s+/).filter(Boolean)
    const {
        port,
        operation,
        lifecycle,
    } = search

    return (
        terms.every(term => content.includes(term))
            && (search.tags ?? []).every(tag => entry.tags.includes(tag))
            && (!port || entry.ports.some(
                candidate =>
                    (!port.direction || candidate.direction === port.direction)
                    && (!port.dataType || candidate.dataType === port.dataType),
            ))
            && (!operation || entry.operations.includes(operation))
            && (!lifecycle || entry.lifecycles.includes(lifecycle))
    )
}

// Constructing a client performs no I/O. The HTTP cache owns asset caching;
// the client never retains a growing map of SVG bytes or catalog pages.
export class ShapeRegistryClient {
    readonly baseUrl: URL
    private readonly fetcher: typeof fetch

    constructor(options: {
        baseUrl: string | URL
        fetch?: typeof fetch
    }) {
        this.baseUrl = new URL(options.baseUrl)

        if (!['http:', 'https:'].includes(this.baseUrl.protocol))
            throw new Error('The shape registry requires an HTTP(S) base URL')

        if (!this.baseUrl.pathname.endsWith('/'))
            this.baseUrl.pathname += '/'

        this.fetcher = options.fetch ?? globalThis.fetch.bind(globalThis)
    }

    private async request(
        path: string,
        signal?: AbortSignal,
    ): Promise<Response> {
        const response = await this.fetcher(
            new URL(path, this.baseUrl),
            { signal },
        )

        if (!response.ok)
            throw new ShapeRegistryRequestError(response.status)

        return response
    }

    private async read(
        path: string,
        signal?: AbortSignal,
    ): Promise<unknown> {
        const response = await this.request(path, signal)

        return response.json()
    }

    // Private and absent entries deliberately produce the same result.
    private async compositionResponse(
        path: string,
        pin: CompositionPin | undefined,
        signal?: AbortSignal,
    ): Promise<Response> {
        try {
            return await this.request(path, signal)
        } catch (error) {
            if (
                error instanceof ShapeRegistryRequestError
                && [401, 403, 404, 410].includes(error.status)
            )
                throw new CompositionError(
                    'unavailable',
                    'Composition is unavailable',
                    pin,
                )

            throw error
        }
    }

    async compositionIndex(signal?: AbortSignal): Promise<CompositionIndex> {
        const index = await this.read('compositions/index.json', signal)

        if (!isCompositionIndex(index))
            throw new CompositionError('invalid', 'Invalid composition index')

        return index
    }

    async compositionPage(
        index: CompositionIndex,
        page: number,
        signal?: AbortSignal,
    ): Promise<CompositionPage> {
        if (
            !isCompositionIndex(index)
            || !Number.isInteger(page)
            || !index.pages[page]
        )
            throw new CompositionError('invalid', 'Invalid composition page')

        const value = await this.read(index.pages[page], signal)

        if (!isCompositionPage(value))
            throw new CompositionError('invalid', 'Invalid composition page response')

        return value
    }

    // Each search reads the current index. A cursor from an older index is rejected
    // so newly published entries cannot shift results between pages unnoticed.
    async searchCompositions(
        search: CompositionSearch = {},
        signal?: AbortSignal,
    ): Promise<CompositionSearchResult> {
        const limit = search.limit ?? 24

        if (
            !Number.isInteger(limit)
            || limit < 1
            || limit > 64
        )
            throw new CompositionError('invalid', 'Search limit must be between 1 and 64')

        const index = await this.compositionIndex(signal)
        const cursor = search.cursor === undefined ? undefined : /^(.+):(\d{1,9}):(\d{1,2})$/.exec(search.cursor)

        if (cursor === null)
            throw new CompositionError('invalid', 'Invalid composition search cursor')

        if (
            cursor
            && cursor[1] !== index.revision
        )
            throw new CompositionError('invalid', 'The composition catalog changed. Restart the search.')

        const firstPage = Number(cursor?.[2] ?? 0)
        const lastPage = Math.min(index.pages.length, firstPage + searchPageBudget)
        const entries: CompositionSummary[] = []
        let offset = Number(cursor?.[3] ?? 0)

        for (let pageNumber = firstPage; pageNumber < lastPage; pageNumber++) {
            const page = await this.compositionPage(
                index,
                pageNumber,
                signal,
            )

            for (; offset < page.entries.length; offset++) {
                if (entries.length === limit)
                    return {
                        entries,
                        cursor: `${index.revision}:${pageNumber}:${offset}`,
                    }

                if (matchesSearch(page.entries[offset], search))
                    entries.push(page.entries[offset])
            }

            offset = 0
        }

        return {
            entries,
            ...(lastPage < index.pages.length ? { cursor: `${index.revision}:${lastPage}:0` } : {}),
        }
    }

    async compositionHistory(
        entryId: string,
        signal?: AbortSignal,
    ): Promise<CompositionHistory> {
        if (!isCompositionEntryId(entryId))
            throw new CompositionError('invalid', 'Invalid composition identifier')

        const response = await this.compositionResponse(
            `compositions/entries/${entryId}.json`,
            undefined,
            signal,
        )
        const history: unknown = await response.json()

        if (
            !isCompositionHistory(history)
            || history.entryId !== entryId
        )
            throw new CompositionError('invalid', 'Invalid composition history')

        return history
    }

    // Supply the digest from the publication record to verify the received bytes.
    async composition(
        pin: CompositionPin,
        options: {
            signal?: AbortSignal
            sha256?: string
        } = {},
    ): Promise<CompositionManifest> {
        if (!isCompositionPin(pin))
            throw new CompositionError('invalid', 'Invalid composition pin')

        const response = await this.compositionResponse(
            `compositions/revisions/${pin.entryId}/${pin.revision}.json`,
            pin,
            options.signal,
        )
        const bytes = await response.arrayBuffer()

        if (bytes.byteLength > compositionLimits.manifestBytes)
            throw new CompositionError(
                'limit',
                'Composition manifest is too large',
                pin,
            )

        if (options.sha256) {
            // Web Crypto is absent outside secure contexts. Never skip a requested check.
            const digest = new Uint8Array(await globalThis.crypto.subtle.digest('SHA-256', bytes))
            const actual = [...digest].map(byte => byte.toString(16).padStart(2, '0')).join('')

            if (actual !== options.sha256)
                throw new CompositionError(
                    'integrity',
                    'Composition content does not match its digest',
                    pin,
                )
        }

        let value: unknown

        try {
            value = JSON.parse(
                new TextDecoder().decode(bytes),
            )
        } catch {
            throw new CompositionError(
                'invalid',
                'Composition manifest is not JSON',
                pin,
            )
        }

        const manifest = parseCompositionManifest(value)

        if (compositionPinKey(manifest.pin) !== compositionPinKey(pin))
            throw new CompositionError(
                'integrity',
                'The registry returned another composition revision',
                pin,
            )

        return manifest
    }

    async resolveComposition(
        pin: CompositionPin,
        signal?: AbortSignal,
    ): Promise<CompositionGraph> {
        return resolveCompositionGraph(
            pin,
            (dependency, dependencySignal) => this.composition(dependency, { signal: dependencySignal }),
            signal,
        )
    }

    async compositionArtifact(
        manifest: CompositionManifest,
        path: string,
        signal?: AbortSignal,
    ): Promise<Uint8Array> {
        const artifact = manifest.artifacts?.find(candidate => candidate.path === path)

        if (
            !artifact
            || !/^(?:[a-zA-Z0-9][a-zA-Z0-9._-]*\/)*[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(path)
        )
            throw new CompositionError(
                'invalid',
                'Composition artifact is not declared',
                manifest.pin,
            )

        const response = await this.compositionResponse(
            path,
            manifest.pin,
            signal,
        )
        const bytes = new Uint8Array(await response.arrayBuffer())
        const digest = new Uint8Array(await globalThis.crypto.subtle.digest('SHA-256', bytes))
        const actual = [...digest].map(byte => byte.toString(16).padStart(2, '0')).join('')

        if (
            bytes.byteLength !== artifact.bytes
            || actual !== artifact.sha256
        )
            throw new CompositionError(
                'integrity',
                'Composition artifact does not match its digest',
                manifest.pin,
            )

        return bytes
    }

    async catalog(signal?: AbortSignal): Promise<ShapeCatalog> {
        const data = (await this.read('catalog.json', signal)) as ShapeCatalog

        if (
            data?.schemaVersion !== 1
            || !Array.isArray(data.collections)
        )
            throw new Error('Invalid shape catalog')

        for (const collection of data.collections) {
            if (
                typeof collection.id !== 'string'
                || !isShapeId(`${collection.id}/shape`)
                || typeof collection.name !== 'string'
                || typeof collection.domain !== 'string'
                || typeof collection.provider !== 'string'
                || !Number.isSafeInteger(collection.count)
                || !Array.isArray(collection.pages)
                || !collection.pages.every((path, index) => path === `registry/collections/${collection.id}/page-${index + 1}.json`)
            )
                throw new Error('Invalid shape collection')
        }

        return data
    }

    async page(
        collection: ShapeCollection,
        index: number,
        signal?: AbortSignal,
    ): Promise<ShapePage> {
        const path = collection.pages[index]

        if (
            !Number.isInteger(index)
            || !isShapeId(`${collection.id}/shape`)
            || path !== `registry/collections/${collection.id}/page-${index + 1}.json`
        )
            throw new Error('Invalid shape page')

        const page = (await this.read(path, signal)) as ShapePage

        if (
            page?.schemaVersion !== 1
            || page.collection !== collection.id
            || !Array.isArray(page.shapes)
            || page.shapes.length > 64
            || !page.shapes.every(isShapeRecord)
        )
            throw new Error('Invalid shape page response')

        return page
    }

    async resolve(
        id: string,
        signal?: AbortSignal,
    ): Promise<ShapeRecord> {
        if (!isShapeId(id))
            throw new Error('Invalid shape identifier')

        const record = await this.read(`registry/shapes/${id}.json`, signal)

        if (
            !isShapeRecord(record)
            || record.id !== id
        )
            throw new Error('Invalid shape record')

        return record
    }

    paintedSvg(
        record: ShapeRecord,
        document: Document,
        size: number,
        fill = 'currentColor',
    ): SVGSVGElement {
        return createPaintedSvg({
            document,
            size,
            fill,
            label: record.name,
            url: this.assetUrl(record),
        })
    }

    assetUrl(record: ShapeRecord): string {
        if (!isShapeRecord(record))
            throw new Error('Invalid shape record')

        return new URL(record.asset, this.baseUrl).href
    }
}
