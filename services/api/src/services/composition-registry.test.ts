import {
    describe,
    expect,
    it,
    vi,
} from 'vitest'

import {
    type CompositionAudience,
    type CompositionContent,
    type CompositionRegistryPorts,
    type CompositionScope,
} from '../models/composition-contracts.ts'
import {
    canonicalJson,
    CompositionRepository,
    sha256,
    type CompositionDatabase,
} from '../models/composition-repository.ts'
import { ShapeRegistryClient } from '@lixpi/svg-shapes-library'
import { parseCompositionManifest, summarizeComposition } from '@lixpi/svg-shapes-library/compositions'
import { CompositionCatalog } from './composition-catalog.ts'
import { CompositionRegistry } from './composition-registry.ts'

const owner: CompositionScope = {
    organizationId: 'org',
    workspaceId: 'workspace',
    userId: 'owner',
}
const stranger: CompositionScope = {
    organizationId: 'another-org',
    workspaceId: 'another-workspace',
    userId: 'other-user',
}

const teammate: CompositionScope = {
    organizationId: owner.organizationId,
    workspaceId: 'teammate-workspace',
    userId: 'teammate',
}
const secondWorkspace: CompositionScope = {
    ...owner,
    workspaceId: 'another-team',
}
const guest: CompositionScope = {
    ...owner,
    userId: 'guest',
}
const memberWithoutWorkspace = {
    organizationId: owner.organizationId,
    userId: 'member-without-workspace',
}

const content: CompositionContent = {
    summary: {
        name: 'A custom composition',
        description: 'Example',
        tags: ['example'],
    },
    contracts: {
        manifest: '1',
        sdk: '1',
        primitives: [],
        capabilities: [],
    },
    manifest: { a: 'native frame' },
    preview: { text: 'custom' },
    dependencies: [],
}

class RegistryDatabase implements CompositionDatabase {
    private rows = new Map<string, Record<string, unknown>>()
    failOnOrigin?: string
    beforeWrite?: (origin: string) => Promise<void>

    private key(tableName: string, row: Record<string, unknown>): string {
        return canonicalJson([tableName, row.pk, row.sk])
    }

    transactRead: CompositionDatabase['transactRead'] = async ({ items }) =>
        items.map(({
            tableName,
            key,
        }) => structuredClone(this.rows.get(this.key(tableName, key))))

    queryItems: CompositionDatabase['queryItems'] = async ({
        keyConditions,
        sortKeyCondition,
        limit,
        fetchAllItems,
    }) => ({
        items: [...this.rows.values()].filter(row =>
            row.pk === keyConditions.pk
            && (!sortKeyCondition || (sortKeyCondition.operator === 'begins_with' && String(row.sk).startsWith(sortKeyCondition.value))),
        ).sort((left, right) => String(left.sk).localeCompare(String(right.sk))).slice(0, fetchAllItems ? Infinity : limit),
    })

    transactWrite: CompositionDatabase['transactWrite'] = async ({
        operations,
        origin,
    }) => {
        await this.beforeWrite?.(origin)

        if (origin === this.failOnOrigin)
            throw new Error('simulated cleanup interruption')

        if (operations.length > 100)
            throw new Error('DynamoDB transaction operation limit exceeded')

        const rows = new Map(this.rows)

        for (const operation of operations) {
            const row = operation.type === 'put' ? operation.item : operation.key
            const key = this.key(operation.tableName, row)
            const current = rows.get(key)
            const names = operation.expressionAttributeNames ?? {}
            const values = operation.expressionAttributeValues ?? {}
            const condition = operation.conditionExpression

            if (condition) {
                const valid = condition.startsWith('attribute_not_exists')
                    ? current === undefined || ('#organizationId' in names && current.organizationId === values[':organizationId'])
                    : Object.keys(names).filter(name => name.startsWith('#expected')).every(name =>
                        canonicalJson(current?.[names[name]!] ?? null) === canonicalJson(values[name.replace('#expected', ':expected')] ?? null),
                    )

                if (!valid)
                    throw {
                        name: 'TransactionCanceledException',
                        CancellationReasons: [{ Code: 'ConditionalCheckFailed' }],
                    }
            }

            if (operation.type === 'put')
                rows.set(key, structuredClone(operation.item))

            if (operation.type === 'delete')
                rows.delete(key)

            if (operation.type === 'update')
                rows.set(key, {
                    ...operation.key,
                    ...current,
                    ...operation.updates,
                    ...('#counter' in names && { [names['#counter']!]: Number(current?.[names['#counter']!] ?? 0) + 1 }),
                    ...('#organizationId' in names && { organizationId: values[':organizationId'] }),
                })
        }

        this.rows = rows
    }
}

const createFixture = (blobs?: CompositionRegistryPorts['blobs']) => {
    const database = new RegistryDatabase()
    const organizationMembers = new Set([
        owner.userId,
        teammate.userId,
        memberWithoutWorkspace.userId,
    ])
    const runtime: CompositionRegistryPorts['runtime'] = {
        findDependents: async () => ({
            status: 'known',
            dependents: [],
        }),
    }
    const registry = new CompositionRegistry(new CompositionRepository(database), {
        access: {
            resolve: async ({
                userId,
                workspaceId,
            }) => {
                const scope = [owner, stranger, teammate, guest, secondWorkspace].find(candidate => candidate.userId === userId && candidate.workspaceId === workspaceId)

                return scope ? {
                    organizationId: scope.organizationId,
                    canEdit: true,
                } : null
            },
            isOrganizationMember: async (
                userId,
                organizationId,
            ) => (organizationId === owner.organizationId && organizationMembers.has(userId))
                || (organizationId === stranger.organizationId && userId === stranger.userId),
        },
        blobs: blobs ?? {
            store: async () => { throw new Error('unexpected Blob write') },
            attach: () => [],
            release: async () => {},
            read: async () => new Uint8Array(),
            referenceCount: async () => null,
        },
        images: { verifyRetained: async () => null },
        runtime,
    })

    return {
        registry,
        database,
        runtime,
        organizationMembers,
    }
}

const blobFixture = () => {
    const bytesByHash = new Map<string, Uint8Array>()
    const store = vi.fn(async ({
        organizationId,
        bytes,
        mimeType,
    }: {
        organizationId: string
        bytes: Uint8Array
        mimeType: string
    }) => {
        const blobHash = sha256(bytes)
        bytesByHash.set(blobHash, bytes)

        return {
            blobKey: `${organizationId}#${blobHash}`,
            blobHash,
            organizationId,
            bucketName: 'test-bucket',
            objectKey: blobHash,
            mimeType,
            byteSize: bytes.byteLength,
            status: 'staging' as const,
            referenceCount: 0,
            createdAt: 1,
            updatedAt: 1,
        }
    })
    const release = vi.fn(async () => {})
    const blobs: CompositionRegistryPorts['blobs'] = {
        store,
        attach: () => [],
        release,
        read: async ({ blobHash }) => {
            const bytes = bytesByHash.get(blobHash)

            if (!bytes)
                throw new Error('missing fixture blob')

            return bytes
        },
        referenceCount: async () => 1,
    }

    return {
        blobs,
        store,
        release,
    }
}

const publish = async (
    registry: CompositionRegistry,
    entryId: string,
    value = content,
    {
        scope = owner,
        files,
    }: {
        scope?: CompositionScope
        files?: Parameters<CompositionRegistry['publish']>[1]['files']
    } = {},
) => {
    const draft = await registry.saveDraft(scope, {
        entryId,
        draftId: 'draft',
        requestId: 'draft1',
        content: value,
    })
    const entry = await registry.getEntry(scope, entryId)

    return await registry.publish(scope, {
        entryId,
        draftId: draft.draftId,
        requestId: 'publication1',
        expectedVersion: draft.version,
        expectedEntryVersion: entry.version,
        files,
    })
}

const changeAudience = async (
    registry: CompositionRegistry,
    entryId: string,
    audience: CompositionAudience,
) => {
    const impact = await registry.audienceImpact(owner, entryId, audience)

    return await registry.changeAudience(owner, {
        entryId,
        audience: impact.after,
        requestId: `audience-${impact.entryVersion}`,
        expectedVersion: impact.entryVersion,
        expectedImpactDigest: impact.digest,
    })
}

describe('composition registry', () => {
    it('publishes independent entries and hides their private history until an approved audience change', async () => {
        const { registry } = createFixture()
        const first = await publish(registry, 'publisher/first')
        const second = await publish(registry, 'publisher/second')
        expect(first.pin.revision).toBe(1)
        expect(second.pin.revision).toBe(1)
        expect((await registry.search(owner)).items).toHaveLength(2)
        const page = await registry.search(owner, { limit: 1 })
        expect(page.items).toHaveLength(1)
        expect(page.cursor).toBeTruthy()
        expect((await registry.search(owner, {
            limit: 1,
            cursor: page.cursor,
        })).items.map(item => item.entryId)).toEqual([second.pin.entryId])
        expect((await registry.search(stranger)).items).toHaveLength(0)
        await expect(registry.getRevision(stranger, first.pin)).rejects.toMatchObject({ code: 'COMPOSITION_NOT_FOUND' })
        const impact = await registry.audienceImpact(owner, first.pin.entryId, { kind: 'public' })
        await registry.changeAudience(owner, {
            entryId: first.pin.entryId,
            audience: impact.after,
            requestId: 'make-public',
            expectedVersion: impact.entryVersion,
            expectedImpactDigest: impact.digest,
        })
        expect((await registry.search(null)).items.map(entry => entry.entryId)).toEqual([first.pin.entryId])
        expect((await registry.getRevision(stranger, first.pin)).content).toEqual(content)
    })

    it('promotes a published composition in its organization and keeps its origin and exact revision bytes', async () => {
        const { blobs } = blobFixture()
        const {
            registry,
            organizationMembers,
        } = createFixture(blobs)
        const bytes = Buffer.from('revision source')
        const path = 'source.txt'
        const { pin } = await publish(registry, 'publisher/organization', content, {
            files: [{
                path,
                bytes,
                sha256: sha256(bytes),
                mimeType: 'text/plain',
            }],
        })
        const original = await registry.getRevision(owner, pin)
        const { pin: publicPin } = await publish(registry, 'publisher/public')
        await changeAudience(registry, publicPin.entryId, { kind: 'public' })
        const { pin: workspacePin } = await publish(registry, 'publisher/workspace')

        expect((await registry.describeAccess(owner, pin.entryId)).canMakeGlobal).toBe(true)
        expect((await registry.describeAccess(guest, pin.entryId)).canMakeGlobal).toBe(false)
        await expect(registry.getRevision(memberWithoutWorkspace, pin)).rejects.toMatchObject({ code: 'COMPOSITION_NOT_FOUND' })

        const entry = await changeAudience(registry, pin.entryId, { kind: 'organization' })
        expect(entry).toMatchObject({
            workspaceId: owner.workspaceId,
            organizationId: owner.organizationId,
            ownerUserId: owner.userId,
            audience: { kind: 'organization' },
        })
        expect((await registry.describeAccess(owner, pin.entryId)).canMakeGlobal).toBe(false)
        expect((await registry.describeAccess(owner, publicPin.entryId)).canMakeGlobal).toBe(false)
        expect(await registry.getRevision(memberWithoutWorkspace, pin)).toEqual(original)
        expect(await registry.getFile(memberWithoutWorkspace, pin, path)).toEqual(bytes)
        expect(await registry.listRevisions(memberWithoutWorkspace, pin.entryId)).toMatchObject([{ pin }])
        expect(await registry.getRevision(teammate, pin)).toEqual(original)
        const page = await registry.search(owner, { limit: 1 })
        expect(page.items.map(item => item.entryId)).toEqual([pin.entryId])
        expect(page.cursor).toBeTruthy()
        expect((await registry.search(owner, { cursor: page.cursor })).items.map(item => item.entryId)).toEqual([publicPin.entryId, workspacePin.entryId])
        expect((await registry.search(owner, { workspaceOnly: true })).items.map(item => item.entryId)).toEqual([workspacePin.entryId])
        expect((await registry.search(teammate)).items.map(item => item.entryId)).toEqual([pin.entryId, publicPin.entryId])
        expect((await registry.search(guest)).items.map(item => item.entryId)).toEqual([publicPin.entryId, workspacePin.entryId])
        expect((await registry.search(null)).items.map(item => item.entryId)).toEqual([publicPin.entryId])
        expect((await registry.searchOrganization(memberWithoutWorkspace.userId, owner.organizationId)).items.map(item => item.entryId))
            .toEqual([pin.entryId])
        expect((await registry.searchOrganization(stranger.userId, stranger.organizationId)).items).toEqual([])

        for (const reader of [null, stranger, guest]) {
            await expect(registry.getRevision(reader, pin)).rejects.toMatchObject({ code: 'COMPOSITION_NOT_FOUND' })
            await expect(registry.listRevisions(reader, pin.entryId)).rejects.toMatchObject({ code: 'COMPOSITION_NOT_FOUND' })
            await expect(registry.getFile(reader, pin, path)).rejects.toMatchObject({ code: 'COMPOSITION_NOT_FOUND' })
        }

        organizationMembers.delete(memberWithoutWorkspace.userId)
        await expect(registry.searchOrganization(memberWithoutWorkspace.userId, owner.organizationId))
            .rejects.toMatchObject({ code: 'COMPOSITION_NOT_FOUND' })
        await expect(registry.getRevision(memberWithoutWorkspace, pin)).rejects.toMatchObject({ code: 'COMPOSITION_NOT_FOUND' })

        await changeAudience(registry, pin.entryId, { kind: 'workspace' })
        expect((await registry.search(teammate)).items.map(item => item.entryId)).toEqual([publicPin.entryId])
        await expect(registry.getRevision(teammate, pin)).rejects.toMatchObject({ code: 'COMPOSITION_NOT_FOUND' })
    })

    it('checks organization audience coverage for published dependencies and saved workspace references', async () => {
        const {
            registry,
            database,
        } = createFixture()
        const dependency = await publish(registry, 'publisher/dependency')
        const consumer = await publish(registry, 'publisher/consumer', {
            ...content,
            dependencies: [dependency.pin],
        })
        const impact = await registry.audienceImpact(owner, consumer.pin.entryId, { kind: 'organization' })
        expect(impact.blockedDependencies).toEqual([{
            pin: consumer.pin,
            dependency: dependency.pin,
        }])
        await expect(changeAudience(registry, consumer.pin.entryId, { kind: 'organization' }))
            .rejects.toMatchObject({ code: 'COMPOSITION_DEPENDENCY_AUDIENCE' })

        await changeAudience(registry, dependency.pin.entryId, { kind: 'public' })
        await changeAudience(registry, consumer.pin.entryId, { kind: 'organization' })

        const node = {
            kind: 'workspaceNode',
            id: 'node',
        } as const

        for (const scope of [teammate, stranger]) {
            const binding = await registry.bindReference(scope, node, dependency.pin)
            await database.transactWrite({
                operations: binding.operations,
                logConditionalCheckFailures: false,
                origin: 'test',
            })
        }

        const narrowed = await registry.audienceImpact(owner, dependency.pin.entryId, { kind: 'organization' })
        expect(narrowed.losingAccess).toEqual([])
        expect(narrowed.hasUndisclosedLosses).toBe(true)
        await changeAudience(registry, dependency.pin.entryId, { kind: 'organization' })
        expect((await registry.bindReference(teammate, node, consumer.pin)).changed).toBe(true)
        await expect(registry.bindReference(stranger, node, dependency.pin)).rejects.toMatchObject({ code: 'COMPOSITION_NOT_FOUND' })
        await expect(publish(registry, 'publisher/guest-readable', {
            ...content,
            dependencies: [dependency.pin],
        }))
            .rejects.toMatchObject({ code: 'COMPOSITION_DEPENDENCY_AUDIENCE' })
        await expect(publish(registry, 'foreign/consumer', {
            ...content,
            dependencies: [dependency.pin],
        }, { scope: stranger }))
            .rejects.toMatchObject({ code: 'COMPOSITION_DEPENDENCY_UNAVAILABLE' })
    })

    it('fences a prune preview against new saved references and refuses runtime conflicts even with force', async () => {
        const {
            registry,
            database,
            runtime,
        } = createFixture()
        const { pin } = await publish(registry, 'publisher/first')
        const selection = { kind: 'entry' } as const
        const before = await registry.pruneImpact(owner, pin.entryId, selection)
        const binding = await registry.bindReference(owner, {
            kind: 'workspaceNode',
            id: 'n1',
        }, pin)
        await database.transactWrite({
            operations: binding.operations,
            logConditionalCheckFailures: false,
            origin: 'test',
        })
        await expect(registry.prune(owner, {
            entryId: pin.entryId,
            selection,
            digest: before.digest,
            requestId: 'prune1',
            force: true,
        })).rejects.toMatchObject({ code: 'COMPOSITION_IMPACT_CHANGED' })
        const after = await registry.pruneImpact(owner, pin.entryId, selection)
        expect(after.direct).toHaveLength(1)
        runtime.findDependents = async () => ({
            status: 'known',
            dependents: [{
                kind: 'deployment',
                workspaceId: owner.workspaceId,
                id: 'run1',
                pin,
            }],
        })
        await expect(registry.prune(owner, {
            entryId: pin.entryId,
            selection,
            digest: after.digest,
            requestId: 'prune2',
            force: true,
        })).rejects.toMatchObject({ code: 'COMPOSITION_DEPLOYMENT_CONFLICT' })
        expect((await registry.getRevision(owner, pin)).pin).toEqual(pin)
    })

    it('changes a whole audience and deletes a history larger than one DynamoDB transaction, preserving revocation during interrupted cleanup', async () => {
        const {
            registry,
            database,
        } = createFixture()
        const entryId = 'publisher/large-history'
        const revisionCount = 101

        for (let revision = 1; revision <= revisionCount; revision++) {
            const dependency = await publish(registry, `publisher/dependency-${revision}`)
            const draft = await registry.saveDraft(owner, {
                entryId,
                draftId: `draft-${revision}`,
                requestId: `draft-request-${revision}`,
                content: {
                    ...content,
                    dependencies: [dependency.pin],
                },
            })
            const entry = await registry.getEntry(owner, entryId)
            await registry.publish(owner, {
                entryId,
                draftId: draft.draftId,
                requestId: `publish-${revision}`,
                expectedVersion: draft.version,
                expectedEntryVersion: entry.version,
            })
        }

        const impact = await registry.audienceImpact(owner, entryId, { kind: 'workspace' })
        expect(impact.revisions).toHaveLength(revisionCount)
        // This history has more than 100 revision checks and more than 100
        // distinct dependency heads. One check per row cannot fit in a
        // DynamoDB transaction, even before adding policy and audit writes.
        await registry.changeAudience(owner, {
            entryId,
            audience: impact.after,
            requestId: 'change-history-audience',
            expectedVersion: impact.entryVersion,
            expectedImpactDigest: impact.digest,
        })
        const selection = { kind: 'entry' } as const
        const preview = await registry.pruneImpact(owner, entryId, selection)
        expect(preview.revisions).toHaveLength(revisionCount)
        const prune = {
            entryId,
            selection,
            digest: preview.digest,
            requestId: 'prune-entry',
            force: false,
        }
        database.failOnOrigin = 'Composition.tombstoneDeletedEntryRevision'
        await expect(registry.prune(owner, prune)).rejects.toThrow('simulated cleanup interruption')
        const pin = {
            entryId,
            revision: 1,
        }
        await expect(registry.getRevision(owner, pin)).rejects.toMatchObject({ code: 'COMPOSITION_NOT_FOUND' })
        await expect(registry.bindReference(owner, {
            kind: 'workspaceNode',
            id: 'n2',
        }, pin)).rejects.toMatchObject({ code: 'COMPOSITION_NOT_FOUND' })
        database.failOnOrigin = undefined
        await registry.resumePendingCleanup()
        expect(await registry.prune(owner, prune)).toMatchObject({
            entryId,
            removedEntry: true,
            revisions: preview.revisions,
        })
        await expect(registry.saveDraft(owner, {
            entryId,
            draftId: 'replacement',
            requestId: 'replacement',
            content,
        })).rejects.toMatchObject({ code: 'COMPOSITION_ENTRY_ID_UNAVAILABLE' })
    })

    it('rejects widening if a dependency narrows after the impact scan but before the audience commit', async () => {
        const {
            registry,
            database,
        } = createFixture()
        const dependency = await publish(registry, 'publisher/shared-dependency')
        const share = await registry.audienceImpact(owner, dependency.pin.entryId, { kind: 'public' })
        await registry.changeAudience(owner, {
            entryId: dependency.pin.entryId,
            audience: share.after,
            requestId: 'share-dependency',
            expectedVersion: share.entryVersion,
            expectedImpactDigest: share.digest,
        })
        const consumer = await publish(registry, 'publisher/consumer', {
            ...content,
            dependencies: [dependency.pin],
        })
        const widen = await registry.audienceImpact(owner, consumer.pin.entryId, { kind: 'public' })
        expect(widen.blockedDependencies).toEqual([])
        database.beforeWrite = async origin => {
            if (origin !== 'Composition.changeAudience')
                return

            database.beforeWrite = undefined
            const narrow = await registry.audienceImpact(owner, dependency.pin.entryId, { kind: 'workspace' })
            await registry.changeAudience(owner, {
                entryId: dependency.pin.entryId,
                audience: narrow.after,
                requestId: 'revoke-dependency',
                expectedVersion: narrow.entryVersion,
                expectedImpactDigest: narrow.digest,
            })
        }
        await expect(registry.changeAudience(owner, {
            entryId: consumer.pin.entryId,
            audience: widen.after,
            requestId: 'widen-consumer',
            expectedVersion: widen.entryVersion,
            expectedImpactDigest: widen.digest,
        })).rejects.toMatchObject({ code: 'COMPOSITION_IMPACT_CHANGED' })
        expect((await registry.getEntry(owner, consumer.pin.entryId)).audience).toEqual({ kind: 'workspace' })
    })

    it('rejects whole-entry pruning when a runtime binds after the last impact read', async () => {
        const {
            registry,
            database,
        } = createFixture()
        const { pin } = await publish(registry, 'publisher/concurrent-run')
        const selection = { kind: 'entry' } as const
        const impact = await registry.pruneImpact(owner, pin.entryId, selection)
        database.beforeWrite = async origin => {
            if (origin !== 'Composition.prune')
                return

            database.beforeWrite = undefined
            const binding = await registry.bindReference(owner, {
                kind: 'deployment',
                id: 'new-runtime',
            }, pin)
            await database.transactWrite({
                operations: binding.operations,
                logConditionalCheckFailures: false,
                origin: 'concurrent runtime',
            })
        }
        await expect(registry.prune(owner, {
            entryId: pin.entryId,
            selection,
            requestId: 'prune-race',
            digest: impact.digest,
            force: true,
        })).rejects.toMatchObject({ code: 'COMPOSITION_IMPACT_CHANGED' })
        const current = await registry.pruneImpact(owner, pin.entryId, selection)
        expect(current.runtime.status).toBe('conflict')
        expect(current.runtime.conflicts).toEqual([{
            kind: 'deployment',
            id: 'new-runtime',
            workspaceId: owner.workspaceId,
            pin,
        }])
        await expect(registry.prune(owner, {
            entryId: pin.entryId,
            selection,
            requestId: 'prune-again',
            digest: current.digest,
            force: true,
        })).rejects.toMatchObject({ code: 'COMPOSITION_DEPLOYMENT_CONFLICT' })
    })

    it('stages more artifact files than a single transaction allows and reuses staged bytes after an interrupted final commit', async () => {
        const {
            blobs,
            store,
        } = blobFixture()
        const {
            registry,
            database,
        } = createFixture(blobs)
        const entryId = 'publisher/large-upload'
        const draft = await registry.saveDraft(owner, {
            entryId,
            draftId: 'draft',
            requestId: 'draft',
            content,
        })
        const entry = await registry.getEntry(owner, entryId)
        const files = Array.from({ length: 105 }, (_, index) => {
            const bytes = Buffer.from(`source ${index}`)

            return {
                path: `sources/${index}.txt`,
                bytes,
                sha256: sha256(bytes),
                mimeType: 'text/plain',
            }
        })
        const request = {
            entryId,
            draftId: draft.draftId,
            requestId: 'publish-many',
            expectedVersion: draft.version,
            expectedEntryVersion: entry.version,
            files,
        }
        database.failOnOrigin = 'Composition.publish'
        await expect(registry.publish(owner, request)).rejects.toThrow('simulated cleanup interruption')
        expect(store).toHaveBeenCalledTimes(105)
        await expect(registry.getRevision(owner, {
            entryId,
            revision: 1,
        })).rejects.toMatchObject({ code: 'COMPOSITION_NOT_FOUND' })
        expect((await registry.search(owner)).items).toEqual([])
        database.failOnOrigin = undefined
        const publication = await registry.publish(owner, request)
        expect((await registry.getRevision(owner, publication.pin)).files).toHaveLength(105)
        expect(await registry.getFile(owner, publication.pin, files[0]!.path)).toEqual(files[0]!.bytes)
        expect(store).toHaveBeenCalledTimes(105)
        expect(await registry.publish(owner, request)).toEqual(publication)
    })

    it('cleans abandoned staged files without exposing them or touching a later publication', async () => {
        const {
            blobs,
            release,
        } = blobFixture()
        const {
            registry,
            database,
        } = createFixture(blobs)
        const entryId = 'publisher/abandoned-upload'
        const draft = await registry.saveDraft(owner, {
            entryId,
            draftId: 'draft',
            requestId: 'draft',
            content,
        })
        const entry = await registry.getEntry(owner, entryId)
        const bytes = Buffer.from('unpublished source')
        const request = {
            entryId,
            draftId: draft.draftId,
            requestId: 'interrupted',
            expectedVersion: draft.version,
            expectedEntryVersion: entry.version,
            files: [{
                path: 'source.txt',
                bytes,
                sha256: sha256(bytes),
                mimeType: 'text/plain',
            }],
        }
        database.failOnOrigin = 'Composition.publish'
        await expect(registry.publish(owner, request)).rejects.toThrow('simulated cleanup interruption')
        database.failOnOrigin = undefined
        const nextDraft = await registry.saveDraft(owner, {
            entryId,
            draftId: draft.draftId,
            requestId: 'draft-revision',
            expectedVersion: draft.version,
            content,
        })
        const next = await registry.publish(owner, {
            ...request,
            requestId: 'published',
            expectedVersion: nextDraft.version,
        })
        await registry.resumePendingCleanup()
        expect(release).toHaveBeenCalledTimes(1)
        expect(await registry.getFile(owner, next.pin, 'source.txt')).toEqual(bytes)
        await registry.resumePendingCleanup()
        expect(release).toHaveBeenCalledTimes(1)
    })
})

describe('documentation building blocks', () => {
    const block: CompositionContent = {
        ...content,
        manifest: {
            schemaVersion: 1,
            name: 'Project status',
            description: 'Current status',
            configuration: {},
            requires: {
                primitives: ['text'],
                capabilities: [],
            },
            dependencies: [],
            ports: [],
            layout: {
                type: 'text',
                role: 'title',
                value: 'Status',
            },
            examples: [{
                id: 'status',
                name: 'Status',
                configuration: {},
            }],
        },
    }
    const organization = {
        organizationId: owner.organizationId,
        name: 'Team',
    }
    const reader = {
        userId: owner.userId,
        organizations: [organization],
        workspaces: [
            {
                ...owner,
                name: 'Shipping',
            },
            {
                ...secondWorkspace,
                name: 'Research',
            },
        ],
    }
    const library = () => {
        const client = new ShapeRegistryClient({ baseUrl: 'https://catalog.test/' })
        const entry = summarizeComposition(parseCompositionManifest({
            ...block.manifest as object,
            pin: {
                entryId: 'lixpi/service-card',
                revision: 1,
            },
        }))
        vi.spyOn(client, 'searchCompositions').mockResolvedValue({ entries: [entry] })

        return client
    }

    it('combines built-in, public and accessible workspace publications and keeps the owner controls on a shared block', async () => {
        const { registry } = createFixture()
        await publish(registry, 'publisher/public', block)
        await changeAudience(registry, 'publisher/public', { kind: 'public' })
        await publish(registry, 'publisher/shared', block)
        await changeAudience(registry, 'publisher/shared', {
            kind: 'selected',
            workspaceIds: [secondWorkspace.workspaceId],
        })
        await publish(registry, 'publisher/other', block, { scope: secondWorkspace })
        await publish(registry, 'outside/private', block, { scope: stranger })
        const client = library()
        vi.mocked(client.searchCompositions).mockResolvedValueOnce({
            entries: [],
            cursor: 'second',
        })
        const catalog = new CompositionCatalog(registry, reader, client)
        const page = await catalog.search({})
        expect(page.cursor).toBeUndefined()
        expect(page.entries.map(entry => entry.pin.entryId)).toEqual([
            'lixpi/service-card',
            'publisher/public',
            'publisher/other',
            'publisher/shared',
        ])
        expect(page.entries.map(entry => entry.catalog)).toMatchObject([
            {
                origin: 'lixpi',
                scope: 'public',
            },
            {
                origin: 'agent',
                scope: 'public',
                canMakeGlobal: false,
            },
            {
                origin: 'agent',
                scope: 'workspace',
                workspaceName: 'Research',
                organizationName: 'Team',
            },
            {
                origin: 'agent',
                scope: 'selected',
                workspaceName: 'Shipping',
                canMakeGlobal: true,
                workspaceId: owner.workspaceId,
            },
        ])
        expect(() => catalog.scope({ workspaceId: stranger.workspaceId })).toThrow()
        expect(() => catalog.scope({ organizationId: stranger.organizationId })).toThrow()
        expect(() => catalog.scope({
            workspaceId: owner.workspaceId,
            organizationId: owner.organizationId,
        })).toThrow()
        const anonymous = new CompositionCatalog(registry, undefined, client)
        expect((await anonymous.search({})).entries.map(entry => entry.pin.entryId)).toEqual(['lixpi/service-card', 'publisher/public'])
        await expect(anonymous.history(null, 'publisher/shared')).rejects.toMatchObject({ code: 'COMPOSITION_NOT_FOUND' })
        await expect(catalog.makeGlobal('publisher/shared', secondWorkspace.workspaceId)).rejects.toMatchObject({ code: 'COMPOSITION_FORBIDDEN' })
    })

    it('keeps stored publications available if the built-in catalog is offline', async () => {
        const { registry } = createFixture()
        const { pin } = await publish(registry, 'publisher/status', block)
        const client = library()
        vi.mocked(client.searchCompositions).mockRejectedValueOnce(new Error('Offline'))
        const catalog = new CompositionCatalog(registry, reader, client)

        expect(await catalog.search({})).toMatchObject({
            entries: [{
                pin,
                catalog: {
                    origin: 'agent',
                    scope: 'workspace',
                },
            }],
            bundledUnavailable: true,
        })
    })

    it('previews a scope change, rejects a stale review and opens the same revision to organization members without a workspace', async () => {
        const { registry } = createFixture()
        const { pin } = await publish(registry, 'publisher/status', block)
        const client = library()
        const catalog = new CompositionCatalog(registry, reader, client)
        const member = new CompositionCatalog(registry, {
            userId: memberWithoutWorkspace.userId,
            organizations: [organization],
            workspaces: [],
        }, client)
        const scope = member.scope({ organizationId: owner.organizationId })
        const preview = await catalog.makeGlobal(pin.entryId, owner.workspaceId)
        expect(preview).toMatchObject({
            organizationName: 'Team',
            revisions: 1,
            blocked: false,
        })

        if (
            !preview.digest
            || !preview.entryVersion
        )
            throw new Error('The review is missing its confirmation data')

        const confirmation = {
            digest: preview.digest,
            entryVersion: preview.entryVersion,
            requestId: 'review',
        }
        await expect(catalog.makeGlobal(pin.entryId, owner.workspaceId, {
            ...confirmation,
            digest: 'stale',
        }))
            .rejects.toMatchObject({ code: 'COMPOSITION_IMPACT_CHANGED' })
        await expect(member.manifest(scope, pin)).rejects.toMatchObject({ code: 'COMPOSITION_NOT_FOUND' })
        expect((await member.search({})).entries).toHaveLength(1)
        await catalog.makeGlobal(pin.entryId, owner.workspaceId, confirmation)
        expect((await member.search({})).entries[1]?.catalog).toEqual({
            origin: 'agent',
            scope: 'organization',
            organizationName: 'Team',
            organizationId: owner.organizationId,
            canMakeGlobal: false,
        })
        expect((await catalog.search({})).entries[1]?.catalog).toMatchObject({
            workspaceName: 'Shipping',
            scope: 'organization',
        })
        expect((await member.manifest(scope, pin)).pin).toEqual(pin)
        expect((await member.history(scope, pin.entryId)).revisions).toEqual([{ revision: 1 }])
        await expect(catalog.manifest(null, pin)).rejects.toMatchObject({ code: 'COMPOSITION_NOT_FOUND' })
        await expect(catalog.makeGlobal('lixpi/service-card', owner.workspaceId)).rejects.toMatchObject({ code: 'COMPOSITION_FORBIDDEN' })
    })
})
