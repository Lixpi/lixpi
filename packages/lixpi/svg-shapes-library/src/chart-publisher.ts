import {
    mkdir,
    readFile,
    readdir,
} from 'node:fs/promises'
import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
// Publication runs from a mounted checkout, so the shared validators are read
// from their source folder instead of becoming a dependency of the client.
import {
    chartSearchKeywords,
    parseChartExampleDefinition,
    parseChartRegistryIndex,
    parseChartTemplateDefinition,
    type ChartExampleDefinition,
    type ChartRegistryIndex,
    type ChartTemplateDefinition,
} from '../../constants/ts/chart-example-details/registry.ts'
import {
    sha256,
    walkFiles,
    writeJson,
} from './publisher.ts'

type ChartDefinitions = {
    templates: ChartTemplateDefinition
    examples: ChartExampleDefinition
}
type ChartCollection = keyof ChartDefinitions

export type ChartOrder = Record<ChartCollection, readonly string[]>

const parsers: { [Name in ChartCollection]: (value: unknown) => ChartDefinitions[Name] } = {
    templates: parseChartTemplateDefinition,
    examples: parseChartExampleDefinition,
}

const readJson = async (path: string): Promise<unknown> => JSON.parse(await readFile(path, 'utf8'))

const readOptionalJson = async (path: string): Promise<unknown> => {
    try {
        return await readJson(path)
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT')
            return undefined

        throw error
    }
}

// Writes the content as the next revision of its ID. Content that matches any
// earlier revision is already published and writes nothing.
export const stageChartRevision = async <Name extends ChartCollection>(
    root: string,
    collection: Name,
    content: Omit<ChartDefinitions[Name], 'revision'>,
): Promise<boolean> => {
    const parse = parsers[collection]
    // Parsing gives both sides the same field order. Their revisions differ.
    const serialize = (value: unknown): string =>
        JSON.stringify({
            ...parse(value),
            revision: undefined,
        })
    const candidate = serialize({
        ...content,
        revision: 1,
    })
    const directory = join(
        root,
        'compositions/charts',
        collection,
        (content as { id: string }).id,
    )
    await mkdir(directory, { recursive: true })
    const revisions = (await readdir(directory)).filter(name => /^[1-9][0-9]*\.json$/.test(name)).map(name => Number.parseInt(name, 10))

    for (const revision of revisions)
        if (serialize(await readJson(
            join(directory, `${revision}.json`),
        )) === candidate)
            return false

    const revision = Math.max(0, ...revisions) + 1
    await writeJson(
        join(directory, `${revision}.json`),
        parse({
            ...content,
            revision,
        }),
    )

    return true
}

const readLatest = async <Name extends ChartCollection>(
    chartsRoot: string,
    collection: Name,
    digests: Map<string, string>,
): Promise<ChartDefinitions[Name][]> => {
    const directory = join(chartsRoot, collection)
    const latest = new Map<string, ChartDefinitions[Name]>()
    await mkdir(directory, { recursive: true })

    for (const file of (await walkFiles(directory)).filter(name => name.endsWith('.json'))) {
        const path = `${collection}/${file}`
        const bytes = await readFile(
            join(directory, file),
        )
        const value: unknown = JSON.parse(
            bytes.toString('utf8'),
        )
        const definition = parsers[collection](value)

        if (file !== `${definition.id}/${definition.revision}.json`)
            throw new Error(`Invalid chart definition path: ${path}`)

        // Consumers skip fields they do not know, so report them here.
        if (!isDeepStrictEqual(definition, value))
            throw new Error(`Chart definition has an unsupported field: ${path}`)

        digests.set(
            path,
            sha256(bytes),
        )
        // Some file systems treat IDs that differ only in case as one folder.
        const key = definition.id.toLowerCase()
        const previous = latest.get(key)

        if (
            previous
            && previous.id !== definition.id
        )
            throw new Error(`Chart IDs differ only in case: ${previous.id} and ${definition.id}`)

        if (
            !previous
            || previous.revision < definition.revision
        )
            latest.set(key, definition)
    }

    return [...latest.values()]
}

const sortByOrder = <T extends { id: string }>(
    entries: readonly T[],
    order: readonly string[],
): T[] => {
    const positions = new Map(
        order.map((id, position) => [id, position]),
    )
    const position = (entry: T): number => positions.get(entry.id) ?? order.length

    return entries.toSorted((a, b) => position(a) - position(b) || a.id.localeCompare(b.id))
}

// The index parser drops the definition's other fields.
const withKeywords = <T extends ChartTemplateDefinition | ChartExampleDefinition>(definition: T): T => ({
    ...definition,
    keywords: chartSearchKeywords(definition),
})

// Validates every revision before writing anything. Recorded digests make a
// published revision immutable, and the index is written last. Without an order,
// entries keep their current place and new ones follow by ID.
export const publishCharts = async (
    root: string,
    order?: ChartOrder,
): Promise<ChartRegistryIndex> => {
    const chartsRoot = join(root, 'compositions/charts')
    const indexPath = join(chartsRoot, 'index.json')
    const digestsPath = join(chartsRoot, 'digests.json')
    const digests = new Map<string, string>()
    const templates = await readLatest(
        chartsRoot,
        'templates',
        digests,
    )
    const examples = await readLatest(
        chartsRoot,
        'examples',
        digests,
    )
    const recorded = ((await readOptionalJson(digestsPath)) ?? {}) as Record<string, string>

    for (const [path, digest] of Object.entries(recorded)) {
        if (!digests.has(path))
            throw new Error(`Published chart revision is missing: ${path}`)

        if (digests.get(path) !== digest)
            throw new Error(`Published chart revision changed: ${path}`)
    }

    const current = await readOptionalJson(indexPath)
    const previous = current === undefined ? undefined : parseChartRegistryIndex(current)
    const index = parseChartRegistryIndex({
        templates: sortByOrder(templates, order?.templates ?? previous?.templates.map(entry => entry.id) ?? []).map(withKeywords),
        examples: sortByOrder(examples, order?.examples ?? previous?.examples.map(entry => entry.id) ?? []).map(withKeywords),
    })
    await writeJson(
        digestsPath,
        Object.fromEntries(
            [...digests].sort(([a], [b]) => a.localeCompare(b)),
        ),
    )
    await writeJson(indexPath, index)

    return index
}
