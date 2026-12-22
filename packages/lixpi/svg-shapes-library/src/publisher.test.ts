import {
    afterEach,
    describe,
    expect,
    it,
} from 'vitest'
import {
    mkdtemp,
    mkdir,
    readFile,
    rm,
    writeFile,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
    type AddressInfo,
} from 'node:net'
import {
    publishCatalog,
    publishCompositions,
    sha256,
    writeJson,
} from './publisher.ts'
import {
    type CompositionManifest,
} from './compositions.ts'
import { createShapeAssetServer } from './http-server.ts'
import { ShapeRegistryClient } from './client.ts'
import {
    type ShapeRecord,
} from './contracts.ts'

const roots: string[] = []
afterEach(async () => {
    for (const root of roots.splice(0))
        await rm(root, {
            recursive: true,
            force: true,
        })
})

const addShape = async (root: string, index: number): Promise<ShapeRecord> => {
    const svg = `<svg xmlns="http://www.w3.org/2000/svg"><desc>${index}</desc></svg>`
    const hash = sha256(svg)
    const record: ShapeRecord = {
        id: `research/lixpi/diagrams/shape-${index}`,
        name: `Shape ${index}`,
        domain: 'research',
        provider: 'lixpi',
        collection: 'research/lixpi/diagrams',
        sourcePath: `shape-${index}.svg`,
        attribution: 'Test fixture',
        ownership: 'lixpi',
        asset: `assets/research/lixpi/diagrams/shape-${index}.svg`,
        sha256: hash,
        bytes: Buffer.byteLength(svg),
    }
    await mkdir(join(root, 'assets/research/lixpi/diagrams'), { recursive: true })
    await writeFile(join(root, record.asset), svg)
    await writeJson(join(root, `registry/shapes/${record.id}.json`), record)

    return record
}

describe('independent asset publication', () => {
    it('discovers a second independently published composition and preserves the original revision', async () => {
        const root = await mkdtemp(join(tmpdir(), 'composition-library-'))
        roots.push(root)
        const make = (entryId: string, revision: number, name: string): CompositionManifest => ({
            schemaVersion: 1,
            pin: {
                entryId,
                revision,
            },
            name,
            description: 'Independent fixture composition',
            requires: {
                primitives: ['text'],
                capabilities: [],
            },
            configuration: {},
            ports: [],
            dependencies: [],
            layout: {
                type: 'text',
                role: 'title',
                value: name,
            },
            examples: [{
                id: 'preview',
                name: 'Preview',
                configuration: {},
            }],
        })
        const first = make('test/first', 1, 'First')
        const second = make('test/second', 1, 'Second')
        const bundle = 'export const fixture = true'
        const digest = sha256(bundle)
        const path = `compositions/artifacts/${digest}.bundle`
        await mkdir(join(root, 'compositions/artifacts'), { recursive: true })
        await writeFile(join(root, path), bundle)
        second.artifacts = [{
            path,
            mediaType: 'text/javascript',
            sha256: digest,
            bytes: Buffer.byteLength(bundle),
            origin: 'Fixture',
            rights: 'MIT',
        }]
        await writeJson(join(root, 'compositions/revisions/test/first/1.json'), first)
        await publishCompositions(root)
        const server = createShapeAssetServer(root)
        await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
        const client = new ShapeRegistryClient({ baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}/` })

        try {
            expect((await client.searchCompositions()).entries.map(entry => entry.name)).toEqual(['First'])
            await writeJson(join(root, 'compositions/revisions/test/second/1.json'), second)
            await writeJson(join(root, 'compositions/revisions/test/first/2.json'), make('test/first', 2, 'New first'))
            await publishCompositions(root)
            expect((await client.searchCompositions({ text: 'second' })).entries[0].pin).toEqual(second.pin)
            expect(new TextDecoder().decode(await client.compositionArtifact(second, path))).toBe(bundle)
            await expect(client.compositionArtifact(first, path)).rejects.toThrow('not declared')
            await writeFile(join(root, path), 'replaced bytes')
            await expect(client.compositionArtifact(second, path)).rejects.toThrow('does not match its digest')
            await writeFile(join(root, path), bundle)
            expect(await client.composition(first.pin)).toEqual(first)
            expect((await client.compositionHistory(first.pin.entryId)).revisions.map(entry => entry.revision)).toEqual([1, 2])
            await writeJson(join(root, 'compositions/revisions/test/first/1.json'), make('test/first', 1, 'Changed'))
            await expect(publishCompositions(root)).rejects.toThrow('Published composition changed')
        } finally {
            server.closeAllConnections()
            await new Promise<void>(resolve => server.close(() => resolve()))
        }
    })
    it('paginates metadata, caches artwork, and serves new shapes without restarting the server or client', async () => {
        const root = await mkdtemp(join(tmpdir(), 'shape-library-'))
        roots.push(root)

        for (let index = 0; index < 65; index++)
            await addShape(root, index)

        const catalog = await publishCatalog(root)
        expect(catalog.collections[0].pages).toHaveLength(2)
        const server = createShapeAssetServer(root)
        await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
        const endpoint = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`
        const client = new ShapeRegistryClient({ baseUrl: endpoint })

        try {
            expect((await client.page(catalog.collections[0], 0)).shapes).toHaveLength(64)
            expect((await client.page(catalog.collections[0], 1)).shapes).toHaveLength(1)
            const added = await addShape(root, 65)
            await publishCatalog(root)
            expect((await client.catalog()).count).toBe(66)
            expect(await client.resolve(added.id)).toEqual(added)
            const response = await fetch(client.assetUrl(added))
            expect(response.headers.get('cache-control')).toBe('public, no-cache')
            expect(response.headers.get('content-type')).toBe('image/svg+xml')
            expect(response.headers.get('content-security-policy')).toContain('sandbox')
            expect(response.headers.get('access-control-allow-origin')).toBe('*')
            expect(sha256(new Uint8Array(await response.arrayBuffer()))).toBe(added.sha256)
            const conditional = await fetch(client.assetUrl(added), { headers: { 'If-None-Match': response.headers.get('etag')! } })
            expect(conditional.status).toBe(304)
            expect((await fetch(`${endpoint}catalog.json`)).headers.get('cache-control')).toBe('public, no-cache')
            expect((await fetch(`${endpoint}missing.svg`)).status).toBe(404)
            expect((await fetch(`${endpoint}catalog.json`, { method: 'POST' })).status).toBe(405)
            expect((await fetch(`${endpoint}registry/shapes/%2e%2e%2f%2e%2e%2fcatalog.json`)).status).toBe(404)
            expect((await fetch(client.assetUrl(added), { method: 'HEAD' })).headers.get('content-length')).toBe(String(added.bytes))
            expect((await client.page(catalog.collections[0], 1)).shapes).toHaveLength(2)
            expect(await readFile(join(root, added.asset), 'utf8')).toContain('<svg')
        } finally {
            server.closeAllConnections()
            await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
        }
    })
})
