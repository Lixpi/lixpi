import {
    type ConversationEvent,
    type ConversationEventPayloads,
    type ConversationMessage,
    type ConversationParticipant,
    type ConversationTask,
    type ConversationTaskAttempt,
    type ConversationTaskReport,
    type ConversationTurn,
} from '@lixpi/constants'
import {
    type TransactOperation,
} from '@lixpi/dynamodb-service'
import {
    conversationDueKey,
    conversationDuePartition,
    conversationSequenceKey,
    conversationSessionKeys,
    conversationSessionState,
    type ConversationDispatch,
    type ConversationMeta,
    type ConversationRepository,
    type ConversationStoredSessionIntent,
    type ConversationStoredTurn,
    type NativeSessionWorker,
} from './conversation-repository.ts'
import {
    ConversationSessionOutbox,
    type ConversationOutboxScope,
} from './conversation-session-outbox.ts'
import {
    correctedTaskDelivery,
    correctionEvent,
    isCorrectedAttempt,
    resumeCorrectedTask,
} from './conversation-task-correction.ts'
import { ConversationDeliveryFailures } from './conversation-delivery-failures.ts'
import { conversationAttemptId } from './conversation-participant-execution.ts'

export const builtInTurnAttempt = (turn: ConversationTurn): {
    taskId: string
    attemptId: string
} => ({
    taskId: `turn-${turn.turnId}`,
    attemptId: turn.sessionRecoveryAttempt?.attemptId ?? `native-${turn.turnId}`,
})

const SUMMARY_LIMIT = 16_000

const workerResponseId = (turn: ConversationTurn): string => `${conversationSequenceKey(turn.commandSeq)}-1-response-00000`

const outcomes = {
    completed: {
        task: 'completed',
        attempt: 'completed',
    },
    failed: {
        task: 'failed',
        attempt: 'failed',
    },
    stopped: {
        task: 'cancelled',
        attempt: 'abandoned',
    },
} as const

export type ConversationNativeTaskFinish = {
    events: (meta: ConversationMeta) => ConversationEvent[]
    // Session counters the finishing transaction must advance.
    patch: (meta: ConversationMeta) => Partial<ConversationMeta>
    operations: (meta: ConversationMeta) => TransactOperation[]
}

// Ends the session task a built-in agent turn was running. The owner commits
// these rows with the turn state under its fenced lease, so the task, its
// attempt, the report and the delegator notice change together.
export class ConversationNativeTask {
    private readonly outbox: ConversationSessionOutbox

    constructor(private readonly repository: ConversationRepository) {
        this.outbox = new ConversationSessionOutbox(repository)
    }

    async start(
        pk: string,
        meta: ConversationMeta,
        turn: ConversationTurn,
        ownerId: string,
        ownershipEpoch: number,
        now: number,
    ): Promise<TransactOperation[]> {
        if (!turn.sessionTask)
            return []

        const task = await this.repository.read<ConversationTask>(
            pk,
            conversationSessionKeys.task(turn.sessionTask.taskId),
        )
        const key = conversationSessionKeys.attempt(turn.sessionTask.taskId, turn.sessionTask.attemptId)
        const attempt = await this.repository.read<ConversationTaskAttempt>(pk, key)

        if (
            task?.currentAttemptId !== turn.sessionTask.attemptId
            || !attempt
            || attempt.sessionGeneration !== conversationSessionState(meta).sessionGeneration
            || (attempt.state !== 'running' && attempt.state !== 'accepted')
        )
            throw new Error('CONVERSATION_SESSION_TASK_UNAVAILABLE')

        if (
            attempt.state === 'running'
            && attempt.ownerId === ownerId
        )
            return []

        return [
            this.repository.replace(
                pk,
                key,
                {
                    ...attempt,
                    state: 'running',
                    ownerId,
                    ownershipEpoch,
                    updatedAt: now,
                } satisfies ConversationTaskAttempt,
            ),
            this.repository.replace(
                pk,
                conversationSessionKeys.task(task.taskId),
                {
                    ...task,
                    state: 'running',
                    updatedAt: now,
                } satisfies ConversationTask,
            ),
        ]
    }

    async prepare(
        pk: string,
        scope: ConversationOutboxScope & { userId: string },
        turn: ConversationTurn,
        state: keyof typeof outcomes,
        now: number,
        transcriptPartition = pk,
        workerRunId?: string,
    ): Promise<ConversationNativeTaskFinish | undefined> {
        if (!turn.sessionTask)
            return undefined

        const task = await this.repository.read<ConversationTask>(
            pk,
            conversationSessionKeys.task(turn.sessionTask.taskId),
        )
        const attempt = await this.repository.read<ConversationTaskAttempt>(
            pk,
            conversationSessionKeys.attempt(turn.sessionTask.taskId, turn.sessionTask.attemptId),
        )

        // A repeated finish after the task already ended changes nothing.
        if (
            task?.currentAttemptId !== turn.sessionTask.attemptId
            || !attempt
            || !['accepted', 'running'].includes(task.state)
            || (attempt.state !== 'running' && !(state === 'stopped' && attempt.state === 'accepted'))
        )
            return undefined

        const outcome = outcomes[state]
        const correction = isCorrectedAttempt(task, attempt.attemptId) ? task : undefined
        const result = state === 'completed' ? (await this.summary(transcriptPartition, turn)).text : undefined
        const delivery = transcriptPartition !== pk
            && attempt.intentSeq !== undefined
            ? await this.repository.read<ConversationStoredSessionIntent>(
                pk,
                conversationSessionKeys.intent(attempt.intentSeq),
            )
            : undefined
        const summary = correction ? undefined : result
        const ended: ConversationTaskAttempt = {
            ...attempt,
            state: outcome.attempt,
            ...(correction
                && result !== undefined
                ? { provisionalSummary: result }
                : {}),
            updatedAt: now,
        }

        const events = (meta: ConversationMeta): ConversationEvent[] => {
            const base = {
                protocolVersion: 1 as const,
                workspaceId: meta.workspaceId,
                conversationAssetId: meta.conversationAssetId,
                turnId: turn.turnId,
                runId: workerRunId ?? meta.run?.runId ?? null,
                epoch: meta.epoch,
                createdAt: now,
            }
            const changed: ConversationEvent = {
                ...base,
                type: 'session.attempt.changed',
                eventSeq: meta.eventSeq + 1,
                payload: {
                    taskId: ended.taskId,
                    attemptId: ended.attemptId,
                    participantId: ended.participantId,
                    turnId: turn.turnId,
                    state: ended.state,
                },
            }

            if (correction)
                return [changed, {
                    ...base,
                    ...correctionEvent(correction, 'continuation-queued'),
                    eventSeq: meta.eventSeq + 2,
                }]

            if (summary === undefined)
                return [changed]

            return [
                changed,
                {
                    ...base,
                    type: 'session.report.completed',
                    eventSeq: meta.eventSeq + 2,
                    payload: {
                        taskId: ended.taskId,
                        attemptId: ended.attemptId,
                        reporterParticipantId: ended.participantId,
                        delegatorParticipantId: task.delegatorParticipantId,
                        reportSeq: conversationSessionState(meta).sessionReportSeq + 1,
                    },
                },
            ]
        }

        return {
            events,
            patch: meta => {
                const session = conversationSessionState(meta)

                return {
                    sessionGeneration: session.sessionGeneration,
                    sessionIntentSeq: session.sessionIntentSeq + 1,
                    sessionReportSeq: session.sessionReportSeq + (summary === undefined ? 0 : 1),
                    eventSeq: meta.eventSeq + events(meta).length,
                }
            },
            operations: meta => {
                const session = conversationSessionState(meta)
                const reportSeq = session.sessionReportSeq + 1

                return [
                    ...events(meta).map(
                        event => this.repository.put(
                            pk,
                            `EVENT#${conversationSequenceKey(event.eventSeq)}`,
                            event,
                        ),
                    ),
                    this.repository.replace(
                        pk,
                        conversationSessionKeys.task(task.taskId),
                        correction ? resumeCorrectedTask(correction, now) : {
                            ...task,
                            state: outcome.task,
                            ...(summary === undefined ? {} : { reportSeq }),
                            updatedAt: now,
                        } satisfies ConversationTask,
                    ),
                    this.repository.replace(
                        pk,
                        conversationSessionKeys.attempt(ended.taskId, ended.attemptId),
                        ended,
                    ),
                    ...(summary === undefined
                        ? []
                        : [this.repository.put(
                            pk,
                            conversationSessionKeys.report(reportSeq),
                            {
                                reportSeq,
                                taskId: task.taskId,
                                attemptId: ended.attemptId,
                                reporterParticipantId: ended.participantId,
                                delegatorParticipantId: task.delegatorParticipantId,
                                commandId: task.commandId,
                                summary,
                                createdAt: now,
                            } satisfies ConversationTaskReport,
                        )]),
                    ...(delivery ? this.outbox.dequeue(pk, delivery) : []),
                    ...this.outbox.write(
                        scope,
                        {
                            intentSeq: session.sessionIntentSeq + 1,
                            sessionGeneration: session.sessionGeneration,
                            ...(correction ? correctedTaskDelivery(correction, ended.attemptId) : {
                                kind: 'notify-delegator' as const,
                                commandId: task.commandId,
                                participantId: task.delegatorParticipantId,
                                taskId: task.taskId,
                                attemptId: ended.attemptId,
                                ...(summary === undefined ? {} : { reportSeq }),
                            }),
                            actorUserId: scope.userId,
                            state: 'pending',
                            createdAt: now,
                        },
                        now,
                    ),
                ]
            },
        }
    }

    async startWorkerMessage(
        pk: string,
        worker: NativeSessionWorker,
        ownerId: string,
        ownershipEpoch: number,
        now: number,
    ): Promise<TransactOperation[]> {
        if (!worker.sourceTurnId)
            return []

        const key = conversationSessionKeys.attempt(`turn-${worker.sourceTurnId}`, worker.attemptId ?? conversationAttemptId(worker.intentSeq))
        const attempt = await this.repository.read<ConversationTaskAttempt>(pk, key)

        if (
            attempt?.participantId !== worker.participantId
            || attempt.sessionGeneration !== worker.sessionGeneration
            || !['accepted', 'running'].includes(attempt.state)
        )
            throw new Error('CONVERSATION_SESSION_TASK_UNAVAILABLE')

        if (
            attempt.ownerId === ownerId
            && attempt.state === 'running'
        )
            return []

        return [this.repository.replace(
            pk,
            key,
            {
                ...attempt,
                state: 'running',
                ownerId,
                ownershipEpoch,
                updatedAt: now,
            } satisfies ConversationTaskAttempt,
        )]
    }

    async prepareWorkerText(
        worker: NativeSessionWorker,
        pk: string,
        meta: ConversationMeta,
        scope: ConversationOutboxScope & { userId: string },
        delta: ConversationEventPayloads['message.delta'] & Pick<ConversationMessage, 'responseMetadata'>,
        owner: {
            ownerId: string
            epoch: number
        },
        now: number,
    ): Promise<{
        event: ConversationEvent
        operations: TransactOperation[]
    } | undefined> {
        if (
            !worker.sourceTurnId
            || !delta.text
        )
            return undefined

        const attemptId = worker.attemptId ?? conversationAttemptId(worker.intentSeq)
        const [source, attempt, participant] = await Promise.all([
            this.repository.read<ConversationStoredTurn>(pk, `TURN#${worker.sourceTurnId}`),
            this.repository.read<ConversationTaskAttempt>(
                pk,
                conversationSessionKeys.attempt(`turn-${worker.sourceTurnId}`, attemptId),
            ),
            this.repository.read<ConversationParticipant>(
                pk,
                conversationSessionKeys.participant(worker.participantId),
            ),
        ])

        if (
            source?.state !== 'running'
            || source.userId !== scope.userId
            || source.recipientParticipantId !== worker.participantId
            || source.nativeWorkerUserAdmission?.participantId !== worker.participantId
            || source.nativeWorkerUserAdmission.sessionGeneration !== worker.sessionGeneration
            || attempt?.participantId !== worker.participantId
            || attempt.sessionGeneration !== worker.sessionGeneration
            || attempt.intentSeq !== worker.intentSeq
            || attempt.state !== 'running'
            || attempt.ownerId !== owner.ownerId
            || attempt.ownershipEpoch !== owner.epoch
            || participant?.state !== 'available'
        )
            return undefined

        const messageId = workerResponseId(source)
        const key = `MESSAGE#${messageId}`
        const previous = await this.repository.read<ConversationMessage>(pk, key)

        if (
            previous
            && (previous.complete || previous.nativeResponseAttemptId !== attemptId)
        )
            return undefined

        const prefix = previous?.text ?? ''
        const separator = prefix
            && delta.offset === 0
            ? '\n\n'
            : ''
        const text = (separator + delta.text).slice(
            0,
            Math.max(0, SUMMARY_LIMIT - prefix.length),
        )

        if (!text)
            return undefined

        const responseMetadata = delta.responseMetadata ?? previous?.responseMetadata
        const message: ConversationMessage = {
            messageId,
            turnId: source.turnId,
            role: 'assistant',
            text: prefix + text,
            authorLabel: participant.displayName,
            participantId: worker.participantId,
            nativeResponseAttemptId: attemptId,
            ...(responseMetadata && { responseMetadata }),
            complete: false,
            createdAt: previous?.createdAt ?? now,
        }
        const event: ConversationEvent = {
            protocolVersion: 1,
            workspaceId: meta.workspaceId,
            conversationAssetId: meta.conversationAssetId,
            turnId: source.turnId,
            runId: null,
            epoch: meta.epoch,
            eventSeq: meta.eventSeq + 1,
            createdAt: now,
            type: 'message.delta',
            payload: {
                messageId,
                text,
                offset: prefix.length,
            },
        }

        return {
            event,
            operations: [
                this.repository.replace(
                    pk,
                    key,
                    message,
                ),
                this.repository.put(
                    pk,
                    `EVENT#${conversationSequenceKey(event.eventSeq)}`,
                    event,
                ),
                ...this.workerProjection(
                    pk,
                    meta,
                    source,
                    attempt,
                    scope,
                ),
            ],
        }
    }

    async prepareWorkerMessage(
        worker: NativeSessionWorker,
        pk: string,
        meta: ConversationMeta,
        transcriptPartition: string,
        turn: ConversationTurn,
        scope: ConversationOutboxScope & { userId: string },
        state: keyof typeof outcomes,
        now: number,
        reason?: string,
    ): Promise<ConversationNativeTaskFinish | undefined> {
        if (!worker.sourceTurnId)
            return undefined

        const attemptId = worker.attemptId ?? conversationAttemptId(worker.intentSeq)
        const attemptKey = conversationSessionKeys.attempt(`turn-${worker.sourceTurnId}`, attemptId)
        const [source, attempt, delivery, participant] = await Promise.all([
            this.repository.read<ConversationTurn>(pk, `TURN#${worker.sourceTurnId}`),
            this.repository.read<ConversationTaskAttempt>(pk, attemptKey),
            this.repository.read<ConversationStoredSessionIntent>(
                pk,
                conversationSessionKeys.intent(worker.intentSeq),
            ),
            this.repository.read<ConversationParticipant>(
                pk,
                conversationSessionKeys.participant(worker.participantId),
            ),
        ])

        if (
            !attempt
            || !delivery
            || source?.state !== 'running'
            || source.recipientParticipantId !== worker.participantId
            || source.userId !== scope.userId
            || attempt.participantId !== worker.participantId
            || !['accepted', 'running'].includes(attempt.state)
        )
            return undefined

        const failure = state === 'failed' ? await new ConversationDeliveryFailures(this.repository).prepareProcessingFailure(
            pk,
            meta,
            source,
            reason ?? 'CONVERSATION_NATIVE_TURN_FAILED',
            now,
            {
                intentSeq: worker.intentSeq,
                attemptId,
            },
        ) : undefined
        const messageId = workerResponseId(source)
        const previous = await this.repository.read<ConversationMessage>(pk, `MESSAGE#${messageId}`)
        const partial = previous?.nativeResponseAttemptId === attemptId
            && !previous.complete
            ? previous
            : undefined
        const summary = state === 'completed' ? await this.summary(transcriptPartition, turn) : undefined
        const responseMetadata = summary?.responseMetadata ?? partial?.responseMetadata
        const response: ConversationMessage | undefined = summary ? {
            messageId,
            turnId: source.turnId,
            role: 'assistant',
            text: summary.text,
            authorLabel: participant?.displayName ?? worker.participantId,
            participantId: worker.participantId,
            ...(responseMetadata && { responseMetadata }),
            complete: true,
            createdAt: partial?.createdAt ?? now,
        } : partial && {
            ...partial,
            complete: true,
        }
        const next = {
            ...attempt,
            state: outcomes[state].attempt,
            updatedAt: now,
        } satisfies ConversationTaskAttempt
        const base = {
            protocolVersion: 1 as const,
            workspaceId: meta.workspaceId,
            conversationAssetId: meta.conversationAssetId,
            turnId: source.turnId,
            runId: null,
            epoch: meta.epoch,
            createdAt: now,
        }
        const events: ConversationEvent[] = [
            ...(failure ? [failure.event] : []),
            {
                ...base,
                type: 'session.attempt.changed',
                eventSeq: (failure?.event.eventSeq ?? meta.eventSeq) + 1,
                payload: {
                    taskId: next.taskId,
                    attemptId,
                    participantId: worker.participantId,
                    turnId: source.turnId,
                    state: next.state,
                },
            },
        ]

        if (response)
            events.push({
                ...base,
                type: 'message.completed',
                eventSeq: events.at(-1)!.eventSeq + 1,
                payload: response,
            })

        return {
            events: () => events,
            patch: () => ({
                eventSeq: events.at(-1)!.eventSeq,
                ...(failure && { sessionIntentSeq: failure.intentSeq }),
            }),
            operations: () => [
                ...failure?.operations ?? [],
                ...events.map(
                    event => this.repository.put(
                        pk,
                        `EVENT#${conversationSequenceKey(event.eventSeq)}`,
                        event,
                    ),
                ),
                this.repository.replace(
                    pk,
                    attemptKey,
                    next,
                ),
                this.repository.replace(
                    pk,
                    `TURN#${source.turnId}`,
                    {
                        ...source,
                        state,
                    },
                ),
                ...this.outbox.dequeue(pk, delivery),
                ...(response ? [
                    this.repository.replace(
                        pk,
                        `MESSAGE#${response.messageId}`,
                        response,
                    ),
                    ...this.workerProjection(
                        pk,
                        meta,
                        source,
                        attempt,
                        scope,
                    ),
                ] : []),
            ],
        }
    }

    private workerProjection(
        pk: string,
        meta: ConversationMeta,
        turn: ConversationTurn,
        attempt: ConversationTaskAttempt,
        scope: ConversationOutboxScope & { userId: string },
    ): TransactOperation[] {
        const job: ConversationDispatch = {
            jobId: `projection-${turn.turnId}-${attempt.attemptId}`,
            purpose: 'projection',
            projectionRevision: meta.revision + 1,
            organizationId: meta.organizationId,
            workspaceId: meta.workspaceId,
            conversationAssetId: meta.conversationAssetId,
            userId: scope.userId,
            turnId: turn.turnId,
            dueAt: attempt.createdAt,
            ...(scope.account && { account: scope.account }),
        }

        return [
            this.repository.replace(
                pk,
                `DISPATCH#${job.jobId}`,
                job,
            ),
            this.repository.replace(
                conversationDuePartition(meta.conversationAssetId),
                conversationDueKey(job),
                job,
            ),
        ]
    }

    // The report is the assistant text the turn produced. It carries the
    // metadata of the latest reply that recorded one, which is the execution
    // that finished the turn.
    private async summary(
        pk: string,
        turn: ConversationTurn,
    ): Promise<Pick<ConversationMessage, 'text' | 'responseMetadata'>> {
        const parts: string[] = []
        let responseMetadata: ConversationMessage['responseMetadata']
        let after: string | undefined

        do {
            const page = await this.repository.query<ConversationMessage>(
                pk,
                `MESSAGE#${conversationSequenceKey(turn.commandSeq)}-`,
                { after },
            )

            for (const message of page.items)
                if (message.role === 'assistant') {
                    parts.push(message.text)
                    responseMetadata = message.responseMetadata ?? responseMetadata
                }

            after = page.cursor
        } while (after)

        const text = parts.join('\n\n').trim()

        return {
            text: (text || 'The task finished without a written answer.').slice(0, SUMMARY_LIMIT),
            ...(responseMetadata && { responseMetadata }),
        }
    }
}
