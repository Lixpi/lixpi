import { createHash, randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import NatsService from '@lixpi/nats-service'
import { parseCompositionManifest } from '@lixpi/svg-shapes-library/compositions'
import { describe, expect, it, vi } from 'vitest'
import DynamoDBService from '@lixpi/dynamodb-service'
import { createDefaultCapabilityModuleCatalog } from '../installed-capabilities.ts'
import { CanvasToolScope } from '../capability-system/canvas-tool-scope.ts'
import { AgentToolInvocation } from '../llm/agent/agent-tool-invocation.ts'
import { compositionRegistry } from '../capability-system/composition-adapter.ts'
import { readPublicComposition } from '../routes/composition-routes.ts'

vi.mock('../models/workspace.ts', () => ({
    default: {
        getWorkspace: async () => ({
            organizationId: 'tenant',
            accessLevel: 'owner',
        }),
    },
}))
vi.mock('../llm/agent/workspace-agent-configuration-adapters.ts', () => ({
    workspaceAgentConfiguration: () => ({
        compositionPolicy: async () => ({
            workspaceId: 'workspace',
            mode: 'ask',
            revision: 1,
            fences: [],
        }),
    }),
}))

const endpoint = process.env.COMPOSITION_PROOF_DYNAMODB
const server = process.env.NATIVE_NATS_TEST_SERVER

// The test runner mounts the real shared packages here read-only. Use the same
// source and D3 bundle the public documentation loads, under a new publisher.
const inventoryFixture = async () => {
    const library = '/usr/src/canvas-renderer-packages/svg-shapes-library/library'
    const example = parseCompositionManifest(JSON.parse(await readFile(
        `${library}/compositions/revisions/examples/interactive-counter/1.json`,
        'utf8',
    )))
    const source = {
        kind: 'repository',
        url: 'https://example.invalid/warehouse',
        commit: '3'.repeat(40),
        buildFile: 'Dockerfile',
    }
    const runtime = Buffer.from(JSON.stringify({
        schemaVersion: 1,
        externalOperations: [],
        workloads: [{
            workloadId: 'reconcile',
            lifecycle: 'job',
            artifact: {
                kind: 'source',
                repository: source.url,
                commit: source.commit,
                recipePath: source.buildFile,
                lockfileDigest: `sha256:${'c'.repeat(64)}`,
            },
            entryPoint: ['python3', 'reconcile.py'],
            architectures: ['amd64', 'arm64'],
            resources: {
                cpuMillis: 100,
                memoryBytes: 134217728,
                ephemeralBytes: 0,
            },
            operations: [],
            cancellation: { graceMs: 1000 },
            restartLimit: 0,
            mounts: [],
            network: [],
            secrets: [],
        }],
    }))
    const files: Record<string, string> = { 'runtime.json': runtime.toString('base64') }

    for (const artifact of example.artifacts ?? [])
        files[artifact.path] = await readFile(`${library}/${artifact.path}`, 'base64')

    return {
        files,
        manifest: {
            ...example,
            pin: undefined,
            workloads: [{
                id: 'reconcile',
                lifecycle: 'job',
                source,
                architectures: ['amd64', 'arm64'],
                operations: [],
            }],
            artifacts: [...example.artifacts ?? [], {
                path: 'runtime.json',
                bytes: runtime.length,
                sha256: createHash('sha256').update(runtime).digest('hex'),
                mediaType: 'application/json',
                origin: 'Test fixture',
                rights: 'MIT',
            }],
        },
    }
}

describe.runIf(Boolean(endpoint && server))('Installed agent tools and anonymous delivery', () => {
    it('publishes an application twice, then shares and revokes the exact retained history', async () => {
        if (
            endpoint !== 'http://lixpi-session-dynamodb-proof:8000'
            || server !== 'nats://lixpi-nats-native-storage-test:4222'
            || process.env.ORG_NAME !== 'proof'
            || process.env.STAGE !== 'local'
        )
            throw new Error('Only run against the disposable proof database')

        const fixture = await inventoryFixture()
        vi.stubEnv('NATS_STREAM_REPLICAS', '1')
        const service = await NatsService.init({
            servers: [server],
            name: 'composition-agent',
            streamReplicas: 1,
            initialConnectMaxAttempts: 1,
        })
        vi.stubGlobal('dynamoDBService', new DynamoDBService({
            endpoint,
            region: 'us-east-1',
        }))
        const job = {
            userId: 'author',
            workspaceId: 'workspace',
            organizationId: 'tenant',
            conversationAssetId: 'chat',
        }
        const entryId = `author-${  randomUUID()  }/inventory`
        const approvals: string[] = []
        const registry = compositionRegistry()
        const tools = createDefaultCapabilityModuleCatalog({}).listAgentTools()
        const call = async (name: string, input: Record<string, unknown>) => {
            const result = await AgentToolInvocation.run(randomUUID(), async () => await tools.find(tool => tool.name === name)!.execute(
                {
                    entryId,
                    ...input,
                },
                {
                    ...job,
                    rootCapabilityId: 'workspace-canvas',
                    origin: 'model',
                    runId: 'proof',
                    variant: {
                        axis: 'request',
                        variantKey: 'request',
                    },
                },
            )) as {
                status: string
                data: Record<string, unknown>
            }

            expect(result.status).toBe('completed')

            return result.data
        }

        try {
            await CanvasToolScope.run({
                owner: {
                    ownerId: 'external',
                    abort: new AbortController(),
                    job,
                    fences: async () => [],
                },
                turn: { fragment: {
                    type: 'aiUserMessage',
                    content: [],
                } },
                continuationEpoch: 1,
                createdAssetIds: new Set(),
                compositionIntent: 'Publish the inventory, fix the title, then share and revoke it.',
                confirmComposition: async proposal => {
                    approvals.push(proposal.change.action)

                    if (proposal.change.action === 'visibility')
                        expect(proposal.change.revisions.toSorted()).toEqual([1, 2])

                    return {
                        proposalId: proposal.id,
                        decision: 'approve',
                        expiresAt: Date.now() + 60000,
                    }
                },
                assertReadTargets: async () => {},
                assertMutationTargets: () => {},
            }, async () => {
                for (const baseRevision of [0, 1]) {
                    const draftId = `draft-${  baseRevision}`
                    const name = baseRevision ? 'Warehouse inventory' : 'Inventory'

                    await call('save_composition_draft', {
                        draftId,
                        version: 0,
                        baseRevision,
                        manifest: {
                            ...fixture.manifest,
                            name,
                            description: 'A stock report',
                            examples: [{
                                id: 'stock',
                                name,
                                configuration: { initial: 15 },
                            }],
                        },
                    })
                    expect(await call('test_composition', { draftId })).toMatchObject({ examples: ['stock'] })
                    expect(await call('publish_composition', {
                        draftId,
                        version: 1,
                        files: fixture.files,
                    })).toMatchObject({ pin: {
                        entryId,
                        revision: baseRevision + 1,
                    } })
                }

                const read = (revision: number) => readPublicComposition(registry, `/${  entryId  }/${  revision}`, {})

                await expect(read(1)).rejects.toThrow()

                for (const kind of ['public', 'workspace']) {
                    const audience = { kind }
                    const { digest } = await call('preview_composition_audience', { audience })
                    await call('set_composition_audience', {
                        audience,
                        digest,
                    })

                    for (const revision of [1, 2]) {
                        if (kind === 'public')
                            expect(await read(revision)).toMatchObject({ pin: {
                                entryId,
                                revision,
                            } })
                        else
                            await expect(read(revision)).rejects.toThrow()

                        for (const [path, encoded] of Object.entries(fixture.files)) {
                            const bytes = readPublicComposition(registry, `/${entryId}/${revision}/files/${path}`, {})

                            if (kind === 'public')
                                expect(Buffer.from(await bytes as Uint8Array).toString('base64')).toBe(encoded)
                            else
                                await expect(bytes).rejects.toThrow()
                        }

                        expect(await call('get_composition', { revision })).toMatchObject({ pin: {
                            entryId,
                            revision,
                        } })
                    }
                }
            })
            expect(approvals).toEqual(['publish', 'publish', 'visibility', 'visibility'])
        } finally {
            await service.disconnect()
            vi.unstubAllEnvs()
            vi.unstubAllGlobals()
        }
    }, 20000)
})
