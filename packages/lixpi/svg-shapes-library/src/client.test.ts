import {
    describe,
    expect,
    it,
    vi,
} from 'vitest'
import { ShapeRegistryClient } from './client.ts'
import {
    type ShapeRecord,
} from './contracts.ts'

const hash = 'a'.repeat(64)
const shape: ShapeRecord = {
    id: 'cloud/aws/compute/example',
    name: 'Example',
    domain: 'cloud',
    provider: 'aws',
    collection: 'cloud/aws/compute',
    sourcePath: 'example.svg',
    attribution: 'Fixture',
    ownership: 'third-party',
    asset: 'assets/cloud/aws/compute/example.svg',
    sha256: hash,
    bytes: 10,
}

describe('runtime shape resolution', () => {
    it('does no startup I/O and resolves a selected ID without loading a catalog or artwork', async () => {
        const fetcher = vi.fn<typeof fetch>(async () => Response.json(shape))
        const client = new ShapeRegistryClient({
            baseUrl: 'https://assets.example/library/',
            fetch: fetcher,
        })
        expect(fetcher).not.toHaveBeenCalled()
        const resolved = await client.resolve(shape.id)
        expect(fetcher).toHaveBeenCalledTimes(1)
        expect(String(fetcher.mock.calls[0][0])).toBe('https://assets.example/library/registry/shapes/cloud/aws/compute/example.json')
        expect(client.assetUrl(resolved)).toBe('https://assets.example/library/assets/cloud/aws/compute/example.svg')
        expect(fetcher).toHaveBeenCalledTimes(1)
    })

    it('rejects traversal and remote URLs before fetching', async () => {
        const fetcher = vi.fn()
        const client = new ShapeRegistryClient({
            baseUrl: 'https://assets.example/',
            fetch: fetcher,
        })

        for (const id of ['cloud/aws/../secret', 'https://host/a/b/c', 'cloud/aws/%2e%2e/file', '/cloud/aws/c/x'])
            await expect(client.resolve(id)).rejects.toThrow('Invalid shape identifier')

        expect(fetcher).not.toHaveBeenCalled()
    })

    it('rejects a response that redirects artwork outside the asset namespace', async () => {
        const client = new ShapeRegistryClient({
            baseUrl: 'https://assets.example/',
            fetch: vi.fn(async () => Response.json({
                ...shape,
                asset: 'https://other.example/payload.svg',
            })),
        })
        await expect(client.resolve(shape.id)).rejects.toThrow('Invalid shape record')
    })

    it('passes cancellation to fetch and does not hide HTTP failures', async () => {
        const fetcher = vi.fn<typeof fetch>(async () => new Response(null, { status: 404 }))
        const client = new ShapeRegistryClient({
            baseUrl: 'https://assets.example/',
            fetch: fetcher,
        })
        const abort = new AbortController()
        await expect(client.resolve(shape.id, abort.signal)).rejects.toThrow('404')
        expect(fetcher.mock.calls[0][1]?.signal).toBe(abort.signal)
    })
})
