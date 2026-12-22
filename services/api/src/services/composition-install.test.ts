import {
    describe,
    expect,
    it,
    vi,
} from 'vitest'
import {
    type ShapeRegistryClient,
} from '@lixpi/svg-shapes-library'
import {
    type CompositionManifest,
    type CompositionPin,
} from '@lixpi/svg-shapes-library/compositions'
import {
    CompositionError,
    type CompositionEntry,
    type CompositionRevision,
} from '../models/composition-contracts.ts'
import {
    sha256,
    type CompositionHeadRecord,
} from '../models/composition-repository.ts'
import {
    type CompositionRegistry,
} from './composition-registry.ts'
import {
    BundledCompositionInstaller,
    compositionInstallationScope,
} from './composition-install.ts'

const scope = compositionInstallationScope('deployment')
const dependencyPin = {
    entryId: 'lixpi/dependency',
    revision: 1,
}
const examplePin = {
    entryId: 'examples/custom',
    revision: 1,
}
const bytes = Buffer.from('bundled source')
const artifactDigest = sha256(bytes)
const manifest = (pin: CompositionPin, dependencies: CompositionPin[] = []): CompositionManifest => ({
    schemaVersion: 1,
    pin,
    name: pin.entryId,
    description: 'Bundled example',
    requires: {
        primitives: [],
        capabilities: [],
    },
    configuration: {},
    ports: [],
    dependencies,
    layout: {
        kind: 'stack',
        children: [],
    } as CompositionManifest['layout'],
    examples: [],
    artifacts: [{
        path: 'source.txt',
        mediaType: 'text/plain',
        sha256: artifactDigest,
        bytes: bytes.length,
        origin: 'fixture',
        rights: 'fixture',
    }],
})
const manifests = new Map([
    [dependencyPin.entryId, manifest(dependencyPin)],
    [examplePin.entryId, manifest(examplePin, [dependencyPin])],
])
const digest = 'a'.repeat(64)

const fixture = () => {
    const entries = new Map<string, CompositionEntry>()
    const revisions = new Map<string, CompositionRevision>()
    const drafts = new Map<string, Awaited<ReturnType<CompositionRegistry['saveDraft']>>>()
    const allocated = new Map<string, number>()
    const client = {
        compositionIndex: async () => ({
            schemaVersion: 1,
            revision: 'index',
            count: 2,
            pages: ['page-1'],
        }),
        compositionPage: async () => ({
            schemaVersion: 1,
            entries: [{ pin: examplePin }, { pin: {
                entryId: 'another-publisher/ignored',
                revision: 1,
            } }],
        }),
        compositionHistory: async (entryId: string) => ({
            schemaVersion: 1,
            entryId,
            revisions: [{
                revision: 1,
                sha256: digest,
            }],
        }),
        composition: vi.fn(async (pin: CompositionPin, options: { sha256?: string }) => {
            expect(options.sha256).toBe(digest)

            return manifests.get(pin.entryId)!
        }),
        compositionArtifact: vi.fn(async () => bytes),
    }
    const getEntry: CompositionRegistry['getEntry'] = async (_, entryId) => {
        const entry = entries.get(entryId)

        if (!entry)
            throw new CompositionError('COMPOSITION_NOT_FOUND')

        return entry
    }
    const registry = {
        getEntry,
        getRevision: async (_: unknown, pin: CompositionPin) => {
            const revision = revisions.get(pin.entryId)

            if (!revision)
                throw new CompositionError('COMPOSITION_NOT_FOUND')

            return revision
        },
        getFile: vi.fn(async () => bytes),
        saveDraft: vi.fn<CompositionRegistry['saveDraft']>(async (_, request) => {
            if (!entries.has(request.entryId))
                entries.set(request.entryId, {
                    ...scope,
                    entryId: request.entryId,
                    ownerUserId: scope.userId,
                    publisherId: request.entryId.split('/')[0]!,
                    audience: { kind: 'workspace' },
                    version: 1,
                    latestRevision: 0,
                    summary: null,
                    createdAt: 1,
                    updatedAt: 1,
                })

            const draft = {
                ...request,
                version: 1,
                baseRevision: 0,
                createdBy: scope.userId,
                createdAt: 1,
                updatedAt: 1,
            }
            drafts.set(request.entryId, draft)

            return draft
        }),
        publish: vi.fn<CompositionRegistry['publish']>(async (_, request) => {
            const entry = entries.get(request.entryId)!
            const draft = drafts.get(request.entryId)!
            const pin = {
                entryId: request.entryId,
                revision: entry.latestRevision + 1,
            }
            allocated.set(request.entryId, pin.revision)
            revisions.set(request.entryId, {
                pin,
                content: draft.content,
                contentDigest: digest,
                dependencyClosure: draft.content.dependencies,
                baseRevision: 0,
                publishedAt: 1,
                publishedBy: scope.userId,
                files: (request.files ?? []).map(file => ({
                    path: file.path,
                    mimeType: file.mimeType,
                    sha256: file.sha256,
                    byteSize: file.bytes.byteLength,
                })),
                images: [],
            })
            entry.latestRevision = pin.revision
            entry.version++

            return {
                pin,
                contentDigest: digest,
                entryVersion: entry.version,
            }
        }),
        audienceImpact: async (_: unknown, entryId: string) => ({
            entryId,
            entryVersion: entries.get(entryId)!.version,
            digest,
        }),
        changeAudience: vi.fn<CompositionRegistry['changeAudience']>(async (_, request) => {
            const entry = entries.get(request.entryId)!
            entry.audience = request.audience
            entry.version++

            return entry
        }),
    }
    const readHead = async (entryId: string): Promise<CompositionHeadRecord | undefined> => {
        const entry = entries.get(entryId)

        return entry ? {
            ...entry,
            pk: entryId,
            sk: 'HEAD',
            status: 'active',
            permissionVersion: 1,
            allocatedRevision: allocated.get(entryId) ?? 0,
        } : undefined
    }
    const installer = () => new BundledCompositionInstaller(client as unknown as ShapeRegistryClient, registry as unknown as CompositionRegistry, scope, readHead)

    return {
        installer,
        client,
        registry,
        entries,
        allocated,
    }
}

describe('bundled composition installation', () => {
    it('installs pins and artifacts in dependency order and verifies exact existing revisions on redeploy', async () => {
        const {
            installer,
            registry,
            client,
        } = fixture()
        expect(await installer().install()).toBe(2)
        expect(registry.publish.mock.calls.map(([, request]) => request.entryId)).toEqual([dependencyPin.entryId, examplePin.entryId])
        expect(registry.changeAudience).toHaveBeenCalledTimes(2)
        expect(await installer().install()).toBe(2)
        expect(registry.publish).toHaveBeenCalledTimes(2)
        expect(registry.getFile).toHaveBeenCalledTimes(2)
        expect(client.composition).toHaveBeenCalledTimes(4)
    })

    it('rejects an existing foreign owner and a pruned revision rather than renumbering or claiming them', async () => {
        const {
            installer,
            registry,
            entries,
            allocated,
        } = fixture()
        await installer().install()
        const entry = entries.get(dependencyPin.entryId)!
        entry.ownerUserId = 'another-owner'
        await expect(installer().install()).rejects.toMatchObject({ code: 'COMPOSITION_FORBIDDEN' })
        entry.ownerUserId = scope.userId
        registry.getRevision = async () => { throw new CompositionError('COMPOSITION_NOT_FOUND') }
        entry.latestRevision = 0
        allocated.set(dependencyPin.entryId, 1)
        await expect(installer().install()).rejects.toMatchObject({ code: 'COMPOSITION_BASE_CHANGED' })
        expect(registry.publish).toHaveBeenCalledTimes(2)
    })
})
