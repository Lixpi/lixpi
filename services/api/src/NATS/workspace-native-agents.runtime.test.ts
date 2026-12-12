import { err as debugError } from '@lixpi/debug-tools'
import { randomUUID } from 'node:crypto'
import { setTimeout } from 'node:timers/promises'
import {
    expect,
    it,
} from 'vitest'
import {
    CONVERSATION_DEFAULT_PARTICIPANT_ID,
    NATS_SUBJECTS,
    type ConversationAcknowledgement,
    type ConversationCommandBase,
    type ConversationEvent,
    type ConversationNativeAgentActivityPage,
    type ConversationNativeAgentTreePage,
    type ConversationParticipant,
    type ConversationParticipantsPage,
    type ConversationReplay,
    type ConversationSessionAcknowledgement,
    type ConversationSessionCommand,
    type ConversationSessionStatus,
    type ConversationSnapshot,
    type WorkspaceAgentConfigurationResult,
    type WorkspaceAgentConfigurationState,
} from '@lixpi/constants'
import {
    connectAgentProofClient,
    createShelbyLocalProofWorkspace,
    readShelbyLocalProofIdentity,
} from './live-agent-session-local-fixture.ts'

const subjects = NATS_SUBJECTS.CONVERSATION_SUBJECTS
const workspaceSubjects = NATS_SUBJECTS.WORKSPACE_SUBJECTS
const configurationSubjects = workspaceSubjects.AGENT_CONFIGURATION
const pollMs = 500
const bindingWaitMs = 60_000
const observationWaitMs = 120_000
type Request = Awaited<ReturnType<typeof connectAgentProofClient>>['request']

const waitFor = async <Value>(
    description: string,
    read: () => Promise<Value | undefined>,
    timeout = bindingWaitMs,
): Promise<Value> => {
    const deadline = Date.now() + timeout

    do {
        const value = await read()

        if (value !== undefined)
            return value

        await setTimeout(pollMs)
    } while (Date.now() < deadline)

    throw new Error(`Timed out waiting for ${description}.`)
}

const changeNativeMode = async (
    request: Request,
    workspaceId: string,
    enabled: boolean,
): Promise<WorkspaceAgentConfigurationState> => {
    const current = await request<WorkspaceAgentConfigurationState>(configurationSubjects.GET, { workspaceId })
    const result = await request<WorkspaceAgentConfigurationResult>(configurationSubjects.UPDATE, {
        workspaceId,
        expectedRevision: current.revision,
        settings: {
            ...current.applied.settings,
            nativeSubagents: {
                ...current.applied.settings.nativeSubagents,
                codex: enabled,
            },
        },
    }, 30_000)

    if (
        result.status === 'rejected'
        || result.status === 'decision-required'
    )
        throw new Error(`The idle native mode change returned ${result.reason ?? result.status}.`)

    return await waitFor(`the Codex setting to apply (${enabled ? 'on' : 'off'})`, async () => {
        const state = await request<WorkspaceAgentConfigurationState>(configurationSubjects.GET, { workspaceId })

        return !state.pending
            && state.applied.settings.nativeSubagents.codex === enabled
            ? state
            : undefined
    })
}

const waitForCodexMode = async (
    request: Request,
    address: ConversationCommandBase,
    participantId: string,
    mode: 'native-allowed' | 'managed-only',
): Promise<ConversationParticipant> => await waitFor(`the Codex participant to report ${mode}`, async () => {
    const { participants } = await request<ConversationParticipantsPage>(subjects.SESSION_PARTICIPANTS, address)
    const participant = participants.find(item => item.participantId === participantId)

    if (participant?.state === 'terminated')
        throw new Error(`The Codex participant terminated (${participant.launchReason ?? participant.state}).`)

    return participant?.state === 'available'
        && participant.nativeDelegation?.effectiveMode === mode
        ? participant
        : undefined
})

const diagnosticTextLimit = 300
const diagnosticEventLimit = 25
const diagnosticMessageLimit = 5
const diagnosticTaskLimit = 10

type NativeObservationTrace = {
    submission?: {
        status: 'accepted' | 'duplicate'
        turnId: string
        eventSeq: number
        projectionPending: boolean
        recipientMatches: boolean
    }
}

const bounded = (value: string | undefined): string | undefined => value?.slice(0, diagnosticTextLimit)

const settled = <Value, Summary>(
    result: PromiseSettledResult<Value>,
    summarize: (value: Value) => Summary,
): Summary | { unavailable: true } => result.status === 'fulfilled' ? summarize(result.value) : { unavailable: true }

// Only public state and reason codes. Payload bodies and message text are never copied from events.
const summarizeEvent = (event: ConversationEvent): Record<string, unknown> | undefined => {
    switch (event.type) {
        case 'session.attempt.changed':
            return {
                type: event.type,
                eventSeq: event.eventSeq,
                state: event.payload.state,
                terminationReason: event.payload.terminationReason,
            }
        case 'session.delivery.routed':
            return {
                type: event.type,
                eventSeq: event.eventSeq,
                transport: event.payload.transport,
                reason: bounded(event.payload.reason),
            }
        case 'session.delivery.processing-failed':
            return {
                type: event.type,
                eventSeq: event.eventSeq,
            }
        case 'run.state':
            return {
                type: event.type,
                eventSeq: event.eventSeq,
                state: event.payload.state,
                errorCode: event.payload.error?.code,
            }
        case 'queue.state':
            return {
                type: event.type,
                eventSeq: event.eventSeq,
                paused: event.payload.paused,
                queued: event.payload.turnIds.length,
            }
        case 'message.accepted':
            return {
                type: event.type,
                eventSeq: event.eventSeq,
                status: event.payload.status,
            }
        case 'native.child.changed':
            return {
                type: event.type,
                eventSeq: event.eventSeq,
                state: event.payload.state,
            }
        default:
            return undefined
    }
}

// Runs before cleanup deletes the evidence. It never throws, so it cannot hide the original failure.
const reportNativeObservationFailure = async (
    request: Request,
    address: ConversationCommandBase,
    participant: ConversationParticipant,
    chat: ConversationSnapshot,
    trace: NativeObservationTrace,
): Promise<void> => {
    try {
        const [
            status,
            participants,
            snapshot,
            replay,
            tree,
        ] = await Promise.allSettled([
            request<ConversationSessionStatus>(subjects.SESSION_STATUS, address),
            request<ConversationParticipantsPage>(subjects.SESSION_PARTICIPANTS, address),
            request<ConversationSnapshot>(subjects.GET, address),
            request<ConversationReplay>(subjects.REPLAY, {
                ...address,
                afterEventSeq: chat.eventSeq,
                limit: 100,
            }),
            request<ConversationNativeAgentTreePage>(subjects.SESSION_ACTIVITY, {
                ...address,
                sessionGeneration: participant.sessionGeneration,
                view: 'native-agents',
            }),
        ])
        const turnId = trace.submission?.turnId
        const diagnostics = {
            submission: trace.submission ?? 'not-accepted',
            session: settled(status, value => ({
                lifecycle: value.lifecycle,
                sessionGeneration: value.sessionGeneration,
                recovery: value.recovery && {
                    state: value.recovery.state,
                    reason: bounded(value.recovery.reason),
                },
                outstandingTasks: value.outstandingTasks.slice(0, diagnosticTaskLimit).map(task => ({
                    state: task.state,
                    assignedToProofParticipant: task.assigneeParticipantId === participant.participantId,
                    hasAttempt: task.currentAttemptId !== undefined,
                })),
                hasMoreTasks: value.hasMoreTasks,
            })),
            participant: settled(participants, value => {
                const current = value.participants.find(item => item.participantId === participant.participantId)

                return current && {
                    state: current.state,
                    launchReason: bounded(current.launchReason),
                    effectiveMode: current.nativeDelegation?.effectiveMode,
                    observation: current.nativeDelegation?.observation,
                    executing: current.execution !== undefined,
                }
            }),
            conversation: settled(snapshot, value => ({
                run: value.run && {
                    state: value.run.state,
                    isSubmittedTurn: value.run.turnId === turnId,
                    error: value.run.error && {
                        code: value.run.error.code,
                        message: bounded(value.run.error.message),
                    },
                },
                queuePaused: value.queuePaused,
                queuedTurns: value.queuedTurns.map(turn => ({
                    state: turn.state,
                    isSubmittedTurn: turn.turnId === turnId,
                })),
                messages: value.messages.slice(-diagnosticMessageLimit).map(message => ({
                    role: message.role,
                    complete: message.complete,
                    fromProofParticipant: message.participantId === participant.participantId,
                    failure: message.failure && {
                        code: message.failure.code,
                        message: bounded(message.failure.message),
                    },
                    text: message.role === 'assistant' ? bounded(message.text) : undefined,
                })),
            })),
            replay: settled(replay, value => ({
                hasMore: value.hasMore,
                snapshotRequired: value.snapshotRequired,
                events: value.events
                    .map(summarizeEvent)
                    .filter(summary => summary !== undefined)
                    .slice(-diagnosticEventLimit),
            })),
            nativeAgents: settled(tree, value => ({
                count: value.items.length,
                hasMore: value.cursor !== undefined,
                items: value.items.slice(0, diagnosticTaskLimit).map(item => ({
                    state: item.state,
                    origin: item.origin,
                    ofProofParticipant: item.parentParticipantId === participant.participantId,
                })),
            })),
        }
        debugError(`Native child observation diagnostics ${JSON.stringify(diagnostics)}`)
    } catch {
        // Diagnostics are best effort and must not replace the original failure.
    }
}

const verifyNativeObservation = async (
    request: Request,
    address: ConversationCommandBase,
    participant: ConversationParticipant,
    chat: ConversationSnapshot,
    trace: NativeObservationTrace,
): Promise<void> => {
    const marker = `NATIVE-CHILD-${randomUUID()}`
    const submission = await request<ConversationAcknowledgement>(subjects.SUBMIT, {
        ...address,
        clientMessageId: randomUUID(),
        settingsRevision: chat.settingsRevision,
        recipientParticipantId: participant.participantId,
        references: [],
        fragment: {
            type: 'aiUserMessage',
            content: [{
                type: 'paragraph',
                content: [{
                    type: 'text',
                    text: `Use the Codex native subagent tool to start one child. Ask the child to reply with exactly ${marker}, without using tools or files. Wait for its reply and repeat the text.`,
                }],
            }],
        },
    })

    if (submission.status === 'rejected')
        throw new Error(`The native child prompt was rejected (${submission.error.code}).`)

    trace.submission = {
        status: submission.status,
        turnId: submission.turnId,
        eventSeq: submission.eventSeq,
        projectionPending: submission.projectionPending,
        recipientMatches: submission.recipientParticipantId === participant.participantId,
    }
    expect(trace.submission.recipientMatches).toBe(true)
    const activityScope = {
        ...address,
        sessionGeneration: participant.sessionGeneration,
    }
    const deadline = Date.now() + observationWaitMs
    const child = await waitFor('one observed Codex native child', async () => {
        const tree = await request<ConversationNativeAgentTreePage>(subjects.SESSION_ACTIVITY, {
            ...activityScope,
            view: 'native-agents',
        })
        const matching = tree.items.filter(item => item.parentParticipantId === participant.participantId)

        if (!matching.length)
            return undefined

        expect(matching).toHaveLength(1)
        expect(tree.cursor).toBeUndefined()

        return matching[0]
    }, deadline - Date.now())
    expect(child).toMatchObject({
        origin: 'harness-native',
        harness: 'codex',
        sessionGeneration: participant.sessionGeneration,
        parentParticipantId: participant.participantId,
    })
    expect(child.parentAttemptId).toBeTruthy()
    expect(child.observationId).toMatch(/^na-[a-f0-9]{64}$/u)

    const detail = await waitFor('the observed child’s visible result', async () => {
        const page = await request<ConversationNativeAgentActivityPage>(subjects.SESSION_ACTIVITY, {
            ...activityScope,
            view: 'native-agent-activity',
            observationId: child.observationId,
            limit: 100,
        })
        const result = page.items.find(item => item.kind === 'message' && item.role === 'assistant' && item.text.includes(marker))

        if (
            !result
            && page.cursor
        )
            throw new Error('The one-child proof produced more than one activity page before the visible result.')

        return result
    }, deadline - Date.now())
    expect(detail).toMatchObject({
        observationId: child.observationId,
        parentAttemptId: child.parentAttemptId,
    })

    await waitFor('the native child’s terminal state', async () => {
        const tree = await request<ConversationNativeAgentTreePage>(subjects.SESSION_ACTIVITY, {
            ...activityScope,
            view: 'native-agents',
        })
        const observed = tree.items.find(item => item.observationId === child.observationId)

        if (
            observed?.state === 'failed'
            || observed?.state === 'stopped'
        )
            throw new Error(`The observed native child ended as ${observed.state}.`)

        return observed?.state === 'completed' ? observed : undefined
    }, deadline - Date.now())
    const replay = await request<ConversationReplay>(subjects.REPLAY, {
        ...address,
        afterEventSeq: chat.eventSeq,
        limit: 100,
    })
    expect(replay.events).toContainEqual(expect.objectContaining({
        type: 'session.attempt.changed',
        payload: expect.objectContaining({
            participantId: participant.participantId,
            attemptId: child.parentAttemptId,
        }),
    }))

    const { participants } = await request<ConversationParticipantsPage>(subjects.SESSION_PARTICIPANTS, address)
    expect(participants.map(item => item.participantId).sort()).toEqual([
        CONVERSATION_DEFAULT_PARTICIPANT_ID,
        participant.participantId,
    ].sort())
}

const runProof = async (useInference: boolean): Promise<void> => {
    const identity = await readShelbyLocalProofIdentity()
    const {
        request,
        close,
    } = await connectAgentProofClient(identity)
    let workspaceId: string | undefined
    let scope: ConversationCommandBase | undefined
    let runError: unknown

    const status = async (address: ConversationCommandBase): Promise<ConversationSessionStatus> => await request(subjects.SESSION_STATUS, address)
    const command = async (address: ConversationCommandBase, action: ConversationSessionCommand): Promise<void> => {
        const session = await status(address)
        const result = await request<ConversationSessionAcknowledgement>(subjects.SESSION_COMMAND, {
            ...address,
            sessionGeneration: session.sessionGeneration,
            commandId: randomUUID(),
            command: action,
        })

        if (result.status === 'rejected')
            throw new Error(`${action.kind} was rejected (${result.error.code}).`)
    }

    try {
        workspaceId = (await createShelbyLocalProofWorkspace(request)).workspaceId
        await changeNativeMode(request, workspaceId, true)
        const chat = await request<ConversationSnapshot>(subjects.CREATE, {
            protocolVersion: 1,
            workspaceId,
            clientConversationId: randomUUID(),
        })
        const address = {
            protocolVersion: 1,
            workspaceId,
            conversationAssetId: chat.conversationAssetId,
        } as const
        scope = address
        const {
            runnerId,
            profileId,
        } = await waitFor('one available customer-sign-in Codex launch profile', async () => {
            const available = await status(address)
            const candidates = available.launchChoices?.filter(choice => choice.harness === 'codex'
                && choice.location === 'customer'
                && choice.authMode === 'customer-sign-in') ?? []

            if (candidates.length > 1)
                throw new Error('The disposable chat has more than one eligible customer-sign-in Codex launch profile.')

            return candidates[0]
        })
        const participantId = randomUUID()
        await command(address, {
            kind: 'request-child',
            parentParticipantId: CONVERSATION_DEFAULT_PARTICIPANT_ID,
            childParticipantId: participantId,
            displayName: 'Codex native mode proof',
            harness: 'codex',
            runnerId,
            profileId,
            expectedAuthMode: 'customer-sign-in',
            fileGrants: [],
        })
        const enabled = await waitForCodexMode(request, address, participantId, 'native-allowed')
        expect(enabled.nativeDelegation?.control).toBe('supported')
        expect(enabled.execution).toBeUndefined()

        if (useInference) {
            expect(enabled.nativeDelegation?.observation).toBe('supported')
            const trace: NativeObservationTrace = {}

            try {
                await verifyNativeObservation(request, address, enabled, chat, trace)
            } catch (error) {
                await reportNativeObservationFailure(request, address, enabled, chat, trace)

                throw error
            }

            return
        }

        await changeNativeMode(request, workspaceId, false)
        const disabled = await waitForCodexMode(request, address, participantId, 'managed-only')
        expect(disabled).toMatchObject({
            participantId: enabled.participantId,
            sessionGeneration: enabled.sessionGeneration,
            createdAt: enabled.createdAt,
            nativeDelegation: { control: 'supported' },
        })
        expect(disabled.execution).toBeUndefined()
        const snapshot = await request<ConversationSnapshot>(subjects.GET, address)
        expect(snapshot.messages).toEqual([])
        expect(snapshot.queuedTurns).toEqual([])
        expect(snapshot.run).toBeUndefined()
        expect((await status(address)).outstandingTasks).toEqual([])
    } catch (error) {
        runError = error

        throw error
    } finally {
        try {
            if (scope) {
                const address = scope
                await command(address, { kind: 'clear' })
                await waitFor('the disposable session to clear', async () => (await status(address)).lifecycle === 'cleared' ? true : undefined)
            }

            if (workspaceId) {
                const { deletedWorkspaceIds } = await request<{ deletedWorkspaceIds: string[] }>(workspaceSubjects.DELETE_WORKSPACE, { workspaceId })
                expect(deletedWorkspaceIds).toEqual([workspaceId])
            }
        } catch (error) {
            const description = `Could not confirm cleanup for workspace ${workspaceId ?? 'unknown'} and chat ${scope?.conversationAssetId ?? 'none'}.`

            if (runError)
                throw new AggregateError([runError, error], description)

            throw new Error(description, { cause: error })
        } finally {
            await close()
        }
    }
}

it.runIf(process.env.LIXPI_WORKSPACE_NATIVE_AGENTS_RUNTIME_TEST === 'true')('restarts an idle Codex participant with native subagents off without submitting work', async () => await runProof(false), 480_000)

it.runIf(process.env.LIXPI_WORKSPACE_NATIVE_AGENTS_INFERENCE_TEST === 'true')('reads a real Codex native child and its visible result through the activity API', async () => await runProof(true), 540_000)
