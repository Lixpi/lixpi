import { generateKeyPairSync, sign } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { networkInterfaces } from 'node:os'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { createUser, fromSeed } from '@nats-io/nkeys'
import { connect, nkeyAuthenticator, type NatsConnection } from '@nats-io/transport-node'
import { NATS_SUBJECTS } from '@lixpi/constants'
import { NatsRegistrationClient } from '@lixpi/nats-service/registration'
import { authPolicy } from '@lixpi/nats-subject-registry/policy'
import { signApplicationRegistration } from '@lixpi/nats-subject-registry/registration'

vi.mock('@lixpi/debug-tools', async importOriginal => ({
    ...await importOriginal<typeof import('@lixpi/debug-tools')>(),
    log: vi.fn(),
    info: vi.fn(),
    infoStr: vi.fn(),
}))

const targets = process.env.NATS_REGISTRATION_TEST_TARGETS
const dynamodb = process.env.AGENT_SESSION_PROOF_DYNAMODB
const graphProofEnabled = process.env.LIXPI_GRAPH_RUNTIME_TEST === 'true'
const graphBenchmarkEnabled = process.env.LIXPI_GRAPH_RUNTIME_BENCHMARK === 'true'
const runnerScope = (id: string): string => Buffer.from(id).toString('hex')
describe.runIf(Boolean(targets))('application registrations on disposable Go brokers', () => {
    const connections: NatsConnection[] = []
    const runnerKeys = [createUser(), createUser()]
    const graphKey = createUser()
    const graphForeignKey = createUser()
    const modelWorkerKey = createUser()
    const enrollments = runnerKeys.map((key, index) => ({
        runnerId: `proof-runner-${index + 1}`,
        publicKey: key.getPublicKey(),
        location: 'customer' as const,
        customerId: `proof-tenant-${index + 1}`,
        profileIds: ['codex'],
    }))
    const keys = generateKeyPairSync('rsa', { modulusLength: 2048 })
    const jwks = createServer((_request, response) => response.end(JSON.stringify({ keys: [{
        ...keys.publicKey.export({ format: 'jwk' }),
        kid: 'proof',
        alg: 'RS256',
        use: 'sig',
    }] })))
    let servers: string[]
    let fixture: string
    let issuer: string
    let signed: ReturnType<typeof signApplicationRegistration>
    beforeAll(async () => {
        servers = targets!.split(',')

        if (servers.some(server => !new URL(server).hostname.startsWith('lixpi-nats-embedded-proof')))
            throw new Error('Registration tests require isolated proof brokers')

        fixture = process.env.NATS_TEST_CLIENT_FIXTURE!

        if (!fixture)
            throw new Error('Synthetic fixture directory required')

        await new Promise<void>(resolve => jwks.listen(0, '0.0.0.0', resolve))
        const ip = Object.values(networkInterfaces()).flat().find(address => address?.family === 'IPv4' && !address.internal)?.address
        const address = jwks.address()

        if (
            !ip
            || !address
            || typeof address === 'string'
        )
            throw new Error('Fixture JWKS address unavailable')

        issuer = `http://${ip}:${address.port}/`
        const env: Record<string, string> = {
            ENVIRONMENT: 'local',
            MOCK_AUTH0: 'true',
            MOCK_AUTH0_DOMAIN: `${ip}:${address.port}`,
            MOCK_AUTH0_JWKS_URI: issuer,
            AUTH0_API_IDENTIFIER: 'proof',
            NATS_AGENT_RUNNER_ENROLLMENTS: JSON.stringify(enrollments),
        }

        for (const profile of authPolicy.services) {
            if (
                !profile.required
                && profile.name !== 'NEX_NODE'
            )
                continue

            env[profile.publicKeyEnv] = fromSeed(readFileSync(`${fixture}/${profile.name}.seed`)).getPublicKey()
        }

        if (
            graphProofEnabled
            || graphBenchmarkEnabled
        ) {
            const {
                graphProofWorker,
                graphProofForeignWorker,
            } = await import('./agent-graph-proof.ts')
            env.NATS_AGENT_WORKER_NKEY_PUBLIC = modelWorkerKey.getPublicKey()
            env.NATS_GRAPH_WORKER_ENROLLMENTS = JSON.stringify([
                {
                    instanceId: graphProofWorker,
                    publicKey: graphKey.getPublicKey(),
                },
                {
                    instanceId: graphProofForeignWorker,
                    publicKey: graphForeignKey.getPublicKey(),
                },
            ])
        }

        signed = signApplicationRegistration(env, readFileSync(`${fixture}/registration-authority.seed`, 'utf8'), Date.now())
        await NatsRegistrationClient.apply({
            servers,
            password: 'synthetic-registration',
            registration: JSON.stringify(signed),
        })
    })
    afterAll(async () => {
        for (const connection of connections)
            await connection.close()

        jwks.close()
    })
    it('accepts the TypeScript-signed application manifest on every broker and admits browser requests', async () => {
        const seed = readFileSync(`${fixture}/API.seed`)
        const subject = NATS_SUBJECTS.USER_SUBJECTS.GET_USER
        const api = await connect({
            servers,
            authenticator: nkeyAuthenticator(seed),
            reconnect: false,
        })
        connections.push(api)
        api.subscribe(subject, { callback: (_error, message) => message.respond('registered application') })
        await api.flush()
        const header = Buffer.from(JSON.stringify({
            alg: 'RS256',
            kid: 'proof',
        })).toString('base64url')
        const payload = Buffer.from(JSON.stringify({
            iss: issuer,
            aud: 'proof',
            sub: 'proof-user',
            exp: Math.floor(Date.now() / 1000) + 60,
        })).toString('base64url')
        const content = `${header}.${payload}`
        const token = `${content}.${sign('RSA-SHA256', Buffer.from(content), keys.privateKey).toString('base64url')}`

        for (const server of servers) {
            const browser = await connect({
                servers: [server],
                token,
                inboxPrefix: `_INBOX.${Buffer.from('proof-user').toString('hex')}`,
                reconnect: false,
            })
            connections.push(browser)
            expect((await browser.request(subject, '', { timeout: 2000 })).string()).toBe('registered application')
        }
    })
    it('enforces each enrolled runner’s own publication and delivery subjects on every broker', async () => {
        const api = await connect({
            servers,
            authenticator: nkeyAuthenticator(readFileSync(`${fixture}/API.seed`)),
            reconnect: false,
        })
        connections.push(api)

        const [alpha, beta] = enrollments.map(enrollment => runnerScope(enrollment.runnerId))
        const betaRegistration = `conversation.runner.${beta}.register`
        const betaExecution = `conversation.participant.${beta}.696e7374616e6365.execution`
        const betaDelivery = `conversation.participant.${beta}.696e7374616e6365.deliver`
        const betaControl = `conversation.runner.${beta}.control`

        for (const subject of [betaRegistration, betaExecution])
            api.subscribe(subject, { callback: (_error, message) => message.respond('api-accepted') })

        await api.flush()

        for (const server of servers) {
            const [runnerA, runnerB] = await Promise.all(runnerKeys.map(async (key, index) => await connect({
                servers: [server],
                authenticator: nkeyAuthenticator(key.getSeed()),
                inboxPrefix: `_INBOX.runner.${index ? beta : alpha}`,
                reconnect: false,
            })))
            connections.push(runnerA, runnerB)

            for (const subject of [betaRegistration, betaExecution]) {
                expect((await runnerB.request(subject, '', { timeout: 1200 })).string()).toBe('api-accepted')
                await expect(runnerA.request(subject, '', { timeout: 350 })).rejects.toThrow(/permission/iu)
            }

            let unauthorizedDeliveries = 0

            for (const subject of [betaDelivery, betaControl]) {
                runnerA.subscribe(subject, {
                    callback: (error, message) => {
                        if (
                            !error
                            && message
                        )
                            unauthorizedDeliveries++
                    },
                })
                runnerB.subscribe(subject, { callback: (_error, message) => message.respond('only-beta') })
            }

            await runnerB.flush()
            await runnerA.flush()

            for (const subject of [betaDelivery, betaControl])
                expect((await api.request(subject, '', { timeout: 1200 })).string()).toBe('only-beta')

            expect(unauthorizedDeliveries).toBe(0)
            await runnerA.close()
            await runnerB.close()
        }
    }, 15_000)

    it.runIf(Boolean(dynamodb))('recovers and clears an admitted session across real JetStream and DynamoDB Local', async () => {
        const { runAgentSessionProof } = await import('./agent-session-proof.ts')
        await runAgentSessionProof({
            servers,
            endpoint: dynamodb!,
            apiSeed: readFileSync(`${fixture}/API.seed`, 'utf8').trim(),
            runnerSeed: runnerKeys[0].getSeed(),
            enrollment: enrollments[0],
        })
    }, 25_000)

    it('discovers and streams a Synadia delivery on its enrolled runner lane', async () => {
        const { AgentService } = await import('@synadia-ai/agent-service')
        const {
            scopedSynadiaConnection,
            synadiaParticipantScope,
        } = await import('@lixpi/nats-service/synadia-scope')
        const { trySynadiaDelivery } = await import('../llm/agent/conversation-synadia-caller.ts')
        const api = await connect({
            servers,
            authenticator: nkeyAuthenticator(readFileSync(`${fixture}/API.seed`)),
            reconnect: false,
        })
        const [first, second] = await Promise.all(runnerKeys.map((key, index) => connect({
            servers,
            authenticator: nkeyAuthenticator(key.getSeed()),
            inboxPrefix: `_INBOX.runner.${runnerScope(enrollments[index].runnerId)}`,
            reconnect: false,
        })))
        connections.push(api, first, second)
        const binding = {
            runnerId: enrollments[1].runnerId,
            instanceId: 'synadia-proof-instance',
            organizationId: 'organization',
            workspaceId: 'workspace',
            conversationAssetId: 'conversation',
            sessionGeneration: 1,
            participantId: 'participant',
        }
        const scope = synadiaParticipantScope(binding.runnerId, binding.instanceId)
        const channel = new AgentService({
            nc: scopedSynadiaConnection(second, scope),
            agent: 'codex',
            owner: 'lixpi',
            name: 'participant',
            extraMetadata: { lixpi_binding: binding.instanceId },
        })
        const accepted = vi.fn()
        channel.onPrompt(async (request, response) => {
            accepted(JSON.parse(request.prompt))
            await response.send(JSON.stringify({ status: 'offered' }))
        })
        await channel.start()

        try {
            const delivery = {
                protocolVersion: 1 as const,
                workspaceId: binding.workspaceId,
                conversationAssetId: binding.conversationAssetId,
                sessionGeneration: binding.sessionGeneration,
                participantId: binding.participantId,
                intentSeq: 1,
                commandId: 'command',
                attemptId: 'attempt',
                taskId: 'task',
                kind: 'deliver-task' as const,
            }
            await expect(first.request(`${scope}.agents.prompt.codex.lixpi.participant`, '{}', { timeout: 500 })).rejects.toThrow(/permission/iu)
            expect(await trySynadiaDelivery(api, binding, delivery)).toBe('offered')
            expect(accepted).toHaveBeenCalledExactlyOnceWith(delivery)
        } finally {
            await channel.stop()
        }
    }, 12_000)

    it.runIf(graphBenchmarkEnabled)('measures warm, fresh-process and concurrent graph replay latency', async () => {
        const { runGraphBenchmark } = await import('./agent-graph-benchmark.ts')
        const {
            graphProofWorker,
            graphProofForeignWorker,
        } = await import('./agent-graph-proof.ts')
        const api = await connect({
            servers,
            authenticator: nkeyAuthenticator(readFileSync(`${fixture}/API.seed`)),
            reconnect: false,
        })
        connections.push(api)
        await runGraphBenchmark(api, servers, [
            {
                instanceId: graphProofWorker,
                publicKey: graphKey.getPublicKey(),
                seed: new TextDecoder().decode(graphKey.getSeed()),
            },
            {
                instanceId: graphProofForeignWorker,
                publicKey: graphForeignKey.getPublicKey(),
                seed: new TextDecoder().decode(graphForeignKey.getSeed()),
            },
        ])
    }, 150_000)

    it.runIf(graphProofEnabled)('runs the standalone worker with authorized callbacks and reopens its checkpoint under a new owner', async () => {
        const {
            runGraphOwnerProof,
            graphProofWorker,
        } = await import('./agent-graph-proof.ts')
        const { activeNativeGraphWorkers } = await import('../llm/agent/native-graph-worker-options.ts')
        const workerPublicKey = graphKey.getPublicKey()
        const selectedWorkers = activeNativeGraphWorkers({
            AGENT_NATIVE_GRAPH_WORKER_ENABLED: 'true',
            NATS_APPLICATION_REGISTRATION: JSON.stringify(signed),
            NATS_GRAPH_WORKER_ENROLLMENTS: JSON.stringify([{
                instanceId: graphProofWorker,
                publicKey: workerPublicKey,
            }]),
        })
        const [api, foreignWorker, modelWorker] = await Promise.all(
            [readFileSync(`${fixture}/API.seed`), graphForeignKey.getSeed(), modelWorkerKey.getSeed()].map(async seed => {
                const connection = await connect({
                    servers,
                    authenticator: nkeyAuthenticator(seed),
                    reconnect: false,
                })
                connections.push(connection)

                return connection
            }),
        )
        await runGraphOwnerProof(
            api!,
            foreignWorker!,
            modelWorker!,
            servers,
            Buffer.from(graphKey.getSeed()).toString('utf8'),
            workerPublicKey,
            selectedWorkers,
        )
    }, 25_000)

    it('rejects tampering with the approved bytes', async () => void (await expect(NatsRegistrationClient.apply({
        servers,
        password: 'synthetic-registration',
        registration: JSON.stringify({
            ...signed,
            payload: Buffer.from('{}').toString('base64'),
        }),
    })).rejects.toThrow('signature')))
})
