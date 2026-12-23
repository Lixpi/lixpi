import {
    describe,
    expect,
    it,
} from 'vitest'
import { parseChartSpec } from '../chart.ts'
import {
    chartCatalog,
    chartExamples,
} from './catalog.ts'
import { chartExampleDetails } from './index.ts'

const supportedKind = /This table works as written with the "(\w+)" chart kind\./
const entries = Object.entries(chartExampleDetails)

// Collects failing IDs so one run names every entry that needs work.
const failures = (check: (id: string) => boolean): string[] => entries.map(([id]) => id).filter(id => !check(id))

// =============================================================================
// COVERAGE
// =============================================================================

describe('chart example details — coverage', () => {
    it('describes every indexed Apache example and nothing else', () => {
        expect(Object.keys(chartExampleDetails).toSorted()).toEqual(
            chartExamples.map(example => example.id).toSorted(),
        )
    })

    it('gives every example its own description and data instructions', () => {
        expect(new Set(entries.map(([, detail]) => detail.description)).size).toBe(entries.length)
        expect(new Set(entries.map(([, detail]) => detail.instructions)).size).toBe(entries.length)
    })

    it('names at least one use case per example', () => {
        expect(
            failures(id => {
                const { useCases } = chartExampleDetails[id]!

                return useCases.length > 0 && useCases.every(useCase => useCase.trim().length > 0)
            }),
        ).toEqual([])
    })
})

// =============================================================================
// SAMPLE TABLES
// =============================================================================

describe('chart example details — sample tables', () => {
    it('keeps every row as wide as its unique column names', () => {
        expect(
            failures(id => {
                const {
                    columns,
                    rows,
                } = chartExampleDetails[id]!

                return rows.length > 0
                    && new Set(columns).size === columns.length
                    && rows.every(row => row.length === columns.length)
            }),
        ).toEqual([])
    })

    it('holds only text, finite numbers and gaps', () => {
        expect(
            failures(id => chartExampleDetails[id]!.rows.flat().every(
                cell => cell === null || typeof cell === 'string' || Number.isFinite(cell),
            )),
        ).toEqual([])
    })

    it('orders histogram intervals without gaps or overlap', () => {
        const { rows } = chartExampleDetails['bar-histogram']!

        for (const [index, [start, end, count]] of rows.entries()) {
            expect(Number(end)).toBeGreaterThan(Number(start))
            expect(Number(count)).toBeGreaterThanOrEqual(0)

            if (index > 0)
                expect(start).toBe(rows[index - 1]![1])
        }
    })
})

// =============================================================================
// SUPPORTED CHARTS
// =============================================================================

describe('chart example details — supported charts', () => {
    it('states for every example whether a supported kind accepts its table', () => {
        expect(
            failures(id => {
                const { instructions } = chartExampleDetails[id]!

                return supportedKind.test(instructions)
                    !== instructions.includes('No supported chart kind draws this table as written.')
            }),
        ).toEqual([])
    })

    it('only claims a supported kind when the chart parser accepts the table', () => {
        const rejected = entries.flatMap(([id, detail]) => {
            const kind = supportedKind.exec(detail.instructions)?.[1]

            if (!kind)
                return []

            try {
                parseChartSpec({
                    kind,
                    title: id,
                    columns: detail.columns,
                    rows: detail.rows,
                })

                return []
            } catch (error) {
                return [`${id} as ${kind}: ${error instanceof Error ? error.message : error}`]
            }
        })

        expect(rejected).toEqual([])
    })

    it('never recommends a quoted chart kind that does not exist', () => {
        const kinds = new Set(chartCatalog.map(entry => entry.kind))
        const unknown = entries.flatMap(
            ([id, detail]) => [...detail.instructions.matchAll(/(?:[Uu]se|with|[Tt]he) "(\w+)"/g)]
                .map(match => match[1]!)
                .filter(kind => !kinds.has(kind))
                .map(kind => `${id}: ${kind}`),
        )

        expect(unknown).toEqual([])
    })
})
