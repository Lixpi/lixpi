import {
    beforeEach,
    describe,
    expect,
    it,
    vi,
} from 'vitest'
import {
    activeAgentModelProfile,
    type ConversationSubmitRequest,
    type WorkspaceAgentConfigurationObstacle,
    type WorkspaceAgentSettings,
} from '@lixpi/constants'
import {
    ConversationRepository,
    conversationPartition,
    conversationSequenceKey,
    conversationSessionKeys,
    conversationWorkspacePartition,
    type ConversationDispatch,
    type ConversationMeta,
    type ConversationStoredTurn,
} from './conversation-repository.ts'
import { ConversationService } from './conversation-service.ts'
import { AtomicConversationTestDatabase } from './conversation-test-support.ts'
import {
    nativeAgentSummariesForViewer,
    nativeAgentSummaryPrefix,
} from './conversation-native-agent-observations.ts'
import { ConversationParticipantExecutionLedger } from './conversation-participant-execution.ts'
import {
    type BoundRunnerParticipant,
} from '../../services/agent-runner-bindings.ts'
import {
    defaultWorkspaceAgentSettings,
    readWorkspaceAgentConfiguration,
    workspaceAgentAdmissionFence,
    workspaceAgentStartDeferred,
    WorkspaceAgentConfiguration,
    type WorkspaceAgentConfigurationAccess,
} from './workspace-agent-configuration.ts'
import { WorkspaceAgentConfigurationActivity } from './workspace-agent-configuration-activity.ts'

const workspaceId = 'work-1'
const organizationId = 'org-1'
const owner = 'owner'
const editor = 'editor'
const partition = conversationWorkspacePartition(organizationId, workspaceId)
const settings: WorkspaceAgentSettings = {
    ...defaultWorkspaceAgentSettings,
    nativeSubagents: {
        codex: true,
        'claude-code': false,
    },
}
const access = (userId = owner): WorkspaceAgentConfigurationAccess => ({
    workspaceId,
    organizationId,
    userId,
    ownerUserId: owner,
    createdAt: 1,
    canEdit: true,
    fences: [],
})
const obstacle = (id: string): WorkspaceAgentConfigurationObstacle => ({
    id,
    kind: 'run',
    label: 'Conversation run',
    canInterrupt: true,
})

describe(WorkspaceAgentConfiguration, () => {
    let repository: ConversationRepository
    let activity: WorkspaceAgentConfigurationActivity
    let options: ConstructorParameters<typeof WorkspaceAgentConfiguration>[1]
    let service: ConversationService
    let config: WorkspaceAgentConfiguration
    let turn = 0
    let change = 0

    const namedProfile = {
        ...activeAgentModelProfile(),
        id: 'editor-profile',
        name: 'Editor profile',
    }
    const ownerDefault = {
        ...activeAgentModelProfile(),
        id: 'owner-default',
        name: 'Owner default',
    }

    beforeEach(() => {
        repository = new ConversationRepository(
            new AtomicConversationTestDatabase() as unknown as ConstructorParameters<typeof ConversationRepository>[0],
            'Conversations',
        )
        activity = new WorkspaceAgentConfigurationActivity(repository)
        options = {
            authorize: async (_id, userId) => access(userId),
            profile: async (userId, id) => userId === editor
                && id === namedProfile.id
                ? namedProfile
                : ownerDefault,
            profiles: async () => [],
            leads: async () => [{
                lead: { harnessId: 'lixpi' },
                available: true,
                label: 'Lixpi',
            }],
            nativeStatus: async () => ({
                codex: {
                    control: 'unknown',
                    observation: 'unknown',
                },
                'claude-code': {
                    control: 'unknown',
                    observation: 'unknown',
                },
            }),
            scan: async user => await activity.scan(user),
            interrupt: vi.fn(async () => {}),
            apply: vi.fn(async () => true),
            schedule: vi.fn(),
            createId: () => `change-${++change}`,
        }
        config = new WorkspaceAgentConfiguration(repository, options)
        service = new ConversationService(repository, {
            authorize: async (_id, userId) => access(userId),
            resolveReferences: async () => [],
            activate: async (_meta, operations) => await repository.commit(operations),
            publish: async () => {},
            dispatchScheduled: () => {},
            now: Date.now,
            createId: () => `turn-${++turn}`,
        })
    })

    const create = async (clientConversationId: string) =>
        (await service.create({
            protocolVersion: 1,
            workspaceId,
            clientConversationId,
        }, owner)).conversationAssetId

    const send = async (conversationAssetId: string, clientMessageId: string) => {
        const request: ConversationSubmitRequest = {
            protocolVersion: 1,
            workspaceId,
            conversationAssetId,
            clientMessageId,
            settingsRevision: 1,
            references: [],
            fragment: {
                type: 'aiUserMessage',
                content: [{
                    type: 'paragraph',
                    content: [{
                        type: 'text',
                        text: 'Hello',
                    }],
                }],
            },
        }
        const result = await service.submitUser(request, owner)

        if (result.status === 'rejected')
            throw new Error(result.error.code)

        return result.turnId
    }

    const decide = async (decision: 'finish-current-work' | 'interrupt-and-restart') => {
        const state = await config.read(workspaceId, owner)
        const pending = state.pending!

        return await config.decide({
            workspaceId,
            expectedRevision: state.revision,
            changeId: pending.changeId,
            obstacleDigest: pending.obstacleDigest,
            decision,
        }, owner)
    }

    const job = async (): Promise<ConversationDispatch> => {
        const jobs = await repository.query<ConversationDispatch>(partition, 'DISPATCH#', { descending: true })

        return jobs.items[0]!
    }

    it('limits composition policy changes to the owner in workspace settings and preserves them for older clients', async () => {
        const request = {
            workspaceId,
            expectedRevision: 0,
            settings: {
                ...settings,
                compositionApprovalMode: 'review' as const,
            },
        }

        expect((await config.compositionPolicy(workspaceId, editor)).mode).toBe('ask')
        expect((await config.update(request, editor, 'workspace-settings')).reason).toBe('WORKSPACE_COMPOSITION_POLICY_OWNER_REQUIRED')
        expect((await config.update(request, owner)).status).toBe('rejected')
        const result = await config.update(request, owner, 'workspace-settings')

        expect(result.status).toBe('applied')
        expect(result.state.canManageCompositionPolicy).toBe(true)
        expect((await config.read(workspaceId, editor)).canManageCompositionPolicy).toBe(false)
        expect((await config.compositionPolicy(workspaceId, editor)).mode).toBe('review')
        await config.update({
            workspaceId,
            expectedRevision: result.state.revision,
            settings: defaultWorkspaceAgentSettings,
        }, editor)
        expect((await config.compositionPolicy(workspaceId, owner)).mode).toBe('review')
    })

    it('initializes a shared policy without creating a conversation', async () => {
        const first = await config.read(workspaceId, owner)

        expect(first.revision).toBe(0)
        expect(first.applied.settings).toEqual(defaultWorkspaceAgentSettings)
        expect(first.effectiveModelProfile?.id).toBe(ownerDefault.id)
        expect((await config.read(workspaceId, editor)).applied.settings).toEqual(first.applied.settings)

        const applied = await config.update({
            workspaceId,
            expectedRevision: 0,
            settings,
        }, owner)

        expect(applied.status).toBe('applied')
        expect((await config.read(workspaceId, editor)).applied.settings).toEqual(settings)
        expect((await repository.query(partition, 'CONVERSATION#')).items).toEqual([])
    })

    it('reads the selecting account live and falls back to the workspace owner when the profile disappears', async () => {
        const requested = {
            ...defaultWorkspaceAgentSettings,
            modelRouting: {
                kind: 'saved-profile' as const,
                profileId: namedProfile.id,
            },
        }
        const result = await config.update({
            workspaceId,
            expectedRevision: 0,
            settings: requested,
        }, editor)

        expect(result.status).toBe('applied')
        expect((await config.read(workspaceId, owner)).effectiveModelProfile).toEqual({
            id: namedProfile.id,
            name: namedProfile.name,
        })
        options.profile = async () => ownerDefault
        const fallback = await config.read(workspaceId, owner)

        expect(fallback.applied.settings.modelRouting).toEqual({ kind: 'account-default' })
        expect(fallback.effectiveModelProfile?.id).toBe(ownerDefault.id)

        // The saved profile may become available again after a client read
        // the fallback. Saving an unrelated setting still keeps the reference.
        options.profile = async (userId, id) => userId === editor
            && id === namedProfile.id
            ? namedProfile
            : ownerDefault
        const unrelated = await config.update({
            workspaceId,
            expectedRevision: fallback.revision,
            settings: {
                ...fallback.applied.settings,
                nativeSubagents: settings.nativeSubagents,
            },
        }, owner)

        expect(unrelated.status).toBe('applied')
        expect(unrelated.state.applied.settings.modelRouting).toEqual(requested.modelRouting)
        expect(unrelated.state.effectiveModelProfile?.id).toBe(namedProfile.id)

        options.profile = async () => ownerDefault
        const deleted = await config.read(workspaceId, owner)
        const reset = await config.update({
            workspaceId,
            expectedRevision: deleted.revision,
            settings: deleted.applied.settings,
            selectModelRouting: true,
        }, owner)

        expect(reset.status).toBe('applied')
        expect((await readWorkspaceAgentConfiguration(repository, access()))?.applied.settings.modelRouting)
            .toEqual({ kind: 'account-default' })
    })

    it('keeps matching profile IDs separate across the workspace owner and editor accounts', async () => {
        const id = 'lixpi-default'

        options.profile = async userId => ({
            ...activeAgentModelProfile(),
            id,
            name: userId === owner ? 'Owner routing' : 'Editor routing',
        })
        const saved = {
            ...defaultWorkspaceAgentSettings,
            modelRouting: {
                kind: 'saved-profile' as const,
                profileId: id,
            },
        }

        await config.update({
            workspaceId,
            expectedRevision: 0,
            settings: saved,
        }, owner)
        const before = await config.read(workspaceId, editor)
        expect(before.effectiveModelProfile).toEqual({
            id,
            name: 'Owner routing',
        })
        expect(before.accountDefaultModelProfileBelongsToViewer).toBe(false)
        expect(before.effectiveModelProfileBelongsToViewer).toBe(false)

        const changedFlag = await config.update({
            workspaceId,
            expectedRevision: before.revision,
            settings: {
                ...saved,
                nativeSubagents: settings.nativeSubagents,
            },
        }, editor)
        expect(changedFlag.state.effectiveModelProfile?.name).toBe('Owner routing')

        const selectedOwn = await config.update({
            workspaceId,
            expectedRevision: changedFlag.state.revision,
            settings: changedFlag.state.applied.settings,
            selectModelRouting: true,
        }, editor)
        expect(selectedOwn.status).toBe('applied')
        expect(selectedOwn.state.effectiveModelProfile).toEqual({
            id,
            name: 'Editor routing',
        })
        expect(selectedOwn.state.effectiveModelProfileBelongsToViewer).toBe(true)
        expect((await config.read(workspaceId, owner)).effectiveModelProfileBelongsToViewer).toBe(false)
    })

    it('rejects a new admission with a stale observation of the workspace fence', async () => {
        options.apply = async () => false
        const before = await readWorkspaceAgentConfiguration(repository, access())
        const pending = await config.update({
            workspaceId,
            expectedRevision: 0,
            settings,
        }, owner)

        expect(pending.status).toBe('scheduled')
        await expect(repository.commit([
            workspaceAgentAdmissionFence(repository, access(), before),
            repository.put('CHAT', 'JOB', { id: 1 }),
        ])).rejects.toThrow('Conditional transaction conflict')
        expect(await repository.read('CHAT', 'JOB')).toBeUndefined()
    })

    it('advances a scheduled change from its durable job while holding newly queued messages', async () => {
        const conversationAssetId = await create('busy')
        const old = await send(conversationAssetId, 'old')
        const proposed = await config.update({
            workspaceId,
            expectedRevision: 0,
            settings,
        }, owner)

        expect(proposed.status).toBe('decision-required')
        expect(proposed.state.pending?.obstacles).toMatchObject([{
            kind: 'queue',
            canInterrupt: true,
        }])
        const scheduled = await decide('finish-current-work')
        expect(scheduled.status).toBe('scheduled')
        const held = await send(conversationAssetId, 'held')
        const pk = conversationPartition(organizationId, conversationAssetId)
        const oldTurn = (await repository.read<ConversationStoredTurn>(pk, `TURN#${old}`))!

        expect(await repository.read(pk, `TURN#${held}`)).toMatchObject({ workspaceAdmissionHold: scheduled.state.pending?.changeId })
        expect((await activity.scan(access())).map(item => item.id)).toEqual([`${conversationAssetId}/queue/${old}`])

        await repository.commit([
            repository.remove(pk, `QUEUED#${conversationSequenceKey(oldTurn.commandSeq)}`),
            repository.replace(pk, `TURN#${old}`, {
                ...oldTurn,
                state: 'completed',
            }),
        ])
        expect(await config.dispatch(await job())).toBe('done')
        expect((await config.read(workspaceId, owner)).applied.settings).toEqual(settings)
        const dispatch = (await repository.read<ConversationDispatch>(pk, `DISPATCH#${held}`))!

        expect(await service.releaseWorkspaceTurn(dispatch)).toBe('ready')
        const released = await repository.read<ConversationStoredTurn>(pk, `TURN#${held}`)

        expect(released?.workspaceAdmissionHold).toBeUndefined()
        expect((await repository.read<ConversationMeta>(pk, 'META'))?.workspaceAgentRevision).toBe(
            (await readWorkspaceAgentConfiguration(repository, access()))?.appliedRevision,
        )
    })

    it('asks again when an interrupt request would include newly started work', async () => {
        let active = [obstacle('first')]
        options.scan = async () => active
        const proposed = await config.update({
            workspaceId,
            expectedRevision: 0,
            settings,
        }, owner)

        active = [obstacle('first'), obstacle('new')]

        expect(proposed.status).toBe('decision-required')
        expect((await decide('interrupt-and-restart')).status).toBe('decision-required')
        expect(options.interrupt).not.toHaveBeenCalled()
        expect((await config.read(workspaceId, owner)).pending?.obstacles.map(item => item.id)).toEqual(['first', 'new'])
    })

    it('keeps its admission fence and restart epoch when a partial application encounters an obstacle', async () => {
        options.apply = vi.fn(async () => false)
        const first = await config.update({
            workspaceId,
            expectedRevision: 0,
            settings,
        }, owner)
        const before = await readWorkspaceAgentConfiguration(repository, access())

        options.scan = async () => [obstacle('new')]

        expect(first.state.pending?.phase).toBe('applying')
        expect(await config.dispatch(await job())).toMatchObject({ retryAt: expect.any(Number) })
        const after = await readWorkspaceAgentConfiguration(repository, access())

        expect(after?.pending?.applicationEpoch).toBe(before?.pending?.applicationEpoch)
        expect(after?.pending?.phase).toBe('applying')
        expect(after?.admissionFence).toBe(before?.admissionFence)
        expect(options.apply).toHaveBeenCalledTimes(1)

        const cancelled = await config.cancel({
            workspaceId,
            changeId: after!.pending!.changeId,
            expectedRevision: after!.revision,
        }, owner)
        expect(cancelled.status).toBe('rejected')
        expect((await readWorkspaceAgentConfiguration(repository, access()))?.admissionFence).toBe(before?.admissionFence)
    })

    it('renews an expired scheduled change only through the initiating editor and its fresh verified account', async () => {
        let now = 1_000
        let expires = 2_000
        options.now = () => now
        options.authorize = async (_id, userId) => ({
            ...access(userId),
            account: {
                issuer: 'issuer',
                subject: userId,
                identityKey: `identity-${userId}`,
                epoch: 1,
                personalOrganizationId: 'personal',
                tokenExpiresAt: expires,
            },
        })
        options.apply = async () => false
        config = new WorkspaceAgentConfiguration(repository, options)
        const first = await config.update({
            workspaceId,
            expectedRevision: 0,
            settings,
        }, owner)
        const staleJob = await job()

        now = 3_000
        expires = 4_000
        const other = await config.read(workspaceId, editor)

        expect(other.pending?.blockedReason).toBe('WORKSPACE_AGENT_CONFIGURATION_AUTHORIZATION_EXPIRED')
        expect(other.revision).toBe(first.state.revision)

        const renewed = await config.read(workspaceId, owner)

        expect(renewed.pending?.blockedReason).toBeUndefined()
        expect(renewed.pending?.changeId).toBe(first.state.pending?.changeId)
        expect(await config.dispatch(staleJob)).toBe('done')
        expect((await job()).account?.tokenExpiresAt).toBe(4_000)
    })

    it('retires only the acknowledged owned runtime work after confirmed native quiescence', async () => {
        const conversationAssetId = await create('native-parent')
        const pk = conversationPartition(organizationId, conversationAssetId)
        const generation = 1
        const participantId = 'codex'
        const attemptId = 'attempt-1'
        const taskId = 'running-task'
        const binding = {
            organizationId,
            workspaceId,
            conversationAssetId,
            sessionGeneration: generation,
            participantId,
            harness: 'codex',
            runnerId: 'runner',
            instanceId: 'instance',
            nativeResumeHandle: 'resume',
            userId: owner,
        } as BoundRunnerParticipant
        const scope = {
            organizationId,
            conversationAssetId,
            userId: owner,
        }
        const summary = {
            origin: 'harness-native' as const,
            observationId: 'child',
            sessionGeneration: generation,
            parentParticipantId: participantId,
            parentAttemptId: attemptId,
            harness: 'codex' as const,
            parentage: 'root' as const,
            state: 'running' as const,
            coverage: 'partial' as const,
            revision: 1,
            updatedAt: 1,
        }
        const ledger = new ConversationParticipantExecutionLedger(repository, {
            authorize: async (_id, userId) => access(userId),
            publish: async () => {},
            dispatchScheduled: () => {},
            now: Date.now,
        })
        await repository.commit([
            repository.put(pk, conversationSessionKeys.participant(participantId), {
                participantId,
                harness: 'codex',
                sessionGeneration: generation,
            }),
            repository.put(pk, `PARTICIPANT_BINDING#1#${participantId}`, binding),
            repository.put(pk, conversationSessionKeys.execution(participantId), {
                participantId,
                sessionGeneration: generation,
                activeAttemptId: attemptId,
                activeTaskId: taskId,
                ownershipEpoch: 2,
                revision: 1,
                leaseExpiresAt: 1,
            }),
            repository.put(pk, conversationSessionKeys.attempt(taskId, attemptId), {
                taskId,
                attemptId,
                state: 'running',
                participantId,
                sessionGeneration: generation,
            }),
            repository.put(pk, conversationSessionKeys.task(taskId), {
                taskId,
                currentAttemptId: attemptId,
                assigneeParticipantId: participantId,
                sessionGeneration: generation,
                state: 'running',
            }),
            repository.put(pk, conversationSessionKeys.task('queued-task'), {
                taskId: 'queued-task',
                assigneeParticipantId: participantId,
                sessionGeneration: generation,
                state: 'awaiting-review',
            }),
            repository.put(pk, conversationSessionKeys.intent(1), {
                intentSeq: 1,
                kind: 'deliver-task',
                sessionGeneration: generation,
                state: 'waiting',
                participantId,
                taskId: 'queued-task',
                commandId: 'assign-queued',
            }),
            repository.put(pk, `${nativeAgentSummaryPrefix(generation)}child`, {
                firstIntentSeq: 1,
                summary,
            }),
            repository.put(pk, 'CONVERSATION_APPROVAL#1#approval', {
                participantId,
                attemptId,
                expiresAt: Date.now() + 60_000,
            }),
        ])

        const stoppedByExpiry = vi.fn(async () => true)
        options.interrupt = async (_user, pending, obstacles) => {
            const control = {
                changeId: pending.changeId,
                epoch: pending.applicationEpoch!,
                consent: pending.interruptConsent!,
                attemptIds: [attemptId],
            }

            expect(obstacles.map(item => item.kind)).toEqual(expect.arrayContaining(['child', 'execution', 'intent', 'task']))
            expect(await ledger.protectWorkspaceRestart(scope, binding, control)).toBe(true)
            expect(await ledger.executeExpiry({
                jobId: 'expired',
                organizationId,
                workspaceId,
                conversationAssetId,
                userId: owner,
                sessionGeneration: generation,
                participantId,
                taskId,
                attemptId,
                turnId: '',
                dueAt: 1,
            }, stoppedByExpiry, async () => 'done')).toBe('defer')
            expect(await ledger.confirmWorkspaceRestart(scope, binding, control)).toBe(true)
            expect(await ledger.cancelWorkspaceQueuedWork(scope, {
                ...control,
                intentSeq: 1,
            })).toBe(true)
        }

        const proposed = await config.update({
            workspaceId,
            expectedRevision: 0,
            settings,
        }, owner)

        expect(proposed.status).toBe('decision-required')
        expect((await decide('interrupt-and-restart')).status).toBe('interrupting')
        expect(stoppedByExpiry).not.toHaveBeenCalled()
        expect(await activity.scan(access())).toEqual([])
        expect(await repository.read(pk, conversationSessionKeys.intent(1))).toMatchObject({ state: 'cancelled' })
        expect(await repository.read(pk, conversationSessionKeys.task(taskId))).toMatchObject({ state: 'cancelled' })
        const meta = (await repository.read<ConversationMeta>(pk, 'META'))!

        expect(await nativeAgentSummariesForViewer(repository, pk, meta, [summary], Date.now())).toMatchObject([{ state: 'stopped' }])
        expect(await repository.read(pk, `${nativeAgentSummaryPrefix(generation)}child`)).toMatchObject({ summary: { state: 'running' } })
        expect(await config.dispatch(await job())).toBe('done')
        expect((await config.read(workspaceId, owner)).applied.settings).toEqual(settings)
    })

    it('keeps the retained fence across refreshed interrupt consent', async () => {
        let active = [obstacle('first')]
        options.scan = async () => active
        await config.update({
            workspaceId,
            expectedRevision: 0,
            settings,
        }, owner)
        expect((await decide('interrupt-and-restart')).status).toBe('interrupting')

        active = [obstacle('new')]
        expect(await config.dispatch(await job())).toBe('done')
        const stored = await readWorkspaceAgentConfiguration(repository, access())

        expect(workspaceAgentStartDeferred(stored)).toBe(true)
        expect((await config.read(workspaceId, owner)).pending).toMatchObject({
            phase: 'decision-required',
            canCancel: false,
        })
        expect(options.interrupt).toHaveBeenCalledTimes(1)
    })

    it('counts the stored native child, execution, graph, delivery and queue in the owning generation', async () => {
        const conversationAssetId = await create('composite')
        await send(conversationAssetId, 'queued')
        const pk = conversationPartition(organizationId, conversationAssetId)
        const meta = (await repository.read<ConversationMeta>(pk, 'META'))!

        await repository.commit([
            repository.replace(pk, 'META', {
                ...meta,
                run: {
                    state: 'running',
                    runId: 'run',
                    turnId: 'active',
                },
                graphInvocation: { nonce: 'graph-1' },
            }),
            repository.put(pk, conversationSessionKeys.participant('codex'), {
                participantId: 'codex',
                harness: 'codex',
                sessionGeneration: 1,
            }),
            repository.put(pk, conversationSessionKeys.execution('codex'), {
                participantId: 'codex',
                sessionGeneration: 1,
                activeAttemptId: 'attempt-1',
            }),
            repository.put(pk, conversationSessionKeys.intent(1), {
                intentSeq: 1,
                kind: 'deliver-task',
                sessionGeneration: 1,
                state: 'offered',
            }),
            repository.put(pk, `${nativeAgentSummaryPrefix(1)}native-child`, {
                firstIntentSeq: 1,
                summary: {
                    origin: 'harness-native',
                    observationId: 'native-child',
                    state: 'unknown',
                    harness: 'codex',
                    sessionGeneration: 1,
                    parentParticipantId: 'codex',
                    parentAttemptId: 'attempt-1',
                },
            }),
        ])
        const obstacles = await activity.scan(access())

        expect(obstacles.map(item => item.kind).sort()).toEqual(['child', 'execution', 'graph', 'intent', 'queue', 'run'])
        expect(obstacles.filter(item => item.canInterrupt).map(item => item.kind)).toEqual(['run', 'queue', 'intent'])
        expect((await activity.scan(access(editor))).every(item => !item.canInterrupt)).toBe(true)
    })
})
