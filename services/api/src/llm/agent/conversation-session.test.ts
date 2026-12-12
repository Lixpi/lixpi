import {
    beforeEach,
    describe,
    expect,
    it,
    vi,
} from 'vitest'
import {
    AGENT_OWNER_LEASE_MS,
    type AgentOrchestrationParticipantScope,
    type AgentOrchestrationRecovery,
    type ConversationParticipantDelivery,
    type ConversationSessionAcknowledgement,
    type ConversationSessionCommand,
    type ConversationSessionCommandRequest,
    type ConversationSubmitRequest,
    type ConversationTask,
    type ConversationTurn,
} from '@lixpi/constants'
import {
    type TransactOperation,
} from '@lixpi/dynamodb-service'
import { ConversationProtocol } from './conversation-protocol.ts'
import { ParticipantMcp } from '../../capability-system/participant-mcp.ts'
import { ConversationParticipantRouter, type ConversationParticipantLifecyclePort } from './conversation-participant-router.ts'
import { ConversationParticipantExecutionEndpoint } from './conversation-participant-execution-endpoint.ts'
import {
    ConversationParticipantExecutionLedger,
    conversationQuotaProfileKey,
} from './conversation-participant-execution.ts'
import { ConversationDispatcher } from './conversation-dispatcher.ts'
import { ConversationSessionMaintenance } from './conversation-session-maintenance.ts'
import { ConversationNativeWorker } from './conversation-native-worker.ts'
import { ConversationOwner } from './conversation-owner.ts'
import { AgentConfiguration } from './agent-configuration.ts'
import { agentRunnerInstanceId, type BoundRunnerParticipant } from '../../services/agent-runner-bindings.ts'
import { type default as NatsService } from '@lixpi/nats-service'
import {
    ConversationRepository,
    conversationPartition,
    conversationSessionKeys,
    nativeWorkerRuns,
    type ConversationDispatch,
    type ConversationMeta,
    type ConversationStoredSessionIntent,
} from './conversation-repository.ts'
import { ConversationReportReferences } from './conversation-report-delivery.ts'
import {
    ConversationService,
    type ConversationServicePorts,
} from './conversation-service.ts'
import { ConversationSessionService } from './conversation-session.ts'
import { inspectConversationSessionGraph } from './conversation-session-graph.ts'
import { AtomicConversationTestDatabase } from './conversation-test-support.ts'

// A repository whose next commit waits for a test-controlled step, so a
// second API instance can commit in between a read and its transaction.
class PausingRepository extends ConversationRepository {
    beforeNextCommit?: () => Promise<void>

    override async commit(operations: TransactOperation[]): Promise<void> {
        const pause = this.beforeNextCommit
        this.beforeNextCommit = undefined
        await pause?.()
        await super.commit(operations)
    }
}

type Database = ConstructorParameters<typeof ConversationRepository>[0]

const WORKSPACE_ID = 'workspace-1'
const USER_ID = 'user-1'

const rows = (
    database: AtomicConversationTestDatabase,
    prefix: string,
): Record<string, unknown>[] => [...database.rows.values()].filter(row => String(row.sk).startsWith(prefix))

const accepted = (acknowledgement: ConversationSessionAcknowledgement) => {
    if (acknowledgement.status === 'rejected')
        throw new Error(`Expected acceptance, received ${acknowledgement.error.code}`)

    return acknowledgement
}

const rejectedCode = (acknowledgement: ConversationSessionAcknowledgement): string | undefined =>
    acknowledgement.status === 'rejected' ? acknowledgement.error.code : undefined

describe(ConversationSessionService, () => {
    let database: AtomicConversationTestDatabase
    let repository: PausingRepository
    let service: ConversationService
    let ports: ConversationServicePorts
    let conversationAssetId: string
    let nextId: number
    let now: number

    const createPorts = (): ConversationServicePorts => ({
        authorize: vi.fn(async (workspaceId, userId) => {
            if (userId !== USER_ID)
                throw new Error('ACCESS_DENIED')

            return {
                workspaceId,
                organizationId: 'org-1',
                userId,
                fences: [],
            }
        }),
        resolveReferences: vi.fn(async () => []),
        activate: vi.fn(async (_meta, operations) => await repository.commit(operations)),
        publish: vi.fn(async () => {}),
        dispatchScheduled: vi.fn(),
        createId: () => `id-${++nextId}`,
        now: () => now,
    })

    const command = (
        commandId: string,
        payload: ConversationSessionCommand,
        sessionGeneration = 1,
    ): ConversationSessionCommandRequest => ({
        protocolVersion: 1,
        workspaceId: WORKSPACE_ID,
        conversationAssetId,
        commandId,
        sessionGeneration,
        command: payload.kind === 'delegate'
            && payload.taskId !== 'unclassified-task'
            ? {
                tierBand: {
                    minTierId: 'luna',
                    maxTierId: 'astra',
                },
                classificationReason: 'Fixture supports the full tier range.',
                ...payload,
            }
            : payload,
    })

    const sessionCommand = async (request: ConversationSessionCommandRequest, userId: string) =>
        request.command.kind === 'promote'
            ? await service.sessions.command(request, {
                kind: 'user',
                userId,
            })
            : await service.session(request, userId)

    const read = (cursor?: string, limit?: number) => ({
        protocolVersion: 1 as const,
        workspaceId: WORKSPACE_ID,
        conversationAssetId,
        ...(cursor ? { cursor } : {}),
        ...(limit ? { limit } : {}),
    })

    const submit = (
        clientMessageId: string,
        recipientParticipantId?: string,
    ): ConversationSubmitRequest => ({
        protocolVersion: 1,
        workspaceId: WORKSPACE_ID,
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
                    text: 'hi',
                }],
            }],
        },
        ...(recipientParticipantId ? { recipientParticipantId } : {}),
    })

    const requestChild = async (
        childParticipantId: string,
        commandId = `spawn-${childParticipantId}`,
    ) => accepted(await sessionCommand(
        command(
            commandId,
            {
                kind: 'request-child',
                parentParticipantId: 'lixpi',
                childParticipantId,
                harness: 'codex',
                displayName: 'Codex',
            },
        ),
        USER_ID,
    ))

    const pk = (): string => conversationPartition('org-1', conversationAssetId)

    const bindingFor = (participantId: string): BoundRunnerParticipant => ({
        organizationId: 'org-1',
        workspaceId: WORKSPACE_ID,
        conversationAssetId,
        sessionGeneration: 1,
        participantId,
        runnerId: 'runner-1',
        instanceId: `instance-${participantId}`,
        modelId: 'gpt-6-sol',
        modelClass: 'sol',
        userId: USER_ID,
        customerId: 'customer-1',
        profileId: 'profile-1',
        supportedOperations: ['interrupt'],
        leaseExpiresAt: now + 60_000,
        account: {
            identityKey: 'synthetic-account',
            issuer: 'issuer',
            subject: USER_ID,
            epoch: 1,
            personalOrganizationId: 'org-1',
            tokenExpiresAt: now + 60_000,
        },
    })

    const bind = async (participantId: string) => {
        await requestChild(participantId)
        accepted(await service.sessions.command(
            command(`bound-${participantId}`, {
                kind: 'reconnect',
                participantId,
            }),
            {
                kind: 'participant',
                participantId,
                userId: USER_ID,
            },
        ))

        const binding = bindingFor(participantId)
        await repository.commit([repository.put(pk(), `PARTICIPANT_BINDING#1#${participantId}`, binding)])

        return binding
    }

    const assign = async (participantId: string, taskId: string) => accepted(await sessionCommand(
        command(`assign-${taskId}`, {
            kind: 'delegate',
            delegatorParticipantId: 'lixpi',
            assigneeParticipantId: participantId,
            taskId,
            instruction: 'Build the page',
        }),
        USER_ID,
    ))

    const executionRequest = (delivery: ConversationParticipantDelivery, kind: string, fields = {}) => ({
        protocolVersion: 1,
        workspaceId: delivery.workspaceId,
        conversationAssetId: delivery.conversationAssetId,
        participantId: delivery.participantId,
        sessionGeneration: delivery.sessionGeneration,
        intentSeq: delivery.intentSeq,
        kind,
        ...fields,
    })

    const dispatches = async () => (await repository.query<ConversationDispatch>(pk(), 'DISPATCH#')).items.sort((left, right) => (left.intentSeq ?? 0) - (right.intentSeq ?? 0))

    const offerJob = async (router: ConversationParticipantRouter, job: ConversationDispatch) =>
        await router.deliver(job)

    const createRouter = (offer: (delivery: ConversationParticipantDelivery) => Promise<'offered' | 'unreachable'>, lifecycle?: ConversationParticipantLifecyclePort) =>
        new ConversationParticipantRouter(repository, {
            authorize: ports.authorize,
            service: () => service,
            delivery: { offer },
            lifecycle,
            now: ports.now,
        })

    // A runner participant that accepts each delegated task and reports it
    // complete, so a test can control when every report arrives.
    const reportingChild = async (childId: string) => {
        const child = await bind(childId)
        const endpoint = new ConversationParticipantExecutionEndpoint(repository, service, ports)
        const offered: ConversationParticipantDelivery[] = []
        const router = createRouter(async delivery => {
            expect(await endpoint.execute(child, executionRequest(delivery, 'accept'))).toHaveProperty('grant')
            offered.push(delivery)

            return 'offered'
        })
        const delegate = async (
            taskId: string,
            delegatorParticipantId = 'lixpi',
        ) => {
            accepted(await sessionCommand(
                command(`assign-${taskId}`, {
                    kind: 'delegate',
                    delegatorParticipantId,
                    assigneeParticipantId: child.participantId,
                    taskId,
                    instruction: 'Build the page',
                }),
                USER_ID,
            ))
            expect(await router.deliver((await dispatches()).at(-1)!)).toBe('done')

            return offered.at(-1)!
        }
        // Returns the report notice, which the test delivers when it chooses.
        const complete = async (
            delivery: ConversationParticipantDelivery,
            summary?: string,
        ) => {
            const ownershipEpoch = offered.indexOf(delivery) + 1
            expect(await endpoint.execute(child, executionRequest(delivery, 'complete', {
                commandId: `${childId}-result-${ownershipEpoch}`,
                ownershipEpoch,
                summary: summary ?? `Completed part ${ownershipEpoch}.`,
            }))).toMatchObject({ status: 'accepted' })

            return (await dispatches()).at(-1)!
        }

        return {
            router,
            delegate,
            complete,
        }
    }

    beforeEach(async () => {
        database = new AtomicConversationTestDatabase()
        database.pageSize = 100
        repository = new PausingRepository(
            database as unknown as Database,
            'Conversations',
        )
        nextId = 0
        now = 1000
        ports = createPorts()
        service = new ConversationService(
            repository,
            ports,
        )
        const reservation = await service.create(
            {
                protocolVersion: 1,
                workspaceId: WORKSPACE_ID,
                clientConversationId: 'draft-1',
            },
            USER_ID,
        )
        conversationAssetId = reservation.conversationAssetId
    })

    // =========================================================================
    // ROSTER AND RECEIPTS
    // =========================================================================

    it('shows bound logical file grants beside Canvas effects after lead promotion', async () => {
        const writer = await bind('writer')
        await bind('incoming-lead')
        const writable = {
            resourceId: 'project',
            revision: 'v3',
            access: 'read-write' as const,
        }
        const readOnly = {
            resourceId: 'reference',
            revision: 'v1',
            access: 'read-only' as const,
        }
        const writerKey = 'PARTICIPANT_BINDING#1#writer'
        await repository.commit([
            repository.replace(pk(), writerKey, {
                ...writer,
                fileGrants: [writable, readOnly],
                hostPath: '/private/project',
            }),
            repository.replace(pk(), 'PARTICIPANT_BINDING#1#foreign', {
                ...writer,
                participantId: 'foreign',
                workspaceId: 'other-workspace',
                fileGrants: [writable],
            }),
            repository.replace(pk(), 'TOOL_EFFECT#1#canvas', {
                participantId: writer.participantId,
                taskId: 'task-1',
                attemptId: 'attempt-1',
                toolName: 'canvas.move',
                state: 'applied',
                resources: ['canvas-node-1'],
                updatedAt: now,
            }),
        ])
        const expected = [writable, readOnly].map(grant => ({
            ...grant,
            kind: 'host-file',
            participantId: writer.participantId,
            runnerId: writer.runnerId,
            state: 'held',
        }))
        accepted(await sessionCommand(command('promote-incoming', {
            kind: 'promote',
            participantId: 'incoming-lead',
            expectedLeadRevision: 0,
        }), USER_ID))
        const status = await service.sessionStatus(read(), USER_ID)
        expect(status).toMatchObject({
            leadParticipantId: 'incoming-lead',
            effects: [{ resources: ['canvas-node-1'] }],
            hasMoreResourceClaims: false,
        })
        expect(status.resourceClaims).toEqual(expected)
        expect(JSON.stringify(status)).not.toContain('/private/project')
        await expect(service.sessionStatus(read(), 'non-member')).rejects.toThrow('ACCESS_DENIED')

        now = writer.leaseExpiresAt
        expect((await service.sessionStatus(read(), USER_ID)).resourceClaims)
            .toEqual(expected.map(claim => ({
                ...claim,
                state: 'outcome-unknown',
            })))

        accepted(await sessionCommand(command('close-blanks-no-history', { kind: 'terminate' }), USER_ID))
        expect((await service.sessionStatus(read(), USER_ID)).resourceClaims)
            .toEqual(expected.map(claim => ({
                ...claim,
                state: 'releasing',
            })))

        await repository.commit([repository.remove(pk(), writerKey)])
        expect(await service.sessionStatus(read(), USER_ID)).not.toHaveProperty('resourceClaims')
    })

    it('requires a verified legacy binding and bounds sanitized file claims', async () => {
        const legacy = await bind('legacy-host')
        const writer = await bind('new-host')
        const request = 'saved-launch'
        const grants = Array.from({ length: 32 }, (_, index) => ({
            resourceId: `source-${index}`,
            revision: 'v1',
            access: 'read-write' as const,
        }))
        const legacyKey = 'PARTICIPANT_BINDING#1#legacy-host'
        const ticketKey = 'RUNNER_LAUNCH#1#legacy-host'
        const instanceId = agentRunnerInstanceId(legacy.customerId, request)
        await repository.commit([
            repository.replace(pk(), legacyKey, {
                ...legacy,
                instanceId,
            }),
            repository.replace(pk(), ticketKey, {
                ...legacy,
                runnerId: 'other-runner',
                launchRequestId: request,
                fileGrants: grants,
            }),
            repository.replace(pk(), 'PARTICIPANT_BINDING#1#new-host', {
                ...writer,
                fileGrants: grants,
            }),
        ])
        expect((await service.sessionStatus(read(), USER_ID)).resourceClaims).toHaveLength(32)

        await repository.commit([
            repository.replace(pk(), ticketKey, {
                ...legacy,
                launchRequestId: request,
                fileGrants: grants,
            }),
        ])
        const status = await service.sessionStatus(read(), USER_ID)
        expect(status.resourceClaims).toHaveLength(50)
        expect(status.hasMoreResourceClaims).toBe(true)
        expect(status.resourceClaims?.[0]?.participantId).toBe('legacy-host')

        await repository.commit([
            repository.replace(pk(), ticketKey, {
                ...legacy,
                launchRequestId: request,
                fileGrants: [{
                    ...grants[0],
                    hostPath: '/private/path',
                }],
            }),
        ])
        expect((await service.sessionStatus(read(), USER_ID)).resourceClaims).toHaveLength(32)

        accepted(await sessionCommand(command('clear-hidden-file-claims', { kind: 'clear' }), USER_ID))
        expect(await service.sessionStatus(read(), USER_ID)).not.toHaveProperty('resourceClaims')
    })

    it('authorizes participant preferences against the current workspace and generation', async () => {
        const scope: AgentOrchestrationParticipantScope = {
            kind: 'participant',
            organizationId: 'org-1',
            workspaceId: WORKSPACE_ID,
            conversationAssetId,
            sessionGeneration: 1,
            participantId: 'lixpi',
        }

        expect(await service.authorizeParticipantPreference(scope, USER_ID, false)).toBe(true)
        expect(await service.authorizeParticipantPreference({
            ...scope,
            sessionGeneration: 2,
        }, USER_ID, true)).toBe(false)
        expect(await service.authorizeParticipantPreference({
            ...scope,
            organizationId: 'org-2',
        }, USER_ID, true)).toBe(false)
        expect(await service.authorizeParticipantPreference({
            ...scope,
            participantId: 'missing',
        }, USER_ID, true)).toBe(false)
        vi.mocked(ports.authorize).mockRejectedValueOnce(new Error('CONVERSATION_WORKSPACE_ACCESS_DENIED'))
        expect(await service.authorizeParticipantPreference(scope, USER_ID, true)).toBe(false)
    })

    it('requires workspace configuration for a public lead change', async () => {
        const response = await service.session(command('workspace-owned-lead', {
            kind: 'promote',
            participantId: 'lixpi',
            expectedLeadRevision: 0,
        }), USER_ID)

        expect(rejectedCode(response)).toBe('CONVERSATION_SETTING_OWNED_BY_WORKSPACE')
    })

    it('reads a conversation without session fields as generation 1 led by Lixpi', async () => {
        const page = await service.participants(read(), USER_ID)

        expect(page).toMatchObject({
            sessionGeneration: 1,
            leadParticipantId: 'lixpi',
            leadRevision: 0,
        })
        expect(page.participants.map(participant => participant.participantId)).toEqual(['lixpi'])
        expect(page.cursor).toBeUndefined()
    })

    it('returns the original acknowledgement for a repeated command and rejects a changed payload', async () => {
        const first = await requestChild('codex-1', 'spawn')
        const repeat = (childParticipantId: string) => sessionCommand(
            command(
                'spawn',
                {
                    kind: 'request-child',
                    parentParticipantId: 'lixpi',
                    childParticipantId,
                    harness: 'codex',
                    displayName: 'Codex',
                },
            ),
            USER_ID,
        )
        const repeated = await repeat('codex-1')
        const changed = await repeat('codex-2')

        expect(repeated).toEqual({
            ...first,
            status: 'duplicate',
        })
        expect(rejectedCode(changed)).toBe('CONVERSATION_IDEMPOTENCY_CONFLICT')
        expect(rows(database, 'SESSION_COMMAND#')).toHaveLength(1)
        expect(rows(database, 'PARTICIPANT#')).toHaveLength(1)
    })

    it('keys receipts by caller, so another caller can reuse a command ID', async () => {
        await bind('codex-1')
        const promoted = await sessionCommand(
            command(
                'shared-id',
                {
                    kind: 'promote',
                    participantId: 'codex-1',
                    expectedLeadRevision: 0,
                },
            ),
            USER_ID,
        )
        const disconnected = await service.sessions.command(
            command(
                'shared-id',
                {
                    kind: 'disconnect',
                    participantId: 'codex-1',
                },
            ),
            {
                kind: 'participant',
                participantId: 'codex-1',
                userId: USER_ID,
            },
        )

        expect(promoted.status).toBe('accepted')
        expect(disconnected.status).toBe('accepted')
    })

    it('rejects a command for another session generation without writing it', async () => {
        const result = await sessionCommand(
            command(
                'stale',
                { kind: 'terminate' },
                2,
            ),
            USER_ID,
        )

        expect(result).toMatchObject({
            status: 'rejected',
            error: {
                code: 'STALE_CONVERSATION_SESSION',
                currentRevision: 1,
            },
        })
        expect(rows(database, 'SESSION_')).toHaveLength(0)
    })

    it('keeps runner reports away from people and lead changes away from runners', async () => {
        await requestChild('codex-1')
        const report = await sessionCommand(
            command(
                'complete',
                {
                    kind: 'complete',
                    taskId: 'task-1',
                    attemptId: 'attempt-1',
                    summary: 'done',
                },
            ),
            USER_ID,
        )
        const promotion = await service.sessions.command(
            command(
                'promote',
                {
                    kind: 'promote',
                    participantId: 'codex-1',
                    expectedLeadRevision: 0,
                },
            ),
            {
                kind: 'participant',
                participantId: 'codex-1',
                userId: USER_ID,
            },
        )

        expect(rejectedCode(report)).toBe('CONVERSATION_SESSION_PARTICIPANT_REQUIRED')
        expect(rejectedCode(promotion)).toBe('CONVERSATION_SESSION_USER_REQUIRED')
    })

    // =========================================================================
    // SPAWN, DELEGATION AND ACTIVITY
    // =========================================================================

    it('records who spawned a participant separately from who delegated its task', async () => {
        await requestChild('codex-1')
        await requestChild('claude-1')
        const delegated = accepted(await sessionCommand(
            command(
                'assign',
                {
                    kind: 'delegate',
                    delegatorParticipantId: 'claude-1',
                    assigneeParticipantId: 'codex-1',
                    taskId: 'task-1',
                    instruction: 'Review the layout',
                },
            ),
            USER_ID,
        ))
        const roster = await service.participants(read(), USER_ID)
        const codex = roster.participants.find(participant => participant.participantId === 'codex-1')
        const task = await repository.read<ConversationTask>(pk(), conversationSessionKeys.task('task-1'))

        expect(delegated.sessionCommandSeq).toBe(3)
        expect(codex).toMatchObject({
            state: 'requested',
            spawnedBy: {
                participantId: 'lixpi',
                commandId: 'spawn-codex-1',
            },
        })
        expect(task).toMatchObject({
            assigneeParticipantId: 'codex-1',
            delegatorParticipantId: 'claude-1',
            commandId: 'assign',
            state: 'accepted',
        })
        expect(rows(database, 'SESSION_INTENT#').map(intent => intent.kind)).toEqual([
            'launch-child',
            'launch-child',
            'deliver-task',
        ])
    })

    it('holds a human assignment without a band until an independent participant classifies it', async () => {
        const worker = await bind('classify-worker')
        accepted(await sessionCommand(command('new-unclassified', {
            kind: 'delegate',
            taskId: 'unclassified-task',
            delegatorParticipantId: 'lixpi',
            assigneeParticipantId: worker.participantId,
            instruction: 'Inspect the sample.',
        }), USER_ID))
        const key = conversationSessionKeys.task('unclassified-task')
        expect(await repository.read(pk(), key)).toMatchObject({
            state: 'awaiting-review',
            tierReview: { commandId: 'new-unclassified' },
        })
        expect(rows(database, 'SESSION_INTENT#').some(row => row.kind === 'deliver-task')).toBe(false)

        const resolve = (participantId: string, reviewCommandId: string) => service.sessions.command(command(`evaluate-${participantId}-${reviewCommandId}`, {
            kind: 'resolve-tier-review',
            taskId: 'unclassified-task',
            reviewCommandId,
            tierBand: {
                minTierId: 'terra',
                maxTierId: 'sol',
            },
            reason: 'The task needs bounded inspection and diagnosis.',
        }), {
            kind: 'participant',
            participantId,
            userId: USER_ID,
        })
        expect(rejectedCode(await resolve(worker.participantId, 'new-unclassified'))).toBe('CONVERSATION_TIER_REVIEW_INVALID')
        const evaluator = await bind('classify-evaluator')
        expect(rejectedCode(await resolve(evaluator.participantId, 'new-unclassified'))).toBe('CONVERSATION_TIER_REVIEW_INVALID')
        accepted(await sessionCommand(command('select-evaluator', {
            kind: 'request-tier-review',
            taskId: 'unclassified-task',
            evaluatorId: evaluator.participantId,
            reason: 'The inspection scope needs a tier classification.',
        }), USER_ID))
        accepted(await resolve(evaluator.participantId, 'select-evaluator'))
        expect(await repository.read(pk(), key)).toMatchObject({
            state: 'accepted',
            minTierId: 'terra',
            maxTierId: 'sol',
        })
        expect(rows(database, 'SESSION_INTENT#').at(-1)).toMatchObject({
            kind: 'deliver-task',
            participantId: worker.participantId,
        })
    })

    it('keeps a reviewer who was outside the original tier band from claiming the task after widening it', async () => {
        const assignee = await bind('reviewed-assignee')
        const evaluator = await bind('tier-evaluator')
        const alternate = await bind('tier-alternate')
        const taskId = 'expanded-tier-task'
        await repository.commit([repository.replace(pk(), `PARTICIPANT_BINDING#1#${assignee.participantId}`, {
            ...assignee,
            modelClass: 'terra',
            modelId: 'gpt-6.1-terra',
        })])
        const claim = (participantId: string, commandId: string) => service.sessions.command(command(commandId, {
            kind: 'claim-task',
            taskId,
        }), {
            kind: 'participant',
            participantId,
            userId: USER_ID,
        })

        accepted(await sessionCommand(command('delegate-before-expansion', {
            kind: 'delegate',
            taskId,
            delegatorParticipantId: 'lixpi',
            assigneeParticipantId: assignee.participantId,
            instruction: 'Inspect the export parser.',
            tierBand: {
                minTierId: 'luna',
                maxTierId: 'terra',
            },
        }), USER_ID))
        expect(rejectedCode(await claim(evaluator.participantId, 'reviewer-claim-before'))).toBe('CONVERSATION_TASK_TIER_INELIGIBLE')
        accepted(await sessionCommand(command('choose-tier-evaluator', {
            kind: 'request-tier-review',
            taskId,
            evaluatorId: evaluator.participantId,
            reason: 'Fixtures now show a second parser and a shared schema.',
        }), USER_ID))
        accepted(await service.sessions.command(command('widen-tier-range', {
            kind: 'resolve-tier-review',
            taskId,
            reviewCommandId: 'choose-tier-evaluator',
            tierBand: {
                minTierId: 'luna',
                maxTierId: 'sol',
            },
            reason: 'A change may span both parsers and their schema.',
        }), {
            kind: 'participant',
            participantId: evaluator.participantId,
            userId: USER_ID,
        }))

        expect(rejectedCode(await claim(evaluator.participantId, 'reviewer-claim-after'))).toBe('CONVERSATION_TASK_TIER_INELIGIBLE')
        accepted(await claim(alternate.participantId, 'alternate-claim-after'))
        expect(await repository.read(pk(), conversationSessionKeys.task(taskId))).toMatchObject({
            maxTierId: 'sol',
            assigneeParticipantId: alternate.participantId,
            claimedByParticipantId: alternate.participantId,
        })
    })

    it('keeps a legacy queued task in history without offering it to an unclassified worker', async () => {
        const worker = await bind('legacy-classify-worker')
        await assign(worker.participantId, 'legacy-unclassified')
        const key = conversationSessionKeys.task('legacy-unclassified')
        const {
            minTierId: _min,
            maxTierId: _max,
            classificationReason: _reason,
            ...legacy
        } = (await repository.read<ConversationTask>(pk(), key))!
        await repository.commit([repository.replace(pk(), key, legacy)])
        const offer = vi.fn(async () => 'offered' as const)
        const job = (await dispatches()).at(-1)!
        expect(await createRouter(offer).deliver(job)).toBe('done')
        expect(offer).not.toHaveBeenCalled()
        expect(await repository.read(pk(), key)).toMatchObject({
            state: 'awaiting-review',
            instruction: 'Build the page',
        })
        expect(await repository.read(pk(), conversationSessionKeys.intent(job.intentSeq!))).toMatchObject({
            state: 'cancelled',
            reason: 'CONVERSATION_TASK_CLASSIFICATION_REQUIRED',
        })
    })

    it('lets a participant split its own task but not assign new work unless it leads', async () => {
        await requestChild('codex-1')
        await requestChild('claude-1')
        const runner = {
            kind: 'participant' as const,
            participantId: 'codex-1',
            userId: USER_ID,
        }
        const topLevel = await service.sessions.command(
            command(
                'top-level',
                {
                    kind: 'delegate',
                    delegatorParticipantId: 'codex-1',
                    assigneeParticipantId: 'claude-1',
                    taskId: 'task-2',
                    instruction: 'Draft copy',
                },
            ),
            runner,
        )
        accepted(await sessionCommand(
            command(
                'assign',
                {
                    kind: 'delegate',
                    delegatorParticipantId: 'lixpi',
                    assigneeParticipantId: 'codex-1',
                    taskId: 'task-1',
                    instruction: 'Build the page',
                },
            ),
            USER_ID,
        ))
        const split = await service.sessions.command(
            command(
                'split',
                {
                    kind: 'delegate',
                    delegatorParticipantId: 'codex-1',
                    assigneeParticipantId: 'claude-1',
                    taskId: 'task-2',
                    parentTaskId: 'task-1',
                    instruction: 'Draft copy',
                },
            ),
            runner,
        )

        expect(rejectedCode(topLevel)).toBe('CONVERSATION_LEAD_REQUIRED')
        expect(split.status).toBe('accepted')
    })

    it('pages activity in acceptance order with a stable cursor', async () => {
        database.pageSize = 2

        for (const child of ['a-1', 'b-1', 'c-1'])
            await requestChild(child)

        const first = await service.activity(read(undefined, 2), USER_ID)
        const second = await service.activity(read(first.cursor, 2), USER_ID)

        expect(first.commands.map(record => record.commandId)).toEqual([
            'spawn-a-1',
            'spawn-b-1',
        ])
        expect(second.commands.map(record => record.commandId)).toEqual(['spawn-c-1'])
        expect(second.cursor).toBeUndefined()
        expect(first.commands[0]).not.toHaveProperty('pk')
    })

    it('pins the verified billing attribution and records a report for the delegator', async () => {
        const billing = {
            source: 'customer',
            authMode: 'customer-api-key',
            billingPrincipalId: 'a'.repeat(64),
        } as const
        const binding = {
            ...await bind('codex-1'),
            billing,
        }
        await repository.commit([repository.replace(pk(), `PARTICIPANT_BINDING#${binding.sessionGeneration}#${binding.participantId}`, binding)])
        await assign('codex-1', 'task-1')
        const endpoint = new ConversationParticipantExecutionEndpoint(repository, service, ports)
        const deliveries: ConversationParticipantDelivery[] = []
        const router = createRouter(async delivery => {
            deliveries.push(delivery)

            return 'offered'
        })
        const job = (await dispatches()).at(-1)!
        expect(await offerJob(router, job)).toBe('defer')
        const delivery = deliveries[0]
        const accept = {
            ...executionRequest(delivery, 'accept', { nativeThreadId: 'codex-thread' }),
            runnerBilling: {
                ...billing,
                billingPrincipalId: 'untrusted-reference',
            },
        }
        database.failAfterCommit = true
        await expect(endpoint.execute(binding, accept)).rejects.toThrow('TRANSACTION_ACKNOWLEDGEMENT_LOST')
        expect(rows(database, 'ATTEMPT#')).toMatchObject([{ runnerBilling: billing }])
        expect(await endpoint.execute({
            ...binding,
            billing: {
                ...billing,
                billingPrincipalId: 'b'.repeat(64),
            },
        }, accept))
            .toMatchObject({ code: 'CONVERSATION_ATTEMPT_BILLING_MISMATCH' })
        const repeatedGrant = await endpoint.execute(binding, accept)
        expect(repeatedGrant).toMatchObject({
            grant: {
                attemptId: delivery.attemptId,
                taskId: 'task-1',
                nativeThreadId: 'codex-thread',
                duplicate: true,
                ownershipEpoch: 1,
            },
            content: {
                kind: 'deliver-task',
                instruction: 'Build the page',
            },
        })
        expect(await offerJob(router, job)).toBe('done')
        expect(deliveries).toHaveLength(1)
        const complete = (commandId: string, ownershipEpoch = 1) => executionRequest(delivery, 'complete', {
            commandId,
            ownershipEpoch,
            summary: 'Page built',
        })
        expect(await endpoint.execute({
            ...binding,
            instanceId: 'other-instance',
        }, complete('wrong-owner'))).toMatchObject({
            status: 'rejected',
            error: { code: 'CONVERSATION_ATTEMPT_OWNER_LOST' },
        })
        expect(await endpoint.execute(binding, complete('stale', 2))).toMatchObject({
            status: 'rejected',
            error: { code: 'CONVERSATION_ATTEMPT_OWNER_LOST' },
        })
        database.failAfterCommit = true
        await expect(endpoint.execute(binding, complete('report'))).rejects.toThrow('TRANSACTION_ACKNOWLEDGEMENT_LOST')
        const report = await endpoint.execute(binding, complete('report'))
        const again = await endpoint.execute(binding, complete('report-again'))
        const reports = await service.reports(read(), USER_ID)

        expect(report).toMatchObject({ status: 'duplicate' })
        expect(again).toMatchObject({
            status: 'rejected',
            error: { code: 'CONVERSATION_TASK_UNAVAILABLE' },
        })
        expect(reports.reports).toEqual([expect.objectContaining({
            reportSeq: 1,
            taskId: 'task-1',
            attemptId: delivery.attemptId,
            reporterParticipantId: 'codex-1',
            delegatorParticipantId: 'lixpi',
            summary: 'Page built',
        })])
        expect(rows(database, 'SESSION_INTENT#').at(-1)).toMatchObject({
            kind: 'notify-delegator',
            participantId: 'lixpi',
            taskId: 'task-1',
            attemptId: delivery.attemptId,
            reportSeq: 1,
        })
        expect(await repository.read(pk(), conversationSessionKeys.task('task-1'))).toMatchObject({
            state: 'completed',
            reportSeq: 1,
        })
    })

    it('resumes committed deliveries through JetStream and fences two concurrent participant attempts independently', async () => {
        const codex = await bind('codex-1')
        const claude = await bind('claude-1')
        await assign('codex-1', 'task-codex')
        await assign('claude-1', 'task-claude')
        const pending = (await dispatches()).filter(job => job.purpose === 'session-intent').slice(-2)
        const endpoint = new ConversationParticipantExecutionEndpoint(repository, service, ports)
        const deliveries = new Map<string, ConversationParticipantDelivery>()
        const router = createRouter(async delivery => {
            const binding = delivery.participantId === codex.participantId ? codex : claude
            const result = await endpoint.execute(binding, executionRequest(delivery, 'accept', {
                nativeThreadId: `thread-${delivery.participantId}`,
            }))
            expect(result).toHaveProperty('grant')
            deliveries.set(delivery.participantId, delivery)

            return 'offered'
        })
        const published: ConversationDispatch[] = []
        let receive: ((message: { data: ConversationDispatch }) => Promise<unknown>) | undefined
        const workers = Promise.withResolvers<void>()
        const nats = {
            ensureJetStreamStream: async () => {},
            ensureJetStreamConsumer: async () => {},
            publishJetStream: async (_subject: string, job: ConversationDispatch) => void published.push(job),
            processJetStreamMessages: async (_stream: string, _consumer: string, handler: typeof receive) => {
                receive = handler
                await workers.promise
            },
        } as unknown as NatsService
        // Construct the dispatcher after the commands committed to simulate a
        // restart. It must find both jobs through the durable due rows.
        const dispatcher = new ConversationDispatcher(nats, repository, job => router.deliver(job))
        await dispatcher.start()

        try {
            await vi.waitFor(() => {
                expect(receive).toBeDefined()
                expect(published.map(job => job.jobId)).toEqual(expect.arrayContaining(pending.map(job => job.jobId)))
            })
            const results = await Promise.all(pending.map(async job => await receive!({
                data: {
                    ...job,
                    workspaceId: 'forged-workspace',
                    userId: 'forged-user',
                },
            })))
            expect(results).toEqual([undefined, undefined])
            expect(deliveries.size).toBe(2)
            expect(await receive!({ data: pending[0] })).toBeUndefined()
            expect(rows(database, 'ATTEMPT#')).toHaveLength(2)
        } finally {
            dispatcher.stop()
            workers.resolve()
        }

        const oldCodex = deliveries.get(codex.participantId)!
        const claudeDelivery = deliveries.get(claude.participantId)!
        now += AGENT_OWNER_LEASE_MS - 1
        expect(await endpoint.execute(claude, executionRequest(claudeDelivery, 'renew', {
            ownershipEpoch: 1,
        }))).toHaveProperty('leaseExpiresAt')
        now += 2
        expect(await endpoint.execute(codex, executionRequest(oldCodex, 'renew', {
            ownershipEpoch: 1,
        }))).toMatchObject({ code: 'CONVERSATION_ATTEMPT_OWNER_LOST' })
        expect(await endpoint.execute(codex, executionRequest(oldCodex, 'lookup'))).toMatchObject({
            attempt: {
                state: 'outcome-unknown',
                attemptId: oldCodex.attemptId,
                nativeThreadId: 'thread-codex-1',
            },
        })
        expect(await endpoint.execute(claude, executionRequest(claudeDelivery, 'lookup'))).toMatchObject({
            attempt: { state: 'running' },
        })
        expect(await endpoint.execute(codex, executionRequest(oldCodex, 'accept'))).toMatchObject({
            code: 'CONVERSATION_ATTEMPT_CLOSED',
        })
        expect(rows(database, 'ATTEMPT#')).toHaveLength(2)
        const split = {
            kind: 'delegate',
            tierBand: {
                minTierId: 'luna',
                maxTierId: 'astra',
            },
            classificationReason: 'Fixture supports the full tier range.',
            delegatorParticipantId: claude.participantId,
            assigneeParticipantId: codex.participantId,
            taskId: 'child-of-claude',
            parentTaskId: 'task-claude',
            instruction: 'Draft the first section',
        }
        expect(await endpoint.execute(claude, executionRequest(claudeDelivery, 'peer-command', {
            ownershipEpoch: 1,
            commandId: 'split-claude-work',
            command: split,
        }))).toMatchObject({ status: 'accepted' })
        expect(await endpoint.execute(codex, executionRequest(oldCodex, 'peer-command', {
            ownershipEpoch: 1,
            commandId: 'split-closed-work',
            command: {
                ...split,
                delegatorParticipantId: codex.participantId,
                assigneeParticipantId: claude.participantId,
            },
        }))).toMatchObject({
            status: 'rejected',
            error: { code: 'CONVERSATION_ATTEMPT_OWNER_LOST' },
        })
        expect(rows(database, 'EVENT#')).toEqual(expect.arrayContaining([expect.objectContaining({
            type: 'session.attempt.changed',
            payload: expect.objectContaining({
                attemptId: oldCodex.attemptId,
                state: 'outcome-unknown',
            }),
        })]))

        const blocked = await sessionCommand(command('retry-codex', {
            kind: 'retry',
            taskId: 'task-codex',
        }), USER_ID)
        expect(rejectedCode(blocked)).toBe('CONVERSATION_EFFECT_OUTCOME_UNKNOWN')
        await assign(codex.participantId, 'later-task')
        const jobs = await dispatches()
        const later = jobs.at(-1)!
        expect(await router.deliver(later)).toBe('defer')
        expect(await router.deliver(jobs.at(-2)!)).toBe('done')
        const child = deliveries.get(codex.participantId)!
        expect(await endpoint.execute(codex, executionRequest(child, 'finish', {
            ownershipEpoch: 2,
            outcome: 'failed',
        }))).toMatchObject({ duplicate: false })
        expect(await router.deliver(later)).toBe('done')
        const pendingLater = deliveries.get(codex.participantId)!
        expect(await endpoint.execute(codex, executionRequest(pendingLater, 'finish', {
            ownershipEpoch: 3,
            outcome: 'failed',
        }))).toMatchObject({ duplicate: false })
        accepted(await sessionCommand(command('retry-known-failure', {
            kind: 'retry',
            taskId: child.taskId!,
        }), USER_ID))
        expect(await router.deliver((await dispatches()).at(-1)!)).toBe('done')
        const retried = deliveries.get(codex.participantId)!
        expect(retried.attemptId).not.toBe(child.attemptId)
        expect(retried.taskId).toBe(child.taskId)
        expect(await endpoint.execute(codex, executionRequest(retried, 'lookup'))).toMatchObject({
            attempt: {
                state: 'running',
                attemptId: retried.attemptId,
                ownershipEpoch: 4,
                nativeThreadId: 'thread-codex-1',
            },
        })
    })

    it('runs two built-in participants under separate ownership while reporting to one session', async () => {
        const worker = new ConversationNativeWorker(repository, {
            authorize: ports.authorize,
            service: () => service,
            preferences: async () => undefined,
            publish: ports.publish,
            dispatchScheduled: ports.dispatchScheduled,
            now: ports.now,
        })
        const router = new ConversationParticipantRouter(repository, {
            authorize: ports.authorize,
            service: () => service,
            nativeWorker: worker,
            now: ports.now,
        })
        const setup = async (participantId: string) => {
            accepted(await sessionCommand(command(`launch-${participantId}`, {
                kind: 'request-child',
                harness: 'lixpi',
                displayName: participantId,
                childParticipantId: participantId,
                parentParticipantId: 'lixpi',
            }), USER_ID))
            expect(await router.deliver((await dispatches()).at(-1)!)).toBe('done')
            await assign(participantId, `task-${participantId}`)
            expect(await router.deliver((await dispatches()).at(-1)!)).toBe('done')
            const backing = (await repository.query<{ conversationAssetId: string }>(
                pk(),
                nativeWorkerRuns({
                    participantId,
                    sessionGeneration: 1,
                }),
            )).items[0]!
            const partition = conversationPartition('org-1', backing.conversationAssetId)
            const dispatch = (await repository.query<ConversationDispatch>(partition, 'DISPATCH#')).items[0]!
            const owner = await ConversationOwner.acquire(dispatch, repository, {
                authorize: ports.authorize,
                publish: ports.publish,
                now: ports.now,
            })
            expect(owner?.sessionPartition).toBe(pk())
            const turn = (await repository.read<ConversationTurn>(partition, `TURN#${dispatch.turnId}`))!
            await owner!.start(turn, new AgentConfiguration({}))

            return {
                owner: owner!,
                turn,
                taskId: `task-${participantId}`,
            }
        }

        const first = await setup('native-first')
        const second = await setup('native-second')

        try {
            expect(first.owner.partition).not.toBe(second.owner.partition)
            expect((await first.owner.read()).run?.runId).not.toBe((await second.owner.read()).run?.runId)

            for (const work of [first, second])
                expect(await repository.read(pk(), conversationSessionKeys.task(work.taskId))).toMatchObject({ state: 'running' })

            await Promise.all([first.owner.finish('completed'), second.owner.finish('completed')])

            for (const work of [first, second])
                expect(await repository.read(pk(), conversationSessionKeys.task(work.taskId))).toMatchObject({
                    state: 'completed',
                    reportSeq: expect.any(Number),
                })

            expect((await repository.query(pk(), 'REPORT#')).items).toHaveLength(2)
        } finally {
            await Promise.all([first.owner.release(), second.owner.release()])
        }
    })

    it('holds synthesis until all reports arrive and sends their contents after the router restarts', async () => {
        const reviewer = await reportingChild('reviewer')
        const writer = await bind('writer')
        const first = await reviewer.delegate('first-review')
        await reviewer.complete(first)
        const second = await reviewer.delegate('second-review')

        accepted(await sessionCommand(command('synthesis-assignment', {
            kind: 'delegate',
            delegatorParticipantId: 'lixpi',
            assigneeParticipantId: writer.participantId,
            taskId: 'synthesis',
            requiredReportTaskIds: ['first-review', 'second-review'],
            originalQuestion: 'What should the release checklist include?',
            instruction: 'Use both reviews to answer the original release question.',
        }), USER_ID))
        const synthesis = (await dispatches()).at(-1)!
        const endpoint = new ConversationParticipantExecutionEndpoint(repository, service, ports)
        const grants: unknown[] = []
        const offer = async (delivery: ConversationParticipantDelivery) => {
            grants.push(await endpoint.execute(writer, executionRequest(delivery, 'accept')))

            return 'offered' as const
        }
        expect(await createRouter(offer).deliver(synthesis)).toBe('defer')
        expect(grants).toHaveLength(0)
        await reviewer.complete(second)
        expect(await createRouter(offer).deliver(synthesis)).toBe('done')
        expect(grants).toEqual([expect.objectContaining({
            content: expect.objectContaining({
                instruction: expect.stringContaining('Completed part 1.'),
            }),
        })])
        expect(grants[0]).toMatchObject({ content: { instruction: expect.stringContaining('Completed part 2.') } })
        expect(grants[0]).toMatchObject({ content: { instruction: expect.stringContaining('What should the release checklist include?') } })
        expect(rows(database, 'EVENT#').filter(row => row.type === 'session.workflow.inputs-ready')).toHaveLength(1)
    })

    it('keeps large synthesis queued and routes it once to an in-band worker with MCP', async () => {
        const reporter = await reportingChild('large-reviewer')
        const source = await bind('writer-without-mcp')
        const replacement = await bind('writer-with-mcp')
        replacement.supportedOperations.push('mcp')
        await repository.commit([
            repository.replace(pk(), `PARTICIPANT_BINDING#1#${replacement.participantId}`, replacement),
        ])
        const requiredReportTaskIds = ['large-first', 'large-second', 'large-third', 'large-fourth']

        for (const taskId of requiredReportTaskIds)
            await reporter.complete(await reporter.delegate(taskId), 'review '.repeat(2_250))

        const acknowledgement = accepted(await sessionCommand(command('large-synthesis-assignment', {
            kind: 'delegate',
            delegatorParticipantId: 'lixpi',
            assigneeParticipantId: source.participantId,
            taskId: 'large-synthesis',
            requiredReportTaskIds,
            originalQuestion: 'Combine the reviews.',
            instruction: 'Synthesize the four reviews.',
        }), USER_ID))
        const original = (await dispatches()).at(-1)!
        const workflowReplacement = vi.fn()
            .mockResolvedValueOnce(undefined)
            .mockResolvedValueOnce(replacement)
        const endpoint = new ConversationParticipantExecutionEndpoint(repository, service, ports)
        const offer = vi.fn(async (delivery: ConversationParticipantDelivery) => {
            expect(delivery.participantId).toBe(replacement.participantId)
            expect(await endpoint.execute(replacement, executionRequest(delivery, 'accept'))).toMatchObject({
                grant: { taskId: 'large-synthesis' },
                content: { instruction: expect.stringContaining('"hasMore":true') },
            })

            return 'offered' as const
        })
        const router = new ConversationParticipantRouter(repository, {
            authorize: ports.authorize,
            service: () => service,
            delivery: { offer },
            workflowReplacement,
            now: ports.now,
        })

        expect(await router.deliver(original)).toBe('defer')
        expect(await repository.read(pk(), conversationSessionKeys.intent(original.intentSeq!))).toMatchObject({
            state: 'waiting',
            reason: 'CONVERSATION_WORKFLOW_MCP_REQUIRED',
        })
        expect(offer).not.toHaveBeenCalled()
        expect(await router.deliver(original)).toBe('done')
        expect(await router.deliver(original)).toBe('done')
        expect(workflowReplacement).toHaveBeenCalledTimes(2)

        const replacementJob = (await dispatches()).at(-1)!
        expect(replacementJob.intentSeq).not.toBe(original.intentSeq)
        expect(await repository.read(pk(), conversationSessionKeys.intent(replacementJob.intentSeq!))).toMatchObject({
            commandId: acknowledgement.commandId,
            participantId: replacement.participantId,
        })
        expect(await router.deliver(replacementJob)).toBe('done')
        expect(offer).toHaveBeenCalledOnce()
        expect(await repository.read(pk(), conversationSessionKeys.task('large-synthesis'))).toMatchObject({
            assigneeParticipantId: replacement.participantId,
            state: 'running',
        })
    })

    it('reserves one same-harness sibling and its task together when an independent assignment would queue', async () => {
        await bind('busy')
        await assign('busy', 'first')
        const request = command('second-assignment', {
            kind: 'delegate',
            independent: true,
            delegatorParticipantId: 'lixpi',
            assigneeParticipantId: 'busy',
            taskId: 'second',
            instruction: 'Review an independent component',
        })
        accepted(await sessionCommand(request, USER_ID))
        expect((await sessionCommand(request, USER_ID)).status).toBe('duplicate')

        const task = await repository.read<ConversationTask>(pk(), conversationSessionKeys.task('second'))
        expect(task?.assigneeParticipantId).not.toBe('busy')
        const intents = rows(database, 'SESSION_INTENT#').filter(row => row.commandId === 'second-assignment')
        expect(intents).toMatchObject([
            {
                kind: 'launch-child',
                participantId: task!.assigneeParticipantId,
                parallelLaunch: { harness: 'codex' },
            },
            {
                kind: 'deliver-task',
                participantId: task!.assigneeParticipantId,
                intentSeq: task!.assignmentIntentSeq,
            },
        ])
    })

    it('delivers reports separately and picks them up in one built-in turn after the queue resumes', async () => {
        const child = await bind('batch-child')
        const endpoint = new ConversationParticipantExecutionEndpoint(repository, service, ports)
        let acceptedDelivery: ConversationParticipantDelivery | undefined
        const offer = async (delivery: ConversationParticipantDelivery) => {
            const accepted = await endpoint.execute(child, executionRequest(delivery, 'accept'))
            expect(accepted).toHaveProperty('grant')
            acceptedDelivery = delivery

            return 'offered' as const
        }
        const router = createRouter(offer)
        const pauseQueue = async (queuePaused: boolean) => {
            const meta = (await repository.read<ConversationMeta>(pk(), 'META'))!

            await repository.commit([repository.put(pk(), 'META', {
                ...meta,
                queuePaused,
                revision: meta.revision + 1,
            }, meta.revision)])
        }

        await pauseQueue(true)
        let wake: ConversationDispatch | undefined
        const reportSeqs = Array.from({ length: 25 }, (_, index) => index + 1)

        for (const index of reportSeqs) {
            await assign(child.participantId, `batch-task-${index}`)
            expect(await router.deliver((await dispatches()).at(-1)!)).toBe('done')
            expect(await endpoint.execute(child, executionRequest(acceptedDelivery!, 'complete', {
                commandId: `batch-result-${index}`,
                ownershipEpoch: index,
                summary: `Completed part ${index}.`,
            }))).toMatchObject({ status: 'accepted' })
            const notice = (await dispatches()).at(-1)!
            expect(await router.deliver(notice)).toBe('done')
            expect(await router.deliver(notice)).toBe('done')
            wake ??= (await dispatches()).at(-1)!
            expect(await router.deliver(wake)).toBe('defer')
        }

        expect(rows(database, 'EVENT#').filter(row => row.type === 'session.report.delivered')).toMatchObject(reportSeqs.map(reportSeq => ({
            turnId: null,
            payload: {
                reportSeq,
                wakeIntentSeq: wake!.intentSeq,
            },
        })))
        expect(rows(database, conversationSessionKeys.reportPickups(wake!.intentSeq!)).map(row => row.reportSeq)).toEqual(reportSeqs)
        expect(await repository.read(pk(), conversationSessionKeys.intent(wake!.intentSeq!))).not.toHaveProperty('reportSeqs')
        expect(rows(database, 'QUEUED#')).toHaveLength(0)
        await pauseQueue(false)

        const restarted = createRouter(offer)
        expect(await restarted.deliver(wake!)).toBe('done')
        expect(await restarted.deliver(wake!)).toBe('done')
        expect(rows(database, 'QUEUED#')).toHaveLength(1)
        expect(rows(database, 'TURN#')).toEqual([expect.objectContaining({
            midRunPolicy: 'queue',
            recipientParticipantId: 'lixpi',
            sessionReportPickup: { wakeIntentSeq: wake!.intentSeq },
        })])
    })

    it('keeps a report that arrives while its pickup commits and opens a new wake after it', async () => {
        const {
            router,
            delegate,
            complete,
        } = await reportingChild('race-child')
        expect(await router.deliver(await complete(await delegate('race-task-1')))).toBe('done')
        const wake = (await dispatches()).at(-1)!
        const racing = await complete(await delegate('race-task-2'))
        const commit = repository.commit.bind(repository)
        let raced = false
        const spy = vi.spyOn(repository, 'commit').mockImplementation(async operations => {
            if (
                !raced
                && operations.some(operation => operation.type === 'put' && String(operation.item.sk).startsWith('TURN#'))
            ) {
                raced = true
                expect(await router.deliver(racing)).toBe('done')
            }

            await commit(operations)
        })

        expect(await router.deliver(wake)).toBe('done')
        spy.mockRestore()
        expect(raced).toBe(true)
        expect(rows(database, 'TURN#')).toEqual([expect.objectContaining({ sessionReportPickup: { wakeIntentSeq: wake.intentSeq } })])
        expect(rows(database, conversationSessionKeys.reportPickups(wake.intentSeq!)).map(row => row.reportSeq)).toEqual([1, 2])

        expect(await router.deliver(await complete(await delegate('race-task-3')))).toBe('done')
        const next = (await dispatches()).at(-1)!
        expect(next.intentSeq).not.toBe(wake.intentSeq)
        expect(await repository.read(pk(), conversationSessionKeys.intent(next.intentSeq!))).toMatchObject({
            kind: 'wake-delegator',
            state: 'pending',
        })
        expect(rows(database, conversationSessionKeys.reportPickups(next.intentSeq!)).map(row => row.reportSeq)).toEqual([3])
    })

    it('reads the reports listed on a wake stored before references had their own rows', async () => {
        const {
            router,
            delegate,
            complete,
        } = await reportingChild('legacy-child')
        expect(await router.deliver(await complete(await delegate('legacy-task-1')))).toBe('done')
        const wake = (await dispatches()).at(-1)!
        const wakeKey = conversationSessionKeys.intent(wake.intentSeq!)
        const stored = (await repository.read<ConversationStoredSessionIntent>(pk(), wakeKey))!
        await repository.commit([
            repository.remove(pk(), conversationSessionKeys.reportPickup(wake.intentSeq!, 1)),
            repository.replace(pk(), wakeKey, {
                ...stored,
                reportSeqs: [1],
            }),
        ])

        expect(await router.deliver(await complete(await delegate('legacy-task-2')))).toBe('done')
        const legacy = (await repository.read<ConversationStoredSessionIntent>(pk(), wakeKey))!
        const page = await new ConversationReportReferences(repository).page(pk(), legacy, { limit: 10 })
        expect(page.references.map(reference => reference.reportSeq)).toEqual([1, 2])
        expect(await router.deliver(wake)).toBe('done')
        expect(rows(database, 'TURN#')).toEqual([expect.objectContaining({
            recipientParticipantId: 'lixpi',
            sessionReportPickup: {
                wakeIntentSeq: wake.intentSeq,
                reportSeqs: [1],
            },
        })])
    })

    it('folds several pending legacy wakes into one pickup without dropping newer report references', async () => {
        const {
            router,
            delegate,
            complete,
        } = await reportingChild('legacy-batches-child')
        const completeTask = async (taskId: string) => await router.deliver(await complete(await delegate(taskId)))
        const storeLegacy = async (wake: ConversationDispatch, reportSeq: number) => {
            const key = conversationSessionKeys.intent(wake.intentSeq!)
            const row = (await repository.read<ConversationStoredSessionIntent>(pk(), key))!

            await repository.commit([
                repository.remove(pk(), conversationSessionKeys.reportPickup(wake.intentSeq!, reportSeq)),
                repository.replace(pk(), key, {
                    ...row,
                    reportSeqs: [reportSeq],
                }),
            ])
        }

        expect(await completeTask('old-batch-one')).toBe('done')
        const first = (await dispatches()).at(-1)!
        await storeLegacy(first, 1)
        const pointer = rows(database, 'REPORT_WAKE#')[0]
        await repository.commit([repository.remove(pk(), String(pointer.sk))])

        expect(await completeTask('old-batch-two')).toBe('done')
        const last = (await dispatches()).at(-1)!
        await storeLegacy(last, 2)
        expect(await completeTask('new-report-for-old-batch')).toBe('done')
        expect(await router.deliver(first)).toBe('done')
        expect(await repository.read(pk(), conversationSessionKeys.intent(first.intentSeq!))).toMatchObject({
            state: 'cancelled',
            reason: 'CONVERSATION_REPORT_WAKE_COALESCED',
        })
        expect(await router.deliver(last)).toBe('defer')
        expect(await router.deliver(last)).toBe('done')
        expect(await router.deliver(first)).toBe('done')
        expect(rows(database, 'TURN#')).toHaveLength(1)

        const wake = (await repository.read<ConversationStoredSessionIntent>(pk(), conversationSessionKeys.intent(last.intentSeq!)))!
        const references = new ConversationReportReferences(repository)
        const one = await references.page(pk(), wake, { limit: 1 })
        const two = await references.page(pk(), wake, {
            limit: 1,
            cursor: one.cursor,
        })
        const three = await references.page(pk(), wake, {
            limit: 1,
            cursor: two.cursor,
        })
        expect([one.references, two.references, three.references].map(page => page.map(report => report.reportSeq))).toEqual([[2], [1], [3]])
        expect(three.cursor).toBeUndefined()
    })

    it('hands reports to the current lead after their delegator leaves the session', async () => {
        const departing = await bind('departing-delegator')
        accepted(await sessionCommand(command('promote-departing', {
            kind: 'promote',
            participantId: departing.participantId,
            expectedLeadRevision: 0,
        }), USER_ID))
        const {
            router,
            delegate,
            complete,
        } = await reportingChild('inheriting-child')
        expect(await router.deliver(await complete(await delegate('inherited-task-1', departing.participantId)))).toBe('done')
        const wake = (await dispatches()).at(-1)!
        const second = await delegate('inherited-task-2', departing.participantId)
        accepted(await sessionCommand(command('promote-lixpi', {
            kind: 'promote',
            participantId: 'lixpi',
            expectedLeadRevision: 1,
        }), USER_ID))
        const departingKey = conversationSessionKeys.participant(departing.participantId)
        await repository.commit([repository.replace(pk(), departingKey, {
            ...await repository.read(pk(), departingKey) as object,
            state: 'terminated',
        })])

        expect(await router.deliver(wake)).toBe('done')
        expect(await repository.read(pk(), conversationSessionKeys.intent(wake.intentSeq!))).toMatchObject({
            state: 'cancelled',
            reason: 'CONVERSATION_REPORT_RECIPIENT_LEFT',
        })
        const inherited = (await dispatches()).at(-1)!
        expect(await repository.read(pk(), conversationSessionKeys.intent(inherited.intentSeq!))).toMatchObject({
            kind: 'wake-delegator',
            state: 'pending',
            participantId: 'lixpi',
            inheritedFromParticipantId: departing.participantId,
            referenceWakeIntentSeq: wake.intentSeq,
        })

        expect(await router.deliver(await complete(second))).toBe('done')
        expect(rows(database, 'EVENT#').filter(row => row.type === 'session.report.delivered').at(-1)).toMatchObject({
            payload: {
                reportSeq: 2,
                delegatorParticipantId: departing.participantId,
                recipientParticipantId: 'lixpi',
                wakeIntentSeq: inherited.intentSeq,
            },
        })
        expect(rows(database, conversationSessionKeys.reportPickups(wake.intentSeq!)).map(row => row.reportSeq)).toEqual([1, 2])

        expect(await router.deliver(inherited)).toBe('done')
        const [turn] = rows(database, 'TURN#')
        expect(turn).toMatchObject({
            recipientParticipantId: 'lixpi',
            sessionReportPickup: {
                wakeIntentSeq: inherited.intentSeq,
                referenceWakeIntentSeq: wake.intentSeq,
            },
        })
        expect(JSON.stringify(turn.fragment)).toContain(`Participant ${departing.participantId} assigned these tasks and has left the session.`)
    })

    it('routes native clarification to the assigner and passes the linked answer back to the original attempt', async () => {
        const assigner = await bind('clarification-assigner')
        const worker = {
            ...await bind('clarification-worker'),
            supportedOperations: ['clarification'],
        }
        const endpoint = new ConversationParticipantExecutionEndpoint(repository, service, ports)
        const deliveries = new Map<string, ConversationParticipantDelivery>()
        const router = createRouter(async delivery => {
            const target = delivery.participantId === worker.participantId ? worker : assigner
            expect(await endpoint.execute(target, executionRequest(delivery, 'accept'))).toHaveProperty('grant')
            deliveries.set(delivery.participantId, delivery)

            return 'offered'
        })
        accepted(await sessionCommand(command('delegate-with-clarification', {
            kind: 'delegate',
            taskId: 'task-clarify',
            delegatorParticipantId: assigner.participantId,
            assigneeParticipantId: worker.participantId,
            instruction: 'Inspect the selected environment.',
        }), USER_ID))
        expect(await router.deliver((await dispatches()).at(-1)!)).toBe('done')
        const work = deliveries.get(worker.participantId)!
        const questionId = 'question_native_fixture'
        const take = () => endpoint.execute(worker, executionRequest(work, 'question-take', {
            ownershipEpoch: 1,
            questionId,
        }))
        expect(await endpoint.execute(worker, executionRequest(work, 'question-open', {
            ownershipEpoch: 1,
            questionId,
            question: 'Which environment?',
        }))).toEqual({ pending: true })
        expect(await router.deliver((await dispatches()).at(-1)!)).toBe('done')
        expect(await router.deliver((await dispatches()).at(-1)!)).toBe('done')
        const question = rows(database, 'PEER_MESSAGE#').find(row => row.messageType === 'question')!
        expect(question).toMatchObject({
            participantId: assigner.participantId,
            state: 'delivered',
            taskId: 'task-clarify',
        })
        expect(await take()).toEqual({ pending: true })

        const wake = deliveries.get(assigner.participantId)!
        expect(await endpoint.execute(assigner, executionRequest(wake, 'peer-command', {
            ownershipEpoch: 1,
            commandId: 'answer-clarification',
            command: {
                kind: 'peer-message',
                participantId: worker.participantId,
                messageType: 'answer',
                text: 'Production',
                replyTo: question.messageId,
            },
        }))).toMatchObject({ status: 'accepted' })
        expect(await router.deliver((await dispatches()).at(-1)!)).toBe('done')
        expect(await take()).toEqual({ answer: 'Production' })
        expect(rows(database, 'TURN#')).toHaveLength(1)
        expect(await inspectConversationSessionGraph(repository, {
            partition: pk(),
            sessionGeneration: 1,
        }, {
            kind: 'messages',
            reference: String(question.messageId),
            limit: 10,
        })).toMatchObject({
            items: expect.arrayContaining([
                expect.objectContaining({
                    text: 'Which environment?',
                    senderParticipantId: worker.participantId,
                }),
                expect.objectContaining({
                    text: 'Production',
                    replyTo: question.messageId,
                    senderParticipantId: assigner.participantId,
                }),
            ]),
        })

        const send = (commandId: string, participantId: string, messageType: 'message' | 'acknowledgement') => endpoint.execute(worker, executionRequest(work, 'peer-command', {
            ownershipEpoch: 1,
            commandId,
            command: {
                kind: 'peer-message',
                participantId,
                messageType,
                text: 'The environment is confirmed.',
            },
        }))
        expect(await send('acknowledge', assigner.participantId, 'acknowledgement')).toMatchObject({ status: 'accepted' })
        expect(await router.deliver((await dispatches()).at(-1)!)).toBe('done')
        expect(rows(database, 'TURN#')).toHaveLength(1)

        const peer = await bind('clarification-peer')
        expect(await send('will-fail', peer.participantId, 'message')).toMatchObject({ status: 'accepted' })
        const deliveryJob = (await dispatches()).at(-1)!
        const peerKey = conversationSessionKeys.participant(peer.participantId)
        const peerRecord = await repository.read(pk(), peerKey) as object
        await repository.commit([repository.replace(pk(), peerKey, {
            ...peerRecord,
            state: 'terminated',
        })])
        expect(await router.deliver(deliveryJob)).toBe('done')
        expect(rows(database, conversationSessionKeys.peerFailures(assigner.participantId))).toMatchObject([{
            senderParticipantId: worker.participantId,
            participantId: peer.participantId,
            taskId: 'task-clarify',
            state: 'failed',
            reason: 'CONVERSATION_PARTICIPANT_UNAVAILABLE',
        }])
        const failureWake = (await dispatches()).at(-1)!
        expect(await router.deliver(failureWake)).toBe('done')
        const firstDelivery = (await dispatches()).at(-1)!
        const assignerKey = conversationSessionKeys.participant(assigner.participantId)
        const assignerRecord = await repository.read(pk(), assignerKey) as object
        await repository.commit([repository.replace(pk(), assignerKey, {
            ...assignerRecord,
            state: 'terminated',
        })])
        expect(await router.deliver(firstDelivery)).toBe('done')
        expect(await repository.read(pk(), conversationSessionKeys.intent(failureWake.intentSeq!))).toMatchObject({
            kind: 'wake-delivery-failure',
            state: 'pending',
        })
        expect(await router.deliver(failureWake)).toBe('done')
        expect(await router.deliver(failureWake)).toBe('done')
        expect(rows(database, 'EVENT#').filter(row => row.type === 'session.delivery-failure.pickup')).toMatchObject([
            { payload: { participantId: assigner.participantId } },
            {
            payload: {
                participantId: 'lixpi',
                inheritedFromParticipantId: assigner.participantId,
                failure: {
                    delivery: 'peer-message',
                    failedIntentSeq: deliveryJob.intentSeq,
                    recipientParticipantId: peer.participantId,
                    senderParticipantId: worker.participantId,
                    reason: 'CONVERSATION_PARTICIPANT_UNAVAILABLE',
                },
            },
        }])
        expect(rows(database, 'TURN#')).toHaveLength(3)
    })

    it.each(['failed', 'completed'] as const)('queues a corrected task after its predecessor confirms %s', async outcome => {
        const child = await bind('correction-child')
        await assign(child.participantId, 'task-correction')
        const endpoint = new ConversationParticipantExecutionEndpoint(repository, service, ports)
        const deliveries: ConversationParticipantDelivery[] = []
        const acceptedInstructions: string[] = []
        const router = createRouter(async delivery => {
            deliveries.push(delivery)

            if (delivery.kind === 'interrupt') {
                expect(await endpoint.execute(child, executionRequest(delivery, 'read'))).toEqual({
                    kind: 'interrupt',
                    correction: true,
                })

                return 'offered'
            }

            const reply = await endpoint.execute(child, executionRequest(delivery, 'accept'))
            expect(reply).toHaveProperty('grant')

            if (
                'content' in reply
                && reply.content.kind === 'deliver-task'
            )
                acceptedInstructions.push(reply.content.instruction)

            return 'offered'
        })
        expect(await router.deliver((await dispatches()).at(-1)!)).toBe('done')
        const original = deliveries[0]!
        expect(acceptedInstructions[0]).toBe('Build the page')
        accepted(await sessionCommand(command('correction', {
            kind: 'steer',
            participantId: child.participantId,
            taskId: 'task-correction',
            instruction: 'Use a blue header instead.',
        }), USER_ID))
        const stopping = (await dispatches()).at(-1)!
        expect(await router.deliver(stopping)).toBe('defer')
        expect(deliveries.at(-1)).toMatchObject({
            kind: 'interrupt',
            taskId: 'task-correction',
            attemptId: original.attemptId,
        })
        expect(rows(database, 'ATTEMPT#')).toHaveLength(1)

        const receipt = outcome === 'failed' ? executionRequest(original, 'finish', {
            ownershipEpoch: 1,
            outcome,
        }) : executionRequest(original, 'complete', {
            ownershipEpoch: 1,
            commandId: 'racing-completion',
            summary: 'I produced the original header.',
        })
        expect(await endpoint.execute(child, receipt)).toMatchObject(outcome === 'failed' ? { duplicate: false } : { status: 'accepted' })
        expect(await router.deliver(stopping)).toBe('done')
        expect(await router.deliver((await dispatches()).at(-1)!)).toBe('done')
        expect(acceptedInstructions[1]).toContain('Use a blue header instead.')
        expect(acceptedInstructions[1]).toContain('Its entire result is provisional.')
        expect(rows(database, 'REPORT#')).toHaveLength(0)
        expect(rows(database, 'ATTEMPT#')).toMatchObject([
            {
                attemptId: original.attemptId,
                state: outcome,
            },
            {
                predecessorAttemptId: original.attemptId,
                recoveryOrigin: 'task-correction',
                state: 'running',
            },
        ])
        expect(rows(database, 'EVENT#').filter(row => row.type === 'session.task.correction')).toMatchObject([
            { payload: {
                state: 'interrupt-requested',
                commandId: 'correction',
                predecessorAttemptId: original.attemptId,
            } },
            { payload: {
                state: 'continuation-queued',
                commandId: 'correction',
                predecessorAttemptId: original.attemptId,
            } },
        ])
    })

    it('replaces a queued built-in task before its original turn can start', async () => {
        const assigner = await bind('built-in-correction-assigner')
        const router = createRouter(async () => 'unreachable')
        accepted(await sessionCommand(command('assign-lixpi', {
            kind: 'delegate',
            taskId: 'native-queued-correction',
            delegatorParticipantId: assigner.participantId,
            assigneeParticipantId: 'lixpi',
            instruction: 'Use the first example.',
        }), USER_ID))
        expect(await router.deliver((await dispatches()).at(-1)!)).toBe('done')
        const original = rows(database, 'ATTEMPT#')[0]!
        accepted(await sessionCommand(command('correct-lixpi', {
            kind: 'steer',
            taskId: 'native-queued-correction',
            participantId: 'lixpi',
            instruction: 'Use the second example instead.',
        }), USER_ID))
        expect(await router.deliver((await dispatches()).at(-1)!)).toBe('done')
        expect(rows(database, 'TURN#')).toMatchObject([{
            turnId: original.turnId,
            state: 'stopped',
        }])
        expect(await router.deliver((await dispatches()).at(-1)!)).toBe('done')
        expect(rows(database, 'ATTEMPT#')).toMatchObject([
            {
                attemptId: original.attemptId,
                state: 'abandoned',
            },
            {
                predecessorAttemptId: original.attemptId,
                recoveryOrigin: 'task-correction',
                state: 'accepted',
            },
        ])
        expect(rows(database, 'QUEUED#')).toHaveLength(1)
    })

    it('records a permanent report delivery failure for the assigning participant', async () => {
        const child = await bind('report-failure-child')
        const endpoint = new ConversationParticipantExecutionEndpoint(repository, service, ports)
        let delivery: ConversationParticipantDelivery | undefined
        const router = createRouter(async offered => {
            expect(await endpoint.execute(child, executionRequest(offered, 'accept'))).toHaveProperty('grant')
            delivery = offered

            return 'offered'
        })
        await assign(child.participantId, 'report-failure-task')
        expect(await router.deliver((await dispatches()).at(-1)!)).toBe('done')
        expect(await endpoint.execute(child, executionRequest(delivery!, 'complete', {
            commandId: 'report-failure-result',
            ownershipEpoch: 1,
            summary: 'Completed the assignment.',
        }))).toMatchObject({ status: 'accepted' })

        const notice = (await dispatches()).at(-1)!
        await repository.commit([repository.remove(pk(), conversationSessionKeys.report(1))])
        expect(await router.deliver(notice)).toBe('done')
        expect(await router.deliver(notice)).toBe('done')
        const failure = {
            participantId: 'lixpi',
            intentSeq: notice.intentSeq,
            reportSeqs: [1],
            taskId: 'report-failure-task',
            attemptId: delivery!.attemptId,
            reason: 'CONVERSATION_REPORT_UNAVAILABLE',
        }
        expect(rows(database, 'EVENT#').filter(row => row.type === 'session.report.delivery-failed')).toMatchObject([{ payload: failure }])
        expect(rows(database, conversationSessionKeys.reportFailures('lixpi'))).toMatchObject([failure])
        const wake = (await dispatches()).at(-1)!
        expect(await repository.read(pk(), conversationSessionKeys.intent(wake.intentSeq!))).toMatchObject({
            kind: 'wake-delivery-failure',
            participantId: 'lixpi',
            deliveryFailure: {
                delivery: 'report-arrival',
                failedIntentSeq: notice.intentSeq,
                reason: failure.reason,
                reportSeqs: [1],
            },
        })
        expect(await router.deliver(wake)).toBe('done')
        expect(await router.deliver(wake)).toBe('done')
        const [turn] = rows(database, 'TURN#')
        expect(turn).toMatchObject({
            recipientParticipantId: 'lixpi',
            sessionDeliveryFailure: { wakeIntentSeq: wake.intentSeq },
        })
        expect(JSON.stringify(turn.fragment)).toContain('CONVERSATION_REPORT_UNAVAILABLE')
    })

    it('lists scoped MCP orchestration tools, reaches the outbox, and reads only the delegator report', async () => {
        const saved = await bind('mcp-parent')
        accepted(await sessionCommand(command('promote-mcp-parent', {
            kind: 'promote',
            participantId: saved.participantId,
            expectedLeadRevision: 0,
        }), USER_ID))
        await service.submit(submit('native-work', saved.participantId), USER_ID)
        now = Date.now()
        const parent = {
            ...saved,
            leaseExpiresAt: now + 60_000,
            account: {
                ...saved.account!,
                tokenExpiresAt: now + 60_000,
            },
            supportedOperations: ['interrupt', 'mcp'],
        }
        await repository.commit([repository.replace(pk(), `PARTICIPANT_BINDING#1#${parent.participantId}`, parent)])
        const mcp = new ParticipantMcp({ createAgentRegistry: () => ({ list: () => [] }) } as never, repository, ports.authorize)
        const endpoint = new ConversationParticipantExecutionEndpoint(repository, service, ports, mcp)
        const bindings = new Map([[parent.participantId, parent]])
        const deliveries = new Map<string, ConversationParticipantDelivery>()
        const attemptEpochs = new Map<number, number>()
        const router = createRouter(async delivery => {
            const binding = bindings.get(delivery.participantId)!

            const acceptedDelivery = await endpoint.execute(binding, executionRequest(delivery, 'accept'))
            expect(acceptedDelivery).toHaveProperty('grant')

            if ('grant' in acceptedDelivery)
                attemptEpochs.set(delivery.intentSeq, acceptedDelivery.grant.ownershipEpoch)

            deliveries.set(delivery.participantId, delivery)

            return 'offered'
        }, { apply: async () => ({ status: 'delivered' }) })
        expect(await router.deliver((await dispatches()).at(-1)!)).toBe('done')
        const run = deliveries.get(parent.participantId)!
        const rpc = async (id: string, method: string, params: unknown = undefined, binding = parent, delivery = run) =>
            await endpoint.execute(binding, executionRequest(delivery, 'mcp', {
                ownershipEpoch: attemptEpochs.get(delivery.intentSeq),
                request: {
                    jsonrpc: '2.0',
                    id,
                    method,
                    params,
                },
            }))
        const call = async (id: string, name: string, args: unknown, binding = parent, delivery = run) =>
            await rpc(id, 'tools/call', {
                name,
                arguments: args,
            }, binding, delivery)
        const value = (reply: unknown) => JSON.parse((reply as { result: { content: [{ text: string }] } }).result.content[0].text)
        expect(await rpc('list', 'tools/list')).toMatchObject({ result: { tools: expect.arrayContaining([
            expect.objectContaining({ name: 'request_session_child' }),
            expect.objectContaining({ name: 'delegate_session_task' }),
            expect.objectContaining({ name: 'list_session_work' }),
            expect.objectContaining({ name: 'read_session_report' }),
        ]) } })
        expect(await call('forged', 'request_session_child', {
            harness: 'codex',
            displayName: 'Helper',
            runnerId: 'forged',
        })).toHaveProperty('error')
        const creation = {
            harness: 'codex',
            displayName: 'Helper',
        }
        const requested = value(await call('request', 'request_session_child', creation))
        const childId = requested.participantRef
        expect(requested.status).toBe('requested')
        expect(value(await call('request', 'request_session_child', creation))).toEqual(requested)
        expect(await repository.read(pk(), conversationSessionKeys.participant(childId))).toMatchObject({
            state: 'requested',
            spawnedBy: { participantId: parent.participantId },
        })
        const launch = (await dispatches()).at(-1)!
        expect(await repository.read(pk(), conversationSessionKeys.intent(launch.intentSeq!))).toMatchObject({
            kind: 'launch-child',
            participantId: childId,
        })
        expect(await router.deliver((await dispatches()).at(-1)!)).toBe('done')
        accepted(await service.sessions.command(command('connect-tool-child', {
            kind: 'reconnect',
            participantId: childId,
        }), {
            kind: 'participant',
            participantId: childId,
            userId: USER_ID,
        }))
        const child = {
            ...bindingFor(childId),
            modelClass: 'terra',
            supportedOperations: ['mcp'],
        }
        bindings.set(childId, child)
        await repository.commit([repository.put(pk(), `PARTICIPANT_BINDING#1#${childId}`, child)])
        const delegated = value(await call('delegate', 'delegate_session_task', {
            participantRef: childId,
            tierBand: {
                minTierId: 'terra',
                maxTierId: 'terra',
            },
            classificationReason: 'Bounded document review.',
            instruction: 'Check the draft',
        }))
        expect(delegated.status).toBe('queued')
        expect(await router.deliver((await dispatches()).at(-1)!)).toBe('done')
        const childRun = deliveries.get(childId)!
        const setParentAvailability = async (kind: 'disconnect' | 'reconnect') => accepted(
            await service.sessions.command(command(`tool-parent-${kind}`, {
                kind,
                participantId: parent.participantId,
            }), {
                kind: 'participant',
                participantId: parent.participantId,
                userId: USER_ID,
            }),
        )
        expect(childRun.taskId).toBe(delegated.taskRef)
        expect(value(await call('denied-report', 'read_session_report', { taskRef: delegated.taskRef }, child, childRun))).toEqual({ status: 'unavailable' })
        expect(await endpoint.execute(parent, executionRequest(run, 'finish', {
            ownershipEpoch: 1,
            outcome: 'completed',
            assistantText: 'I assigned the review.',
        }))).toEqual({ duplicate: false })
        await setParentAvailability('disconnect')
        expect(await endpoint.execute(child, executionRequest(childRun, 'complete', {
            ownershipEpoch: 1,
            commandId: 'tool-child-result',
            summary: 'Draft inspected.',
        }))).toMatchObject({ status: 'accepted' })
        const notice = (await dispatches()).at(-1)!
        expect(await router.deliver(notice)).toBe('done')
        expect(await router.deliver(notice)).toBe('done')
        const wake = (await dispatches()).at(-1)!
        expect(await router.deliver(wake)).toBe('defer')
        expect(rows(database, 'EVENT#').filter(row => row.type === 'session.report.delivered')).toMatchObject([{
            payload: {
                reportSeq: 1,
                taskId: delegated.taskRef,
                wakeIntentSeq: wake.intentSeq,
            },
        }])
        expect(deliveries.get(parent.participantId)).toEqual(run)
        await setParentAvailability('reconnect')
        expect(await router.deliver(wake)).toBe('done')
        expect(await router.deliver(wake)).toBe('done')
        expect(await router.deliver((await dispatches()).at(-1)!)).toBe('done')
        const later = deliveries.get(parent.participantId)!
        expect(later.turnId).not.toBe(run.turnId)
        expect(rows(database, 'EVENT#').filter(row => row.type === 'session.report.pickup')).toEqual([expect.objectContaining({
            turnId: later.turnId,
            payload: {
                participantId: parent.participantId,
                wakeIntentSeq: wake.intentSeq,
            },
        })])
        expect(value(await call('list-reports', 'list_session_reports', { pickupRef: wake.intentSeq }, parent, later))).toEqual({
            pickupRef: wake.intentSeq,
            reports: [{
                taskRef: delegated.taskRef,
                reportSeq: 1,
                attemptRef: childRun.attemptId,
                reporterParticipantRef: childId,
                delegatorParticipantRef: parent.participantId,
            }],
        })
        expect(await call('foreign-reports', 'list_session_reports', { pickupRef: wake.intentSeq }, child, childRun)).toHaveProperty('error')
        expect(value(await call('read', 'read_session_report', {
            taskRef: delegated.taskRef,
            reportSeq: 1,
        }, parent, later))).toEqual({
            status: 'completed',
            taskRef: delegated.taskRef,
            summary: 'Draft inspected.',
        })

        const terminalFailure = executionRequest(later, 'finish', {
            ownershipEpoch: attemptEpochs.get(later.intentSeq),
            outcome: 'failed',
        })
        expect(await endpoint.execute(parent, terminalFailure)).toEqual({ duplicate: false })
        expect(await endpoint.execute(parent, terminalFailure)).toEqual({ duplicate: true })
        expect(rows(database, 'EVENT#').filter(row => row.type === 'session.delivery.processing-failed')).toMatchObject([{
            turnId: later.turnId,
            payload: {
                delivery: 'report-processing',
                failedIntentSeq: later.intentSeq,
                wakeIntentSeq: wake.intentSeq,
                recipientParticipantId: parent.participantId,
                reason: 'CONVERSATION_NATIVE_TURN_FAILED',
            },
        }])
        const failureWake = (await dispatches()).at(-1)!
        expect(await router.deliver(failureWake)).toBe('done')
        expect(await router.deliver((await dispatches()).at(-1)!)).toBe('done')
        const diagnosticTurn = deliveries.get(parent.participantId)!
        expect(await endpoint.execute(parent, executionRequest(diagnosticTurn, 'finish', {
            ownershipEpoch: attemptEpochs.get(diagnosticTurn.intentSeq),
            outcome: 'failed',
        }))).toEqual({ duplicate: false })
        expect(rows(database, 'EVENT#').filter(row => row.type === 'session.delivery.processing-failed')).toHaveLength(1)
        expect(rows(database, 'EVENT#').filter(row => row.type === 'session.delivery-failure.pickup')).toHaveLength(1)
    })


    it('derives chained delegation authority from the fenced originating turn', async () => {
        const lead = await bind('lead')
        const child = await bind('child')
        accepted(await sessionCommand(command('promote-lead', {
            kind: 'promote',
            participantId: lead.participantId,
            expectedLeadRevision: 0,
        }), USER_ID))
        const initial = await service.submit(submit('source-turn', lead.participantId), USER_ID)
        expect(initial).toMatchObject({ status: 'accepted' })
        const endpoint = new ConversationParticipantExecutionEndpoint(repository, service, ports)
        const deliveries = new Map<string, ConversationParticipantDelivery>()
        const router = createRouter(async delivery => {
            const binding = delivery.participantId === lead.participantId ? lead : child
            expect(await endpoint.execute(binding, executionRequest(delivery, 'accept'))).toHaveProperty('grant')
            deliveries.set(delivery.participantId, delivery)

            return 'offered'
        })
        expect(await router.deliver((await dispatches()).at(-1)!)).toBe('done')
        const source = deliveries.get(lead.participantId)!
        const delegate = (from: BoundRunnerParticipant, to: BoundRunnerParticipant, taskId: string, parentTaskId?: string) =>
            endpoint.execute(from, executionRequest(deliveries.get(from.participantId)!, 'peer-command', {
                ownershipEpoch: 1,
                commandId: `assign-${taskId}`,
                command: {
                    kind: 'delegate',
                    taskId,
                    delegatorParticipantId: from.participantId,
                    assigneeParticipantId: to.participantId,
                    instruction: 'Inspect the authorized Canvas',
                    tierBand: {
                        minTierId: 'luna',
                        maxTierId: 'astra',
                    },
                    classificationReason: 'Fixture supports the full tier range.',
                    ...(parentTaskId ? { parentTaskId } : {}),
                },
            }))

        expect(await delegate(lead, child, 'parent')).toMatchObject({ status: 'accepted' })
        expect(await repository.read(pk(), conversationSessionKeys.task('parent'))).toMatchObject({ sourceTurnId: source.turnId })
        expect(await router.deliver((await dispatches()).at(-1)!)).toBe('done')
        expect(await delegate(child, lead, 'descendant', 'parent')).toMatchObject({ status: 'accepted' })
        expect(await repository.read(pk(), conversationSessionKeys.task('descendant'))).toMatchObject({ sourceTurnId: source.turnId })

        await assign(child.participantId, 'manual')
        expect(await repository.read(pk(), conversationSessionKeys.task('manual'))).not.toHaveProperty('sourceTurnId')
    })

    it('fences an expired attempt and waits for host confirmation before offering recovery', async () => {
        const binding = await bind('heartbeat-runner')
        const executionPorts = {
            ...ports,
            heartbeat: async () => ({
                intervalMs: 250,
                missedThreshold: 3,
            }),
        }
        const endpoint = new ConversationParticipantExecutionEndpoint(repository, service, executionPorts)
        const ledger = new ConversationParticipantExecutionLedger(repository, executionPorts)
        let delivery: ConversationParticipantDelivery | undefined
        const router = createRouter(async offered => {
            delivery = offered
            expect(await endpoint.execute(binding, executionRequest(offered, 'accept'))).toMatchObject({
                grant: {
                    heartbeatIntervalMs: 250,
                    leaseExpiresAt: now + 750,
                },
            })

            return 'offered'
        })
        await assign(binding.participantId, 'heartbeat-task')
        expect(await router.deliver((await dispatches()).at(-1)!)).toBe('done')
        const expiry = (await dispatches()).find(job => job.purpose === 'attempt-expiry')!
        const renew = () => endpoint.execute(binding, executionRequest(delivery!, 'renew', { ownershipEpoch: 1 }))
        const stop = vi.fn().mockResolvedValueOnce(false).mockResolvedValueOnce(true)
        const recover = vi.fn().mockResolvedValue('done')
        const attemptKey = conversationSessionKeys.attempt('heartbeat-task', delivery!.attemptId)

        now = expiry.dueAt - 1
        expect(await renew()).toMatchObject({ leaseExpiresAt: now + 750 })
        now = expiry.dueAt
        expect(await ledger.executeExpiry(expiry, stop, recover)).toEqual({ retryAt: now + 749 })
        expect(stop).not.toHaveBeenCalled()
        now += 749
        expect(await renew()).toMatchObject({ code: 'CONVERSATION_ATTEMPT_OWNER_LOST' })
        expect(await ledger.executeExpiry(expiry, stop, recover)).toBe('defer')
        expect(await repository.read(pk(), attemptKey)).toMatchObject({
            state: 'termination-requested',
            terminationReason: 'heartbeat-expired',
            terminationRequestedAt: now,
        })
        expect(recover).not.toHaveBeenCalled()
        expect(await ledger.executeExpiry(expiry, stop, recover)).toBe('done')
        expect(await repository.read(pk(), attemptKey)).toMatchObject({
            state: 'unexpectedly-terminated',
            terminationConfirmedAt: now,
        })
        expect(recover).toHaveBeenCalledExactlyOnceWith(expiry, expect.objectContaining({
            attemptId: delivery!.attemptId,
            state: 'unexpectedly-terminated',
        }))
    })

    it('does not claim an offer when the selected runner profile enters quota cooldown during the claim transaction', async () => {
        const binding = await bind('quota-race')
        const endpoint = new ConversationParticipantExecutionEndpoint(repository, service, ports)
        let delivery: ConversationParticipantDelivery | undefined
        const router = createRouter(async offered => {
            delivery = offered

            return 'offered'
        })
        await assign(binding.participantId, 'quota-race-task')
        expect(await router.deliver((await dispatches()).at(-1)!)).toBe('defer')
        expect(delivery).toBeDefined()
        const quotaKey = conversationQuotaProfileKey(binding.sessionGeneration, binding)
        const accept = async () => await endpoint.execute(binding, executionRequest(delivery!, 'accept', {
            nativeThreadId: 'quota-race-thread',
            nativeReceiptVersion: 1,
        }))

        repository.beforeNextCommit = async () => void (await repository.commit([repository.put(pk(), quotaKey, { retryAt: now + 1_000 })]))
        expect(await accept()).toMatchObject({ code: 'CONVERSATION_PROVIDER_QUOTA_PAUSED' })
        expect(await repository.read(pk(), conversationSessionKeys.execution(binding.participantId))).toBeUndefined()
        expect(await repository.read(pk(), conversationSessionKeys.attempt('quota-race-task', delivery!.attemptId))).toBeUndefined()
        expect(await repository.read(pk(), conversationSessionKeys.task('quota-race-task'))).toMatchObject({ state: 'accepted' })

        now += 1_000
        expect(await accept()).toMatchObject({ grant: {
            ownershipEpoch: 1,
            duplicate: false,
        } })
        expect(await accept()).toMatchObject({ grant: {
            ownershipEpoch: 1,
            duplicate: true,
        } })
        expect(rows(database, 'EVENT#').filter(row => row.type === 'session.attempt.changed')).toHaveLength(1)
        expect(rows(database, 'BUDGET_ALLOCATION#')).toHaveLength(0)
    })

    it('does not grant native start when the runner profile enters quota cooldown after claim', async () => {
        const binding = await bind('native-start-race')
        const endpoint = new ConversationParticipantExecutionEndpoint(repository, service, ports)
        let delivery: ConversationParticipantDelivery | undefined
        const router = createRouter(async offered => {
            delivery = offered
            expect(await endpoint.execute(binding, executionRequest(offered, 'accept', {
                nativeThreadId: 'native-start-thread',
                nativeReceiptVersion: 1,
            }))).toHaveProperty('grant')

            return 'offered'
        })
        await assign(binding.participantId, 'native-start-task')
        expect(await router.deliver((await dispatches()).at(-1)!)).toBe('done')
        const quotaKey = conversationQuotaProfileKey(binding.sessionGeneration, binding)
        const permit = async () => await endpoint.execute(binding, executionRequest(delivery!, 'renew', {
            ownershipEpoch: 1,
            nativeStart: true,
        }))

        const attemptKey = conversationSessionKeys.attempt('native-start-task', delivery!.attemptId)
        const executionKey = conversationSessionKeys.execution(binding.participantId)
        const admitted = await repository.read(pk(), attemptKey)
        const ownership = await repository.read(pk(), executionKey)
        repository.beforeNextCommit = async () => void (await repository.commit([repository.put(pk(), quotaKey, { retryAt: now + 1_000 })]))
        expect(await permit()).not.toHaveProperty('nativeStartGranted')
        expect(await permit()).toMatchObject({ code: 'CONVERSATION_PROVIDER_QUOTA_PAUSED' })
        expect(await repository.read(pk(), attemptKey)).toEqual(admitted)
        expect(await repository.read(pk(), executionKey)).toEqual(ownership)
        expect(rows(database, 'BUDGET_ALLOCATION#')).toHaveLength(0)

        now += 1_000
        expect(await permit()).toHaveProperty('nativeStartGranted', true)
        expect(await repository.read(pk(), attemptKey)).toMatchObject({ nativeStartGrantedAt: now })
        expect(rows(database, 'EVENT#').filter(row => row.type === 'session.attempt.changed')).toHaveLength(1)
    })

    it.each(['task', 'report pickup', 'peer message'] as const)('reassigns quota-stopped %s work before the old provider resets', async work => {
        const binding = await bind('quota-runner')
        const replacement = await bind('replacement')
        replacement.runnerId = 'replacement-runner'
        replacement.supportedOperations.push('mcp')
        await repository.commit([repository.replace(pk(), `PARTICIPANT_BINDING#1#${replacement.participantId}`, replacement)])
        const endpoint = new ConversationParticipantExecutionEndpoint(repository, service, ports)
        const ledger = new ConversationParticipantExecutionLedger(repository, ports)
        const deliveries: ConversationParticipantDelivery[] = []
        const router = createRouter(async offered => {
            deliveries.push(offered)
            const recipient = offered.participantId === binding.participantId ? binding : replacement
            const result = await endpoint.execute(recipient, executionRequest(offered, 'accept', {
                nativeThreadId: `thread-${recipient.participantId}`,
                nativeReceiptVersion: 1,
            }))
            expect(result).toHaveProperty('grant')

            if (recipient === replacement)
                expect(result).toMatchObject({
                    content: { instruction: expect.stringContaining('ended at a provider quota limit') },
                })

            return 'offered'
        })

        if (work === 'task')
            await assign(binding.participantId, 'quota-task')
        else
            expect(await service.submit(
                submit('quota-turn', binding.participantId),
                USER_ID,
                work === 'report pickup'
                    ? { sessionReportPickup: { wakeIntentSeq: 1 } }
                    : { sessionPeerMessage: {
                        createdAt: now,
                        updatedAt: now,
                        participantId: binding.participantId,
                        senderParticipantId: 'lixpi',
                        messageId: 'peer-message',
                        messageType: 'message',
                        sessionGeneration: 1,
                        state: 'accepted',
                    } },
            )).toMatchObject({ status: 'accepted' })

        expect(await router.deliver((await dispatches()).filter(job => job.purpose === 'session-intent').at(-1)!)).toBe('done')
        const original = deliveries[0]!
        const request = (kind: string, fields: Record<string, unknown>) => endpoint.execute(binding, executionRequest(original, kind, {
            ownershipEpoch: 1,
            ...fields,
        }))
        expect(await request('renew', { nativeStart: true })).toMatchObject({ nativeStartGranted: true })
        expect(await request('renew', { nativeTurnId: 'provider-turn' })).toHaveProperty('leaseExpiresAt')

        if (work !== 'task') {
            expect(await request('text', {
                nativeTurnId: 'provider-turn',
                byteOffset: 0,
                delta: 'Partial answer before quota.',
            })).toEqual({ duplicate: false })
            expect(rows(database, 'MESSAGE#').filter(row => row.role === 'assistant')).toHaveLength(1)
        }

        const resetsAt = now + 61_000
        const terminal = {
            outcome: 'failed',
            providerQuota: {
                nativeTurnId: 'provider-turn',
                resetsAt,
            },
        }
        expect(await request('finish', {
            ...terminal,
            providerQuota: { nativeTurnId: 'different-turn' },
        })).toMatchObject({ code: 'CONVERSATION_NATIVE_QUOTA_UNCONFIRMED' })
        expect(await request('finish', terminal)).toEqual({ duplicate: false })
        expect(await request('finish', terminal)).toEqual({ duplicate: true })
        expect(rows(database, 'MESSAGE#').filter(row => row.role === 'assistant')).toHaveLength(0)
        expect(await repository.read(pk(), conversationSessionKeys.attempt(original.taskId!, original.attemptId))).toMatchObject({
            state: 'failed',
            nativeTurnEndedAt: now,
            providerQuotaRetryAt: resetsAt,
            modelClass: 'sol',
        })
        const recoveryJob = (await dispatches()).find(job => job.purpose === 'attempt-expiry')!
        const stop = vi.fn()
        const tierBand = {
            minTierId: 'sol',
            maxTierId: 'sol',
        }

        expect(recoveryJob.dueAt).toBe(now)
        expect(await ledger.executeExpiry(recoveryJob, stop, async (job, attempt) => {
            if (work === 'task')
                accepted(await service.sessions.command(
                    command('recover-quota-task', {
                        kind: 'retry',
                        taskId: attempt.taskId,
                    }),
                    {
                        kind: 'user',
                        userId: USER_ID,
                    },
                    undefined,
                    undefined,
                    undefined,
                    undefined,
                    {
                        predecessorAttemptId: attempt.attemptId,
                        assigneeParticipantId: replacement.participantId,
                        origin: 'provider-quota',
                        tierBand,
                    },
                ))
            else {
                expect(await ledger.redeliverTurn(job, attempt, replacement.participantId, tierBand)).toBe('redelivered')
                expect(await ledger.redeliverTurn(job, attempt, replacement.participantId, tierBand)).toBe('redelivered')
            }

            return 'done'
        })).toBe('done')
        expect(stop).not.toHaveBeenCalled()
        expect(await router.deliver((await dispatches()).filter(job => job.purpose === 'session-intent').at(-1)!)).toBe('done')
        expect(deliveries).toHaveLength(2)
        expect(await repository.read(pk(), conversationSessionKeys.attempt(original.taskId!, deliveries[1]!.attemptId))).toMatchObject({
            participantId: replacement.participantId,
            predecessorAttemptId: original.attemptId,
            recoveryOrigin: 'provider-quota',
            nativeThreadId: 'thread-replacement',
        })
    })

    it('retains admitted model metadata through ordered native text, rebinding and the terminal answer', async () => {
        const binding = await bind('codex-1')
        binding.harness = 'codex'
        binding.reasoningEffort = 'high'
        const bindingKey = 'PARTICIPANT_BINDING#1#codex-1'
        await repository.commit([repository.replace(pk(), bindingKey, binding)])
        const responseMetadata = {
            harness: 'codex',
            provider: 'OpenAI',
            modelId: binding.modelId,
            modelTitle: 'GPT 6 Sol',
            modelShortTitle: 'Sol',
            reasoningEffort: 'high',
        }
        const sent = await service.submit(submit('hello-codex', binding.participantId), USER_ID)
        expect(sent).toMatchObject({ status: 'accepted' })
        const endpoint = new ConversationParticipantExecutionEndpoint(repository, service, {
            ...ports,
            responseModel: async modelId => ({
                modelId,
                provider: 'OpenAI',
                modelTitle: 'GPT 6 Sol',
                modelShortTitle: 'Sol',
            }),
        })
        const deliveries: ConversationParticipantDelivery[] = []
        const router = createRouter(async delivery => {
            deliveries.push(delivery)
            expect(await endpoint.execute(binding, executionRequest(delivery, 'accept', {
                nativeThreadId: 'native-thread',
                nativeReceiptVersion: 1,
            }))).toHaveProperty('grant')

            return 'offered'
        })
        expect(await router.deliver((await dispatches()).at(-1)!)).toBe('done')
        const delivery = deliveries[0]
        const request = (kind: string, fields: Record<string, unknown>) => endpoint.execute(binding, executionRequest(delivery, kind, {
            ownershipEpoch: 1,
            ...fields,
        }))
        const first = {
            nativeTurnId: 'provider-turn',
            byteOffset: 0,
            delta: 'Hé',
        }
        expect(await request('text', first)).toHaveProperty('code')
        expect(await request('renew', { nativeStart: true })).toHaveProperty('nativeStartGranted', true)
        expect(await request('renew', { nativeTurnId: first.nativeTurnId })).toHaveProperty('leaseExpiresAt')
        expect(rows(database, 'ATTEMPT#')).toEqual([expect.objectContaining({ responseMetadata })])
        await repository.commit([repository.replace(pk(), bindingKey, {
            ...binding,
            modelId: 'replacement-model',
            reasoningEffort: 'low',
        })])
        expect(await request('text', {
            ...first,
            nativeTurnId: 'wrong-turn',
        })).toHaveProperty('code')
        expect(await request('text', {
            ...first,
            byteOffset: 3,
        })).toHaveProperty('code', 'CONVERSATION_NATIVE_TEXT_OUT_OF_ORDER')

        database.failAfterCommit = true
        await expect(request('text', first)).rejects.toThrow('TRANSACTION_ACKNOWLEDGEMENT_LOST')
        expect(await request('text', first)).toEqual({ duplicate: true })
        expect(await request('text', {
            ...first,
            byteOffset: 3,
            delta: ' draft.',
        })).toEqual({ duplicate: false })
        expect(rows(database, 'MESSAGE#').filter(row => row.role === 'assistant')).toEqual([expect.objectContaining({
            text: 'Hé draft.',
            complete: false,
            participantId: binding.participantId,
            responseMetadata,
        })])
        expect((await dispatches()).filter(job => job.jobId.startsWith('native-text-'))).toHaveLength(1)

        const finish = executionRequest(delivery, 'finish', {
            ownershipEpoch: 1,
            outcome: 'completed',
            assistantText: 'Here is the requested answer.',
        })

        database.failAfterCommit = true
        await expect(endpoint.execute(binding, finish)).rejects.toThrow('TRANSACTION_ACKNOWLEDGEMENT_LOST')
        expect(await endpoint.execute(binding, finish)).toEqual({ duplicate: true })
        expect(await request('text', first)).toHaveProperty('code')
        expect(await endpoint.execute(binding, {
            ...finish,
            assistantText: 'Different answer',
        })).toMatchObject({
            code: 'CONVERSATION_IDEMPOTENCY_CONFLICT',
        })
        const transcript = await service.messages({
            protocolVersion: 1,
            workspaceId: WORKSPACE_ID,
            conversationAssetId,
        }, USER_ID)
        expect(transcript.messages.filter(message => message.role === 'assistant')).toEqual([expect.objectContaining({
            text: 'Here is the requested answer.',
            responseMetadata,
            participantId: binding.participantId,
            authorLabel: 'Codex',
            turnId: delivery.turnId,
            complete: true,
        })])
        expect((await dispatches()).filter(job => job.purpose === 'projection')).toHaveLength(3)
        expect(rows(database, 'EVENT#').filter(event => event.type === 'message.completed')).toHaveLength(1)
        expect(await service.reports(read(), USER_ID)).toMatchObject({ reports: [] })
    })

    it.each(['completed', 'not-started'] as const)('records only proven %s receipts after abandonment', async outcome => {
        const binding: BoundRunnerParticipant = {
            ...await bind('original'),
            billing: {
                source: 'customer',
                authMode: 'customer-sign-in',
                billingPrincipalId: 'a'.repeat(64),
            },
        }
        await repository.commit([repository.replace(pk(), `PARTICIPANT_BINDING#1#${binding.participantId}`, binding)])
        const endpoint = new ConversationParticipantExecutionEndpoint(repository, service, ports)
        const ledger = new ConversationParticipantExecutionLedger(repository, ports)
        let delivery: ConversationParticipantDelivery | undefined
        const router = createRouter(async offered => {
            delivery = offered
            expect(await endpoint.execute(binding, executionRequest(offered, 'accept', {
                nativeThreadId: 'thread-original',
                nativeReceiptVersion: 1,
            }))).toHaveProperty('grant')

            return 'offered'
        })
        await assign(binding.participantId, 'task-original')
        expect(await router.deliver((await dispatches()).at(-1)!)).toBe('done')
        const original = delivery!
        const request = (kind: string, fields = {}) => endpoint.execute(binding, executionRequest(original, kind, {
            ownershipEpoch: 1,
            ...fields,
        }))
        const completed = {
            kind: 'completed',
            nativeThreadId: 'thread-original',
            nativeTurnId: 'turn-original',
            text: 'Result from the original attempt',
        }
        const evidence = outcome === 'completed' ? completed : { kind: 'not-started' }
        const receipt = () => request('late-result', { evidence })
        expect(await request('peer-command', {
            commandId: 'before-native-start',
            command: {
                kind: 'request-child',
                parentParticipantId: binding.participantId,
                childParticipantId: 'premature-helper',
                harness: 'codex',
                displayName: 'Premature helper',
            },
        })).toMatchObject({ code: 'CONVERSATION_DELIVERY_UNAVAILABLE' })

        if (outcome === 'completed') {
            expect(await request('renew', { nativeTurnId: completed.nativeTurnId })).toMatchObject({ code: 'CONVERSATION_NATIVE_RECEIPT_MISMATCH' })
            expect(await request('renew', { nativeStart: true })).toHaveProperty('nativeStartGranted', true)
            expect(await request('renew', { nativeTurnId: completed.nativeTurnId })).toHaveProperty('leaseExpiresAt')
            expect(await request('renew', { nativeTurnId: 'different-turn' })).toMatchObject({ code: 'CONVERSATION_NATIVE_RECEIPT_MISMATCH' })
        }

        expect(await receipt()).toMatchObject({ code: 'CONVERSATION_LATE_RESULT_UNAVAILABLE' })
        now += AGENT_OWNER_LEASE_MS + 1
        expect(await ledger.reconcile({
            organizationId: binding.organizationId,
            conversationAssetId,
            userId: USER_ID,
        }, binding.participantId)).toEqual({ abandonedAttemptId: original.attemptId })
        const retry = () => sessionCommand(command('retry-original', {
            kind: 'retry',
            taskId: 'task-original',
        }), USER_ID)
        expect(rejectedCode(await retry())).toBe('CONVERSATION_EFFECT_OUTCOME_UNKNOWN')
        const intentKey = conversationSessionKeys.intent(original.intentSeq)
        const intentBefore = await repository.read(pk(), intentKey)
        const executionKey = conversationSessionKeys.execution(binding.participantId)
        const effectKey = 'TOOL_EFFECT#1#original-effect'

        if (outcome === 'completed') {
            await assign(binding.participantId, 'task-next')
            expect(await router.deliver((await dispatches()).at(-1)!)).toBe('done')
            await repository.commit([repository.put(pk(), effectKey, {
                taskId: 'task-original',
                attemptId: original.attemptId,
                state: 'outcome-unknown',
            })])
        }

        const executionBefore = await repository.read(pk(), executionKey)
        const unknownEffect = await repository.read(pk(), effectKey)

        if (outcome === 'completed')
            expect(executionBefore).toMatchObject({
                activeAttemptId: delivery!.attemptId,
                ownershipEpoch: 2,
            })

        expect(await endpoint.execute({
            ...binding,
            instanceId: 'forged',
        }, executionRequest(original, 'late-result', {
            ownershipEpoch: 1,
            evidence,
        }))).toMatchObject({ code: 'CONVERSATION_DELIVERY_UNAVAILABLE' })
        expect(await request('late-result', {
            ownershipEpoch: 2,
            evidence,
        })).toMatchObject({ code: 'CONVERSATION_DELIVERY_UNAVAILABLE' })
        expect(await request('late-result', { evidence: {
            ...completed,
            nativeTurnId: 'forged-turn',
        } })).toMatchObject({ code: 'CONVERSATION_LATE_RESULT_UNPROVEN' })

        if (outcome === 'completed')
            expect(await request('late-result', { evidence: { kind: 'not-started' } })).toMatchObject({ code: 'CONVERSATION_LATE_RESULT_UNPROVEN' })

        expect(await receipt()).toEqual({ duplicate: false })
        expect(await receipt()).toEqual({ duplicate: true })
        expect(await request('late-result', { evidence: {
            ...completed,
            text: 'Conflicting result',
        } })).toMatchObject({ code: 'CONVERSATION_IDEMPOTENCY_CONFLICT' })
        expect(await repository.read(pk(), executionKey)).toEqual(executionBefore)
        expect(await repository.read(pk(), intentKey)).toEqual(intentBefore)
        expect(await request('renew')).toMatchObject({ code: 'CONVERSATION_ATTEMPT_OWNER_LOST' })

        if (outcome === 'completed') {
            expect(await repository.read(pk(), effectKey)).toEqual(unknownEffect)
            expect(await service.reports(read(), USER_ID)).toMatchObject({ reports: [expect.objectContaining({ summary: completed.text })] })
            expect(rejectedCode(await retry())).toBe('CONVERSATION_TASK_UNAVAILABLE')
        } else {
            expect(rows(database, 'SESSION_INTENT#').filter(intent => intent.kind === 'deliver-task')).toHaveLength(1)
            expect(await retry()).toMatchObject({ status: 'accepted' })
        }
    })

    it('resumes the original attempt inside grace, then promotes only a verified eligible candidate after expiry', async () => {
        const bindForMaintenance = async (participantId: string, tier?: string): Promise<BoundRunnerParticipant> => {
            const binding = {
                ...await bind(participantId),
                customerId: 'customer-1',
                profileId: 'profile-1',
                leaseExpiresAt: now + 60_000,
                supportedOperations: ['interrupt'],
                modelClass: tier,
            }
            await repository.commit([repository.replace(pk(), `PARTICIPANT_BINDING#1#${participantId}`, binding)])

            return binding
        }
        const lost = await bindForMaintenance('lead', 'astra')
        await bindForMaintenance('unknown-tier')
        const successor = await bindForMaintenance('verified', 'sol')
        accepted(await sessionCommand(command('promote-verified-lead', {
            kind: 'promote',
            participantId: lost.participantId,
            expectedLeadRevision: 0,
        }), USER_ID))
        await assign(lost.participantId, 'task-1')
        const endpoint = new ConversationParticipantExecutionEndpoint(repository, service, ports)
        let delivery: ConversationParticipantDelivery | undefined
        const router = createRouter(async offered => {
            delivery = offered
            expect(await endpoint.execute(lost, executionRequest(offered, 'accept'))).toHaveProperty('grant')

            return 'offered'
        })
        expect(await router.deliver((await dispatches()).at(-1)!)).toBe('done')

        const policy: AgentOrchestrationRecovery = {
            onLeadLoss: 'takeover',
            graceMs: 5000,
            eligibleTierIds: ['sol'],
        }
        const preferences = vi.fn(async () => ({
            revision: 1,
            defaults: { recovery: policy },
            launchGrants: [],
            overrides: [],
        }))
        await repository.commit([{
            type: 'put',
            tableName: repository.tableName,
            item: {
                userId: USER_ID,
                agentOrchestrationPreferences: await preferences(),
            },
        }])
        const maintenance = new ConversationSessionMaintenance(repository, {
            preferences,
            resolveBinding: async scope => await repository.read(pk(), `PARTICIPANT_BINDING#1#${scope.participantId}`),
            stopInstance: vi.fn(async () => ({
                status: 'unknown' as const,
                reason: 'RUNNER_UNREACHABLE',
            })),
            blankProjection: vi.fn(),
            publish: ports.publish,
            dispatchScheduled: ports.dispatchScheduled,
            now: ports.now,
        })
        const status = () => service.sessionStatus(read(), USER_ID)
        const renew = () => endpoint.execute(lost, executionRequest(delivery!, 'renew', { ownershipEpoch: 1 }))

        await maintenance.observe(lost, 'missing')
        expect(preferences).toHaveBeenCalledWith(USER_ID)
        expect(await status()).toMatchObject({ recovery: {
            participantId: 'lead',
            state: 'grace',
            dueAt: 6000,
        } })
        expect(await renew()).toMatchObject({ code: 'CONVERSATION_ATTEMPT_OWNER_LOST' })
        now = 4000
        await maintenance.observe(lost, 'recovered')
        expect(await renew()).toHaveProperty('leaseExpiresAt')
        expect(await endpoint.execute(lost, executionRequest(delivery!, 'lookup'))).toMatchObject({
            attempt: {
                state: 'running',
                attemptId: delivery!.attemptId,
                ownershipEpoch: 1,
            },
        })

        await maintenance.observe(lost, 'missing')
        const recovery = (await dispatches()).filter(job => job.purpose === 'session-recovery').find(job => job.dueAt === 9000)!
        now = 9001
        expect(await maintenance.executeRecovery(recovery)).toBe('defer')
        // A confirmed legacy exit can advance the metadata before promotion.
        await maintenance.executeRecovery(recovery)
        await maintenance.executeRecovery(recovery)
        expect(await status()).toMatchObject({
            leadParticipantId: successor.participantId,
            leadRevision: 2,
            outstandingTasks: [expect.objectContaining({
                taskId: 'task-1',
                state: 'outcome-unknown',
            })],
        })
        await maintenance.observe(lost, 'recovered')
        expect(await status()).toMatchObject({
            leadParticipantId: successor.participantId,
            leadRevision: 2,
        })
        expect(await renew()).toMatchObject({ code: 'CONVERSATION_ATTEMPT_OWNER_LOST' })
    })

    it('closes a generation after engine confirmation and preserves its history', async () => {
        const binding = await bind('child')
        await service.submit(submit('saved-history'), USER_ID)
        expect(await sessionCommand(command('close-session', { kind: 'terminate' }), USER_ID)).toMatchObject({ status: 'accepted' })
        expect(await service.sessionStatus(read(), USER_ID)).toMatchObject({ lifecycle: 'closing' })
        expect(await service.messages(read(), USER_ID)).toMatchObject({
            messages: [expect.objectContaining({ clientMessageId: 'saved-history' })],
        })
        await expect(service.submit(submit('late-write'), USER_ID)).rejects.toThrow('CONVERSATION_SESSION_CLOSED')
        const stopInstance = vi.fn(async () => ({ status: 'delivered' as const }))
        const blankProjection = vi.fn()
        const maintenance = new ConversationSessionMaintenance(repository, {
            preferences: vi.fn(),
            resolveBinding: vi.fn(),
            stopInstance,
            blankProjection,
            publish: ports.publish,
            dispatchScheduled: ports.dispatchScheduled,
            now: ports.now,
        })
        const router = new ConversationParticipantRouter(repository, {
            authorize: ports.authorize,
            service: () => service,
            lifecycle: { apply: maintenance.terminate },
            now: ports.now,
        })

        expect(await router.deliver((await dispatches()).at(-1)!)).toBe('done')
        expect(stopInstance).toHaveBeenCalledWith(expect.objectContaining({ participantId: binding.participantId }), false)
        expect(blankProjection).not.toHaveBeenCalled()
        expect(await service.sessionStatus(read(), USER_ID)).toMatchObject({ lifecycle: 'closed' })
        expect(rows(database, 'MESSAGE#')).toHaveLength(1)
        expect(await maintenance.isGenerationOpen(binding)).toBe(false)
    })

    it('fences a clearing generation immediately and resumes stopping descendants before erasing history', async () => {
        const spawn = (parentParticipantId: string, childParticipantId: string) => sessionCommand(command(`spawn-${childParticipantId}`, {
            kind: 'request-child',
            parentParticipantId,
            childParticipantId,
            harness: 'codex',
            displayName: childParticipantId,
        }), USER_ID)
        accepted(await spawn('lixpi', 'child'))
        accepted(await spawn('child', 'grandchild'))
        accepted(await spawn('grandchild', 'great-grandchild'))
        await service.submit(submit('history'), USER_ID)
        const clearRequest = command('clear-history', { kind: 'clear' })
        expect(await sessionCommand(clearRequest, USER_ID)).toMatchObject({ status: 'accepted' })
        expect(await sessionCommand(clearRequest, USER_ID)).toMatchObject({ status: 'duplicate' })
        expect(await service.sessionStatus(read(), USER_ID)).toMatchObject({
            lifecycle: 'clearing',
            outstandingTasks: [],
        })
        await expect(service.messages(read(), USER_ID)).rejects.toThrow('CONVERSATION_NOT_FOUND')
        await expect(service.submit(submit('late'), USER_ID)).rejects.toThrow('CONVERSATION_NOT_FOUND')
        const clearJob = (await dispatches()).filter(job => job.purpose === 'session-intent').at(-1)!
        let unreachable = true
        const stop = vi.fn(async scope => scope.participantId === 'grandchild'
            && unreachable
            ? { status: 'unknown' as const }
            : { status: 'delivered' as const })
        const clearProjection = vi.fn(async () => 5)
        const resume = () => {
            const maintenance = new ConversationSessionMaintenance(repository, {
                preferences: vi.fn(),
                resolveBinding: vi.fn(),
                stopInstance: stop,
                blankProjection: clearProjection,
                publish: ports.publish,
                dispatchScheduled: ports.dispatchScheduled,
                now: ports.now,
            })

            return new ConversationParticipantRouter(repository, {
                authorize: ports.authorize,
                service: () => service,
                lifecycle: { apply: maintenance.terminate },
                now: ports.now,
            })
        }

        expect(await resume().deliver(clearJob)).toBe('defer')
        expect(stop.mock.calls.map(([scope]) => scope.participantId)).toEqual(expect.arrayContaining(['lixpi', 'child', 'grandchild', 'great-grandchild']))
        expect(rows(database, 'MESSAGE#')).toHaveLength(1)
        unreachable = false
        expect(await resume().deliver(clearJob)).toBe('done')
        expect(stop.mock.calls.filter(([scope]) => scope.participantId === 'great-grandchild')).toHaveLength(1)
        expect(clearProjection).toHaveBeenCalled()
        expect(await service.sessionStatus(read(), USER_ID)).toMatchObject({ lifecycle: 'cleared' })
        expect(rows(database, 'MESSAGE#')).toHaveLength(0)
        expect(rows(database, 'SESSION_COMMAND#')).toHaveLength(0)
        expect(rows(database, 'PARTICIPANT#')).toHaveLength(0)
        expect(rows(database, 'SESSION_CANCELLATION#')).toHaveLength(1)
        expect(await repository.read<ConversationMeta>(pk(), 'META')).toMatchObject({
            sessionBlankDocumentVersion: 5,
            title: 'Conversation',
        })
        expect(rejectedCode(await sessionCommand(clearRequest, USER_ID))).toBe('CONVERSATION_SESSION_CLEARED')
        expect(rows(database, 'SESSION_COMMAND#')).toHaveLength(0)
    })

    it('interrupts a queued built-in task before the model runs', async () => {
        await bind('codex-1')
        accepted(await sessionCommand(command('delegate-native', {
            kind: 'delegate',
            delegatorParticipantId: 'codex-1',
            assigneeParticipantId: 'lixpi',
            taskId: 'native-task',
            instruction: 'Draft the answer',
        }), USER_ID))
        const router = createRouter(async () => 'unreachable')
        const offer = (await dispatches()).at(-1)!

        expect(await router.deliver(offer)).toBe('done')
        expect(rows(database, 'QUEUED#')).toHaveLength(1)
        expect(rows(database, 'ATTEMPT#')[0]).toMatchObject({ state: 'accepted' })

        accepted(await sessionCommand(command('interrupt-native', {
            kind: 'interrupt',
            participantId: 'lixpi',
            taskId: 'native-task',
        }), USER_ID))
        const interrupt = (await dispatches()).filter(job => job.purpose === 'session-intent').at(-1)!

        expect(await router.deliver(interrupt)).toBe('done')
        expect(await router.deliver(interrupt)).toBe('done')
        expect(rows(database, 'QUEUED#')).toHaveLength(0)
        expect(rows(database, 'ATTEMPT#')[0]).toMatchObject({ state: 'abandoned' })
        expect(rows(database, 'TURN#')[0]).toMatchObject({ state: 'stopped' })
        expect(await repository.read(pk(), conversationSessionKeys.task('native-task'))).toMatchObject({ state: 'cancelled' })
        expect(rows(database, 'SESSION_INTENT#').at(-1)).toMatchObject({
            kind: 'notify-delegator',
            participantId: 'codex-1',
            taskId: 'native-task',
        })
    })

    it.each([
        {
            status: 'unknown',
            reason: 'LAUNCH_REPLY_LOST',
        },
        {
            status: 'waiting',
            reason: 'CONVERSATION_LAUNCH_ALLOWANCE_EXHAUSTED',
        },
        {
            status: 'waiting',
            reason: 'CONVERSATION_HELPER_LAUNCH_LIMIT_REACHED',
        },
        {
            status: 'waiting',
            reason: 'CONVERSATION_HELPER_DEPTH_EXCEEDED',
        },
    ])('keeps launch delivery pending for $reason and retries when it clears', async pending => {
        await requestChild('codex-1')
        const launch = (await dispatches()).at(-1)!
        const apply = vi.fn()
            .mockResolvedValueOnce(pending)
            .mockResolvedValueOnce({ status: 'delivered' })
        const router = new ConversationParticipantRouter(repository, {
            authorize: ports.authorize,
            service: () => service,
            lifecycle: { apply },
            now: ports.now,
        })

        expect(await router.deliver(launch)).toBe('defer')
        expect(await repository.read(pk(), conversationSessionKeys.intent(launch.intentSeq!))).toMatchObject({
            state: 'waiting',
            reason: pending.reason,
        })
        expect(await router.deliver(launch)).toBe('done')
        expect(await router.deliver(launch)).toBe('done')
        expect(apply).toHaveBeenCalledTimes(2)
        expect(await repository.read(pk(), conversationSessionKeys.intent(launch.intentSeq!))).toMatchObject({
            state: 'delivered',
        })
    })

    it('cancels the delivery when the original actor loses workspace write access', async () => {
        await bind('codex-1')
        await assign('codex-1', 'task-1')
        const offer = vi.fn(async () => 'offered' as const)
        vi.mocked(ports.authorize).mockRejectedValueOnce(new Error('CONVERSATION_WORKSPACE_ACCESS_DENIED'))
        const job = (await dispatches()).at(-1)!

        expect(await createRouter(offer).deliver(job)).toBe('done')
        expect(offer).not.toHaveBeenCalled()
        expect(await repository.read(pk(), conversationSessionKeys.intent(job.intentSeq!))).toMatchObject({
            state: 'cancelled',
            reason: 'CONVERSATION_ACTOR_ACCESS_REVOKED',
        })
    })

    // =========================================================================
    // LEAD RESOLUTION ACROSS API INSTANCES
    // =========================================================================

    it('accepts an unaddressed message once, for the lead that won a concurrent promotion', async () => {
        await bind('codex-1')
        const otherInstance = new ConversationService(
            new ConversationRepository(
                database as unknown as Database,
                'Conversations',
            ),
            createPorts(),
        )
        repository.beforeNextCommit = async () => {
            accepted(await otherInstance.sessions.command(
                command(
                    'promote',
                    {
                        kind: 'promote',
                        participantId: 'codex-1',
                        expectedLeadRevision: 0,
                    },
                ),
                {
                    kind: 'user',
                    userId: USER_ID,
                },
            ))
        }

        const acknowledgement = await service.submit(submit('message-1'), USER_ID)
        const turns = rows(database, 'TURN#')
        const acceptedEvents = rows(database, 'EVENT#').filter(event => event.type === 'message.accepted')

        expect(acknowledgement).toMatchObject({
            status: 'accepted',
            recipientParticipantId: 'codex-1',
        })
        expect(turns).toHaveLength(1)
        expect(turns[0]).toMatchObject({
            recipientParticipantId: 'codex-1',
            leadRevision: 1,
        })
        expect(acceptedEvents).toHaveLength(1)
        expect(rows(database, 'MESSAGE#').filter(message => message.role === 'user')).toHaveLength(1)
        expect(rows(database, 'QUEUED#')).toHaveLength(0)
        expect((await dispatches()).map(job => job.purpose)).toEqual(expect.arrayContaining(['session-intent', 'session-intent', 'projection']))
        expect(rows(database, 'SESSION_INTENT#').at(-1)).toMatchObject({
            kind: 'deliver-message',
            participantId: 'codex-1',
            turnId: turns[0].turnId,
        })
        expect(ports.dispatchScheduled).toHaveBeenCalled()
    })

    it('accepts only one of two promotions made against the same lead revision', async () => {
        await bind('codex-1')
        await bind('claude-1')
        const otherInstance = new ConversationService(
            new ConversationRepository(
                database as unknown as Database,
                'Conversations',
            ),
            createPorts(),
        )
        const promote = (participantId: string) => command(
            `promote-${participantId}`,
            {
                kind: 'promote',
                participantId,
                expectedLeadRevision: 0,
            },
        )
        repository.beforeNextCommit = async () => void accepted(await otherInstance.sessions.command(promote('claude-1'), {
            kind: 'user',
            userId: USER_ID,
        }))

        const losing = await sessionCommand(promote('codex-1'), USER_ID)
        const roster = await service.participants(read(), USER_ID)

        expect(rejectedCode(losing)).toBe('STALE_CONVERSATION_LEAD')
        expect(roster).toMatchObject({
            leadParticipantId: 'claude-1',
            leadRevision: 1,
        })
        expect(rows(database, 'EVENT#').filter(event => event.type === 'session.lead.changed')).toHaveLength(1)
    })

    it('keeps an explicitly addressed message with its recipient after the lead changes', async () => {
        await bind('codex-1')
        accepted(await sessionCommand(
            command(
                'promote',
                {
                    kind: 'promote',
                    participantId: 'codex-1',
                    expectedLeadRevision: 0,
                },
            ),
            USER_ID,
        ))

        const native = await service.submit(submit('message-1', 'lixpi'), USER_ID)
        const missing = await service.submit(submit('message-2', 'nobody'), USER_ID)

        expect(native).toMatchObject({
            status: 'accepted',
            recipientParticipantId: 'lixpi',
        })
        expect(rows(database, 'QUEUED#')).toHaveLength(1)
        expect(ports.dispatchScheduled).toHaveBeenCalledTimes(2)
        expect(missing).toMatchObject({
            status: 'rejected',
            error: { code: 'CONVERSATION_PARTICIPANT_UNAVAILABLE' },
        })
    })

    // =========================================================================
    // REQUEST VALIDATION
    // =========================================================================

    it('validates session commands field by field before admission', () => {
        const protocol = new ConversationProtocol()
        const parse = (payload: Record<string, unknown>) => protocol.parse(
            'session',
            {
                protocolVersion: 1,
                workspaceId: WORKSPACE_ID,
                conversationAssetId: 'conversation-1',
                commandId: 'command-1',
                sessionGeneration: 1,
                command: payload,
            },
        )

        expect(parse({
            kind: 'reconnect',
            participantId: 'codex-1',
            taskId: 'task-1',
            attemptId: 'attempt-1',
        }).command.kind).toBe('reconnect')
        const requestChild = {
            kind: 'request-child',
            parentParticipantId: 'lixpi',
            childParticipantId: 'codex-1',
            harness: 'codex',
            displayName: 'Codex',
            runnerId: 'runner-1',
        }
        expect(() => parse(requestChild)).toThrow('INVALID_CONVERSATION_SESSION_COMMAND')
        expect(parse({
            ...requestChild,
            profileId: 'codex-profile',
        }).command).toMatchObject({
            runnerId: 'runner-1',
            profileId: 'codex-profile',
        })
        const fileGrant = {
            resourceId: 'project',
            revision: 'v1',
            access: 'read-only',
        }
        const childWithFiles = {
            ...requestChild,
            profileId: 'codex-profile',
            expectedAuthMode: 'customer-sign-in',
            fileGrants: [fileGrant],
        }
        expect(parse(childWithFiles).command).toMatchObject(childWithFiles)

        for (const change of [
            { fileGrants: [{
                ...fileGrant,
                hostPath: '/private/file',
            }] },
            { fileGrants: [{
                ...fileGrant,
                access: 'write',
            }] },
            { fileGrants: [fileGrant, fileGrant] },
            {
                runnerId: undefined,
                profileId: undefined,
            },
        ])
            expect(() => parse({
                ...childWithFiles,
                ...change,
            })).toThrow('INVALID_CONVERSATION_SESSION_COMMAND')

        expect(() => parse({
            ...childWithFiles,
            expectedAuthMode: 'preferred',
        })).toThrow()

        expect(() => parse({ kind: 'launch' })).toThrow('INVALID_CONVERSATION_SESSION_COMMAND')
        expect(() => parse({
            kind: 'promote',
            participantId: 'codex-1',
        })).toThrow('INVALID_CONVERSATION_SESSION_COMMAND')
        expect(() => parse({
            kind: 'terminate',
            reason: 'done',
        })).toThrow('UNKNOWN_CONVERSATION_FIELD')
        expect(() => parse({
            kind: 'request-child',
            parentParticipantId: 'lixpi',
            childParticipantId: 'x-1',
            harness: 'shell',
            displayName: 'X',
        })).toThrow('INVALID_CONVERSATION_SESSION_COMMAND')
        expect(() => parse({
            kind: 'steer',
            participantId: 'codex-1',
            instruction: ' ',
        })).toThrow('INVALID_CONVERSATION_SESSION_COMMAND')
        expect(() => protocol.parse(
            'activity',
            {
                protocolVersion: 1,
                workspaceId: WORKSPACE_ID,
                conversationAssetId: 'conversation-1',
                cursor: 'SESSION_COMMAND#1',
            },
        )).toThrow('INVALID_CONVERSATION_CURSOR')
    })
})
