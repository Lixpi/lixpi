import { randomUUID } from 'node:crypto'
import {
    expect,
    vi,
} from 'vitest'
import {
    connect,
    nkeyAuthenticator,
} from '@nats-io/transport-node'
import {
    NATS_SUBJECTS,
    type AccountWorkContext,
    type ConversationParticipantDelivery,
    type ConversationTaskAttempt,
} from '@lixpi/constants'
import DynamoDBService from '@lixpi/dynamodb-service'
import NatsService from '@lixpi/nats-service'
import {
    type AgentRunnerEnrollment,
} from '@lixpi/nats-subject-registry/agent-runner-enrollment'
import {
    AgentRunnerBindings,
    type BoundRunnerParticipant,
} from '../services/agent-runner-bindings.ts'
import { AgentRunnerExecutionSubscriber } from '../services/agent-runner-execution-subscriber.ts'
import { ConversationDispatcher } from '../llm/agent/conversation-dispatcher.ts'
import { ConversationParticipantExecutionEndpoint } from '../llm/agent/conversation-participant-execution-endpoint.ts'
import { ConversationParticipantRouter } from '../llm/agent/conversation-participant-router.ts'
import {
    ConversationNatsParticipantCaller,
    conversationParticipantSubject,
    conversationNatsDeliveryEndpoint,
} from '../llm/agent/conversation-participant-nats.ts'
import {
    ConversationRepository,
    conversationPartition,
    type ConversationDispatch,
} from '../llm/agent/conversation-repository.ts'
import {
    ConversationService,
    type ConversationServicePorts,
} from '../llm/agent/conversation-service.ts'
import { ConversationSessionMaintenance } from '../llm/agent/conversation-session-maintenance.ts'
import { blankConversationProjection } from '../llm/agent/conversation-clear-projection.ts'
import { ensureAssetMaintenanceQueue } from '../services/asset-maintenance-queue.ts'
import {
    activateProofAsset,
    observeProofAsset,
    proofTable,
} from './agent-session-proof-asset.ts'

type SessionProofOptions = {
    servers: string[]
    endpoint: string
    apiSeed: string
    runnerSeed: Uint8Array
    enrollment: AgentRunnerEnrollment
}

export const runAgentSessionProof = async (options: SessionProofOptions): Promise<void> => {
    if (
        options.servers.some(server => !new URL(server).hostname.startsWith('lixpi-nats-embedded-proof'))
        || new URL(options.endpoint).hostname !== 'lixpi-session-dynamodb-proof'
        || !options.enrollment.customerId
        || process.env.ORG_NAME !== 'proof'
        || process.env.STAGE !== 'local'
    )
        throw new Error('Session proofs require their disposable broker and in-memory database')

    vi.stubEnv('ACCOUNT_ADMISSION_ENABLED', 'false')
    vi.stubEnv('NATS_STREAM_REPLICAS', '1')
    const database = new DynamoDBService({
        region: 'us-east-1',
        endpoint: options.endpoint,
    })
    vi.stubGlobal('dynamoDBService', database)
    const admittingRepository = new ConversationRepository(database)
    const restartedRepository = new ConversationRepository(
        new DynamoDBService({
            region: 'us-east-1',
            endpoint: options.endpoint,
        }),
    )
    const organizationId = `proof-${randomUUID()}`
    const workspaceId = randomUUID()
    const userId = 'session-owner'
    const participantId = 'proof-child'

    const authorize: ConversationServicePorts['authorize'] = async (
        workspace,
        user,
    ) => ({
        organizationId,
        workspaceId: workspace,
        userId: user,
        fences: [],
    })
    const createService = (repository: ConversationRepository) => {
        const ports: ConversationServicePorts = {
            authorize,
            resolveReferences: async () => [],
            activate: activateProofAsset(repository),
            publish: async () => {},
            dispatchScheduled: dueAt => ConversationDispatcher.scheduled(dueAt),
            createId: randomUUID,
            now: Date.now,
        }

        return {
            ports,
            service: new ConversationService(repository, ports),
        }
    }
    const { service: admission } = createService(admittingRepository)

    const nats = await NatsService.init({
        servers: options.servers,
        nkeySeed: options.apiSeed,
        userId: 'svc:api',
        name: 'session-recovery-proof-api',
        streamReplicas: 1,
        initialConnectMaxAttempts: 1,
    })
    const runnerConnection = await connect({
        servers: options.servers,
        authenticator: nkeyAuthenticator(options.runnerSeed),
        inboxPrefix: `_INBOX.runner.${Buffer.from(options.enrollment.runnerId).toString('hex')}`,
        reconnect: false,
    })
    const {
        service,
        ports,
    } = createService(restartedRepository)
    const bindings = new AgentRunnerBindings(
        restartedRepository,
        runnerId => runnerId === options.enrollment.runnerId ? options.enrollment : undefined,
    )
    const execution = new AgentRunnerExecutionSubscriber(
        nats,
        bindings,
        new ConversationParticipantExecutionEndpoint(
            restartedRepository,
            service,
            ports,
        ),
    )
    let allowStop = false
    const stops: string[] = []
    const maintenance = new ConversationSessionMaintenance(
        restartedRepository,
        {
            preferences: async () => ({
                revision: 1,
                defaults: { recovery: {
                    onLeadLoss: 'pause',
                    graceMs: 10_000,
                } },
                overrides: [],
                launchGrants: [],
            }),
            resolveBinding: bindings.resolve,
            stopInstance: async scope => {
                stops.push(scope.participantId)

                return scope.participantId === participantId
                    && !allowStop
                    ? {
                        status: 'unknown',
                        reason: 'PROOF_RUNNER_UNREACHABLE',
                    }
                    : { status: 'delivered' }
            },
            blankProjection: blankConversationProjection,
            publish: ports.publish,
            dispatchScheduled: ports.dispatchScheduled,
            now: Date.now,
        },
    )
    const router = new ConversationParticipantRouter(
        restartedRepository,
        {
            authorize,
            service: () => service,
            delivery: new ConversationNatsParticipantCaller(nats, bindings.resolve),
            publish: ports.publish,
            lifecycle: {
                apply: async (meta, intent) => intent.kind === 'clear'
                    || intent.kind === 'terminate'
                    ? await maintenance.terminate(meta, intent)
                    : { status: 'delivered' },
            },
            now: Date.now,
        },
    )
    const dispatcher = new ConversationDispatcher(
        nats,
        restartedRepository,
        async job => job.purpose === 'session-recovery'
            ? await maintenance.executeRecovery(job)
            : job.purpose === 'session-intent'
                ? await router.deliver(job)
                : 'done',
    )

    try {
        await ensureAssetMaintenanceQueue(nats)
        await database.putItem({
            tableName: proofTable('WORKSPACES'),
            item: {
                workspaceId,
                organizationId,
                updatedAt: Date.now(),
            },
        })
        const draft = await admission.create(
            {
                protocolVersion: 1,
                workspaceId,
                clientConversationId: organizationId,
            },
            userId,
        )
        const base = {
            protocolVersion: 1 as const,
            workspaceId,
            conversationAssetId: draft.conversationAssetId,
        }
        const command = {
            ...base,
            sessionGeneration: 1,
        }
        const partition = conversationPartition(organizationId, draft.conversationAssetId)
        expect(
            await admission.session(
                {
                    ...command,
                    commandId: 'spawn',
                    command: {
                        kind: 'request-child',
                        parentParticipantId: 'lixpi',
                        childParticipantId: participantId,
                        harness: 'codex',
                        displayName: 'Proof runner',
                    },
                },
                userId,
            ),
        ).toMatchObject({ status: 'accepted' })
        const account: AccountWorkContext = {
            identityKey: 'synthetic-proof-identity',
            issuer: 'synthetic-proof-issuer',
            subject: userId,
            epoch: 1,
            personalOrganizationId: organizationId,
            tokenExpiresAt: Date.now() + 60_000,
        }
        const binding: BoundRunnerParticipant = {
            organizationId,
            workspaceId,
            conversationAssetId: draft.conversationAssetId,
            sessionGeneration: 1,
            participantId,
            runnerId: options.enrollment.runnerId,
            instanceId: randomUUID(),
            customerId: options.enrollment.customerId,
            userId,
            account,
            billing: {
                source: 'customer',
                authMode: 'customer-sign-in',
                billingPrincipalId: 'a'.repeat(64),
            },
            modelId: 'synthetic-test-model',
            supportedOperations: ['interrupt'],
            profileId: 'codex',
            leaseExpiresAt: Date.now() + 60_000,
        }
        await admittingRepository.commit([
            admittingRepository.put(
                partition,
                `PARTICIPANT_BINDING#1#${participantId}`,
                binding,
            ),
            admittingRepository.put(
                `RUNNER_INSTANCES#${binding.runnerId}`,
                `INSTANCE#${binding.instanceId}`,
                binding,
            ),
        ])
        expect(
            await admission.sessions.command(
                {
                    ...command,
                    commandId: 'bind',
                    command: {
                        kind: 'reconnect',
                        participantId,
                    },
                },
                {
                    kind: 'participant',
                    participantId,
                    userId,
                },
            ),
        ).toMatchObject({ status: 'accepted' })
        expect(
            await admission.session(
                {
                    ...command,
                    commandId: 'promote',
                    command: {
                        kind: 'promote',
                        participantId,
                        expectedLeadRevision: 0,
                    },
                },
                userId,
            ),
        ).toMatchObject({ status: 'accepted' })
        expect(
            await admission.submit(
                {
                    ...base,
                    clientMessageId: 'direct',
                    fragment: {
                        type: 'aiUserMessage',
                        content: [{
                            type: 'paragraph',
                            content: [{
                                type: 'text',
                                text: 'Proof instruction',
                            }],
                        }],
                    },
                    references: [],
                    settingsRevision: 1,
                },
                userId,
            ),
        ).toMatchObject({
            status: 'accepted',
            recipientParticipantId: participantId,
        })

        const asset = await observeProofAsset(
            nats,
            organizationId,
            draft.conversationAssetId,
            workspaceId,
        )
        const pending = (await admittingRepository.query<ConversationDispatch>(partition, 'DISPATCH#')).items
            .find(job => job.purpose === 'session-intent' && !job.turnId.startsWith('intent-'))!
        expect(pending).toBeDefined()

        const execute = async (
            delivery: ConversationParticipantDelivery,
            kind: string,
            details = {},
        ): Promise<unknown> =>
            (await runnerConnection.request(
                conversationParticipantSubject(binding, 'execution'),
                JSON.stringify({
                    ...command,
                    participantId,
                    intentSeq: delivery.intentSeq,
                    kind,
                    ...details,
                }),
                { timeout: 2000 },
            )).json()
        const accepted: ConversationParticipantDelivery[] = []
        const endpoint = conversationNatsDeliveryEndpoint(binding, async delivery => {
            const reply = await execute(
                delivery,
                'accept',
                { nativeThreadId: 'proof-thread' },
            )

            if (
                !reply
                || typeof reply !== 'object'
                || !('grant' in reply)
            )
                throw new Error('Proof runner did not receive an attempt grant')

            accepted.push(delivery)

            return 'offered'
        })
        runnerConnection.subscribe(endpoint.subject, { callback: endpoint.handler })
        execution.start()
        await nats.getConnection()!.flush()
        await runnerConnection.flush()
        // The accepting process has already committed its due record. The new
        // dispatcher must discover it from DynamoDB and publish through JetStream.
        await dispatcher.start()
        await vi.waitFor(() => expect(accepted).toHaveLength(1), { timeout: 8000 })
        const delivery = accepted[0]

        await vi.waitFor(
            async () => void expect(await restartedRepository.read(partition, `DISPATCH#${pending.jobId}`)).toBeUndefined(),
            { timeout: 5000 },
        )
        await nats.publishJetStream(NATS_SUBJECTS.CONVERSATION_SUBJECTS.DISPATCH, pending)
        await vi.waitFor(
            async () => void expect((await nats.getJetStreamStreamInfo('AGENT_CONVERSATIONS')).state.messages).toBe(0),
            { timeout: 5000 },
        )
        expect(accepted).toHaveLength(1)
        expect(await execute(delivery, 'accept')).toMatchObject({
            grant: {
                duplicate: true,
                attemptId: delivery.attemptId,
                ownershipEpoch: 1,
            },
        })

        await maintenance.observe(binding, 'missing')
        expect(await service.sessionStatus(base, userId)).toMatchObject({
            recovery: {
                participantId,
                state: 'grace',
            },
        })
        expect(await execute(
            delivery,
            'renew',
            { ownershipEpoch: 1 },
        )).toMatchObject({
            code: 'CONVERSATION_ATTEMPT_OWNER_LOST',
        })
        await maintenance.observe(binding, 'recovered')
        expect(await execute(
            delivery,
            'renew',
            { ownershipEpoch: 1 },
        )).toHaveProperty('leaseExpiresAt')

        const result = {
            ownershipEpoch: 1,
            outcome: 'completed',
            assistantText: 'Proof answer',
        }
        expect(await execute(
            delivery,
            'finish',
            result,
        )).toEqual({ duplicate: false })
        expect(await execute(
            delivery,
            'finish',
            result,
        )).toEqual({ duplicate: true })
        const attempts = (await restartedRepository.query<ConversationTaskAttempt>(partition, 'ATTEMPT#')).items
        expect(attempts).toHaveLength(1)
        expect(attempts[0]).toMatchObject({
            state: 'completed',
            attemptId: delivery.attemptId,
        })
        expect(
            (await service.messages(base, userId)).messages.filter(message => message.role === 'assistant'),
        ).toMatchObject([
            {
                participantId,
                text: 'Proof answer',
            },
        ])

        expect(await service.session(
            {
                ...command,
                commandId: 'clear',
                command: { kind: 'clear' },
            },
            userId,
        )).toMatchObject({ status: 'accepted' })
        expect(await service.sessionStatus(base, userId)).toMatchObject({ lifecycle: 'clearing' })
        await expect(
            service.messages(base, userId),
        ).rejects.toThrow('CONVERSATION_NOT_FOUND')
        await asset.assertHidden()
        expect(await execute(delivery, 'lookup')).toMatchObject({ code: 'CONVERSATION_DELIVERY_UNAVAILABLE' })
        await vi.waitFor(() => expect(stops).toContain(participantId), { timeout: 5000 })
        allowStop = true
        await vi.waitFor(
            async () => void expect(await service.sessionStatus(base, userId)).toMatchObject({ lifecycle: 'cleared' }),
            { timeout: 8000 },
        )
        expect((await restartedRepository.query(partition, 'MESSAGE#')).items).toHaveLength(0)
        expect((await restartedRepository.query(partition, 'ATTEMPT#')).items).toHaveLength(0)
        expect((await restartedRepository.query(partition, 'SESSION_CANCELLATION#')).items).toHaveLength(1)
        await asset.assertCleared()
    } finally {
        await dispatcher.drain()
        execution.stop()
        await runnerConnection.close()
        await nats.disconnect()
        vi.unstubAllGlobals()
        vi.unstubAllEnvs()
    }
}
