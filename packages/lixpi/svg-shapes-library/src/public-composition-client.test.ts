import {
    expect,
    it,
    vi,
} from 'vitest'
import { PublicCompositionClient } from './public-composition-client.ts'
import { sha256 } from './publisher.ts'
import {
    summarizeComposition,
    type CompositionManifest,
} from './compositions.ts'

it('reads exact public pins and verifies their declared files through the anonymous API', async () => {
    const contents = 'export const fixture = 1'
    const path = 'compositions/artifacts/example.bundle'
    const manifest: CompositionManifest = {
        schemaVersion: 1,
        pin: {
            entryId: 'public/example',
            revision: 4,
        },
        name: 'Example',
        description: 'Published fixture',
        requires: {
            primitives: ['text'],
            capabilities: [],
        },
        configuration: {},
        ports: [],
        dependencies: [],
        examples: [],
        layout: {
            type: 'text',
            role: 'title',
            value: 'Fixture',
        },
        artifacts: [{
            path,
            mediaType: 'text/javascript',
            sha256: sha256(contents),
            bytes: Buffer.byteLength(contents),
            origin: 'Fixture',
            rights: 'MIT',
        }],
    }
    const fetcher = vi.fn<typeof fetch>(async input => {
        const url = new URL(String(input))

        if (url.pathname.endsWith(`/files/${  path}`))
            return new Response(contents)

        if (url.pathname.endsWith('/public/example/4'))
            return Response.json(manifest)

        if (url.pathname.endsWith('/public/example'))
            return Response.json({
                schemaVersion: 1,
                entryId: manifest.pin.entryId,
                revisions: [{ revision: 4 }],
            })

        return Response.json({ entries: [summarizeComposition(manifest)] })
    })
    const client = new PublicCompositionClient({
        baseUrl: 'https://fixture.test/api/public/compositions/',
        fetch: fetcher,
    })

    expect((await client.searchCompositions({ text: 'Example' })).entries[0].pin).toEqual(manifest.pin)
    expect((await client.compositionHistory(manifest.pin.entryId)).revisions[0].revision).toBe(4)
    expect(await client.composition(manifest.pin)).toEqual(manifest)
    expect(new TextDecoder().decode(await client.compositionArtifact(manifest, path))).toBe(contents)
    expect(fetcher.mock.calls.every(([, options]) => options?.credentials === 'omit' && options.cache === 'no-store')).toBe(true)
    await expect(client.compositionArtifact(manifest, 'other.bundle')).rejects.toThrow('not declared')
})
