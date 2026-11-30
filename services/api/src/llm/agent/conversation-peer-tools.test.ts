import {
    beforeEach,
    describe,
    expect,
    it,
} from 'vitest'
import {
    createConversationSettings,
    type ConversationParticipant,
    type ConversationParticipantExecution,
    type ConversationSessionCommandRecord,
    type ConversationTask,
    type ConversationTaskAttempt,
} from '@lixpi/constants'
import { createConversationPeerTools } from './conversation-peer-tools.ts'
import {
    ConversationRepository,
    conversationPartition,
    conversationSessionKeys,
    type ConversationMeta,
    type ConversationStoredSessionIntent,
} from './conversation-repository.ts'
import { ConversationSessionService } from './conversation-session.ts'
import { AtomicConversationTestDatabase } from './conversation-test-support.ts'

type Database = ConstructorParameters<typeof ConversationRepository>[0]

const USER_ID = 'user-1'
const GENERATION = 2
const NOW = 10_000
const PK = conversationPartition('org-1', 'conversation-1')

const DELEGATOR = 'codex-a'
const ASSIGNEE = 'claude-b'
const BYSTANDER = 'custom-c'
const DEPARTED = 'custom-d'

const meta = (): ConversationMeta => ({
    protocolVersion: 1,
    organizationId: 'org-1',
    workspaceId: 'workspace-1',
    conversationAssetId: 'conversation-1',
    ownerUserId: USER_ID,
    creationHash: 'creation',
    title: 'Conversation',
    activated: true,
    revision: 1,
    settings: createConversationSettings(),
    settingsRevision: 1,
    queueRevision: 1,
    queuePaused: false,
    commandSeq: 0,
    eventSeq: 0,
    projectedCommandSeq: 0,
    documentRevision: 0,
    epoch: 0,
    checkpointNamespace: 'root',
    sessionGeneration: GENERATION,
    createdAt: 1000,
    updatedAt: 1000,
})

const participant = (
    participantId: string,
    state: ConversationParticipant['state'] = 'available',
): ConversationParticipant => ({
    participantId,
    harness: 'codex',
    displayName: participantId,
    state,
    sessionGeneration: GENERATION,
    createdAt: 1000,
    updatedAt: 1000,
})

const task = (overrides: Partial<ConversationTask> & Pick<ConversationTask, 'taskId' | 'state'>): ConversationTask => ({
    sessionGeneration: GENERATION,
    assigneeParticipantId: ASSIGNEE,
    delegatorParticipantId: DELEGATOR,
    commandId: `delegate-${overrides.taskId}`,
    instruction: `Work on ${overrides.taskId}`,
    createdAt: 1000,
    updatedAt: 1000,
    ...overrides,
})

const attempt = (
    taskId: string,
    attemptId: string,
    overrides: Partial<ConversationTaskAttempt> = {},
): ConversationTaskAttempt => ({
    taskId,
    attemptId,
    participantId: ASSIGNEE,
    sessionGeneration: GENERATION,
    state: 'failed',
    createdAt: 1000,
    updatedAt: 1000,
    ...overrides,
})

// =============================================================================
// SESSION-WIDE PEER TOOLS
// =============================================================================

describe('conversation peer tools', () => {
    let database: AtomicConversationTestDatabase
    let repository: ConversationRepository
    let sessions: ConversationSessionService
    let callSeq: number

    const seed = async (rows: [string, object][]): Promise<void> => {
        for (const [sk, row] of rows)
            database.rows.set(
                `${PK}|${sk}`,
                {
                    ...structuredClone(row),
                    pk: PK,
                    sk,
                },
            )
    }

    const stored = <T>(prefix: string): T[] => [...database.rows.values()].filter(
        row => String(row.sk).startsWith(prefix),
    ) as T[]

    // The tools for one participant. Its identity comes from the scope the
    // runtime supplies, and every command is admitted for that actor.
    const toolsFor = (
        participantId: string,
        sessionGeneration = GENERATION,
    ) => {
        const tools = createConversationPeerTools(
            repository,
            {
                current: async () => ({
                    partition: PK,
                    sessionGeneration,
                    participantId,
                    origin: `attempt-of-${participantId}`,
                }),
                callId: () => `call-${++callSeq}`,
                command: async (
                    commandId,
                    command,
                    generation,
                ) =>
                    await sessions.command(
                        {
                            protocolVersion: 1,
                            workspaceId: 'workspace-1',
                            conversationAssetId: 'conversation-1',
                            commandId,
                            sessionGeneration: generation,
                            command,
                        },
                        {
                            kind: 'participant',
                            participantId,
                            userId: USER_ID,
                        },
                    ),
            },
        )

        return async (
            name: string,
            input: Record<string, unknown>,
        ): Promise<Record<string, unknown>> => {
            const tool = tools.find(entry => entry.name === name)

            if (!tool)
                throw new Error(`Missing tool ${name}`)

            return await tool.execute(input)
        }
    }

    beforeEach(async () => {
        database = new AtomicConversationTestDatabase()
        database.pageSize = 2
        repository = new ConversationRepository(
            database as unknown as Database,
            'Conversations',
        )
        callSeq = 0
        sessions = new ConversationSessionService(
            repository,
            {
                load: async () => ({
                    meta: (await repository.read<ConversationMeta>(PK, 'META'))!,
                    pk: PK,
                    fences: [],
                }),
                publish: async () => {},
                dispatchScheduled: () => {},
                now: () => NOW,
            },
        )

        await seed([
            ['META', meta()],
            ...[DELEGATOR, ASSIGNEE, BYSTANDER].map(
                id => [conversationSessionKeys.participant(id), participant(id)] as [string, object],
            ),
            [conversationSessionKeys.participant(DEPARTED), participant(DEPARTED, 'terminated')],
            [conversationSessionKeys.task('task-open'), task({
                taskId: 'task-open',
                state: 'running',
                currentAttemptId: 'attempt-open',
            })],
            [conversationSessionKeys.attempt('task-open', 'attempt-open'), attempt(
                'task-open',
                'attempt-open',
                { state: 'running' },
            )],
            [conversationSessionKeys.execution(ASSIGNEE), {
                participantId: ASSIGNEE,
                sessionGeneration: GENERATION,
                ownershipEpoch: 1,
                revision: 1,
                ownerId: 'owner-b',
                activeAttemptId: 'attempt-open',
                activeTaskId: 'task-open',
                leaseExpiresAt: NOW + 60_000,
                updatedAt: 1000,
            } satisfies ConversationParticipantExecution],
            [conversationSessionKeys.task('task-failed'), task({
                taskId: 'task-failed',
                state: 'failed',
                currentAttemptId: 'attempt-failed',
                instruction: 'Summarize the billing export',
            })],
            [conversationSessionKeys.attempt('task-failed', 'attempt-failed'), attempt('task-failed', 'attempt-failed')],
            [conversationSessionKeys.task('task-done'), task({
                taskId: 'task-done',
                state: 'completed',
                delegatorParticipantId: BYSTANDER,
                assigneeParticipantId: DELEGATOR,
            })],
            [conversationSessionKeys.task('task-stale'), task({
                taskId: 'task-stale',
                state: 'running',
                sessionGeneration: GENERATION - 1,
            })],
        ])
    })

    it('lets only the independent reviewer revise the band, recording the reason before retry', async () => {
        const request = {
            taskRef: 'task-failed',
            evaluatorId: BYSTANDER,
            reason: 'The integration failure spans two components.',
        }
        expect(await toolsFor(DELEGATOR)('request_task_tier_review', request)).toMatchObject({ status: 'requested' })
        const reviewed = await repository.read<ConversationTask>(PK, conversationSessionKeys.task('task-failed'))
        expect(reviewed?.state).toBe('awaiting-review')
        const decision = {
            taskRef: 'task-failed',
            reviewCommandId: reviewed!.tierReview!.commandId,
            tierBand: {
                minTierId: 'terra',
                maxTierId: 'sol',
            },
            reason: 'The adapter and session state need coordinated changes.',
        }
        expect(await toolsFor(ASSIGNEE)('resolve_task_tier_review', decision)).toMatchObject({ status: 'rejected' })
        expect(await toolsFor(BYSTANDER)('resolve_task_tier_review', decision)).toMatchObject({ status: 'requested' })
        expect(await repository.read<ConversationTask>(PK, conversationSessionKeys.task('task-failed'))).toMatchObject({
            state: 'failed',
            minTierId: 'terra',
            maxTierId: 'sol',
            classificationReason: decision.reason,
        })
    })


    it('rejects a direct claim above the upper bound and fences a successful in-band pickup', async () => {
        const taskId = 'queued-work'
        const key = `PARTICIPANT_BINDING#${GENERATION}#${BYSTANDER}`
        const binding = {
            userId: USER_ID,
            participantId: BYSTANDER,
            sessionGeneration: GENERATION,
            runnerId: 'runner-1',
            profileId: 'profile-1',
            instanceId: 'host-proof',
            leaseExpiresAt: NOW + 1000,
        }
        await seed([
            [conversationSessionKeys.task(taskId), task({
                taskId,
                state: 'accepted',
                minTierId: 'terra',
                maxTierId: 'sol',
            })],
            [key, {
                ...binding,
                modelClass: 'astra',
            }],
        ])
        const invoke = toolsFor(BYSTANDER)
        expect(await invoke('claim_session_task', { taskRef: taskId })).toMatchObject({
            status: 'rejected',
            error: { code: 'CONVERSATION_TASK_TIER_INELIGIBLE' },
        })
        await seed([[key, {
            ...binding,
            modelClass: 'sol',
        }]])
        expect(await invoke('claim_session_task', { taskRef: taskId })).toMatchObject({ status: 'accepted' })
        expect(await repository.read<ConversationTask>(PK, conversationSessionKeys.task(taskId))).toMatchObject({
            assigneeParticipantId: BYSTANDER,
            claimedByParticipantId: BYSTANDER,
            eligibleFromIntentSeq: 1,
        })
    })


    describe('list_session_work', () => {
        it('lists every task in the current generation whoever assigned it', async () => {
            const result = await toolsFor(BYSTANDER)('list_session_work', { limit: 25 })
            const tasks = result.tasks as Record<string, unknown>[]

            expect(tasks.map(row => row.taskRef)).toEqual([
                'task-done',
                'task-failed',
                'task-open',
            ])
            expect(tasks.find(row => row.taskRef === 'task-done')).toMatchObject({
                delegatorRef: BYSTANDER,
                participantRef: DELEGATOR,
                delegatedByYou: true,
                assignedToYou: false,
            })
            expect(result.participants).toEqual(expect.arrayContaining([
                expect.objectContaining({
                    participantRef: BYSTANDER,
                    you: true,
                }),
            ]))
            expect((result.participants as Record<string, unknown>[]).map(row => row.participantRef)).not.toContain(DEPARTED)
            expect(result).not.toHaveProperty('cursor')
        })

        it('pages with a cursor and lists participants only on the first page', async () => {
            const list = toolsFor(BYSTANDER)
            const seen: unknown[] = []
            let cursor: string | undefined
            let pages = 0

            do {
                const page = await list(
                    'list_session_work',
                    {
                        limit: 1,
                        ...(cursor ? { cursor } : {}),
                    },
                )

                expect(Boolean(page.participants)).toBe(pages === 0)
                seen.push(...(page.tasks as Record<string, unknown>[]).map(row => row.taskRef))
                cursor = page.cursor as string | undefined
                pages++
            } while (
                cursor
                && pages < 10
            )

            expect(seen).toEqual([
                'task-done',
                'task-failed',
                'task-open',
            ])
        })

        it('searches instructions and filters by state, assignee and assigner', async () => {
            const list = toolsFor(DELEGATOR)
            const refs = async (input: Record<string, unknown>) =>
                ((await list('list_session_work', input)).tasks as Record<string, unknown>[]).map(row => row.taskRef)

            expect(await refs({ query: 'BILLING' })).toEqual(['task-failed'])
            expect(await refs({ state: 'running' })).toEqual(['task-open'])
            expect(await refs({ participantRef: DELEGATOR })).toEqual(['task-done'])
            expect(await refs({ delegatorRef: DELEGATOR })).toEqual([
                'task-failed',
                'task-open',
            ])
        })

        it('rejects unknown arguments instead of trusting them', async () => void (await expect(toolsFor(BYSTANDER)('list_session_work', { participantId: DELEGATOR })).rejects.toThrow('CONVERSATION_PEER_TOOL_ARGUMENTS_INVALID')))
    })

    describe('steer_session_task', () => {
        it('lets the assigning participant correct a running task without leading', async () => {
            const result = await toolsFor(DELEGATOR)(
                'steer_session_task',
                {
                    taskRef: 'task-open',
                    instruction: 'Only check the summary table.',
                },
            )

            expect(result).toEqual({
                status: 'requested',
                taskRef: 'task-open',
                participantRef: ASSIGNEE,
            })
            expect(stored<ConversationStoredSessionIntent>('SESSION_INTENT#')).toEqual([expect.objectContaining({
                kind: 'interrupt',
                participantId: ASSIGNEE,
                taskId: 'task-open',
                attemptId: 'attempt-open',
                correction: true,
            })])
            expect(stored<ConversationSessionCommandRecord>('SESSION_COMMAND#')[0]).toMatchObject({
                actor: {
                    kind: 'participant',
                    participantId: DELEGATOR,
                },
                command: {
                    kind: 'steer',
                    instruction: 'Only check the summary table.',
                },
            })
        })

        it('refuses a participant that neither assigned the task nor leads', async () => {
            const result = await toolsFor(BYSTANDER)(
                'steer_session_task',
                {
                    taskRef: 'task-open',
                    instruction: 'Do something else.',
                },
            )

            expect(result).toMatchObject({
                status: 'rejected',
                error: { code: 'CONVERSATION_LEAD_REQUIRED' },
            })
            expect(stored('SESSION_INTENT#')).toHaveLength(0)
        })

        it('refuses a task that is no longer running', async () => {
            expect(await toolsFor(DELEGATOR)(
                'steer_session_task',
                {
                    taskRef: 'task-failed',
                    instruction: 'Try again.',
                },
            )).toMatchObject({
                status: 'rejected',
                error: { code: 'CONVERSATION_TASK_UNAVAILABLE' },
            })
        })

        it('treats a task from an earlier generation as absent', async () => {
            expect(await toolsFor(DELEGATOR)(
                'steer_session_task',
                {
                    taskRef: 'task-stale',
                    instruction: 'Try again.',
                },
            )).toEqual({ status: 'unavailable' })
        })
    })

    describe('interrupt_session_task', () => {
        it('lets any session participant stop an open task', async () => {
            expect(await toolsFor(BYSTANDER)('interrupt_session_task', { taskRef: 'task-open' })).toMatchObject({ status: 'requested' })
            expect(stored<ConversationStoredSessionIntent>('SESSION_INTENT#')).toEqual([expect.objectContaining({
                kind: 'interrupt',
                participantId: ASSIGNEE,
                taskId: 'task-open',
            })])
        })

        it('refuses a participant that has left the session', async () => {
            expect(await toolsFor(DEPARTED)('interrupt_session_task', { taskRef: 'task-open' })).toMatchObject({
                status: 'rejected',
                error: { code: 'CONVERSATION_PARTICIPANT_UNAVAILABLE' },
            })
        })

        it('still requires the lead to interrupt a participant without naming its task', async () => {
            const result = await sessions.command(
                {
                    protocolVersion: 1,
                    workspaceId: 'workspace-1',
                    conversationAssetId: 'conversation-1',
                    commandId: 'interrupt-whole-participant',
                    sessionGeneration: GENERATION,
                    command: {
                        kind: 'interrupt',
                        participantId: ASSIGNEE,
                    },
                },
                {
                    kind: 'participant',
                    participantId: BYSTANDER,
                    userId: USER_ID,
                },
            )

            expect(result).toMatchObject({
                status: 'rejected',
                error: { code: 'CONVERSATION_LEAD_REQUIRED' },
            })
        })

        it('rejects a command written for another generation', async () => {
            expect(await toolsFor(
                BYSTANDER,
                GENERATION - 1,
            )('interrupt_session_task', { taskRef: 'task-stale' })).toMatchObject({
                status: 'rejected',
                error: { code: 'STALE_CONVERSATION_SESSION' },
            })
        })
    })

    describe('retry_session_task', () => {
        it('lets any session participant start the next attempt once the previous one ended', async () => {
            expect(await toolsFor(BYSTANDER)('retry_session_task', { taskRef: 'task-failed' })).toMatchObject({ status: 'requested' })

            const retried = (await repository.read<ConversationTask>(
                PK,
                conversationSessionKeys.task('task-failed'),
            ))!
            const [record] = stored<ConversationSessionCommandRecord>('SESSION_COMMAND#')
            const [intent] = stored<ConversationStoredSessionIntent>('SESSION_INTENT#')

            expect(retried.state).toBe('accepted')
            expect(retried).not.toHaveProperty('currentAttemptId')
            expect(record).toMatchObject({
                actor: {
                    kind: 'participant',
                    participantId: BYSTANDER,
                },
                command: {
                    kind: 'retry',
                    taskId: 'task-failed',
                },
            })
            expect(intent).toMatchObject({
                kind: 'deliver-task',
                participantId: ASSIGNEE,
                taskId: 'task-failed',
                sessionCommandSeq: record.sessionCommandSeq,
                predecessorAttemptId: 'attempt-failed',
            })
        })

        it('waits while the assignee still holds the task', async () => {
            await seed([[conversationSessionKeys.execution(ASSIGNEE), {
                participantId: ASSIGNEE,
                sessionGeneration: GENERATION,
                ownershipEpoch: 2,
                revision: 2,
                activeAttemptId: 'attempt-failed',
                activeTaskId: 'task-failed',
                updatedAt: 1000,
            } satisfies ConversationParticipantExecution]])

            expect(await toolsFor(BYSTANDER)('retry_session_task', { taskRef: 'task-failed' })).toMatchObject({
                status: 'rejected',
                error: { code: 'CONVERSATION_ATTEMPT_STILL_RUNNING' },
            })
        })

        it('waits until a requested termination is confirmed', async () => {
            const key = conversationSessionKeys.attempt('task-failed', 'attempt-failed')

            await seed([[key, attempt(
                'task-failed',
                'attempt-failed',
                {
                    state: 'termination-requested',
                    terminationRequestedAt: 2000,
                },
            )]])
            expect(await toolsFor(BYSTANDER)('retry_session_task', { taskRef: 'task-failed' })).toMatchObject({ error: { code: 'CONVERSATION_ATTEMPT_STILL_RUNNING' } })

            await seed([[key, attempt(
                'task-failed',
                'attempt-failed',
                {
                    state: 'unexpectedly-terminated',
                    terminationRequestedAt: 2000,
                },
            )]])
            expect(await toolsFor(BYSTANDER)('retry_session_task', { taskRef: 'task-failed' })).toMatchObject({ error: { code: 'CONVERSATION_ATTEMPT_STILL_RUNNING' } })

            await seed([[key, attempt(
                'task-failed',
                'attempt-failed',
                {
                    state: 'unexpectedly-terminated',
                    terminationRequestedAt: 2000,
                    terminationConfirmedAt: 3000,
                },
            )]])
            expect(await toolsFor(BYSTANDER)('retry_session_task', { taskRef: 'task-failed' })).toMatchObject({ status: 'requested' })
        })

        it('refuses an attempt whose outcome is unknown', async () => {
            await seed([[conversationSessionKeys.attempt('task-failed', 'attempt-failed'), attempt(
                'task-failed',
                'attempt-failed',
                { state: 'outcome-unknown' },
            )]])

            expect(await toolsFor(BYSTANDER)('retry_session_task', { taskRef: 'task-failed' })).toMatchObject({ error: { code: 'CONVERSATION_EFFECT_OUTCOME_UNKNOWN' } })
        })

        it('refuses a participant that has left the session', async () => {
            expect(await toolsFor(DEPARTED)('retry_session_task', { taskRef: 'task-failed' })).toMatchObject({ error: { code: 'CONVERSATION_PARTICIPANT_UNAVAILABLE' } })
            expect((await repository.read<ConversationTask>(
                PK,
                conversationSessionKeys.task('task-failed'),
            ))!.state).toBe('failed')
        })

        it('admits a repeated tool call once', async () => {
            const tools = createConversationPeerTools(
                repository,
                {
                    current: async () => ({
                        partition: PK,
                        sessionGeneration: GENERATION,
                        participantId: BYSTANDER,
                        origin: 'attempt-of-bystander',
                    }),
                    callId: () => 'same-call',
                    command: async (
                        commandId,
                        command,
                        generation,
                    ) =>
                        await sessions.command(
                            {
                                protocolVersion: 1,
                                workspaceId: 'workspace-1',
                                conversationAssetId: 'conversation-1',
                                commandId,
                                sessionGeneration: generation,
                                command,
                            },
                            {
                                kind: 'participant',
                                participantId: BYSTANDER,
                                userId: USER_ID,
                            },
                        ),
                },
            )
            const retry = tools.find(entry => entry.name === 'retry_session_task')!

            expect(await retry.execute({ taskRef: 'task-failed' })).toMatchObject({ status: 'requested' })
            expect(await retry.execute({ taskRef: 'task-failed' })).toMatchObject({ status: 'requested' })
            expect(stored('SESSION_INTENT#')).toHaveLength(1)
        })
    })
})
