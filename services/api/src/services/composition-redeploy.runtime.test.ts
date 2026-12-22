import { createHash, randomUUID } from 'node:crypto'
import { describe, expect, it, vi } from 'vitest'
import NatsService from '@lixpi/nats-service'
import DynamoDBService from '@lixpi/dynamodb-service'
import { createCompositionRegistry } from './composition-registry.ts'
import {
    type CompositionContent,
    type CompositionPin,
    type CompositionScope,
} from '../models/composition-contracts.ts'

const endpoint = process.env.COMPOSITION_PROOF_DYNAMODB
const scope: CompositionScope = {
    workspaceId: 'workspace',
    userId: 'owner',
    organizationId: 'tenant',
}

const connect = () => {
    if (
        endpoint !== 'http://lixpi-session-dynamodb-proof:8000'
        || process.env.ORG_NAME !== 'proof'
        || process.env.STAGE !== 'local'
    )
        throw new Error('Composition acceptance requires the disposable DynamoDB Local instance')

    const database = new DynamoDBService({
        endpoint,
        region: 'us-east-1',
    })
    const registry = createCompositionRegistry({
        access: {
            resolve: async ({
                userId,
                workspaceId,
            }) => userId === scope.userId
                && workspaceId === scope.workspaceId
                ? {
                    organizationId: scope.organizationId,
                    canEdit: true,
                }
                : null,
        },
        runtime: { findDependents: async () => ({
            status: 'known',
            dependents: [],
        }) },
    }, database)

    return {
        database,
        registry,
    }
}

describe.runIf(Boolean(endpoint))('Composition reattachment on an isolated database', () => {
    it.runIf(Boolean(process.env.COMPOSITION_STORAGE_PHASE))('retains shared files across independent API processes and revokes old public readers', async () => {
        const server = process.env.NATIVE_NATS_TEST_SERVER
        const phase = process.env.COMPOSITION_STORAGE_PHASE
        const publisher = process.env.COMPOSITION_PROOF_PUBLISHER

        if (
            server !== 'nats://lixpi-nats-native-storage-test:4222'
            || !publisher
            || !/^proof-[a-z0-9]+$/.test(publisher)
            || !phase
            || !['seed', 'restore'].includes(phase)
        )
            throw new Error('The file proof requires the isolated native broker and proof publisher')

        const {
            registry,
            database,
        } = connect()
        vi.stubGlobal('dynamoDBService', database)
        vi.stubEnv('NATS_STREAM_REPLICAS', '1')
        const service = await NatsService.init({
            servers: [server],
            name: 'composition-storage',
            streamReplicas: 1,
            initialConnectMaxAttempts: 1,
        })
        const entryId = `${publisher  }/report`
        const pin = {
            entryId,
            revision: 1,
        }
        const files = ['src/main.ts', 'bundle.js', 'assets/report.svg', 'manual.md', 'copy.md'].map(path => {
            const bytes = new TextEncoder().encode(path.endsWith('.md') ? 'Shared instructions' : path)

            return {
                path,
                mimeType: 'text/plain',
                bytes,
                sha256: createHash('sha256').update(bytes).digest('hex'),
            }
        })

        try {
            if (phase === 'seed') {
                const content: CompositionContent = {
                    summary: {
                        name: 'Report',
                        description: 'Storage proof',
                        tags: [],
                    },
                    contracts: {
                        manifest: '1',
                        sdk: '1',
                        primitives: ['text'],
                        capabilities: [],
                    },
                    manifest: { name: 'Report' },
                    preview: { name: 'Report' },
                    dependencies: [],
                }
                const draft = await registry.saveDraft(scope, {
                    entryId,
                    draftId: 'one',
                    requestId: 'draft',
                    content,
                })
                const entry = await registry.getEntry(scope, entryId)
                const result = await registry.publish(scope, {
                    entryId,
                    draftId: 'one',
                    requestId: 'publish',
                    expectedVersion: draft.version,
                    expectedEntryVersion: entry.version,
                    files,
                })

                expect(result.pin).toEqual(pin)
                const audience = { kind: 'public' as const }
                const share = await registry.audienceImpact(scope, entryId, audience)
                await registry.changeAudience(scope, {
                    entryId,
                    audience,
                    requestId: 'share',
                    expectedVersion: share.entryVersion,
                    expectedImpactDigest: share.digest,
                })
            }

            for (const file of files)
                expect(await registry.getFile(null, pin, file.path)).toEqual(file.bytes)

            if (phase === 'restore') {
                const audience = { kind: 'workspace' as const }
                const restrict = await registry.audienceImpact(scope, entryId, audience)
                await registry.changeAudience(scope, {
                    entryId,
                    audience,
                    requestId: 'restrict',
                    expectedVersion: restrict.entryVersion,
                    expectedImpactDigest: restrict.digest,
                })
                await expect(registry.getFile(null, pin, 'manual.md')).rejects.toThrow('COMPOSITION_NOT_FOUND')
                expect(await registry.getFile(scope, pin, 'manual.md')).toEqual(files[3]!.bytes)
            }
        } finally {
            await service.disconnect()
            vi.unstubAllGlobals()
            vi.unstubAllEnvs()
        }
    }, 30000)

    it('reads nested pins after a cold reconnect and fences pruning against concurrent graph bindings', async () => {
        const { registry } = connect()
        const publisher = `test-${  randomUUID()}`
        const publish = async (name: string, dependencies: CompositionPin[]) => {
            const entryId = `${publisher  }/${  name}`
            const content: CompositionContent = {
                summary: {
                    name,
                    description: 'Storage fixture',
                    tags: [],
                },
                contracts: {
                    manifest: '1',
                    sdk: '1',
                    primitives: ['text'],
                    capabilities: [],
                },
                manifest: {
                    name,
                    dependencies,
                },
                preview: { name },
                dependencies,
            }
            const draft = await registry.saveDraft(scope, {
                entryId,
                draftId: 'draft',
                requestId: 'create',
                content,
            })
            const entry = await registry.getEntry(scope, entryId)
            const request = {
                entryId,
                draftId: draft.draftId,
                requestId: 'publish',
                expectedVersion: draft.version,
                expectedEntryVersion: entry.version,
            }
            const result = await registry.publish(scope, request)

            expect(await registry.publish(scope, request)).toEqual(result)

            return result.pin
        }
        const child = await publish('child', [])
        const root = await publish('parent', [child])
        const restarted = connect()
        const loaded = await restarted.registry.getRevision(scope, root)

        expect(loaded.dependencyClosure).toEqual([child])
        expect((await restarted.registry.search(scope, { query: publisher })).items).toHaveLength(2)
        await expect(restarted.registry.getRevision(null, root)).rejects.toThrow('COMPOSITION_NOT_FOUND')
        const selection = { kind: 'entry' as const }
        const before = await restarted.registry.pruneImpact(scope, child.entryId, selection)
        const binding = await restarted.registry.bindReference(scope, {
            kind: 'workspaceNode',
            id: 'one',
        }, root)

        await restarted.database.transactWrite({ operations: binding.operations })
        const erase = {
            entryId: child.entryId,
            selection,
            requestId: 'erase',
            digest: before.digest,
            force: true,
        }

        await expect(restarted.registry.prune(scope, erase)).rejects.toThrow('COMPOSITION_IMPACT_CHANGED')
        const after = await restarted.registry.pruneImpact(scope, child.entryId, selection)

        expect(after.indirect).toContainEqual(expect.objectContaining({ id: 'one' }))
        await restarted.registry.prune(scope, {
            ...erase,
            digest: after.digest,
            requestId: 'erase-reviewed',
        })
        await expect(connect().registry.getRevision(scope, child)).rejects.toThrow('COMPOSITION_NOT_FOUND')
    }, 20000)
})
