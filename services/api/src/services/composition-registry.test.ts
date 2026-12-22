import {
    describe,
    expect,
    it,
    vi,
} from 'vitest'

import {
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
                const scope = [owner, stranger].find(candidate => candidate.userId === userId && candidate.workspaceId === workspaceId)

                return scope ? {
                    organizationId: scope.organizationId,
                    canEdit: true,
                } : null
            },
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

const publish = async (registry: CompositionRegistry, entryId: string, value = content) => {
    const draft = await registry.saveDraft(owner, {
        entryId,
        draftId: 'draft',
        requestId: 'draft1',
        content: value,
    })
    const entry = await registry.getEntry(owner, entryId)

    return await registry.publish(owner, {
        entryId,
        draftId: draft.draftId,
        requestId: 'publication1',
        expectedVersion: draft.version,
        expectedEntryVersion: entry.version,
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
