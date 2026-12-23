import { resolve } from 'node:path'
import {
    chartCatalog,
    chartExamples,
} from '../../constants/ts/chart-example-details/catalog.ts'
import { chartExampleDetails } from '../../constants/ts/chart-example-details/index.ts'
import {
    chartInterpretations,
    templateGuides,
} from '../../../../services/documentation/src/charts/guidance.ts'
import {
    publishCharts,
    stageChartRevision,
} from '../src/chart-publisher.ts'

const [library] = process.argv.slice(2)

if (!library)
    throw new Error('Usage: generate-charts.ts LIBRARY')

const root = resolve(library)
const required = <T>(
    source: Readonly<Record<string, T>>,
    key: string,
): T => {
    if (!Object.hasOwn(source, key))
        throw new Error(`Chart guidance is missing: ${key}`)

    return source[key]!
}
let written = 0

for (const template of chartCatalog) {
    const guide = required(templateGuides, template.kind)
    const changed = await stageChartRevision(
        root,
        'templates',
        {
            id: template.kind,
            kind: template.kind,
            name: template.name,
            description: guide.description,
            data: template.data,
            sample: template.sample,
            instructions: guide.instructions,
            useCases: [...guide.useCases],
            interpretation: required(chartInterpretations, template.kind),
        },
    )
    written += Number(changed)
}

for (const example of chartExamples) {
    const changed = await stageChartRevision(
        root,
        'examples',
        {
            ...example,
            ...required(chartExampleDetails, example.id),
            interpretation: required(chartInterpretations, example.category),
        },
    )
    written += Number(changed)
}

const index = await publishCharts(
    root,
    {
        templates: chartCatalog.map(template => template.kind),
        examples: chartExamples.map(example => example.id),
    },
)
process.stdout.write(`Wrote ${written} new revisions. Published ${index.templates.length} chart templates and ${index.examples.length} examples.\n`)
