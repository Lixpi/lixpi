import { createRequire } from 'node:module'
import {
    mkdir,
    readFile,
    writeFile,
} from 'node:fs/promises'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import {
    sha256,
    writeJson,
} from '../src/publisher.ts'
import {
    type CompositionManifest,
} from '../src/compositions.ts'

const [libraryPath, toolDirectory] = process.argv.slice(2)

if (
    !libraryPath
    || !toolDirectory
)
    throw new Error('Usage: build-counter-fixture.ts LIBRARY TOOL_DIRECTORY')

const library = resolve(libraryPath)
const tool = createRequire(
    resolve(toolDirectory, 'package.json'),
)
const { build } = await import(pathToFileURL(
    tool.resolve('vite'),
).href)
const source = 'compositions/sources/examples/interactive-counter.ts'
const input = resolve(library, source)
const result = await build({
    configFile: false,
    resolve: { alias: { 'd3-selection': tool.resolve('d3-selection') } },
    build: {
        target: 'esnext',
        minify: false,
        lib: {
            entry: input,
            formats: ['es'],
            fileName: 'counter',
        },
        write: false,
    },
})
const outputs = Array.isArray(result) ? result : [result]
const chunks = outputs.flatMap(output => output.output).filter(output => output.type === 'chunk')

if (chunks.length !== 1)
    throw new Error('The fixture must produce one self-contained module')

const license = await readFile(
    resolve(
        tool.resolve('d3-selection'),
        '../../LICENSE',
    ),
    'utf8',
)
const code = `// d3-selection 3.0.0 license\n${license
    .trimEnd()
    .split('\n').map(line => `// ${line}`)
    .join('\n')}\n${chunks[0].code as string}`
const bundleHash = sha256(code)
const bundle = `compositions/artifacts/${bundleHash}.bundle`
const bytes = await readFile(input)
const manifest: CompositionManifest = {
    schemaVersion: 1,
    pin: {
        entryId: 'examples/interactive-counter',
        revision: 1,
    },
    name: 'Interactive counter',
    description: 'A TypeScript interface bundled with D3 selection, running on the sandboxed guest SDK.',
    tags: ['custom-interface', 'example'],
    requires: {
        sdk: 1,
        primitives: ['stack', 'text', 'frame'],
        capabilities: ['state'],
    },
    configuration: { initial: {
        type: 'integer',
        default: 0,
    } },
    ports: [],
    dependencies: [],
    layout: {
        type: 'stack',
        surface: 'card',
        children: [
            {
                type: 'text',
                role: 'body',
                value: 'Open the example interface to increment a counter.',
            },
            {
                type: 'frame',
                interfaceId: 'counter',
                label: 'Interactive counter',
                height: 100,
            },
        ],
    },
    interfaces: [{
        id: 'counter',
        entry: bundle,
        capabilities: ['state'],
    }],
    artifacts: [
        {
            path: source,
            mediaType: 'text/typescript',
            sha256: sha256(bytes),
            bytes: bytes.byteLength,
            origin: 'Lixpi',
            rights: 'MIT',
        },
        {
            path: bundle,
            mediaType: 'text/javascript',
            sha256: bundleHash,
            bytes: Buffer.byteLength(code),
            origin: 'Lixpi with d3-selection',
            rights: 'MIT and ISC',
        },
    ],
    examples: [{
        id: 'counter',
        name: 'Interactive preview',
        configuration: { initial: 3 },
    }],
    provenance: {
        publisher: 'Lixpi',
        license: 'MIT',
    },
}
const manifestPath = resolve(library, 'compositions/revisions/examples/interactive-counter/1.json')
let existing: string | undefined

try {
    existing = await readFile(manifestPath, 'utf8')
} catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT')
        throw error
}

if (
    existing
    && existing !== `${JSON.stringify(manifest)}\n`
)
    throw new Error('The existing fixture revision differs from this build; assign another revision')

await mkdir(
    resolve(library, 'compositions/artifacts'),
    { recursive: true },
)
await writeFile(
    resolve(library, bundle),
    code,
)

if (!existing)
    await writeJson(manifestPath, manifest)
