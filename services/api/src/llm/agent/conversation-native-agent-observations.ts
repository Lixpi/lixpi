import {
    workspaceNativeRestartKey,
    type WorkspaceNativeRestartEvidence,
} from './workspace-agent-configuration.ts'
import { createHash } from 'node:crypto'
import {
    CONVERSATION_NATIVE_AGENT_OBSERVATION_BATCH_LIMIT,
    CONVERSATION_NATIVE_AGENT_OBSERVATION_MAX_BYTES,
    CONVERSATION_NATIVE_REPLY_MAX_BYTES,
    isConversationNativeAgentObservationId,
    type ConversationNativeAgentActivity,
    type ConversationNativeAgentObservation,
    type ConversationNativeAgentSummary,
    type ConversationParticipantExecution,
    type ConversationParticipantHarness,
} from '@lixpi/constants'
import {
    type TransactOperation,
} from '@lixpi/dynamodb-service'
import { conversationPayloadHash } from './conversation-protocol.ts'
import {
    conversationSequenceKey,
    conversationSessionKeys,
    type ConversationMeta,
    type ConversationRepository,
} from './conversation-repository.ts'

type NativeAgentRow = {
    summary: ConversationNativeAgentSummary
    firstIntentSeq: number
    latestIntentSeq?: number
    latestSequence?: number
    unresolvedParentObservationId?: string
}

type NativeAgentReceipt = {
    payloadHash: string
}

type NativeObservationScope = {
    parentParticipantId: string
    parentAttemptId: string
    nativeThreadId: string
    sessionGeneration: number
    intentSeq: number
    harness: ConversationParticipantHarness
    afterCompletion: boolean
}

type NativeObservationWrite = {
    operations: TransactOperation[]
    summaries: ConversationNativeAgentSummary[]
}

type NativeObservationRejection = {
    code: string
    message: string
}

type NativeAgentStateObservation = Extract<ConversationNativeAgentObservation, { kind: 'state' }>

const states = new Set([
    'running',
    'waiting',
    'completed',
    'failed',
    'stopped',
    'unknown',
])

const coverage = new Set([
    'reported',
    'partial',
    'unavailable',
])
const activityCursorPattern = /^[0-9]{16}-[0-9]{16}-[a-f0-9]{64}$/u
const nativeToken = (value: unknown): value is string => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.:@-]{0,127}$/u.test(value)

const visibleText = (
    value: unknown,
    bytes: number,
): value is string => typeof value === 'string'
    && value.trim().length > 0
    && Buffer.byteLength(value) <= bytes
    && !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u.test(value)

const commonFields = ['sourceEventId', 'nativeChildId', 'sequence', 'historical', 'kind']
const observationFields = {
    state: ['lineage', 'parentNativeChildId', 'state', 'label', 'coverage'],
    message: ['role', 'text', 'truncated'],
    tool: ['name', 'state', 'summary', 'truncated'],
}

const validObservation = (input: unknown): input is ConversationNativeAgentObservation => {
    if (
        !input
        || typeof input !== 'object'
        || Array.isArray(input)
    )
        return false

    const entry = input as Record<string, unknown>

    if (
        !nativeToken(entry.sourceEventId)
        || !nativeToken(entry.nativeChildId)
        || typeof entry.sequence !== 'number'
        || !Number.isSafeInteger(entry.sequence)
        || entry.sequence < 1
        || (entry.historical !== undefined && entry.historical !== true)
    )
        return false

    const kind = entry.kind

    if (
        (kind !== 'state' && kind !== 'message' && kind !== 'tool')
        || Object.keys(entry).some(key => !commonFields.includes(key) && !observationFields[kind].includes(key))
    )
        return false

    if (kind === 'state')
        return (
            (entry.lineage === 'spawn' || entry.lineage === 'verified-parent')
                && (entry.parentNativeChildId === undefined || entry.parentNativeChildId === null || nativeToken(entry.parentNativeChildId))
                && typeof entry.state === 'string'
                && states.has(entry.state)
                && typeof entry.coverage === 'string'
                && coverage.has(entry.coverage)
                && (entry.label === undefined || (visibleText(entry.label, 160) && !/[\r\n]/u.test(entry.label)))
        )

    if (
        entry.truncated !== undefined
        && entry.truncated !== true
    )
        return false

    if (kind === 'message')
        return (entry.role === 'delegated-instruction' || entry.role === 'assistant')
            && visibleText(entry.text, CONVERSATION_NATIVE_REPLY_MAX_BYTES)

    return visibleText(entry.name, 160)
        && !/[\r\n]/u.test(entry.name)
        && (entry.state === undefined || (typeof entry.state === 'string' && states.has(entry.state)))
        && (entry.summary === undefined || visibleText(entry.summary, CONVERSATION_NATIVE_REPLY_MAX_BYTES))
}

export const validNativeAgentObservations = (value: unknown): value is ConversationNativeAgentObservation[] =>
    Array.isArray(value)
        && value.length > 0
        && value.length <= CONVERSATION_NATIVE_AGENT_OBSERVATION_BATCH_LIMIT
        && value.every(validObservation)
        && Buffer.byteLength(
            JSON.stringify(value),
        ) <= CONVERSATION_NATIVE_AGENT_OBSERVATION_MAX_BYTES

export const nativeAgentSummaryPrefix = (sessionGeneration: number): string => `NATIVE_AGENT#${conversationSequenceKey(sessionGeneration)}#`

export const nativeAgentActivityPrefix = (
    sessionGeneration: number,
    observationId: string,
): string => `NATIVE_AGENT_ACTIVITY#${conversationSequenceKey(sessionGeneration)}#${observationId}#`

const hash = (parts: unknown[]): string => createHash('sha256').update(
    JSON.stringify(parts),
).digest('hex')

export const nativeAgentCursorScope = (
    pk: string,
    prefix: string,
): string => `${hash([pk, prefix])}_`

export const nativeAgentCursorKey = (
    cursor: string | undefined,
    scope: string,
    forActivity: boolean,
): string | undefined => {
    if (cursor === undefined)
        return undefined

    const offset = cursor.slice(scope.length)
    const valid = forActivity ? activityCursorPattern.test(offset) : isConversationNativeAgentObservationId(offset)

    if (
        !cursor.startsWith(scope)
        || !valid
    )
        throw new Error('INVALID_CONVERSATION_CURSOR')

    return offset
}

export const nativeAgentSummariesForViewer = async (
    repository: ConversationRepository,
    pk: string,
    meta: ConversationMeta,
    summaries: ConversationNativeAgentSummary[],
    now: number,
): Promise<ConversationNativeAgentSummary[]> => {
    const activeAttempts = new Map<string, Promise<ConversationParticipantExecution | undefined>>()
    const rows = new Map<string, Promise<NativeAgentRow | undefined>>()
    const read = (
        generation: number,
        id: string,
    ): Promise<NativeAgentRow | undefined> => {
        const key = nativeAgentSummaryPrefix(generation) + id
        const cached = rows.get(key)

        if (cached)
            return cached

        const row = repository.read<NativeAgentRow>(pk, key)
        rows.set(key, row)

        return row
    }

    return await Promise.all(
        summaries.map(async summary => {
            let visible = summary

            if (summary.parentage === 'unknown') {
                const row = await read(summary.sessionGeneration, summary.observationId)
                const parent = row?.unresolvedParentObservationId

                if (
                    parent
                    && await read(summary.sessionGeneration, parent)
                )
                    visible = {
                        ...summary,
                        parentage: 'linked',
                        parentObservationId: parent,
                    }
            }

            if (!['running', 'waiting', 'unknown'].includes(summary.state))
                return visible

            const terminated = await repository.read<WorkspaceNativeRestartEvidence>(
                pk,
                workspaceNativeRestartKey(
                    summary.sessionGeneration,
                    summary.parentParticipantId,
                    summary.parentAttemptId,
                ),
            )

            if (terminated)
                return {
                    ...visible,
                    state: 'stopped',
                }

            if (summary.state === 'unknown')
                return visible

            if (meta.sessionClosedAt !== undefined)
                return {
                    ...visible,
                    state: 'unknown',
                }

            let execution = activeAttempts.get(summary.parentParticipantId)

            if (!execution) {
                execution = repository.read<ConversationParticipantExecution>(
                    pk,
                    conversationSessionKeys.execution(summary.parentParticipantId),
                )
                activeAttempts.set(summary.parentParticipantId, execution)
            }

            const bound = await execution

            return bound?.sessionGeneration === summary.sessionGeneration
                && bound.activeAttemptId === summary.parentAttemptId
                && (bound.leaseExpiresAt ?? 0) > now
                ? visible
                : {
                    ...visible,
                    state: 'unknown',
                }
        }),
    )
}

const sourceConflict = (): NativeObservationRejection => ({
    code: 'CONVERSATION_IDEMPOTENCY_CONFLICT',
    message: 'This native observation was already recorded with different content.',
})

const invalidLineage = (): NativeObservationRejection => ({
    code: 'CONVERSATION_NATIVE_AGENT_LINEAGE_UNAVAILABLE',
    message: 'The observation does not belong to a verified child of this agent.',
})

const closedObservation = (): NativeObservationRejection => ({
    code: 'CONVERSATION_NATIVE_AGENT_LATE_UPDATE_UNAVAILABLE',
    message: 'Only visible activity and terminal states for registered children may be reported after the parent turn.',
})

export class ConversationNativeAgentObservations {
    constructor(private readonly repository: ConversationRepository) {}

    async prepare(
        pk: string,
        meta: ConversationMeta,
        scope: NativeObservationScope,
        observations: ConversationNativeAgentObservation[],
        now: number,
    ): Promise<NativeObservationWrite | NativeObservationRejection> {
        const summaryPrefix = nativeAgentSummaryPrefix(scope.sessionGeneration)
        const touched = new Map<string, NativeAgentRow>()
        const cached = new Map<string, NativeAgentRow | undefined>()
        const receipts = new Map<string, string>()
        const operations: TransactOperation[] = []
        const id = (nativeChildId: string) => `na-${hash([
            pk, meta.workspaceId, scope.sessionGeneration, scope.parentParticipantId, scope.nativeThreadId, nativeChildId,
        ])}`
        const read = async (observationId: string): Promise<NativeAgentRow | undefined> => {
            if (touched.has(observationId))
                return touched.get(observationId)

            if (!cached.has(observationId))
                cached.set(observationId, await this.repository.read<NativeAgentRow>(pk, summaryPrefix + observationId))

            return cached.get(observationId)
        }

        for (const observation of [...observations].sort((left, right) => left.sequence - right.sequence)) {
            const {
                nativeChildId,
                sourceEventId,
                sequence,
                historical,
                ...record
            } = observation
            const observationId = id(nativeChildId)
            const activityId = hash([observationId, sourceEventId])
            const receiptKey = `NATIVE_AGENT_RECEIPT#${conversationSequenceKey(scope.sessionGeneration)}#${activityId}`
            const existing = await read(observationId)

            if (
                scope.afterCompletion
                && (!existing || existing.firstIntentSeq > scope.intentSeq)
            )
                return closedObservation()

            const payloadHash = conversationPayloadHash(record)
            const prior = receipts.get(receiptKey)
                ?? (await this.repository.read<NativeAgentReceipt>(pk, receiptKey))?.payloadHash

            if (prior !== undefined) {
                if (prior !== payloadHash)
                    return sourceConflict()

                continue
            }

            if (
                scope.afterCompletion
                && record.kind === 'state'
                && !['completed', 'failed', 'stopped'].includes(record.state)
            )
                return closedObservation()

            if (
                record.kind !== 'state'
                && !existing
            )
                return invalidLineage()

            if (observation.kind === 'state') {
                const reportedParent = typeof observation.parentNativeChildId === 'string'
                    ? id(observation.parentNativeChildId)
                    : undefined
                const priorParent = existing?.summary.parentObservationId ?? existing?.unresolvedParentObservationId

                if (
                    (observation.parentNativeChildId === null && priorParent)
                    || (reportedParent && existing?.summary.parentage === 'root')
                    || (reportedParent && priorParent && reportedParent !== priorParent)
                )
                    return invalidLineage()

                const claimedParent = reportedParent ?? priorParent

                if (
                    claimedParent
                    && !(await this.validParent(
                        observationId,
                        claimedParent,
                        read,
                    ))
                )
                    return invalidLineage()

                const parentObservationId = claimedParent
                    && await read(claimedParent)
                    ? claimedParent
                    : undefined
                const row = this.updateSummary(
                    scope,
                    observation,
                    observationId,
                    existing,
                    parentObservationId,
                    now,
                )
                touched.set(
                    observationId,
                    {
                        ...row,
                        ...(claimedParent && !parentObservationId && { unresolvedParentObservationId: claimedParent }),
                    },
                )
            } else if (existing)
                touched.set(observationId, existing)

            const activity: ConversationNativeAgentActivity = {
                observationId,
                activityId,
                parentAttemptId: scope.parentAttemptId,
                ...(historical && { historical }),
                createdAt: now,
                ...(record.kind === 'state' ? {
                    kind: record.kind,
                    state: record.state,
                    coverage: record.coverage,
                } : record),
            }
            const activityKey = `${nativeAgentActivityPrefix(scope.sessionGeneration, observationId)
                + conversationSequenceKey(scope.intentSeq)}-${conversationSequenceKey(sequence)}-${activityId}`
            operations.push(
                this.repository.put(
                    pk,
                    receiptKey,
                    { payloadHash },
                ),
                this.repository.put(
                    pk,
                    activityKey,
                    activity,
                ),
            )
            receipts.set(receiptKey, payloadHash)
        }

        const summaries: ConversationNativeAgentSummary[] = []

        for (const [observationId, row] of touched) {
            const summary = {
                ...row.summary,
                revision: meta.eventSeq + summaries.length + 1,
            }
            operations.push(
                this.repository.replace(
                    pk,
                    summaryPrefix + observationId,
                    {
                        ...row,
                        summary,
                    },
                ),
            )
            summaries.push(summary)
        }

        return {
            operations,
            summaries,
        }
    }

    private updateSummary(
        scope: NativeObservationScope,
        observation: NativeAgentStateObservation,
        observationId: string,
        existing: NativeAgentRow | undefined,
        parentObservationId: string | undefined,
        now: number,
    ): NativeAgentRow {
        const latestIntentSeq = existing?.latestIntentSeq ?? 0
        const latestSequence = existing?.latestSequence ?? 0
        const advances = !observation.historical
            && (scope.intentSeq > latestIntentSeq || (scope.intentSeq === latestIntentSeq && observation.sequence > latestSequence))
        const parentage = parentObservationId
            ? 'linked'
            : observation.parentNativeChildId === null
                ? 'root'
                : existing?.summary.parentage ?? 'unknown'
        const first = {
            origin: 'harness-native' as const,
            observationId,
            sessionGeneration: scope.sessionGeneration,
            parentParticipantId: scope.parentParticipantId,
            parentAttemptId: scope.parentAttemptId,
            harness: scope.harness,
            parentage,
            state: observation.historical
                && (observation.state === 'running' || observation.state === 'waiting')
                ? 'unknown' as const
                : observation.state,
            ...(observation.label && { label: observation.label }),
            coverage: observation.coverage,
            revision: 0,
            updatedAt: now,
        }
        const summary: ConversationNativeAgentSummary = {
            ...(existing?.summary ?? first),
            parentage,
            ...(parentObservationId && { parentObservationId }),
            ...(advances && {
                parentAttemptId: scope.parentAttemptId,
                state: observation.state,
                ...(observation.label && { label: observation.label }),
                coverage: observation.coverage,
                updatedAt: now,
            }),
        }

        return {
            summary,
            firstIntentSeq: existing?.firstIntentSeq ?? scope.intentSeq,
            ...(!advances ? {
                ...(existing?.latestIntentSeq !== undefined && { latestIntentSeq: existing.latestIntentSeq }),
                ...(existing?.latestSequence !== undefined && { latestSequence: existing.latestSequence }),
            } : {
                latestIntentSeq: scope.intentSeq,
                latestSequence: observation.sequence,
            }),
        }
    }

    private async validParent(
        observationId: string,
        parentObservationId: string,
        read: (observationId: string) => Promise<NativeAgentRow | undefined>,
    ): Promise<boolean> {
        const visited = new Set([observationId])
        let current: string | undefined = parentObservationId

        while (current) {
            // Bound the lineage check even if an adapter repeatedly
            // supplies faulty parent edges.
            if (
                visited.has(current)
                || visited.size > 100
            )
                return false

            visited.add(current)
            const row = await read(current)
            current = row?.summary.parentObservationId ?? row?.unresolvedParentObservationId
        }

        return true
    }
}
