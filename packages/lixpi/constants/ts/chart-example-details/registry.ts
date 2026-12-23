import {
    chartKinds,
    isChartRevision,
    isChartTemplateId,
    parseChartSpec,
    type ChartDefinitionPin,
    type ChartSpec,
} from '../chart.ts'
import {
    type ChartExampleDetail,
} from './detail.ts'

export type ChartTemplateSummary = {
    id: string
    revision: number
    // One of chartKinds. Several templates can share a kind.
    kind: string
    name: string
    description: string
    // Extra search words. The publisher adds them to index entries only, and
    // an index published without them stays valid.
    keywords?: string
}

export type ChartTemplateStyle = {
    colors?: string[]
    smooth?: boolean
    showSymbol?: boolean
}

export type ChartTemplateDefinition = ChartTemplateSummary & {
    data: string
    sample: ChartSpec
    instructions: string
    useCases: string[]
    interpretation: string
    style?: ChartTemplateStyle
}

export type ChartExampleSummary = {
    id: string
    name: string
    category: string
    revision: number
    guidance: string
    url: string
    // Extra search words, as in a template summary.
    keywords?: string
}

export type ChartExampleDefinition = ChartExampleSummary & ChartExampleDetail & {
    interpretation: string
}

export type ChartRegistryIndex = {
    templates: ChartTemplateSummary[]
    examples: ChartExampleSummary[]
}

// Charts saved before definitions were pinned use the first revision of the
// definition named after their kind.
export const chartDefinitionPin = ({
    kind,
    definition,
}: ChartSpec): ChartDefinitionPin =>
    definition ?? {
        id: kind,
        revision: 1,
    }

export class ChartRegistryError extends Error {
    // Set when the registry answered with an HTTP error.
    readonly status?: number

    constructor(
        message: string,
        status?: number,
    ) {
        super(message)
        this.name = 'ChartRegistryError'
        this.status = status
    }
}

type Source = Record<string, unknown>

const requestTimeout = 15_000

const invalid = (field: string): ChartRegistryError => new ChartRegistryError(`Invalid chart registry field: ${field}`)

const readObject = (
    value: unknown,
    field: string,
): Source => {
    if (
        typeof value !== 'object'
        || value === null
        || Array.isArray(value)
    )
        throw invalid(field)

    return value as Source
}

const checkText = (
    value: unknown,
    field: string,
    maximum = 8000,
): string => {
    if (
        typeof value !== 'string'
        || !value.trim()
        || value.length > maximum
    )
        throw invalid(field)

    return value
}

const readText = (
    source: Source,
    field: string,
    maximum?: number,
): string => checkText(
    source[field],
    field,
    maximum,
)

const readFlag = (
    source: Source,
    field: string,
): boolean => {
    const value = source[field]

    if (typeof value !== 'boolean')
        throw invalid(field)

    return value
}

const readRevision = (source: Source): number => {
    if (!isChartRevision(source.revision))
        throw invalid('revision')

    return source.revision
}

const readList = <T>(
    source: Source,
    field: string,
    limits: {
        minimum: number
        maximum: number
    },
    read: (entry: unknown) => T,
): T[] => {
    const value = source[field]

    if (
        !Array.isArray(value)
        || value.length < limits.minimum
        || value.length > limits.maximum
    )
        throw invalid(field)

    return value.map(entry => read(entry))
}

const readTextList = (
    source: Source,
    field: string,
    maximum: number,
): string[] =>
    readList(
        source,
        field,
        {
            minimum: 1,
            maximum,
        },
        entry => checkText(entry, field),
    )

// Imported examples keep their upstream IDs, which can have one folder.
export const isChartExampleId = (value: unknown): value is string =>
    typeof value === 'string' && value.length <= 128 && /^[a-zA-Z0-9][a-zA-Z0-9_-]*(?:\/[a-zA-Z0-9][a-zA-Z0-9_-]*)?$/.test(value)

const readTemplateSummary = (value: unknown): ChartTemplateSummary => {
    const source = readObject(value, 'template')

    if (!isChartTemplateId(source.id))
        throw invalid('id')

    return {
        id: source.id,
        revision: readRevision(source),
        kind: readText(
            source,
            'kind',
            64,
        ),
        name: readText(
            source,
            'name',
            256,
        ),
        description: readText(source, 'description'),
    }
}

const readExampleSummary = (value: unknown): ChartExampleSummary => {
    const source = readObject(value, 'example')
    const url = readText(
        source,
        'url',
        2048,
    )

    if (!isChartExampleId(source.id))
        throw invalid('id')

    // The page is offered as a link, so a script URL must never get through.
    if (
        !URL.canParse(url)
        || new URL(url).protocol !== 'https:'
    )
        throw invalid('url')

    return {
        id: source.id,
        name: readText(
            source,
            'name',
            256,
        ),
        category: readText(
            source,
            'category',
            64,
        ),
        revision: readRevision(source),
        guidance: readText(source, 'guidance'),
        url,
    }
}

// Only the index carries keywords, so the definition parsers never return them.
const readIndexEntry = <Summary extends ChartTemplateSummary | ChartExampleSummary>(
    value: unknown,
    readSummary: (value: unknown) => Summary,
): Summary => {
    const summary = readSummary(value)
    const source = readObject(value, 'entry')

    return source.keywords === undefined
        ? summary
        : {
            ...summary,
            keywords: readText(
                source,
                'keywords',
                1000,
            ),
        }
}

const readColor = (value: unknown): string => {
    if (
        typeof value !== 'string'
        || !/^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/.test(value)
    )
        throw invalid('colors')

    return value
}

// Styles select settings the renderer already has. They never carry renderer
// options, markup or code.
const readStyle = (value: unknown): ChartTemplateStyle => {
    const source = readObject(value, 'style')

    return {
        ...(source.colors === undefined
            ? {}
            : {
                colors: readList(
                    source,
                    'colors',
                    {
                        minimum: 1,
                        maximum: 32,
                    },
                    readColor,
                ),
            }),
        ...(source.smooth === undefined ? {} : { smooth: readFlag(source, 'smooth') }),
        ...(source.showSymbol === undefined ? {} : { showSymbol: readFlag(source, 'showSymbol') }),
    }
}

// The parsers copy only the fields they know, so a consumer ignores additions
// made for a newer application.
export const parseChartTemplateDefinition = (value: unknown): ChartTemplateDefinition => {
    const source = readObject(value, 'template')
    const summary = readTemplateSummary(source)
    const sample = parseChartSpec(source.sample)
    const pin = sample.definition

    if (
        !chartKinds.includes(summary.kind)
        || sample.kind !== summary.kind
    )
        throw invalid('kind')

    if (
        sample.source
        || (pin && (pin.id !== summary.id || pin.revision !== summary.revision))
    )
        throw invalid('sample')

    return {
        ...summary,
        data: readText(source, 'data'),
        sample,
        instructions: readText(source, 'instructions'),
        useCases: readTextList(
            source,
            'useCases',
            32,
        ),
        interpretation: readText(source, 'interpretation'),
        ...(source.style === undefined ? {} : { style: readStyle(source.style) }),
    }
}

export const parseChartExampleDefinition = (value: unknown): ChartExampleDefinition => {
    const source = readObject(value, 'example')
    const columns = readTextList(
        source,
        'columns',
        64,
    )

    if (new Set(columns).size !== columns.length)
        throw invalid('columns')

    return {
        ...readExampleSummary(source),
        description: readText(source, 'description'),
        useCases: readTextList(
            source,
            'useCases',
            32,
        ),
        instructions: readText(source, 'instructions'),
        columns,
        rows: readList(
            source,
            'rows',
            {
                minimum: 1,
                maximum: 5000,
            },
            row => {
                if (
                    !Array.isArray(row)
                    || row.length !== columns.length
                    || !row.every(cell => cell === null || typeof cell === 'string' || Number.isFinite(cell))
                )
                    throw invalid('rows')

                return [...row]
            },
        ),
        interpretation: readText(source, 'interpretation'),
    }
}

export const parseChartRegistryIndex = (value: unknown): ChartRegistryIndex => {
    const source = readObject(value, 'index')
    const limits = {
        minimum: 0,
        maximum: 10_000,
    }
    const templates = readList(
        source,
        'templates',
        limits,
        entry => readIndexEntry(entry, readTemplateSummary),
    )
    const examples = readList(
        source,
        'examples',
        limits,
        entry => readIndexEntry(entry, readExampleSummary),
    )

    for (const entries of [templates, examples])
        if (new Set(
            entries.map(entry => entry.id),
        ).size !== entries.length)
            throw invalid('id')

    return {
        // A registry can publish a kind that this build cannot draw yet.
        templates: templates.filter(template => chartKinds.includes(template.kind)),
        examples,
    }
}

const maximumKeywordBytes = 320

// Left out of the keywords and, for that reason, optional in a query.
const commonWords = new Set(
    'a about after all also an and any are as at be before between both but by can chart charts each every for from has have how in instead into is it its many more most of on one only or other over per same several show shows so some than that the their them then there these they this to too under up use uses using when where which while who whose with within without you your'.split(' '),
)

const summaryText = (entry: ChartTemplateSummary | ChartExampleSummary): string => [
    entry.id,
    entry.name,
    ...('kind' in entry ? [entry.kind, entry.description] : [entry.category, entry.guidance]),
].join(' ').toLowerCase()

// Lists the words of a description and its use cases that a search could not
// find in the summary. A search matches parts of words, so a word inside
// another one adds nothing.
export const chartSearchKeywords = (definition: ChartTemplateDefinition | ChartExampleDefinition): string | undefined => {
    const summary = summaryText(definition)
    const text = [definition.description, ...definition.useCases].join(' ').toLowerCase()
    const words = [...new Set(
        text.match(/[\p{L}\p{N}]+(?:[.'-][\p{L}\p{N}]+)*/gu),
    )].filter(word => word.length > 1 && !commonWords.has(word) && !summary.includes(word))
    const encoder = new TextEncoder()
    let keywords = ''

    for (const word of words) {
        if (words.some(other => other !== word && other.includes(word)))
            continue

        const extended = keywords ? `${keywords} ${word}` : word

        if (encoder.encode(extended).length > maximumKeywordBytes)
            break

        keywords = extended
    }

    return keywords || undefined
}

// The lowercase text of an index entry that a search looks through.
export const chartSearchText = (entry: ChartTemplateSummary | ChartExampleSummary): string =>
    `${summaryText(entry)} ${entry.keywords?.toLowerCase() ?? ''}`

// Every word of the query must appear, in any order. Common words count only
// when the query has nothing else.
export const matchesChartSearch = (
    text: string,
    query: string,
): boolean => {
    const words = query.toLowerCase().split(/\s+/).filter(Boolean)
    const specific = words.filter(word => !commonWords.has(word))

    return (specific.length ? specific : words).every(word => text.includes(word))
}

// Reads the chart data under an existing shape library. Creating a client makes
// no request. Every result is a copy the caller may change.
export class ChartRegistryClient {
    readonly baseUrl: URL
    private readonly fetcher: typeof fetch
    // Only published revisions stay here, because a failed request is removed.
    private readonly revisions = new Map<string, Promise<unknown>>()
    private pendingIndex?: Promise<ChartRegistryIndex>

    constructor(options: {
        baseUrl: URL
        fetch?: typeof fetch
    }) {
        this.baseUrl = new URL(options.baseUrl)

        if (!['http:', 'https:'].includes(this.baseUrl.protocol))
            throw new ChartRegistryError('The chart registry requires an HTTP(S) base URL')

        if (!this.baseUrl.pathname.endsWith('/'))
            this.baseUrl.pathname += '/'

        this.fetcher = options.fetch ?? ((input, init) => globalThis.fetch(input, init))
    }

    // Supplies template revisions that were already loaded elsewhere, for a page
    // that cannot reach the registry. They pass the same checks as a response.
    preload(definitions: readonly ChartTemplateDefinition[]): void {
        for (const value of definitions) {
            const definition = parseChartTemplateDefinition(value)
            this.revisions.set(
                `templates/${definition.id}/${definition.revision}`,
                Promise.resolve(definition),
            )
        }
    }

    // Revalidated on every call so new publications appear without a reload.
    // Calls made while one is running share its request.
    async index(): Promise<ChartRegistryIndex> {
        this.pendingIndex ??= this.loadIndex()

        return structuredClone(await this.pendingIndex)
    }

    async template(
        id: string,
        revision: number,
    ): Promise<ChartTemplateDefinition> {
        if (
            !isChartTemplateId(id)
            || !isChartRevision(revision)
        )
            throw new ChartRegistryError('Invalid chart template reference')

        return this.revision(
            'templates',
            id,
            revision,
            parseChartTemplateDefinition,
        )
    }

    async example(
        id: string,
        revision: number,
    ): Promise<ChartExampleDefinition> {
        if (
            !isChartExampleId(id)
            || !isChartRevision(revision)
        )
            throw new ChartRegistryError('Invalid chart example reference')

        return this.revision(
            'examples',
            id,
            revision,
            parseChartExampleDefinition,
        )
    }

    private async loadIndex(): Promise<ChartRegistryIndex> {
        try {
            return parseChartRegistryIndex(await this.read('index', 'no-cache'))
        } finally {
            this.pendingIndex = undefined
        }
    }

    private async revision<T extends {
        id: string
        revision: number
    }>(
        collection: 'templates' | 'examples',
        id: string,
        revision: number,
        parse: (value: unknown) => T,
    ): Promise<T> {
        const path = `${collection}/${id}/${revision}`
        let pending = this.revisions.get(path) as Promise<T> | undefined

        if (!pending) {
            pending = this.loadRevision(
                path,
                value => {
                    const definition = parse(value)

                    if (
                        definition.id !== id
                        || definition.revision !== revision
                    )
                        throw new ChartRegistryError('The chart registry returned another revision')

                    return definition
                },
            )
            this.revisions.set(path, pending)
        }

        return structuredClone(await pending)
    }

    // A failure is forgotten, so the next call can try again.
    private async loadRevision<T>(
        path: string,
        parse: (value: unknown) => T,
    ): Promise<T> {
        try {
            return parse(await this.read(path, 'default'))
        } catch (error) {
            this.revisions.delete(path)

            throw error
        }
    }

    // Callers share requests, so one that never settles would block them all.
    private async read(
        path: string,
        cache: RequestCache,
    ): Promise<unknown> {
        const response = await this.fetcher(
            new URL(`compositions/charts/${path}.json`, this.baseUrl),
            {
                cache,
                signal: AbortSignal.timeout(requestTimeout),
            },
        )

        if (!response.ok)
            throw new ChartRegistryError(`Chart registry request failed (${response.status})`, response.status)

        return response.json()
    }
}

let browserRegistry: ChartRegistryClient | undefined

// One client per page, so every chart shares the loaded revisions.
export const browserChartRegistry = (): ChartRegistryClient => {
    const runtime = window as Window & { LIXPI_SHAPES_BASE_URL?: string }
    browserRegistry ??= new ChartRegistryClient({
        baseUrl: new URL(runtime.LIXPI_SHAPES_BASE_URL ?? '/shape-library/', window.location.href),
    })

    return browserRegistry
}
