import {
    describe,
    expect,
    it,
} from 'vitest'
import {
    createCompositionHost,
} from './composition-compatibility.ts'
import {
    evaluateCompositionRelease,
    type CompositionInventory,
} from './composition-release.ts'
import {
    type CompositionManifest,
} from './compositions.ts'

const fixture = (): CompositionInventory => {
    const manifest: CompositionManifest = {
        schemaVersion: 1,
        pin: {
            entryId: 'test/application',
            revision: 1,
        },
        name: 'Fixture',
        description: 'Pinned application',
        configuration: {},
        ports: [],
        dependencies: [],
        requires: {
            primitives: ['text'],
            capabilities: [],
        },
        layout: {
            type: 'text',
            role: 'title',
            value: 'Fixture',
        },
        artifacts: [{
            path: 'fixture.txt',
            mediaType: 'text/plain',
            sha256: 'a'.repeat(64),
            bytes: 5,
            origin: 'Fixture',
            rights: 'MIT',
        }],
        examples: [],
    }

    return {
        identities: {
            deployment: 'fixture',
            database: 'db',
            blobs: 'nats',
            images: 'oci',
            workloadStorage: 'volumes',
        },
        recoveryPoint: 'snapshot-1',
        revisions: [{
            pin: manifest.pin,
            digest: 'manifest-digest',
            manifest,
        }],
        deletionMarkers: [{
            entryId: 'test/old',
            revision: 1,
        }],
        blobs: [{
            digest: 'a'.repeat(64),
            references: ['test/application@1'],
        }],
        images: [],
        permissions: [{
            id: 'test/application',
            digest: 'permissions',
        }],
        views: [{
            id: 'view-1',
            pin: manifest.pin,
            digest: 'configuration-and-edges',
        }],
        deployments: [],
    }
}
const host = createCompositionHost({
    sdkVersions: [1],
    capabilities: [],
})

describe('Composition release recovery verification', () => {
    it('accepts original durable stores and an isolated approved restore with exact data', async () => {
        const expected = fixture()
        const freshCheckout = await evaluateCompositionRelease({
            expected,
            observed: structuredClone(expected),
            host,
        })
        expect(freshCheckout.ready).toBe(true)
        const restored = structuredClone(expected)
        restored.identities = {
            deployment: 'isolated',
            database: 'restore-db',
            blobs: 'restore-nats',
            images: 'restore-oci',
            workloadStorage: 'restore-volumes',
        }
        expect((await evaluateCompositionRelease({
            expected,
            observed: restored,
            host,
        })).ready).toBe(false)
        expect((await evaluateCompositionRelease({
            expected,
            observed: restored,
            host,
            restoreIdentities: restored.identities,
        })).ready).toBe(true)
    })

    it('blocks empty storage, missing artifacts, resurrection and mismatched recovery points', async () => {
        const expected = fixture()
        const observed = structuredClone(expected)
        observed.blobs = []
        observed.recoveryPoint = 'unrelated'
        observed.deletionMarkers = []
        const result = await evaluateCompositionRelease({
            expected,
            observed,
            host,
        })
        expect(result.ready).toBe(false)
        expect(result.integrityIssues).toEqual(expect.arrayContaining([
            'Stores do not share the expected recovery point',
            expect.stringContaining('Blob'),
            expect.stringContaining('Deletion marker'),
        ]))
        expect(result.pins[0].status).toBe('incompatible')
        observed.revisions = []
        expect((await evaluateCompositionRelease({
            expected,
            observed,
            host,
        })).ready).toBe(false)
    })

    it('blocks an unsupported active pin despite a newer retained revision and allows recovery', async () => {
        const expected = fixture()
        const next = structuredClone(expected.revisions[0])
        next.pin.revision = 2
        next.manifest.pin.revision = 2
        next.digest = 'new-digest'
        next.manifest.name = 'New revision'
        expected.revisions.push(next)
        const result = await evaluateCompositionRelease({
            expected,
            observed: structuredClone(expected),
            host: {
                ...host,
                primitives: [],
            },
        })
        expect(result.ready).toBe(false)
        expect(result.pins.find(result => result.active)?.pin.revision).toBe(1)
        expect(result.pins.find(result => result.active)?.status).toBe('incompatible')
        const recovered = await evaluateCompositionRelease({
            expected,
            observed: structuredClone(expected),
            host,
        })
        expect(recovered.ready).toBe(true)
        expect(recovered.pins.find(result => result.active)?.pin.revision).toBe(1)
    })
})
