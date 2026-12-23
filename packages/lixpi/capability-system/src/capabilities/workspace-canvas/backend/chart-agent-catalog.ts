import {
    ChartRegistryClient,
    chartKinds,
    chartSearchText,
    matchesChartSearch,
    parseChartSpec,
    type ChartRegistryIndex,
    type ChartSpec,
} from '@lixpi/constants'
import { warn } from '@lixpi/debug-tools'
import {
    type CapabilityAgentRegistration,
} from '../../../backend/capability-agent-registry.ts'

const CHART_REGISTRY_TIMEOUT_MS = 5000

const label = {
    type: 'string',
    minLength: 1,
    maxLength: 256,
}
const revision = {
    type: 'integer',
    minimum: 1,
}

// The shared parser enforces the selected chart kind's specific data rules.
export const chartSpecSchema = {
    type: 'object',
    properties: {
        kind: {
            type: 'string',
            enum: [...chartKinds],
        },
        title: label,
        columns: {
            type: 'array',
            minItems: 2,
            maxItems: 32,
            uniqueItems: true,
            items: label,
        },
        rows: {
            type: 'array',
            minItems: 1,
            maxItems: 5000,
            items: {
                type: 'array',
                minItems: 2,
                maxItems: 32,
                items: {
                    anyOf: [label, { type: 'number' }, { type: 'null' }],
                },
            },
        },
        definition: {
            type: 'object',
            properties: {
                id: label,
                revision,
            },
            required: ['id', 'revision'],
            additionalProperties: false,
            description: 'The chart template and exact revision this chart uses. Copy it unchanged from the sample that search_chart_catalog returns for a templateId, and keep the kind of that sample.',
        },
        source: {
            type: 'object',
            properties: { nodeId: label },
            required: ['nodeId'],
            additionalProperties: false,
            description: 'Optional live data source referring to an authorized existing chart node on this same workspace canvas.',
        },
    },
    required: ['kind', 'title', 'columns', 'rows'],
    additionalProperties: false,
}

export const readAgentChart = (value: unknown): ChartSpec => {
    try {
        return parseChartSpec(value)
    } catch {
        throw new Error('CANVAS_CHART_INVALID')
    }
}

export type ChartRegistrySource = Pick<ChartRegistryClient, 'index' | 'template' | 'example'>

const createChartRegistry = (): ChartRegistrySource =>
    new ChartRegistryClient({
        baseUrl: new URL(process.env.COMPOSITION_CATALOG_URL ?? 'http://lixpi-svg-shapes:3004/'),
        fetch: async (input, init) => {
            const timeout = AbortSignal.timeout(CHART_REGISTRY_TIMEOUT_MS)

            return await fetch(
                input,
                {
                    ...init,
                    signal: init?.signal ? AbortSignal.any([init.signal, timeout]) : timeout,
                },
            )
        },
    })

// Keywords only help the search, so results leave them out of the agent's context.
const withoutKeywords = <Entry extends { keywords?: string }>({
    keywords: _keywords,
    ...entry
}: Entry): Omit<Entry, 'keywords'> => entry

export const searchChartCatalog = (
    index: ChartRegistryIndex,
    query: string,
    offset: number,
    limit: number,
) => {
    const templates = index.templates.filter(
        entry => matchesChartSearch(
            chartSearchText(entry),
            query,
        ),
    )
    const examples = index.examples.filter(
        entry => matchesChartSearch(
            chartSearchText(entry),
            query,
        ),
    )

    return {
        templates: templates.map(withoutKeywords),
        examples: examples.slice(offset, offset + limit).map(withoutKeywords),
        totalExamples: examples.length,
        ...(offset + limit < examples.length ? { nextOffset: offset + limit } : {}),
    }
}

// An omitted revision selects the one the registry currently lists.
const currentRevision = (
    entries: readonly {
        id: string
        revision: number
    }[],
    id: string,
): number | undefined => entries.find(entry => entry.id === id)?.revision

const failure = (
    code: string,
    message: string,
) => ({
    status: 'error',
    error: {
        code,
        message,
        recoverable: true,
    },
})

const readTemplate = async (
    registry: ChartRegistrySource,
    id: string,
    requestedRevision: number | undefined,
) => {
    const selected = requestedRevision ?? currentRevision((await registry.index()).templates, id)

    if (selected === undefined)
        return failure('CHART_TEMPLATE_NOT_FOUND', 'No chart template has this ID. Search with a query and use an ID from the returned templates.')

    const template = await registry.template(id, selected)

    // The sample carries its own pin so that a chart built from it keeps
    // rendering with the revision the agent inspected.
    return {
        status: 'completed',
        data: { template: {
            ...template,
            sample: {
                ...template.sample,
                definition: {
                    id: template.id,
                    revision: template.revision,
                },
            },
        } },
    }
}

const readExample = async (
    registry: ChartRegistrySource,
    id: string,
    requestedRevision: number | undefined,
) => {
    const selected = requestedRevision ?? currentRevision((await registry.index()).examples, id)

    if (selected === undefined)
        return failure('CHART_EXAMPLE_NOT_FOUND', 'No chart example has this ID. Search with a query and use an ID from the returned examples.')

    return {
        status: 'completed',
        data: { example: await registry.example(id, selected) },
    }
}

const readCatalog = async (
    registry: ChartRegistrySource,
    input: Readonly<Record<string, unknown>>,
) => {
    const requestedRevision = input.revision as number | undefined

    if (input.templateId !== undefined)
        return await readTemplate(
            registry,
            input.templateId as string,
            requestedRevision,
        )

    if (input.exampleId !== undefined)
        return await readExample(
            registry,
            input.exampleId as string,
            requestedRevision,
        )

    return {
        status: 'completed',
        data: searchChartCatalog(
            await registry.index(),
            (input.query as string | undefined) ?? '',
            (input.offset as number | undefined) ?? 0,
            (input.limit as number | undefined) ?? 10,
        ),
    }
}

// Share immutable revisions across calls. The client revalidates the index on each search.
export const createChartCatalogTool = (registry?: ChartRegistrySource): CapabilityAgentRegistration => ({
    kind: 'tool',
    externalSession: true,
    name: 'search_chart_catalog',
    description: 'Search the live chart registry for chart templates and Apache ECharts examples. Search results list both briefly. First choose a template matching the user\'s data and task, then pass its ID as templateId to read its data contract, instructions, use cases, interpretation and sample chart spec. To build a chart, copy the sample\'s kind and definition unchanged, and replace its title, columns and rows with the user\'s actual data. The definition pins the template revision, including its styling. Pass revision with templateId to read the revision an existing chart is pinned to; omit it for the current revision. Pass the ID of one example as exampleId to read its description, use cases, data instructions, interpretation, columns and sample rows. Examples are references: their instructions state whether a supported chart kind accepts that table or how to reshape it, and an example ID is never a chart definition. Sample rows show the data shape and must never be presented as the user\'s data. For a chart in a conversation reply, return a fenced code block with language chart containing a single JSON ChartSpec. Use a live source only when requested and when it refers to an existing chart on the current workspace canvas. For a canvas chart, use create_canvas_node with kind chart and a chart spec. For an existing document, read_canvas_document and edit_canvas_document with a chart insertion. Use an empty query to browse all templates and paginate examples.',
    schema: {
        type: 'object',
        properties: {
            query: {
                type: 'string',
                maxLength: 256,
                description: 'Search words describing a chart, data relationship or example.',
            },
            templateId: {
                ...label,
                description: 'Exact ID of one template from a previous search or an existing chart definition. Returns that template in full and ignores exampleId and the search fields.',
            },
            exampleId: {
                ...label,
                description: 'Exact ID of one example from a previous search. Returns that example in full and ignores the search fields.',
            },
            revision: {
                ...revision,
                description: 'Exact revision to read with templateId or exampleId. Omit for the current revision.',
            },
            offset: {
                type: 'integer',
                minimum: 0,
                default: 0,
            },
            limit: {
                type: 'integer',
                minimum: 1,
                maximum: 50,
                default: 10,
            },
        },
        additionalProperties: false,
    },
    intent: 'inspect',
    operationFamilies: [],
    execute: async input => {
        try {
            registry ??= createChartRegistry()

            return await readCatalog(registry, input)
        } catch (error) {
            warn('Chart registry request failed', error)

            return failure(
                'CHART_REGISTRY_UNAVAILABLE',
                'The chart registry did not return the requested data. Check any ID and revision against a new search, or retry.',
            )
        }
    },
})
