import { createHash } from 'node:crypto'
import {
    mkdir,
    readFile,
    readdir,
    rename,
    writeFile,
} from 'node:fs/promises'
import {
    dirname,
    join,
} from 'node:path'
import {
    isShapeRecord,
    shapeDirectories,
    type ShapeCatalog,
    type ShapeCollection,
    type ShapeRecord,
} from './contracts.ts'
import {
    compositionPinKey,
    isCompositionHistory,
    parseCompositionManifest,
    summarizeComposition,
    type CompositionHistory,
    type CompositionIndex,
    type CompositionManifest,
} from './compositions.ts'
import { resolveCompositionGraph } from './composition-graph.ts'

export const sha256 = (bytes: string | Uint8Array): string => createHash('sha256').update(bytes).digest('hex')

export const writeJson = async (
    path: string,
    value: unknown,
): Promise<void> => {
    await mkdir(
        dirname(path),
        { recursive: true },
    )
    const temporary = `${path}.${process.pid}.tmp`
    await writeFile(temporary, `${JSON.stringify(value)}\n`)
    await rename(temporary, path)
}

export const walkFiles = async (root: string): Promise<string[]> => {
    const files: string[] = []

    for (const entry of await readdir(root, { withFileTypes: true })) {
        if (entry.isDirectory()) {
            for (const nested of await walkFiles(
                join(root, entry.name),
            ))
                files.push(`${entry.name}/${nested}`)
        } else if (entry.isFile())
            files.push(entry.name)
    }

    return files.sort()
}

// Validates the complete public collection before replacing any discovery file.
// Recorded digests make published revisions immutable, and a missing revision is
// an error because this command never prunes.
export const publishCompositions = async (root: string): Promise<CompositionIndex> => {
    const revisionsRoot = join(root, 'compositions/revisions')
    const entriesRoot = join(root, 'compositions/entries')
    const manifests = new Map<string, CompositionManifest>()
    const digests = new Map<string, string>()
    const entries = new Map<string, CompositionManifest[]>()

    for (const path of (await walkFiles(revisionsRoot)).filter(file => file.endsWith('.json'))) {
        const bytes = await readFile(
            join(revisionsRoot, path),
        )
        const manifest = parseCompositionManifest(
            JSON.parse(
                bytes.toString('utf8'),
            ),
        )

        if (path !== `${manifest.pin.entryId}/${manifest.pin.revision}.json`)
            throw new Error(`Invalid composition path: ${path}`)

        const key = compositionPinKey(manifest.pin)
        manifests.set(key, manifest)
        digests.set(
            key,
            sha256(bytes),
        )
        entries.set(
            manifest.pin.entryId,
            [...(entries.get(manifest.pin.entryId) ?? []), manifest].sort((a, b) => a.pin.revision - b.pin.revision),
        )
    }

    await mkdir(entriesRoot, { recursive: true })

    for (const path of (await walkFiles(entriesRoot)).filter(file => file.endsWith('.json'))) {
        const history: unknown = JSON.parse(await readFile(
            join(entriesRoot, path),
            'utf8',
        ))

        if (
            !isCompositionHistory(history)
            || path !== `${history.entryId}.json`
        )
            throw new Error(`Invalid composition history: ${path}`)

        for (const entry of history.revisions) {
            const key = compositionPinKey({
                entryId: history.entryId,
                revision: entry.revision,
            })

            if (!digests.has(key))
                throw new Error(`Published composition is missing: ${key}`)

            if (
                entry.sha256
                && entry.sha256 !== digests.get(key)
            )
                throw new Error(`Published composition changed: ${key}`)
        }
    }

    for (const [key, manifest] of manifests) {
        await resolveCompositionGraph(
            manifest.pin,
            async pin => {
                const dependency = manifests.get(
                    compositionPinKey(pin),
                )

                if (!dependency)
                    throw new Error(`Missing composition dependency: ${key} requires ${compositionPinKey(pin)}`)

                return dependency
            },
        )

        for (const artifact of manifest.artifacts ?? []) {
            const bytes = await readFile(
                join(root, artifact.path),
            )

            if (
                bytes.length !== artifact.bytes
                || sha256(bytes) !== artifact.sha256
            )
                throw new Error(`Composition artifact does not match its pin: ${key} requires ${artifact.path}`)
        }
    }

    const sorted = [...entries].sort(([a], [b]) => a.localeCompare(b))

    for (const [entryId, revisions] of sorted) {
        const history: CompositionHistory = {
            schemaVersion: 1,
            entryId,
            revisions: revisions.map(
                manifest => ({
                    revision: manifest.pin.revision,
                    sha256: digests.get(
                        compositionPinKey(manifest.pin),
                    ),
                }),
            ),
        }
        await writeJson(
            join(entriesRoot, `${entryId}.json`),
            history,
        )
    }

    const summaries = sorted.map(([, revisions]) => summarizeComposition(revisions.at(-1)!))
    const pages: string[] = []

    for (let offset = 0; offset < summaries.length; offset += 64) {
        const path = `compositions/pages/page-${offset / 64 + 1}.json`
        await writeJson(
            join(root, path),
            {
                schemaVersion: 1,
                entries: summaries.slice(offset, offset + 64),
            },
        )
        pages.push(path)
    }

    const index: CompositionIndex = {
        schemaVersion: 1,
        revision: sha256(
            JSON.stringify(
                [...digests].sort(([a], [b]) => a.localeCompare(b)),
            ),
        ),
        count: summaries.length,
        pages,
    }
    await writeJson(
        join(root, 'compositions/index.json'),
        index,
    )

    return index
}

export const publishCatalog = async (root: string): Promise<ShapeCatalog> => {
    const recordsRoot = join(root, 'registry/shapes')
    const groups = new Map<string, ShapeRecord[]>()

    for (const path of await walkFiles(recordsRoot)) {
        if (!path.endsWith('.json'))
            continue

        const record = JSON.parse(await readFile(
            join(recordsRoot, path),
            'utf8',
        )) as ShapeRecord

        if (
            !isShapeRecord(record)
            || path !== `${record.id}.json`
        )
            throw new Error(`Invalid registry record: ${path}`)

        const records = groups.get(record.collection) ?? []
        records.push(record)
        groups.set(record.collection, records)
    }

    const collections: ShapeCollection[] = []

    for (const [id, shapes] of [...groups].sort(([a], [b]) => a.localeCompare(b))) {
        shapes.sort(
            (a, b) => Number(
                Boolean(b.categoryDirectories),
            ) - Number(
                Boolean(a.categoryDirectories),
            ) || a.id.localeCompare(b.id),
        )
        const pages: string[] = []

        for (let offset = 0; offset < shapes.length; offset += 64) {
            const page = {
                schemaVersion: 1,
                collection: id,
                shapes: shapes.slice(offset, offset + 64),
            }
            const path = `registry/collections/${id}/page-${Math.floor(offset / 64) + 1}.json`
            await writeJson(
                join(root, path),
                page,
            )
            pages.push(path)
        }

        const categoryShapes = Object.fromEntries(
            shapes.flatMap(shape => (shape.categoryDirectories ?? []).map(directory => [directory, shape.id])),
        )
        collections.push({
            directories: [...new Set(
                shapes.flatMap(shapeDirectories),
            )].sort(),
            ...(Object.keys(categoryShapes).length ? { categoryShapes } : {}),
            id,
            name: id.split('/').slice(2).join(' / ').replaceAll('-', ' '),
            domain: shapes[0].domain,
            provider: shapes[0].provider,
            count: shapes.length,
            pages,
        })
    }

    const catalog: ShapeCatalog = {
        schemaVersion: 1,
        revision: sha256(
            JSON.stringify([...groups]),
        ),
        count: collections.reduce((total, collection) => total + collection.count, 0),
        collections,
    }
    await writeJson(
        join(root, 'catalog.json'),
        catalog,
    )

    return catalog
}
