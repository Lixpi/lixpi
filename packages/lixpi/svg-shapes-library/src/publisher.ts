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
        shapes.sort((a, b) => Number(Boolean(b.categoryDirectories)) - Number(Boolean(a.categoryDirectories)) || a.id.localeCompare(b.id))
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

        const categoryShapes = Object.fromEntries(shapes.flatMap(shape =>
            (shape.categoryDirectories ?? []).map(directory => [directory, shape.id]),
        ))
        collections.push({
            directories: [...new Set(shapes.flatMap(shapeDirectories))].sort(),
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
