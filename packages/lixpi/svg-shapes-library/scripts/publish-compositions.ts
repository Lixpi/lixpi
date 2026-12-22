import { resolve } from 'node:path'
import { publishCompositions } from '../src/publisher.ts'

const [library] = process.argv.slice(2)

if (!library)
    throw new Error('Usage: publish-compositions.ts LIBRARY')

const index = await publishCompositions(
    resolve(library),
)
process.stdout.write(`Published ${index.count} composition entries.\n`)
