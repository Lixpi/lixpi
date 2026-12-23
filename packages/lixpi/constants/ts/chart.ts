// Names one published chart template. Revisions never change once published, so
// a stored chart keeps the look it was created with.
export type ChartDefinitionPin = {
    id: string
    revision: number
}

export type ChartSpec = {
    kind: string
    title: string
    columns: string[]
    rows: (string | number | null)[][]
    source?: { nodeId: string }
    definition?: ChartDefinitionPin
}

type ChartKindRule = {
    // Tells the author which columns the kind needs. Also the parser's error.
    data: string
    columns: number
    // Accepts more columns than the minimum.
    extensible?: boolean
}

const ordered = 'An ordered label or date followed by one or more numeric series. Use null for gaps.'
const split = 'One label and one nonnegative number per row.'
const profile = 'Label and three or more numeric dimensions.'
const series: ChartKindRule = {
    data: ordered,
    columns: 2,
    extensible: true,
}
const shares: ChartKindRule = {
    data: split,
    columns: 2,
}
const dimensions: ChartKindRule = {
    data: profile,
    columns: 4,
    extensible: true,
}

// The kinds the renderer can draw. Templates, samples and guidance live in the
// registry, so this module stays small enough for every parser to import.
export const chartKindRules: Readonly<Record<string, ChartKindRule>> = {
    line: series,
    bar: series,
    area: series,
    stackedBar: series,
    pie: shares,
    donut: shares,
    scatter: {
        data: 'Two numeric columns, x then y.',
        columns: 2,
    },
    funnel: shares,
    gauge: {
        data: 'One label and one number from 0 to 100.',
        columns: 2,
    },
    treemap: shares,
    heatmap: {
        data: 'X label, Y label, numeric intensity.',
        columns: 3,
    },
    radar: dimensions,
    candlestick: {
        data: 'Period, open, close, low and high.',
        columns: 5,
    },
    boxplot: {
        data: 'Label, minimum, lower quartile, median, upper quartile, maximum.',
        columns: 6,
    },
    sankey: {
        data: 'Source, target and nonnegative weight. No cycles.',
        columns: 3,
    },
    graph: {
        data: 'Source, target and nonnegative weight.',
        columns: 3,
    },
    parallel: dimensions,
}

export const chartKinds: readonly string[] = Object.keys(chartKindRules)

export const isChartTemplateId = (value: unknown): value is string => typeof value === 'string' && /^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/.test(value)

export const isChartRevision = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) > 0

const label = (v: unknown): v is string => typeof v === 'string' && !!v.trim() && v.length <= 256

export const parseChartSpec = (value: unknown): ChartSpec => {
    if (
        !value
        || typeof value !== 'object'
    )
        throw new Error('Expected chart data')

    const {
        kind,
        title,
        columns,
        rows,
        source,
        definition,
    } = value as ChartSpec

    if (new TextEncoder().encode(
        JSON.stringify(value),
    ).length > 65536)
        throw new Error('Chart data exceeds the 64 KiB snapshot limit.')

    const rule = typeof kind === 'string'
        && Object.hasOwn(chartKindRules, kind)
        ? chartKindRules[kind]
        : undefined

    if (
        !rule
        || !label(title)
        || !Array.isArray(columns)
        || columns.length > 32
        || !columns.every(label)
        || new Set(columns).size !== columns.length
        || !Array.isArray(rows)
        || !rows.length
        || rows.length > 5000
    )
        throw new Error('Choose a supported chart, a title, unique columns and 1–5000 rows.')

    const vector = ['line', 'bar', 'stackedBar', 'area'].includes(kind)
    const linked = ['sankey', 'graph'].includes(kind)
    const invalid = () => new Error(rule.data)

    if (
        columns.length < rule.columns
        || (!rule.extensible && columns.length !== rule.columns)
    )
        throw invalid()

    const edges = new Map<string, string[]>()

    for (const row of rows) {
        if (
            !Array.isArray(row)
            || row.length !== columns.length
            || !row.every(
                (cell, i) =>
                    Number.isFinite(cell) || (((i === 0 && kind !== 'scatter') || (i === 1 && (linked || kind === 'heatmap'))) && label(cell)) || (vector && i > 0 && cell === null),
            )
        )
            throw invalid()

        if (
            (linked || ['pie', 'donut', 'treemap', 'funnel', 'gauge'].includes(kind))
            && Number(
                row.at(-1),
            ) < 0
        )
            throw invalid()

        if (
            kind === 'gauge'
            && (rows.length !== 1 || Number(row[1]) > 100)
        )
            throw invalid()

        if (
            kind === 'boxplot'
            && row.some((cell, i) => i > 1 && Number(cell) < Number(row[i - 1]))
        )
            throw invalid()

        if (
            kind === 'candlestick'
            && (Number(row[3]) > Math.min(
                Number(row[1]),
                Number(row[2]),
            ) || Number(row[4]) < Math.max(
                Number(row[1]),
                Number(row[2]),
            ))
        )
            throw invalid()

        if (kind === 'sankey') {
            const from = String(row[0])
            const to = String(row[1])
            edges.set(from, [...(edges.get(from) ?? []), to])

            if (!edges.has(to))
                edges.set(to, [])
        }
    }

    if (edges.size) {
        const degrees = new Map(
            [...edges.keys()].map(key => [key, 0]),
        )

        for (const targets of edges.values())
            for (const target of targets)
                degrees.set(target, degrees.get(target)! + 1)

        const ready = [...edges.keys()].filter(key => !degrees.get(key))

        for (const key of ready)
            for (const target of edges.get(key)!) {
                degrees.set(target, degrees.get(target)! - 1)

                if (!degrees.get(target))
                    ready.push(target)
            }

        if (ready.length !== edges.size)
            throw invalid()
    }

    if (
        source !== undefined
        && !label(source?.nodeId)
    )
        throw new Error('Invalid chart source')

    if (
        definition !== undefined
        && (!isChartTemplateId(definition?.id) || !isChartRevision(definition.revision))
    )
        throw new Error('Invalid chart definition')

    return {
        kind,
        title,
        columns: [...columns],
        rows: rows.map(row => [...row]),
        ...(source ? { source: { nodeId: source.nodeId } } : {}),
        ...(definition
            ? {
                definition: {
                    id: definition.id,
                    revision: definition.revision,
                },
            }
            : {}),
    }
}
