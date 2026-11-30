import { createHash } from 'node:crypto'
import {
    CONVERSATION_DEFAULT_PARTICIPANT_ID,
    type AccountWorkContext,
    type ConversationEvent,
    type ConversationMessageNode,
    type ConversationParticipant,
    type ConversationParticipantExecution,
    type ConversationReportDeliveryFailure,
    type ConversationTask,
    type ConversationTaskReport,
    type ConversationTurn,
} from '@lixpi/constants'
import {
    isTransactionConditionalCheckFailure,
    type TransactOperation,
} from '@lixpi/dynamodb-service'
import {
    conversationSequenceKey,
    conversationSessionKeys,
    conversationSessionState,
    isConversationGenerationOpen,
    isConversationParticipantDeparted,
    type ConversationMeta,
    type ConversationRepository,
    type ConversationStoredSessionIntent,
} from './conversation-repository.ts'
import { ConversationDeliveryFailures } from './conversation-delivery-failures.ts'
import { ConversationSessionOutbox } from './conversation-session-outbox.ts'
import {
    type ConversationParticipantRouterPorts,
} from './conversation-participant-router.ts'

// One report a wake covers. Arrival writes it as its own row beside the wake,
// so neither the wake nor the pickup turn grows with the number of reports.
export type ConversationReportReference = Pick<ConversationTaskReport, 'reportSeq' | 'taskId' | 'attemptId' | 'reporterParticipantId' | 'delegatorParticipantId'> & {
    wakeIntentSeq: number
    sessionGeneration: number
    createdAt: number
}

export type ConversationReportReferencePage = {
    references: ConversationReportReference[]
    cursor?: string
}

const REFERENCE_PAGE_MAX = 100
const LEGACY_COPY_PAGE = 50
const INTENT_PREFIX = 'SESSION_INTENT#'
const mergePrefix = (wakeIntentSeq: number): string => `REPORT_WAKE_MERGE#${conversationSequenceKey(wakeIntentSeq)}#`

const accountAuthority = (account?: AccountWorkContext): string => account ? JSON.stringify([
    account.identityKey,
    account.issuer,
    account.subject,
    account.epoch,
    account.personalOrganizationId,
]) : ''

type LegacyMerge = {
    sourceIntentSeq: number
    cursor?: string
}
const availableNativeRunStates = new Set([
    'completed',
    'failed',
    'stopped',
])
const retryableSubmission = new Set([
    'CONVERSATION_BUSY',
    'CONVERSATION_QUEUE_FULL',
])

// Each delegator has one open wake per assigning person. Reports the session
// lead inherits from a departed delegator collect in a wake of their own, so
// the lead is told whose work they came from.
const wakeKey = (
    participantId: string,
    userId: string,
    inheritedFromParticipantId?: string,
    account?: AccountWorkContext,
): string =>
    `REPORT_WAKE#${participantId}#${createHash('sha256').update(userId).digest('hex')}${inheritedFromParticipantId ? `#FROM#${inheritedFromParticipantId}` : ''}${account ? `#ACCOUNT#${createHash('sha256').update(
        accountAuthority(account),
    ).digest('hex')}` : ''}`

// The wake whose rows hold the references. An inherited wake reads the rows
// of the wake it replaced.
const referenceWake = (wake: ConversationStoredSessionIntent): number => wake.referenceWakeIntentSeq ?? wake.intentSeq

const reportPrompt = (wake: ConversationStoredSessionIntent): ConversationMessageNode => ({
    type: 'aiUserMessage',
    content: [{
        type: 'paragraph',
        content: [{
            type: 'text',
            text: [
                `Delegated tasks have new reports. Call list_session_reports with pickupRef ${wake.intentSeq} and pass each returned cursor until no cursor remains. Use read_session_report with each task reference, its report sequence and the same pickupRef, then continue the work from the results. Other delegated tasks may still be running.`,
                ...(wake.inheritedFromParticipantId
                    ? [`Participant ${wake.inheritedFromParticipantId} assigned these tasks and has left the session. You receive their reports as the session lead.`]
                    : []),
            ].join('\n'),
        }],
    }],
})

// Reads the reports a wake covers, page by page. A wake written before the
// references became rows lists its own reports, and those lead the first
// page. Only a bounded number of such wakes exists, each with a short list.
export class ConversationReportReferences {
    constructor(private readonly repository: ConversationRepository) {}

    async page(
        pk: string,
        wake: ConversationStoredSessionIntent,
        options: {
            cursor?: string
            limit: number
        },
    ): Promise<ConversationReportReferencePage> {
        const prefix = conversationSessionKeys.reportPickups(
            referenceWake(wake),
        )
        const legacyPrefix = `REPORT_PICKUP_LEGACY#${conversationSequenceKey(wake.intentSeq)}#`
        const limit = Math.min(
            Math.max(options.limit, 1),
            REFERENCE_PAGE_MAX,
        )
        const rowsCursor = options.cursor?.startsWith(prefix) ? options.cursor : undefined
        let legacy: ConversationReportReference[] = []

        if (!rowsCursor) {
            const suffix = options.cursor?.startsWith(legacyPrefix) ? options.cursor.slice(legacyPrefix.length) : undefined

            if (
                options.cursor
                && (!suffix || !/^[1-9][0-9]*$/u.test(suffix))
            )
                return { references: [] }

            const offset = Number(suffix ?? 0)
            const stored = await this.legacy(pk, wake)

            if (offset > stored.length)
                return { references: [] }

            legacy = stored.slice(offset, offset + limit)
            const next = offset + legacy.length

            if (next < stored.length)
                return {
                    references: legacy,
                    cursor: `${legacyPrefix}${next}`,
                }

            if (legacy.length === limit) {
                const { items } = await this.repository.query(
                    pk,
                    prefix,
                    { limit: 1 },
                )

                return {
                    references: legacy,
                    ...(items.length ? { cursor: `${legacyPrefix}${next}` } : {}),
                }
            }
        }

        const rows = await this.repository.query<ConversationReportReference & {
            pk?: string
            sk?: string
        }>(
            pk,
            prefix,
            {
                limit: limit - legacy.length,
                ...(rowsCursor ? { after: rowsCursor } : {}),
            },
        )

        return {
            references: [
                ...legacy,
                ...rows.items.map(({
                    pk: _pk,
                    sk: _sk,
                    ...reference
                }) => reference),
            ],
            ...(rows.cursor ? { cursor: rows.cursor } : {}),
        }
    }

    async includes(
        pk: string,
        wake: ConversationStoredSessionIntent,
        reportSeq: number,
    ): Promise<boolean> {
        if (wake.reportSeqs?.includes(reportSeq))
            return true

        return Boolean(await this.repository.read(
            pk,
            conversationSessionKeys.reportPickup(
                referenceWake(wake),
                reportSeq,
            ),
        ))
    }

    async hasAny(
        pk: string,
        wake: ConversationStoredSessionIntent,
    ): Promise<boolean> {
        if (wake.reportSeqs?.length)
            return true

        const { items } = await this.repository.query(
            pk,
            conversationSessionKeys.reportPickups(
                referenceWake(wake),
            ),
            { limit: 1 },
        )

        return items.length > 0
    }

    async legacy(
        pk: string,
        wake: ConversationStoredSessionIntent,
    ): Promise<ConversationReportReference[]> {
        const delegatorParticipantId = wake.inheritedFromParticipantId ?? wake.participantId

        if (!delegatorParticipantId)
            return []

        const reports = await Promise.all(
            (wake.reportSeqs ?? []).map(
                reportSeq => this.repository.read<ConversationTaskReport>(
                    pk,
                    conversationSessionKeys.report(reportSeq),
                ),
            ),
        )

        return reports.flatMap(
            report => report?.delegatorParticipantId === delegatorParticipantId
                ? [{
                    reportSeq: report.reportSeq,
                    taskId: report.taskId,
                    attemptId: report.attemptId,
                    reporterParticipantId: report.reporterParticipantId,
                    delegatorParticipantId: report.delegatorParticipantId,
                    wakeIntentSeq: wake.intentSeq,
                    sessionGeneration: wake.sessionGeneration,
                    createdAt: report.createdAt,
                }]
                : [],
        )
    }
}

export class ConversationReportDelivery {
    private readonly outbox: ConversationSessionOutbox
    private readonly references: ConversationReportReferences

    constructor(
        private readonly repository: ConversationRepository,
        private readonly ports: ConversationParticipantRouterPorts,
    ) {
        this.outbox = new ConversationSessionOutbox(repository)
        this.references = new ConversationReportReferences(repository)
    }

    // The committed report reaches the delegator's inbox without opening a
    // model turn or contacting a runner. The same transaction queues pickup.
    // Every report joins the recipient's pending wake as its own reference
    // row, however many are already waiting. The wake must still be pending
    // when the row commits, so a reference either lands before its pickup is
    // delivered or opens a new wake. When the delegator has left the
    // session, the current lead receives the report instead.
    async arrive(
        pk: string,
        meta: ConversationMeta,
        intent: ConversationStoredSessionIntent,
    ): Promise<'done' | 'defer'> {
        if (
            intent.reportSeq === undefined
            || !isConversationGenerationOpen(meta, intent.sessionGeneration)
        )
            return 'done'

        const report = await this.readReport(pk, intent.reportSeq)

        if (
            !report
            || report.taskId !== intent.taskId
            || report.attemptId !== intent.attemptId
            || report.delegatorParticipantId !== intent.participantId
        )
            return await this.fail(
                pk,
                meta,
                intent,
                'CONVERSATION_REPORT_UNAVAILABLE',
            )

        const task = await this.repository.read<ConversationTask>(
            pk,
            conversationSessionKeys.task(report.taskId),
        )
        const assignment = task?.assignmentIntentSeq === undefined ? undefined : await this.repository.read<ConversationStoredSessionIntent>(
            pk,
            conversationSessionKeys.intent(task.assignmentIntentSeq),
        )
        const actorUserId = assignment?.actorUserId ?? intent.actorUserId
        const account = assignment?.account ?? (actorUserId === intent.actorUserId ? intent.account : undefined)

        if (!actorUserId)
            return await this.fail(
                pk,
                meta,
                intent,
                'CONVERSATION_REPORT_ASSIGNER_UNAVAILABLE',
            )

        const session = conversationSessionState(meta)
        const inheritedFromParticipantId = session.leadParticipantId !== report.delegatorParticipantId
            && (await isConversationParticipantDeparted(
                this.repository,
                pk,
                meta,
                report.delegatorParticipantId,
            ))
            ? report.delegatorParticipantId
            : undefined
        const recipientParticipantId = inheritedFromParticipantId ? session.leadParticipantId : report.delegatorParticipantId
        const key = wakeKey(
            recipientParticipantId,
            actorUserId,
            inheritedFromParticipantId,
            account,
        )
        const batched = await this.pendingFor(
            pk,
            {
                sessionGeneration: intent.sessionGeneration,
                participantId: recipientParticipantId,
                actorUserId,
                inheritedFromParticipantId,
                account,
            },
            key,
        )
        const wakeIntentSeq = batched?.intentSeq ?? session.sessionIntentSeq + 1
        const now = this.ports.now()
        const event: ConversationEvent = {
            protocolVersion: 1,
            workspaceId: meta.workspaceId,
            conversationAssetId: meta.conversationAssetId,
            epoch: meta.epoch,
            turnId: null,
            runId: null,
            eventSeq: meta.eventSeq + 1,
            createdAt: now,
            type: 'session.report.delivered',
            payload: {
                wakeIntentSeq,
                reportSeq: report.reportSeq,
                taskId: report.taskId,
                attemptId: report.attemptId,
                reporterParticipantId: report.reporterParticipantId,
                delegatorParticipantId: report.delegatorParticipantId,
                ...(inheritedFromParticipantId ? { recipientParticipantId } : {}),
            },
        }
        const reference: ConversationReportReference = {
            wakeIntentSeq,
            reportSeq: report.reportSeq,
            taskId: report.taskId,
            attemptId: report.attemptId,
            reporterParticipantId: report.reporterParticipantId,
            delegatorParticipantId: report.delegatorParticipantId,
            sessionGeneration: intent.sessionGeneration,
            createdAt: now,
        }
        const wakeOperations: TransactOperation[] = batched ? [this.pendingWake(pk, batched)] : [
            this.repository.replace(
                pk,
                key,
                { intentSeq: wakeIntentSeq },
            ),
            ...this.outbox.write(
                {
                    organizationId: meta.organizationId,
                    workspaceId: meta.workspaceId,
                    conversationAssetId: meta.conversationAssetId,
                    ...(account ? { account } : {}),
                },
                {
                    intentSeq: wakeIntentSeq,
                    kind: 'wake-delegator',
                    commandId: `report-wake-${wakeIntentSeq}`,
                    sessionGeneration: intent.sessionGeneration,
                    participantId: recipientParticipantId,
                    ...(inheritedFromParticipantId ? { inheritedFromParticipantId } : {}),
                    actorUserId,
                    state: 'pending',
                    createdAt: now,
                },
                now,
            ),
        ]

        try {
            await this.repository.commit([
                this.repository.put(
                    pk,
                    'META',
                    {
                        ...meta,
                        revision: meta.revision + 1,
                        eventSeq: event.eventSeq,
                        sessionIntentSeq: batched ? session.sessionIntentSeq : wakeIntentSeq,
                        updatedAt: now,
                    } satisfies ConversationMeta,
                    meta.revision,
                ),
                this.repository.put(
                    pk,
                    `EVENT#${conversationSequenceKey(event.eventSeq)}`,
                    event,
                ),
                this.outbox.transition(
                    pk,
                    intent,
                    { state: 'delivered' },
                    now,
                ).operation,
                this.repository.put(
                    pk,
                    conversationSessionKeys.reportPickup(batched ? referenceWake(batched) : wakeIntentSeq, report.reportSeq),
                    reference,
                ),
                ...wakeOperations,
            ])
        } catch (error) {
            if (isTransactionConditionalCheckFailure(error))
                return 'defer'

            throw error
        }

        if (!batched)
            this.ports.dispatchScheduled?.(now)

        await this.ports.publish?.(event)

        return 'done'
    }

    // The pickup turn names the wake instead of listing its reports. The
    // recipient pages through the references with list_session_reports.
    async pickup(
        pk: string,
        meta: ConversationMeta,
        intent: ConversationStoredSessionIntent,
    ): Promise<'done' | 'defer' | { rejected: string }> {
        const {
            actorUserId,
            participantId,
        } = intent

        if (
            !actorUserId
            || !participantId
        )
            return { rejected: 'CONVERSATION_REPORT_PICKUP_INVALID' }

        if (!(await this.hasCapacity(
            pk,
            meta,
            participantId,
        )))
            return 'defer'

        const coalesced = await this.coalesceLegacy(
            pk,
            meta,
            intent,
        )

        if (coalesced)
            return coalesced

        if (!(await this.references.hasAny(pk, intent)))
            return { rejected: 'CONVERSATION_REPORT_PICKUP_INVALID' }

        const result = await this.ports.service().submit(
            {
                protocolVersion: 1,
                workspaceId: meta.workspaceId,
                conversationAssetId: meta.conversationAssetId,
                clientMessageId: intent.commandId,
                fragment: reportPrompt(intent),
                references: [],
                recipientParticipantId: participantId,
                settingsRevision: meta.settingsRevision,
            },
            actorUserId,
            {
                sessionReportPickup: {
                    wakeIntentSeq: intent.intentSeq,
                    ...(intent.referenceWakeIntentSeq === undefined ? {} : { referenceWakeIntentSeq: intent.referenceWakeIntentSeq }),
                    ...(intent.reportSeqs?.length ? { reportSeqs: intent.reportSeqs } : {}),
                },
                sessionDelivery: {
                    generation: intent.sessionGeneration,
                    operations: acknowledgement => [this.outbox.transition(
                        pk,
                        intent,
                        {
                            state: 'delivered',
                            turnId: acknowledgement.turnId,
                        },
                        this.ports.now(),
                    ).operation],
                },
            },
        )

        if (result.status !== 'rejected')
            return 'done'

        return retryableSubmission.has(result.error.code) ? 'defer' : { rejected: result.error.code }
    }

    // Hands a wake to the session lead when the participant it would wake
    // has left the session. `intent` is the wake itself, or the delivery of
    // its pickup turn when the participant left after the turn was accepted.
    // The lead gets a new wake over the same references, and later reports
    // for the departed participant join it. Returns undefined when the lead
    // cannot take it over, so the caller records the failure instead.
    async inherit(
        pk: string,
        meta: ConversationMeta,
        intent: ConversationStoredSessionIntent,
        pickup?: ConversationTurn['sessionReportPickup'],
    ): Promise<'done' | 'defer' | undefined> {
        const wake = pickup
            ? await this.repository.read<ConversationStoredSessionIntent>(
                pk,
                conversationSessionKeys.intent(pickup.wakeIntentSeq),
            )
            : intent
        const session = conversationSessionState(meta)

        if (
            !wake
            || wake.kind !== 'wake-delegator'
            || !wake.participantId
            || !wake.actorUserId
            || wake.participantId === session.leadParticipantId
            || !isConversationGenerationOpen(meta, intent.sessionGeneration)
            || !(await isConversationParticipantDeparted(
                this.repository,
                pk,
                meta,
                wake.participantId,
            ))
        )
            return undefined

        const coalesced = await this.coalesceLegacy(
            pk,
            meta,
            wake,
        )

        if (coalesced)
            return coalesced

        const inheritedFromParticipantId = wake.inheritedFromParticipantId ?? wake.participantId
        const wakeIntentSeq = session.sessionIntentSeq + 1
        const now = this.ports.now()
        const turnKey = pickup
            && intent.turnId
            ? `TURN#${intent.turnId}`
            : undefined
        const turn = turnKey ? await this.repository.read<ConversationTurn>(pk, turnKey) : undefined

        try {
            await this.repository.commit([
                this.repository.put(
                    pk,
                    'META',
                    {
                        ...meta,
                        revision: meta.revision + 1,
                        sessionIntentSeq: wakeIntentSeq,
                        updatedAt: now,
                    } satisfies ConversationMeta,
                    meta.revision,
                ),
                this.outbox.transition(
                    pk,
                    intent,
                    {
                        state: 'cancelled',
                        reason: 'CONVERSATION_REPORT_RECIPIENT_LEFT',
                    },
                    now,
                ).operation,
                ...this.outbox.dequeue(pk, intent),
                ...(turnKey
                    && turn?.state === 'queued'
                    ? [this.repository.replace(
                        pk,
                        turnKey,
                        {
                            ...turn,
                            state: 'failed',
                        } satisfies ConversationTurn,
                    )]
                    : []),
                this.repository.replace(
                    pk,
                    wakeKey(
                        session.leadParticipantId,
                        wake.actorUserId,
                        inheritedFromParticipantId,
                        wake.account,
                    ),
                    { intentSeq: wakeIntentSeq },
                ),
                ...this.outbox.write(
                    {
                        organizationId: meta.organizationId,
                        workspaceId: meta.workspaceId,
                        conversationAssetId: meta.conversationAssetId,
                        ...(wake.account ? { account: wake.account } : {}),
                    },
                    {
                        intentSeq: wakeIntentSeq,
                        kind: 'wake-delegator',
                        commandId: `report-wake-${wakeIntentSeq}`,
                        sessionGeneration: wake.sessionGeneration,
                        participantId: session.leadParticipantId,
                        inheritedFromParticipantId,
                        referenceWakeIntentSeq: referenceWake(wake),
                        ...(wake.reportSeqs?.length ? { reportSeqs: wake.reportSeqs } : {}),
                        actorUserId: wake.actorUserId,
                        state: 'pending',
                        createdAt: now,
                    },
                    now,
                ),
            ])
        } catch (error) {
            if (isTransactionConditionalCheckFailure(error))
                return 'defer'

            throw error
        }

        this.ports.dispatchScheduled?.(now)

        return 'done'
    }

    async fail(
        pk: string,
        meta: ConversationMeta,
        intent: ConversationStoredSessionIntent,
        reason: string,
        pickup?: ConversationTurn['sessionReportPickup'],
    ): Promise<'done' | 'defer'> {
        if (
            !intent.participantId
            || !isConversationGenerationOpen(meta, intent.sessionGeneration)
        )
            return 'done'

        const now = this.ports.now()
        const arrival = intent.kind === 'notify-delegator'
        const reportSeqs = pickup?.reportSeqs
            ?? intent.reportSeqs
            ?? (intent.reportSeq === undefined ? [] : [intent.reportSeq])
        const pickupIntentSeq = pickup?.wakeIntentSeq ?? (intent.kind === 'wake-delegator' ? intent.intentSeq : undefined)
        const turnKey = pickup
            && intent.turnId
            ? `TURN#${intent.turnId}`
            : undefined
        const turn = turnKey ? await this.repository.read<ConversationTurn>(pk, turnKey) : undefined
        const failure: ConversationReportDeliveryFailure = {
            participantId: intent.participantId,
            intentSeq: intent.intentSeq,
            reportSeqs,
            reason,
            ...(intent.taskId ? { taskId: intent.taskId } : {}),
            ...(intent.attemptId ? { attemptId: intent.attemptId } : {}),
            ...(intent.turnId ? { turnId: intent.turnId } : {}),
            ...(pickupIntentSeq === undefined ? {} : { wakeIntentSeq: pickupIntentSeq }),
        }
        const sourceWake = pickup ? await this.repository.read<ConversationStoredSessionIntent>(
            pk,
            conversationSessionKeys.intent(pickup.wakeIntentSeq),
        ) : intent
        const wake = new ConversationDeliveryFailures(this.repository).wake(
            meta,
            sourceWake?.inheritedFromParticipantId ?? intent.participantId,
            {
                delivery: arrival ? 'report-arrival' : 'report-pickup',
                failedIntentSeq: intent.intentSeq,
                recipientParticipantId: intent.participantId,
                reportSeqs,
                reason,
                ...(failure.taskId ? { taskId: failure.taskId } : {}),
                ...(failure.attemptId ? { attemptId: failure.attemptId } : {}),
                ...(failure.turnId ? { turnId: failure.turnId } : {}),
                ...(pickupIntentSeq === undefined ? {} : { wakeIntentSeq: pickupIntentSeq }),
            },
            now,
        )
        const event: ConversationEvent = {
            protocolVersion: 1,
            workspaceId: meta.workspaceId,
            conversationAssetId: meta.conversationAssetId,
            epoch: meta.epoch,
            turnId: intent.turnId ?? null,
            runId: null,
            eventSeq: meta.eventSeq + 1,
            createdAt: now,
            type: arrival ? 'session.report.delivery-failed' : 'session.report.pickup-failed',
            payload: failure,
        }

        try {
            await this.repository.commit([
                this.repository.put(
                    pk,
                    'META',
                    {
                        ...meta,
                        eventSeq: event.eventSeq,
                        sessionIntentSeq: wake.intentSeq,
                        revision: meta.revision + 1,
                        updatedAt: now,
                    },
                    meta.revision,
                ),
                this.repository.put(
                    pk,
                    `EVENT#${conversationSequenceKey(event.eventSeq)}`,
                    event,
                ),
                this.repository.put(
                    pk,
                    `${conversationSessionKeys.reportFailures(intent.participantId)}${conversationSequenceKey(intent.intentSeq)}`,
                    {
                        ...failure,
                        sessionGeneration: intent.sessionGeneration,
                        createdAt: now,
                    },
                ),
                this.outbox.transition(
                    pk,
                    intent,
                    {
                        state: 'cancelled',
                        reason,
                    },
                    now,
                ).operation,
                ...this.outbox.dequeue(pk, intent),
                ...wake.operations,
                ...(turnKey
                    && turn?.state === 'queued'
                    ? [this.repository.replace(
                        pk,
                        turnKey,
                        {
                            ...turn,
                            state: 'failed',
                        } satisfies ConversationTurn,
                    )]
                    : []),
            ])
        } catch (error) {
            if (isTransactionConditionalCheckFailure(error))
                return 'defer'

            throw error
        }

        this.ports.dispatchScheduled?.(now)
        await this.ports.publish?.(event)

        return 'done'
    }

    private async pendingFor(
        pk: string,
        scope: Pick<ConversationStoredSessionIntent, 'sessionGeneration' | 'participantId' | 'actorUserId' | 'inheritedFromParticipantId' | 'account'>,
        key: string,
    ): Promise<ConversationStoredSessionIntent | undefined> {
        const modern = await this.repository.read<{ intentSeq: number }>(pk, key)
        const pointer = modern ?? (scope.account ? await this.repository.read<{ intentSeq: number }>(
            pk,
            wakeKey(
                scope.participantId!,
                scope.actorUserId!,
                scope.inheritedFromParticipantId,
            ),
        ) : undefined)
        const wake = pointer ? await this.repository.read<ConversationStoredSessionIntent>(
            pk,
            conversationSessionKeys.intent(pointer.intentSeq),
        ) : undefined

        return this.sameWakeScope(scope, wake) ? wake : undefined
    }

    private sameWakeScope(
        scope: Pick<ConversationStoredSessionIntent, 'sessionGeneration' | 'participantId' | 'actorUserId' | 'inheritedFromParticipantId' | 'account'>,
        candidate?: ConversationStoredSessionIntent,
    ): candidate is ConversationStoredSessionIntent {
        return (
            candidate?.kind === 'wake-delegator'
                && candidate.state === 'pending'
                && candidate.sessionGeneration === scope.sessionGeneration
                && candidate.participantId === scope.participantId
                && candidate.actorUserId === scope.actorUserId
                && candidate.inheritedFromParticipantId === scope.inheritedFromParticipantId
                && accountAuthority(candidate.account) === accountAuthority(scope.account)
        )
    }

    // Transfers legacy batches into the one pending wake for this authority.
    // The old wake is cancelled before its reference rows are copied in pages.
    // Revising the target on every merge fences a concurrent pickup submission.
    private async coalesceLegacy(
        pk: string,
        meta: ConversationMeta,
        intent: ConversationStoredSessionIntent,
    ): Promise<'done' | 'defer' | undefined> {
        if (
            intent.state !== 'pending'
            || !intent.participantId
            || !intent.actorUserId
        )
            return undefined

        const key = wakeKey(
            intent.participantId,
            intent.actorUserId,
            intent.inheritedFromParticipantId,
            intent.account,
        )
        const target = (await this.pendingFor(
            pk,
            intent,
            key,
        )) ?? intent

        if (
            target.intentSeq !== intent.intentSeq
            && !intent.reportSeqs?.length
        )
            return undefined

        const prefix = mergePrefix(target.intentSeq)
        const { items } = await this.repository.query<LegacyMerge & { sk: string }>(
            pk,
            prefix,
            { limit: 1 },
        )
        const progress = items[0]

        if (progress) {
            try {
                await this.copyLegacyReferences(
                    pk,
                    meta,
                    target,
                    progress,
                )
            } catch (error) {
                if (!isTransactionConditionalCheckFailure(error))
                    throw error
            }

            return 'defer'
        }

        const source = target.intentSeq !== intent.intentSeq
            ? intent
            : await this.legacySibling(pk, target)

        if (!source)
            return undefined

        const marker = `${prefix}${conversationSequenceKey(source.intentSeq)}`
        const inline = await this.references.legacy(pk, source)

        try {
            await this.repository.commit([
                ...this.legacyMergeFence(
                    pk,
                    meta,
                    target,
                ),
                this.repository.replace(
                    pk,
                    key,
                    { intentSeq: target.intentSeq },
                ),
                this.outbox.transition(
                    pk,
                    source,
                    {
                        state: 'cancelled',
                        reason: 'CONVERSATION_REPORT_WAKE_COALESCED',
                    },
                    this.ports.now(),
                ).operation,
                ...this.copyReferences(
                    pk,
                    target,
                    inline,
                ),
                ...(referenceWake(source) === referenceWake(target) ? [] : [this.repository.put(
                    pk,
                    marker,
                    { sourceIntentSeq: source.intentSeq } satisfies LegacyMerge,
                )]),
            ])
        } catch (error) {
            if (!isTransactionConditionalCheckFailure(error))
                throw error

            return 'defer'
        }

        return source.intentSeq === intent.intentSeq ? 'done' : 'defer'
    }

    private async legacySibling(
        pk: string,
        target: ConversationStoredSessionIntent,
    ): Promise<ConversationStoredSessionIntent | undefined> {
        let after: string | undefined

        do {
            const page = await this.repository.query<ConversationStoredSessionIntent>(
                pk,
                INTENT_PREFIX,
                {
                    after,
                    limit: 100,
                },
            )
            const source = page.items.find(
                candidate =>
                    candidate.intentSeq !== target.intentSeq
                        && candidate.reportSeqs?.length
                        && this.sameWakeScope(target, candidate),
            )

            if (source)
                return source

            after = page.cursor
        } while (after)

        return undefined
    }

    private async copyLegacyReferences(
        pk: string,
        meta: ConversationMeta,
        target: ConversationStoredSessionIntent,
        progress: LegacyMerge & { sk: string },
    ): Promise<void> {
        const source = await this.repository.read<ConversationStoredSessionIntent>(
            pk,
            conversationSessionKeys.intent(progress.sourceIntentSeq),
        )

        if (
            !source
            || source.reason !== 'CONVERSATION_REPORT_WAKE_COALESCED'
            || !this.sameWakeScope(
                target,
                {
                    ...source,
                    state: 'pending',
                },
            )
        )
            throw new Error('CONVERSATION_REPORT_WAKE_MERGE_INVALID')

        const page = await this.repository.query<ConversationReportReference>(
            pk,
            conversationSessionKeys.reportPickups(
                referenceWake(source),
            ),
            {
                limit: LEGACY_COPY_PAGE,
                ...(progress.cursor ? { after: progress.cursor } : {}),
            },
        )
        await this.repository.commit([
            ...this.legacyMergeFence(
                pk,
                meta,
                target,
            ),
            ...this.copyReferences(
                pk,
                target,
                page.items,
            ),
            page.cursor
                ? this.repository.replace(
                    pk,
                    progress.sk,
                    {
                        sourceIntentSeq: source.intentSeq,
                        cursor: page.cursor,
                    },
                )
                : this.repository.remove(pk, progress.sk),
        ])
    }

    private legacyMergeFence(
        pk: string,
        meta: ConversationMeta,
        target: ConversationStoredSessionIntent,
    ): TransactOperation[] {
        const now = this.ports.now()

        return [
            this.repository.put(
                pk,
                'META',
                {
                    ...meta,
                    revision: meta.revision + 1,
                    updatedAt: now,
                },
                meta.revision,
            ),
            this.outbox.transition(
                pk,
                target,
                { state: 'pending' },
                now,
            ).operation,
        ]
    }

    private copyReferences(
        pk: string,
        target: ConversationStoredSessionIntent,
        references: ConversationReportReference[],
    ): TransactOperation[] {
        return [...new Map(
            references.map(reference => [reference.reportSeq, reference]),
        ).values()].flatMap(
            reference => reference.sessionGeneration === target.sessionGeneration
                && reference.delegatorParticipantId === (target.inheritedFromParticipantId ?? target.participantId)
                && !target.reportSeqs?.includes(reference.reportSeq)
                ? [this.repository.replace(
                    pk,
                    conversationSessionKeys.reportPickup(
                        referenceWake(target),
                        reference.reportSeq,
                    ),
                    {
                        ...reference,
                        wakeIntentSeq: target.intentSeq,
                    },
                )]
                : [],
        )
    }

    // Holds a reference to a wake that has not been picked up yet. A pickup
    // that commits first changes the state, so this arrival is retried and
    // opens a new wake.
    private pendingWake(
        pk: string,
        wake: ConversationStoredSessionIntent,
    ): TransactOperation {
        return {
            type: 'check',
            tableName: this.repository.tableName,
            key: {
                pk,
                sk: conversationSessionKeys.intent(wake.intentSeq),
            },
            conditionExpression: '#state = :state',
            expressionAttributeNames: { '#state': 'state' },
            expressionAttributeValues: { ':state': 'pending' },
        }
    }

    private async hasCapacity(
        pk: string,
        meta: ConversationMeta,
        participantId: string,
    ): Promise<boolean> {
        if (participantId === CONVERSATION_DEFAULT_PARTICIPANT_ID)
            return !meta.queuePaused && (!meta.run || availableNativeRunStates.has(meta.run.state))

        const [participant, execution] = await Promise.all([
            this.repository.read<ConversationParticipant>(
                pk,
                conversationSessionKeys.participant(participantId),
            ),
            this.repository.read<ConversationParticipantExecution>(
                pk,
                conversationSessionKeys.execution(participantId),
            ),
        ])

        return participant?.state === 'available'
            && (execution?.sessionGeneration !== participant.sessionGeneration || !execution.activeAttemptId)
    }

    private async readReport(
        pk: string,
        reportSeq: number,
    ): Promise<ConversationTaskReport | undefined> {
        return await this.repository.read<ConversationTaskReport>(
            pk,
            conversationSessionKeys.report(reportSeq),
        )
    }
}
