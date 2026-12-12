import {
    expect,
    it,
} from 'vitest'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import {
    sha256,
    walkFiles,
} from './publisher.ts'
import {
    isShapeRecord,
    type ShapeRecord,
} from './contracts.ts'

const sourceRoot = process.env.SVG_IMPORT_AUDIT_SOURCE
const libraryRoot = process.env.SVG_IMPORT_AUDIT_LIBRARY

it.skipIf(!sourceRoot || !libraryRoot)('accounts for every AWS SVG and preserves artwork when cropping category frames', async () => {
    const sourceFiles = (await walkFiles(sourceRoot!)).filter(path => path.toLowerCase().endsWith('.svg'))
    const recordsRoot = join(libraryRoot!, 'registry/shapes/cloud/aws')
    const records: ShapeRecord[] = []

    for (const path of await walkFiles(recordsRoot)) {
        const record = JSON.parse(await readFile(join(recordsRoot, path), 'utf8'))
        expect(isShapeRecord(record)).toBe(true)
        records.push(record)
    }

    expect(records.flatMap(record => record.sourceVariants ?? [record.sourcePath]).sort()).toEqual(sourceFiles.sort())
    const assetFiles = await walkFiles(join(libraryRoot!, 'assets'))
    expect(assetFiles.filter(path => path.startsWith('cloud/aws/')).sort()).toEqual(records.map(record => `${record.id}.svg`).sort())
    expect(assetFiles).toContain('messaging/synadia/logos/nats.svg')
    expect(assetFiles.every(path => path.split('/').length >= 4)).toBe(true)

    for (const record of records) {
        const sourceBytes = await readFile(join(sourceRoot!, record.sourcePath))
        const storedBytes = await readFile(join(libraryRoot!, record.asset))
        if (sourceBytes.includes('#879196-Border')) {
            const source = sourceBytes.toString()
            const stored = storedBytes.toString()
            expect(stored).toContain('width="80px" height="80px" viewBox="5 5 80 80"')
            expect(stored).not.toContain('#879196-Border')
            expect(stored.replace('width="80px" height="80px" viewBox="5 5 80 80"', 'width="90px" height="90px" viewBox="0 0 90 90"'))
                .toBe(source.split('\n').filter(line => !line.includes('#879196-Border')).join('\n'))
        } else {
            expect(storedBytes.equals(sourceBytes)).toBe(true)
        }
        expect(sha256(storedBytes)).toBe(record.sha256)
        expect(storedBytes.length).toBe(record.bytes)
    }
}, 60000)
