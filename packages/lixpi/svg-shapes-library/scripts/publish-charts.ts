import { resolve } from 'node:path'
import { publishCharts } from '../src/chart-publisher.ts'

const [library] = process.argv.slice(2)

if (!library)
    throw new Error('Usage: publish-charts.ts LIBRARY')

const index = await publishCharts(
    resolve(library),
)
process.stdout.write(`Published ${index.templates.length} chart templates and ${index.examples.length} examples.\n`)
