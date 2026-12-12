import { createPaintedSvg } from '@lixpi/svg-primitives/paint'
import {
    isShapeId,
    isShapeRecord,
    type ShapeCatalog,
    type ShapeCollection,
    type ShapePage,
    type ShapeRecord,
} from './contracts.ts'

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

    private async read(
        path: string,
        signal?: AbortSignal,
    ): Promise<unknown> {
        const response = await this.fetcher(
            new URL(path, this.baseUrl),
            { signal },
        )

        if (!response.ok)
            throw new Error(`Shape registry request failed (${response.status})`)

        return response.json()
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

    paintedSvg(record: ShapeRecord, document: Document, size: number, fill = 'currentColor'): SVGSVGElement {
        return createPaintedSvg({ document, size, fill, label: record.name, url: this.assetUrl(record) })
    }

    assetUrl(record: ShapeRecord): string {
        if (!isShapeRecord(record))
            throw new Error('Invalid shape record')

        return new URL(record.asset, this.baseUrl).href
    }
}
