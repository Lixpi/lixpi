import {
    afterEach,
    beforeEach,
    describe,
    expect,
    it,
    vi,
} from 'vitest'
import {
    getDynamoDbTableStageName,
    type AccountAgentOrchestration,
    type AccountWorkContext,
    type ConversationParticipant,
    type ConversationSessionIntent,
} from '@lixpi/constants'
import {
    type AgentRunnerEnrollment,
} from '@lixpi/nats-subject-registry/agent-runner-enrollment'
import { AgentRunnerBindings, type BoundRunnerParticipant } from './agent-runner-bindings.ts'
import { AgentRunnerLeaseMonitor } from './agent-runner-lease-monitor.ts'
import { AgentRunnerTakeover } from './agent-runner-takeover.ts'
import { type AgentRunnerDirectory } from './agent-runner-directory.ts'
import { getAgentRunnerCustomerId } from './account-orchestration-options.ts'
import { RunnerAccountIdentity } from './runner-account-identity.ts'
import { createConversationExecutionFixture } from '../llm/agent/conversation-test-support.ts'
import { ConversationSessionService } from '../llm/agent/conversation-session.ts'
import { ConversationSessionMaintenance } from '../llm/agent/conversation-session-maintenance.ts'
import { conversationSessionKeys, type ConversationDispatch, type ConversationMeta } from '../llm/agent/conversation-repository.ts'

const account = (subject: string): AccountWorkContext => ({
    identityKey: `synthetic-${subject}`,
    issuer: 'test-issuer',
    subject,
    epoch: 1,
    personalOrganizationId: 'org',
    tokenExpiresAt: Date.now() + 60_000,
})

const preferenceWrite = (userId: string, agentOrchestrationPreferences: AccountAgentOrchestration) => ({
    type: 'put' as const,
    tableName: getDynamoDbTableStageName('USERS', process.env.ORG_NAME!, process.env.STAGE!),
    item: {
        userId,
        agentOrchestrationPreferences,
    },
})

const fixtures = async () => {
    const fixture = await createConversationExecutionFixture()
    const ownerAccount = account('user')
    const lost: BoundRunnerParticipant = {
        organizationId: 'org',
        workspaceId: 'workspace',
        conversationAssetId: 'conversation',
        sessionGeneration: 1,
        participantId: 'lost',
        runnerId: 'runner',
        instanceId: 'instance',
        profileId: 'profile',
        leaseExpiresAt: Date.now() + 1000,
        customerId: getAgentRunnerCustomerId(account('other-editor').identityKey),
        userId: 'other-editor',
        account: account('other-editor'),
        modelId: 'observed-model',
        billing: {
            source: 'customer',
            authMode: 'customer-sign-in',
            billingPrincipalId: 'a'.repeat(64),
        },
        supportedOperations: ['interrupt'],
    }
    const enrollment: AgentRunnerEnrollment = {
        runnerId: lost.runnerId,
        publicKey: 'test-key',
        location: 'customer',
        customerId: lost.customerId,
        profileIds: [lost.profileId],
    }
    const org = getAgentRunnerCustomerId(ownerAccount.identityKey)
    const preferences: AccountAgentOrchestration = {
        revision: 1,
        defaults: {
            recovery: {
                onLeadLoss: 'takeover',
                graceMs: 10,
                eligibleHarnesses: ['codex'],
                eligibleTierIds: ['sol'],
            },
            authMode: 'customer-sign-in',
        },
        overrides: [],
        launchGrants: [{
            organizationId: lost.organizationId,
            workspaceId: lost.workspaceId,
            conversationAssetId: lost.conversationAssetId,
            sessionGeneration: lost.sessionGeneration,
            grantId: 'grant',
            purpose: 'takeover',
            parentParticipantId: lost.participantId,
            runnerId: 'replacement-runner',
            profileId: 'replacement-profile',
            maxLaunches: 1,
        }],
    }
    const meta = {
        ...await fixture.owner.read(),
        ownerAccount,
        leadParticipantId: lost.participantId,
        leadRevision: 2,
        sessionRecovery: {
            participantId: lost.participantId,
            missingAt: 990,
            dueAt: 1000,
            state: 'waiting-for-candidate',
        },
    } satisfies ConversationMeta
    const participant: ConversationParticipant = {
        participantId: lost.participantId,
        harness: 'codex',
        displayName: 'Model worker',
        state: 'disconnected',
        sessionGeneration: 1,
        createdAt: 10,
        updatedAt: 990,
    }
    await fixture.repository.commit([
        preferenceWrite(meta.ownerUserId, preferences),
        fixture.repository.replace(fixture.partition, 'META', meta),
        fixture.repository.put(fixture.partition, conversationSessionKeys.participant(lost.participantId), participant),
        fixture.repository.put(fixture.partition, 'PARTICIPANT_BINDING#1#lost', lost),
        fixture.repository.put('RUNNER_INSTANCES#runner', 'INSTANCE#instance', lost),
    ])

    return {
        ...fixture,
        meta,
        ownerAccount,
        lost,
        enrollment,
        ownerCustomerId: org,
        preferences,
    }
}

beforeEach(() => {
    vi.stubEnv('ACCOUNT_ADMISSION_ENABLED', 'false')
    vi.spyOn(RunnerAccountIdentity, 'forStoredSubject').mockImplementation(async subject => ({
        subject,
        identityKey: account(subject).identityKey,
    }))
})
afterEach(() => {
    vi.unstubAllEnvs()
    vi.restoreAllMocks()
})

describe('runner recovery composition', () => {
    it.each([
        {
            name: 'a previously written matching tier without an adapter marker',
            version: undefined,
            constrained: true,
        },
        {
            name: 'a matching tier with an explicit custom adapter marker',
            version: 1 as const,
            constrained: true,
        },
        {
            name: 'a negotiated custom participant with no model under a harness-only policy',
            version: 1 as const,
            constrained: false,
        },
    ])('evaluates $name using current trust requirements', async ({
        version,
        constrained,
    }) => {
        const {
            repository,
            partition,
            lost,
            clock,
            meta,
            preferences,
        } = await fixtures()
        const candidate: ConversationParticipant = {
            participantId: 'custom-candidate',
            harness: 'custom',
            displayName: 'Customer agent',
            state: 'available',
            sessionGeneration: 1,
            createdAt: 20,
            updatedAt: 990,
        }
        const binding: BoundRunnerParticipant = {
            ...lost,
            participantId: candidate.participantId,
            instanceId: 'candidate-instance',
            leaseExpiresAt: 65_000,
            harness: 'custom',
            billing: {
                source: 'customer',
                authMode: 'customer-api-key',
                billingPrincipalId: 'a'.repeat(64),
            },
            supportedOperations: ['prompt'],
            modelId: constrained ? 'gpt-6.2-sol' : undefined,
            ...(constrained && { modelClass: 'sol' }),
            ...(version !== undefined && { customProtocolVersion: version }),
        }
        const policy: AccountAgentOrchestration = {
            ...preferences,
            defaults: {
                ...preferences.defaults,
                recovery: {
                    onLeadLoss: 'takeover',
                    graceMs: 10,
                    eligibleHarnesses: ['custom'],
                    ...(constrained && { eligibleTierIds: ['sol'] }),
                },
            },
        }
        await repository.commit([
            preferenceWrite(meta.ownerUserId, policy),
            repository.put(partition, conversationSessionKeys.participant(candidate.participantId), candidate),
            repository.put(partition, 'PARTICIPANT_BINDING#1#custom-candidate', binding),
            repository.put(partition, 'RECOVERY#1#lost', {
                binding: lost,
                state: 'expired',
                missingAt: 990,
                dueAt: 1000,
            }),
        ])
        const launchTakeover = vi.fn(async () => ({
            status: 'waiting' as const,
            reason: 'CONVERSATION_TAKEOVER_TIER_INELIGIBLE',
        }))
        const maintenance = new ConversationSessionMaintenance(repository, {
            preferences: async () => policy,
            resolveBinding: async scope => repository.read(partition, `PARTICIPANT_BINDING#1#${scope.participantId}`),
            stopInstance: vi.fn(),
            launchTakeover,
            blankProjection: vi.fn(),
            publish: async () => {},
            dispatchScheduled: vi.fn(),
            now: () => clock.now,
        })
        await maintenance.observe(lost, 'missing')
        const job = (await repository.read<ConversationDispatch>(partition, 'DISPATCH#recovery-1-lost-990'))!
        expect(job).toBeDefined()
        await maintenance.executeRecovery(job)
        const result = await repository.read<ConversationMeta>(partition, 'META')

        if (constrained) {
            expect(result).toMatchObject({
                leadParticipantId: lost.participantId,
                sessionRecovery: {
                    state: 'waiting-for-candidate',
                    reason: 'CONVERSATION_TAKEOVER_TIER_INELIGIBLE',
                },
            })
            expect(launchTakeover).toHaveBeenCalledOnce()
        } else {
            expect(result).toMatchObject({
                leadParticipantId: candidate.participantId,
                leadRevision: 3,
            })
            expect(launchTakeover).not.toHaveBeenCalled()
        }
    })

    it('does not provision a custom profile for a tier-constrained recovery', async () => {
        const fixture = await fixtures()
        const preferences: AccountAgentOrchestration = {
            ...fixture.preferences,
            defaults: {
                ...fixture.preferences.defaults,
                recovery: {
                    onLeadLoss: 'takeover',
                    graceMs: 10,
                    eligibleHarnesses: ['custom'],
                    eligibleTierIds: ['sol'],
                },
            },
        }
        const inventory = vi.fn<AgentRunnerDirectory['inventory']>(async () => ({
            runnerId: 'replacement-runner',
            location: 'customer',
            accepting: true,
            capacity: 1,
            freeSlots: 1,
            activeInstances: 0,
            profiles: [{
                profileId: 'replacement-profile',
                harness: 'custom',
                owner: 'customer',
                authModes: ['customer-sign-in'],
            }],
        }))
        const command = vi.fn()
        const takeover = new AgentRunnerTakeover(fixture.repository, { inventory }, { command }, async () => preferences)
        expect(await takeover.launch(fixture.meta, fixture.lost)).toEqual({
            status: 'waiting',
            reason: 'CONVERSATION_TAKEOVER_TIER_INELIGIBLE',
        })
        expect(command).not.toHaveBeenCalled()
    })

    it('admits one automatic replacement under the conversation owner and exact approved grant', async () => {
        const fixture = await fixtures()
        const loadPreferences = vi.fn(async () => fixture.preferences)
        const inventory = vi.fn(async () => ({
            runnerId: 'replacement-runner',
            location: 'customer',
            accepting: true,
            capacity: 1,
            freeSlots: 1,
            activeInstances: 0,
            profiles: [{
                profileId: 'replacement-profile',
                harness: 'codex',
                owner: 'customer',
                authModes: ['customer-sign-in'],
            }],
        }))
        const session = new ConversationSessionService(fixture.repository, {
            load: async () => ({
                pk: fixture.partition,
                meta: (await fixture.repository.read<ConversationMeta>(fixture.partition, 'META'))!,
                account: fixture.ownerAccount,
                fences: [],
            }),
            publish: async () => {},
            dispatchScheduled: vi.fn(),
            now: () => fixture.clock.now,
        })
        const takeover = new AgentRunnerTakeover(fixture.repository, { inventory }, session, loadPreferences)

        expect(await takeover.launch(fixture.meta, fixture.lost)).toEqual({ status: 'launched' })
        expect(await takeover.launch(fixture.meta, fixture.lost)).toEqual({ status: 'launched' })
        expect(loadPreferences).toHaveBeenCalledWith(fixture.meta.ownerUserId)
        expect(inventory).toHaveBeenCalledExactlyOnceWith('replacement-runner', fixture.ownerCustomerId)
        const { items } = await fixture.repository.query<ConversationSessionIntent>(fixture.partition, 'SESSION_INTENT#')
        expect(items).toHaveLength(1)
        expect(items[0]).toMatchObject({
            actorUserId: fixture.meta.ownerUserId,
            kind: 'launch-child',
            takeoverLaunch: {
                grantId: 'grant',
                leadRevision: 2,
                eligibleTierIds: ['sol'],
            },
        })
    })

    it('retries the same durable recovery after capacity returns and promotes once a candidate becomes eligible', async () => {
        const fixture = await fixtures()
        const {
            repository,
            partition,
            clock,
            lost,
        } = fixture
        const preferences = async () => fixture.preferences
        const firstInventory = Promise.withResolvers<undefined>()
        const inventory = vi.fn<AgentRunnerDirectory['inventory']>(async () => ({
            runnerId: 'replacement-runner',
            location: 'customer',
            accepting: true,
            capacity: 1,
            freeSlots: 1,
            activeInstances: 0,
            profiles: [{
                profileId: 'replacement-profile',
                harness: 'codex',
                owner: 'customer',
                authModes: ['customer-sign-in'],
            }],
        })).mockImplementationOnce(() => firstInventory.promise)
        const dispatchScheduled = vi.fn()
        const session = new ConversationSessionService(repository, {
            load: async () => ({
                pk: partition,
                meta: (await repository.read<ConversationMeta>(partition, 'META'))!,
                account: fixture.ownerAccount,
                fences: [],
            }),
            publish: async () => {},
            dispatchScheduled,
            now: () => clock.now,
        })
        const takeover = new AgentRunnerTakeover(repository, { inventory }, session, preferences)
        const maintenancePorts = {
            preferences,
            resolveBinding: async (scope: { participantId: string }) =>
                await repository.read<BoundRunnerParticipant>(partition, `PARTICIPANT_BINDING#1#${scope.participantId}`),
            stopInstance: vi.fn(),
            launchTakeover: takeover.launch,
            blankProjection: vi.fn(),
            publish: async () => {},
            dispatchScheduled,
            now: () => clock.now,
        }
        const first = new ConversationSessionMaintenance(repository, maintenancePorts)
        const other = new ConversationSessionMaintenance(repository, maintenancePorts)
        await repository.commit([repository.put(partition, 'RECOVERY#1#lost', {
            binding: lost,
            state: 'expired',
            missingAt: 990,
            dueAt: 1000,
        })])

        await Promise.all([first.observe(lost, 'missing'), other.observe(lost, 'missing')])
        const dispatchKey = 'DISPATCH#recovery-1-lost-990'
        const job = (await repository.read<ConversationDispatch>(partition, dispatchKey))!
        expect(job?.dueAt).toBe(1000)
        expect(dispatchScheduled).toHaveBeenCalledExactlyOnceWith(1000)
        const stalled = first.executeRecovery(job)
        await vi.waitFor(() => expect(inventory).toHaveBeenCalledTimes(1))
        expect(await other.executeRecovery(job)).toEqual({ retryAt: 31_000 })
        firstInventory.resolve(undefined)
        expect(await stalled).toEqual({ retryAt: 3000 })
        expect(await repository.read<ConversationMeta>(partition, 'META')).toMatchObject({
            sessionRecovery: {
                state: 'waiting-for-candidate',
                reason: 'CONVERSATION_TAKEOVER_RUNNER_UNAVAILABLE',
            },
        })

        clock.now = 2000
        await other.observe(lost, 'missing')
        expect(await other.executeRecovery(job)).toEqual({ retryAt: 3000 })
        expect(inventory).toHaveBeenCalledTimes(1)
        clock.now = 3000
        await Promise.all([first.executeRecovery(job), other.executeRecovery(job)])
        expect((await repository.read<ConversationMeta>(partition, 'META'))?.sessionRecovery).toEqual({
            state: 'launching',
            participantId: 'lost',
            missingAt: 990,
            dueAt: 1000,
        })
        const { items } = await repository.query<ConversationSessionIntent>(partition, 'SESSION_INTENT#')
        expect(items).toHaveLength(1)
        expect(items[0]).toMatchObject({
            kind: 'launch-child',
            takeoverLaunch: {
                grantId: 'grant',
                leadRevision: 2,
            },
        })
        expect(inventory).toHaveBeenCalledTimes(2)
        const participantId = items[0]!.participantId!
        const participantKey = conversationSessionKeys.participant(participantId)
        const participant = (await repository.read<ConversationParticipant>(partition, participantKey))!
        const bindingKey = `PARTICIPANT_BINDING#1#${participantId}`
        const binding = {
            ...lost,
            participantId,
            runnerId: 'replacement-runner',
            instanceId: 'replacement-instance',
            leaseExpiresAt: 65_000,
        }
        await repository.commit([
            repository.replace(partition, participantKey, {
                ...participant,
                state: 'available',
            }),
            repository.replace(partition, bindingKey, binding),
        ])

        clock.now = 7000
        expect(await other.executeRecovery(job)).toEqual({ retryAt: 15_000 })
        expect(await repository.read<ConversationMeta>(partition, 'META')).toHaveProperty('leadParticipantId', lost.participantId)
        await repository.commit([repository.replace(partition, bindingKey, {
            ...binding,
            modelClass: 'sol',
        })])
        clock.now = 15_000
        await Promise.all([first.executeRecovery(job), other.executeRecovery(job)])
        expect(await repository.read<ConversationMeta>(partition, 'META')).toMatchObject({
            leadParticipantId: participantId,
            leadRevision: 3,
        })
        expect((await repository.query<ConversationSessionIntent>(partition, 'SESSION_INTENT#')).items).toHaveLength(1)
        expect(await repository.read(partition, dispatchKey)).toEqual(job)
    })

    it('requires the hosted owner’s admission in a shared session even if the lost editor has admission', async () => {
        vi.stubEnv('ACCOUNT_ADMISSION_ENABLED', 'true')
        const fixture = await fixtures()
        const inventory = vi.fn()
        const command = vi.fn()
        const takeover = new AgentRunnerTakeover(
            fixture.repository,
            { inventory },
            { command },
            async () => fixture.preferences,
        )
        const {
            ownerAccount: _account,
            ...withoutAdmission
        } = fixture.meta
        await fixture.repository.commit([fixture.repository.replace(fixture.partition, 'META', withoutAdmission)])

        expect(await takeover.launch(withoutAdmission, fixture.lost)).toMatchObject({
            status: 'waiting',
            reason: 'CONVERSATION_TAKEOVER_OWNER_REAUTHENTICATION_REQUIRED',
        })
        expect(inventory).not.toHaveBeenCalled()
        expect(command).not.toHaveBeenCalled()
    })

    it('stops binding resolution and lease renewal once a generation or ancestor closes', async () => {
        const fixture = await fixtures()
        const enrollment = () => fixture.enrollment
        const bindings = new AgentRunnerBindings(fixture.repository, enrollment)
        const request = vi.fn()
        const observe = vi.fn()
        const monitor = new AgentRunnerLeaseMonitor(
            {
                enabled: true,
                enrollment,
                enrollments: [fixture.enrollment].values(),
            },
            fixture.repository,
            { request },
            { authorize: fixture.ports.authorize },
            observe,
        )
        expect(await bindings.resolve(fixture.lost)).toMatchObject({ instanceId: fixture.lost.instanceId })
        await fixture.repository.commit([
            fixture.repository.replace(fixture.partition, 'META', {
                ...fixture.meta,
                sessionClosedAt: 1000,
            }),
        ])
        expect(await bindings.byInstance(fixture.lost.runnerId, fixture.lost.instanceId)).toBeUndefined()
        await monitor.check(fixture.lost)
        expect(request).not.toHaveBeenCalled()
        expect(observe).not.toHaveBeenCalled()

        const key = conversationSessionKeys.participant(fixture.lost.participantId)
        const child = (await fixture.repository.read<ConversationParticipant>(fixture.partition, key))!
        await fixture.repository.commit([
            fixture.repository.replace(fixture.partition, 'META', {
                ...fixture.meta,
                sessionTerminatingRoots: ['parent'],
            }),
            fixture.repository.replace(fixture.partition, key, {
                ...child,
                spawnedBy: {
                    participantId: 'parent',
                    commandId: 'spawn',
                },
            }),
        ])
        expect(await bindings.resolve(fixture.lost)).toBeUndefined()
        await monitor.check(fixture.lost)
        expect(request).not.toHaveBeenCalled()
    })

    it('reports the renewed binding when an admitted disconnected runner recovers', async () => {
        const fixture = await fixtures()
        const request = vi.fn(async (_subject, message) => ({
            ok: true,
            instance: {
                ...message.target,
                availability: 'ready',
                leaseExpiresAt: message.leaseExpiresAt,
                nativeBinding: { modelId: 'new-observation' },
            },
        }))
        const observe = vi.fn()
        const monitor = new AgentRunnerLeaseMonitor(
            {
                enabled: true,
                enrollment: () => fixture.enrollment,
                enrollments: [fixture.enrollment].values(),
            },
            fixture.repository,
            { request } as unknown as ConstructorParameters<typeof AgentRunnerLeaseMonitor>[2],
            { authorize: fixture.ports.authorize },
            observe,
        )

        await monitor.check(fixture.lost)

        expect(request).toHaveBeenCalledTimes(1)
        expect(observe).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
            instanceId: fixture.lost.instanceId,
            modelId: 'new-observation',
            leaseExpiresAt: expect.any(Number),
        }), 'recovered')
        expect(await fixture.repository.read('RUNNER_INSTANCES#runner', 'INSTANCE#instance')).toMatchObject({
            modelId: 'new-observation',
        })
    })
})
