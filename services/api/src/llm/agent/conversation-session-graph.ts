import {
    type ConversationMeta,
    type ConversationRepository,
} from './conversation-repository.ts'

export const sessionGraphKinds = ['participants', 'tasks', 'attempts', 'turns', 'messages', 'reports', 'commands', 'intents', 'operations', 'delegations', 'effects', 'events'] as const
export type SessionGraphKind = typeof sessionGraphKinds[number]

const prefixes: Record<SessionGraphKind, string> = {
    participants: 'PARTICIPANT#',
    tasks: 'TASK#',
    attempts: 'ATTEMPT#',
    turns: 'TURN#',
    messages: 'PEER_MESSAGE#',
    reports: 'REPORT#',
    commands: 'SESSION_COMMAND#',
    intents: 'SESSION_INTENT#',
    operations: 'OPERATION#',
    delegations: 'EXTERNAL_DELEGATION_RUN#',
    effects: 'TOOL_EFFECT#',
    events: 'EVENT#',
}

type Scope = {
    partition: string
    sessionGeneration: number
}
type Query = {
    kind: SessionGraphKind
    reference?: string
    cursor?: string
    limit: number
}
type Row = Record<string, unknown> & {
    pk?: string
    sk: string
    sessionGeneration?: number
}

const MAX_SCAN = 250
const MAX_BYTES = 24_000
const graphFields = new Set([
    'participantId',
    'senderParticipantId',
    'reporterParticipantId',
    'delegatorParticipantId',
    'assigneeParticipantId',
    'parentParticipantId',
    'childParticipantId',
    'taskId',
    'parentTaskId',
    'requiredReportTaskIds',
    'requestedParticipantId',
    'outputAssetId',
    'attemptId',
    'predecessorAttemptId',
    'currentAttemptId',
    'messageId',
    'replyTo',
    'peerMessageId',
    'turnId',
    'sourceTurnId',
    'commandId',
    'sessionCommandSeq',
    'intentSeq',
    'assignmentIntentSeq',
    'launchIntentSeq',
    'reportSeq',
    'reportSeqs',
    'wakeIntentSeq',
    'referenceWakeIntentSeq',
    'failedIntentSeq',
    'deliveryIntentSeq',
    'inheritedFromParticipantId',
    'eventSeq',
    'fileLockId',
    'claimId',
    'runId',
    'operationId',
    'invocationId',
])

const related = (
    record: Record<string, unknown>,
    reference: string,
): boolean =>
    Object.entries(record).some(([field, value]) => {
        if (
            graphFields.has(field)
            && (value === reference || (typeof value === 'number' && String(value) === reference))
        )
            return true

        if (
            graphFields.has(field)
            && Array.isArray(value)
        )
            return value.some(item => String(item) === reference)

        return value
            && typeof value === 'object'
            && !Array.isArray(value)
            ? related(value as Record<string, unknown>, reference)
            : false
    })

const turnFields = ['turnId', 'clientMessageId', 'commandSeq', 'recipientParticipantId', 'leadRevision', 'sessionTask', 'sessionReportPickup', 'sessionPeerMessage', 'sessionDeliveryFailure', 'state', 'createdAt']
const delegationFields = ['invocationId', 'sessionGeneration', 'taskId', 'participantId', 'attemptId', 'destination', 'destinationId', 'operationId', 'state', 'createdAt', 'updatedAt']
const operationFields = ['operationId', 'turnId', 'runId', 'executionId', 'operationKey', 'stepId', 'stepLabel', 'state', 'createdAt', 'updatedAt', 'childWorkspaceId', 'childConversationAssetId', 'childTurnId']

const entry = (
    row: Row,
    kind: SessionGraphKind,
) => {
    // Runner proof and account reauthentication fields are private to execution.
    const {
        pk: _pk,
        sk: id,
        account: _account,
        ownerId: _owner,
        runnerBilling: _billing,
        nativeWorkerFunding: _funding,
        responseHash: _response,
        nativeThreadId: _thread,
        nativeTurnId: _turn,
        ...record
    } = row

    if (
        kind === 'events'
        && record.type === 'session.participant.changed'
        && record.payload
        && typeof record.payload === 'object'
    ) {
        const {
            nativeWorkerFunding: _funding,
            ...participant
        } = record.payload as Record<string, unknown>
        record.payload = participant
    }

    const selected = kind === 'turns'
        ? turnFields
        : kind === 'operations'
            ? operationFields
            : kind === 'delegations'
                ? delegationFields
                : undefined

    return {
        id,
        ...(selected ? Object.fromEntries(
            Object.entries(record).filter(([field]) => selected.includes(field)),
        ) : record),
    }
}

export const inspectConversationSessionGraph = async (
    repository: ConversationRepository,
    scope: Scope,
    query: Query,
): Promise<Record<string, unknown>> => {
    const prefix = query.kind === 'effects' ? `${prefixes.effects}${scope.sessionGeneration}#` : prefixes[query.kind]

    if (
        query.cursor
        && !query.cursor.startsWith(prefix)
    )
        return { status: 'invalid-cursor' }

    const items = []
    let after = query.cursor
    let scanned = 0
    let bytes = 0
    let more = false

    while (
        scanned < MAX_SCAN
        && items.length < query.limit
    ) {
        const page = await repository.query<Row>(
            scope.partition,
            prefix,
            {
                after,
                limit: 50,
            },
        )

        if (!page.items.length)
            break

        for (const row of page.items) {
            const record = entry(row, query.kind)
            const matches = (row.sessionGeneration === undefined || row.sessionGeneration === scope.sessionGeneration)
                && (query.kind !== 'events' || (typeof row.type === 'string' && (row.type.startsWith('session.') || row.type === 'run.state')))
                && (!query.reference || related(record, query.reference))

            if (matches) {
                const size = Buffer.byteLength(
                    JSON.stringify(record),
                )

                if (
                    items.length
                    && bytes + size > MAX_BYTES
                ) {
                    more = true

                    break
                }

                items.push(record)
                bytes += size
            }

            after = row.sk
            scanned++

            if (
                items.length === query.limit
                || scanned === MAX_SCAN
            ) {
                more = row.sk !== page.items.at(-1)?.sk || Boolean(page.cursor)

                break
            }
        }

        if (
            more
            || !page.cursor
        )
            break
    }

    const meta = await repository.read<ConversationMeta>(scope.partition, 'META')

    if (
        !meta
        || meta.sessionClearRequestedAt !== undefined
        || (meta.sessionGeneration ?? 1) !== scope.sessionGeneration
    )
        return { status: 'unavailable' }

    return {
        kind: query.kind,
        items,
        ...(more
            && after
            ? { cursor: after }
            : {}),
    }
}
