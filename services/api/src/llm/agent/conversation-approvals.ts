import { createHash } from 'node:crypto'
import {
    type CompositionProposal,
} from '@lixpi/capability-system/backend'
import { setTimeout } from 'node:timers/promises'
import {
    agentPrivateSandboxOperation,
    isConversationApprovalPreview,
    CONVERSATION_DEFAULT_PARTICIPANT_ID,
    type AccountWorkContext,
    type ConversationApprovalOperationDetails,
    type ConversationRun,
    type ConversationApprovalDecision,
    type ConversationApprovalRequest,
    type ConversationApprovalResponse,
    type ConversationAttemptIdentity,
    type ConversationParticipantExecution,
    type ConversationPeerMessage,
    type ConversationTask,
    type ConversationPendingApproval,
} from '@lixpi/constants'
import {
    isTransactionConditionalCheckFailure,
    type TransactOperation,
} from '@lixpi/dynamodb-service'
import {
    conversationAttemptFence,
    conversationAttemptOwned,
    type ConversationExecutionPorts,
} from './conversation-participant-execution.ts'
import { assertConversationId } from './conversation-protocol.ts'
import {
    conversationPartition,
    conversationSessionKeys,
    conversationSessionState,
    isConversationGenerationOpen,
    isConversationParticipantDeparted,
    isConversationParticipantTreeOpen,
    type ConversationMeta,
    type ConversationRepository,
    type ConversationStoredSessionIntent,
} from './conversation-repository.ts'
import { ConversationSessionOutbox } from './conversation-session-outbox.ts'

const APPROVAL_WINDOW_MS = 45_000
const approvalPrefix = (generation: number) => `CONVERSATION_APPROVAL#${generation}#`
const assignerPrefix = (
    generation: number,
    participantId: string,
) => `CONVERSATION_ASSIGNER_APPROVAL#${generation}#${participantId}#`

export const conversationApprovalKey = (
    generation: number,
    id: string,
) => `${approvalPrefix(generation)}${id}`
const unavailable = (): ConversationApprovalResponse => ({
    status: 'rejected',
    error: {
        code: 'CONVERSATION_APPROVAL_UNAVAILABLE',
        message: 'This approval is unavailable.',
        recoverable: true,
    },
})
const conflict = (): ConversationApprovalResponse => ({
    status: 'rejected',
    error: {
        code: 'CONVERSATION_APPROVAL_ALREADY_DECIDED',
        message: 'This approval already has a decision.',
        recoverable: false,
    },
})

import {
    type ConversationOwner,
} from './conversation-owner.ts'

type ApprovalIdentity = ConversationAttemptIdentity & {
    native?: {
        operationId: string
        turnId: string
        continuationEpoch: number
    }
}

export type NativeApprovalInput = {
    owner: ConversationOwner
    requesterUserId: string
    operationId: string
    operationDetails: ConversationApprovalOperationDetails
    toolInvocationId: string
    kind: ConversationPendingApproval['kind']
    preview: string
    expectedContinuation: number
}

export type NativeApprovalRegistration = Readonly<{
    owner: ConversationOwner
    target: ApprovalScope
    approvalId: string
    expiresAt: number
}>

export const nativeApprovalOperationId = (
    owner: Pick<ConversationOwner, 'ownerId' | 'epoch'>,
    run: Pick<ConversationRun, 'runId' | 'continuationEpoch'>,
    toolInvocationId: string,
    operation: ConversationApprovalOperationDetails,
): string =>
    createHash('sha256').update(
        JSON.stringify([
            owner.ownerId,
            owner.epoch,
            run.runId,
            run.continuationEpoch,
            toolInvocationId,
            operation,
        ]),
    ).digest('hex')

const validNativePreview = (
    input: NativeApprovalInput,
    operation: ConversationApprovalOperationDetails,
): boolean => {
    if (operation.kind === 'composition-change')
        return input.kind === operation.kind
            && typeof operation.summary === 'string'
            && operation.summary.length > 0
            && operation.summary.length <= 512
            && typeof operation.proposal === 'string'
            && operation.proposal.length > 0
            && Buffer.byteLength(operation.proposal) <= 96 * 1024
            && input.preview === operation.summary

    const label = operation.kind === 'write'
        ? `Write /scratch/${operation.name}`
        : 'Run a shell script against private /scratch/input.txt'

    return input.kind === (operation.kind === 'write' ? 'file-change' : 'command-execution')
        && input.preview === `${label}\nOperation ${input.operationId}`
}

export type ApprovalScope = {
    organizationId: string
    workspaceId: string
    conversationAssetId: string
    requesterUserId: string
    identity: ApprovalIdentity
    taskId?: string
    account?: AccountWorkContext
}

export type AssignerApprovalScope = {
    organizationId: string
    workspaceId: string
    conversationAssetId: string
    sessionGeneration: number
    participantId: string
    userId: string
    fences: () => Promise<TransactOperation[]>
}

type AssignerRoute = {
    taskId: string
    participantId: string
    assignmentIntentSeq: number
}

type ApprovalRow = ConversationPendingApproval & {
    identity: ApprovalIdentity
    requesterUserId: string
    revision: number
    assigner?: AssignerRoute
    answer?: {
        userId: string
        participantId?: string
        decision: ConversationApprovalDecision
    }
    consumed?: boolean
}

export const approvalRequest = (input: unknown): ConversationApprovalRequest => {
    if (
        !input
        || typeof input !== 'object'
        || Array.isArray(input)
    )
        throw new Error('INVALID_CONVERSATION_APPROVAL_REQUEST')

    const request = input as Partial<ConversationApprovalRequest>
    const fields = request.kind === 'respond'
        ? ['kind', 'protocolVersion', 'workspaceId', 'conversationAssetId', 'sessionGeneration', 'approvalId', 'decision']
        : ['kind', 'protocolVersion', 'workspaceId', 'conversationAssetId', 'sessionGeneration']

    if (
        request.protocolVersion !== 1
        || !Number.isSafeInteger(request.sessionGeneration)
        || request.sessionGeneration! < 1
        || !['list', 'respond'].includes(request.kind ?? '')
        || Object.keys(request).some(field => !fields.includes(field))
    )
        throw new Error('INVALID_CONVERSATION_APPROVAL_REQUEST')

    assertConversationId(request.workspaceId)
    assertConversationId(request.conversationAssetId)

    if (request.kind === 'respond') {
        assertConversationId(request.approvalId)

        if (
            request.decision !== 'allow'
            && request.decision !== 'deny'
        )
            throw new Error('INVALID_CONVERSATION_APPROVAL_REQUEST')
    }

    return request as ConversationApprovalRequest
}

export class ConversationApprovals {
    constructor(
        private readonly repository: ConversationRepository,
        private readonly ports: Pick<ConversationExecutionPorts, 'authorize' | 'now'> & Partial<Pick<ConversationExecutionPorts, 'dispatchScheduled'>>,
    ) {}

    private active = async (
        pk: string,
        meta: ConversationMeta,
        identity: ApprovalIdentity,
    ): Promise<boolean> => {
        if (
            meta.sessionClearRequestedAt !== undefined
            || !isConversationGenerationOpen(meta, identity.sessionGeneration)
        )
            return false

        if (identity.native) {
            const run = meta.run

            return (
                identity.participantId === CONVERSATION_DEFAULT_PARTICIPANT_ID
                    && meta.leaseOwner === identity.ownerId
                    && meta.epoch === identity.ownershipEpoch
                    && (meta.leaseExpiresAt ?? 0) > this.ports.now()
                    && !meta.nativeParticipantRevoked
                    && run?.runId === identity.attemptId
                    && run.turnId === identity.native.turnId
                    && run.epoch === identity.ownershipEpoch
                    && run.continuationEpoch === identity.native.continuationEpoch
                    && ['running', 'waiting-tools'].includes(run.state)
                    && await isConversationParticipantTreeOpen(
                        this.repository,
                        pk,
                        meta,
                        identity.participantId,
                    )
            )
        }

        const execution = await this.repository.read<ConversationParticipantExecution>(
            pk,
            conversationSessionKeys.execution(identity.participantId),
        )

        return conversationAttemptOwned(
            execution,
            identity,
            this.ports.now(),
        )
            && execution.recoveryUntil === undefined
            && await isConversationParticipantTreeOpen(
                this.repository,
                pk,
                meta,
                identity.participantId,
            )
    }

    private scope = async (
        organizationId: string,
        workspaceId: string,
        conversationAssetId: string,
        generation: number,
    ) => {
        const pk = conversationPartition(organizationId, conversationAssetId)
        const meta = await this.repository.read<ConversationMeta>(pk, 'META')

        return meta?.workspaceId === workspaceId
            && isConversationGenerationOpen(meta, generation)
            ? {
                pk,
                meta,
            }
            : undefined
    }

    private fences = (
        pk: string,
        meta: ConversationMeta,
        identity: ApprovalIdentity,
    ) => {
        if (identity.native) {
            const owner = this.repository.ownerFence(
                meta,
                this.ports.now(),
            )

            return [{
                ...owner,
                conditionExpression: `${owner.conditionExpression} AND attribute_not_exists(#clearing) AND #revision = :revision AND #run.#runId = :runId AND #run.#turnId = :turnId AND #run.#runEpoch = :runEpoch AND #run.#continuation = :continuation AND #run.#state = :state`,
                expressionAttributeNames: {
                    ...owner.expressionAttributeNames,
                    '#clearing': 'sessionClearRequestedAt',
                    '#revision': 'revision',
                    '#run': 'run',
                    '#runId': 'runId',
                    '#turnId': 'turnId',
                    '#runEpoch': 'epoch',
                    '#continuation': 'continuationEpoch',
                    '#state': 'state',
                },
                expressionAttributeValues: {
                    ...owner.expressionAttributeValues,
                    ':revision': meta.revision,
                    ':runId': identity.attemptId,
                    ':turnId': identity.native.turnId,
                    ':runEpoch': identity.ownershipEpoch,
                    ':continuation': identity.native.continuationEpoch,
                    ':state': meta.run!.state,
                },
            }]
        }

        const attempt = conversationAttemptFence(
            this.repository,
            pk,
            identity,
            this.ports.now(),
        )

        return [
            {
                type: 'check' as const,
                tableName: this.repository.tableName,
                key: {
                    pk,
                    sk: 'META',
                },
                conditionExpression: '#revision = :revision',
                expressionAttributeNames: { '#revision': 'revision' },
                expressionAttributeValues: { ':revision': meta.revision },
            },
            {
                ...attempt,
                conditionExpression: `${attempt.conditionExpression} AND attribute_not_exists(#recovery)`,
                expressionAttributeNames: {
                    ...attempt.expressionAttributeNames,
                    '#recovery': 'recoveryUntil',
                },
            },
        ]
    }

    private eligible = (
        meta: ConversationMeta,
        record: ApprovalRow,
        userId: string,
    ): boolean => userId === meta.ownerUserId || userId === record.requesterUserId

    readonly browser = async (
        input: unknown,
        userId: string,
    ): Promise<ConversationApprovalResponse> => {
        const request = approvalRequest(input)

        try {
            const access = await this.ports.authorize(
                request.workspaceId,
                userId,
                true,
            )
            const scope = await this.scope(
                access.organizationId,
                request.workspaceId,
                request.conversationAssetId,
                request.sessionGeneration,
            )

            if (
                !scope
                || access.userId !== userId
                || access.workspaceId !== request.workspaceId
            )
                return unavailable()

            const {
                pk,
                meta,
            } = scope

            if (request.kind === 'list') {
                const { items } = await this.repository.query<ApprovalRow>(
                    pk,
                    approvalPrefix(request.sessionGeneration),
                    {
                        descending: true,
                        limit: 40,
                    },
                )
                const preliminary = items.filter(
                    record => !record.consumed && !record.answer && record.expiresAt > this.ports.now() && this.eligible(
                        meta,
                        record,
                        userId,
                    ),
                )
                let visibleMeta = meta

                if (preliminary.some(record => (record.identity.native || record.kind === 'composition-change') && record.operationDetails)) {
                    const fresh = await this.ports.authorize(
                        request.workspaceId,
                        userId,
                        true,
                    )
                    const scope = await this.scope(
                        fresh.organizationId,
                        request.workspaceId,
                        request.conversationAssetId,
                        request.sessionGeneration,
                    )

                    if (
                        !scope
                        || scope.pk !== pk
                        || fresh.userId !== userId
                        || fresh.workspaceId !== request.workspaceId
                    )
                        return unavailable()

                    visibleMeta = scope.meta
                }

                const current = await Promise.all(
                    preliminary.map(
                        async record => this.eligible(
                            visibleMeta,
                            record,
                            userId,
                        ) && await this.active(
                            pk,
                            visibleMeta,
                            record.identity,
                        ),
                    ),
                )

                const approvals: ConversationPendingApproval[] = []
                let remaining = 524_288

                for (const [index, record] of preliminary.entries()) {
                    if (
                        !current[index]
                        || record.expiresAt <= this.ports.now()
                    )
                        continue

                    const {
                        approvalId,
                        participantId,
                        attemptId,
                        kind,
                        preview,
                        expiresAt,
                        operationDetails,
                    } = record
                    const proposal = {
                        approvalId,
                        participantId,
                        attemptId,
                        kind,
                        preview,
                        expiresAt,
                        ...((record.identity.native || record.kind === 'composition-change') && operationDetails && { operationDetails }),
                    }
                    remaining -= Buffer.byteLength(
                        JSON.stringify(proposal),
                    ) + 1

                    if (remaining < 0)
                        break

                    approvals.push(proposal)
                }

                return {
                    status: 'ok',
                    approvals,
                }
            }

            const sk = conversationApprovalKey(request.sessionGeneration, request.approvalId)
            const row = await this.repository.read<ApprovalRow>(pk, sk)

            if (
                !row
                || row.expiresAt <= this.ports.now()
                || !this.eligible(
                    meta,
                    row,
                    userId,
                )
                || !(await this.active(
                    pk,
                    meta,
                    row.identity,
                ))
            )
                return unavailable()

            if (
                row.consumed
                && !row.answer
            )
                return unavailable()

            if (row.answer)
                return !row.answer.participantId
                    && row.answer.userId === userId
                    && row.answer.decision === request.decision
                    ? { status: 'accepted' }
                    : conflict()

            try {
                const {
                    operationDetails: _removed,
                    ...answered
                } = row
                await this.repository.commit([
                    ...access.fences,
                    ...this.fences(
                        pk,
                        meta,
                        row.identity,
                    ),
                    this.repository.put(
                        pk,
                        sk,
                        {
                            ...answered,
                            answer: {
                                userId,
                                decision: request.decision,
                            },
                            revision: row.revision + 1,
                        },
                        row.revision,
                    ),
                ])

                return { status: 'accepted' }
            } catch (error) {
                if (!isTransactionConditionalCheckFailure(error))
                    throw error

                const latest = await this.repository.read<ApprovalRow>(pk, sk)

                return latest?.answer?.userId === userId
                    && !latest.answer.participantId
                    && latest.answer.decision === request.decision
                    && latest.expiresAt > this.ports.now()
                    && await this.active(
                        pk,
                        meta,
                        latest.identity,
                    )
                    ? { status: 'accepted' }
                    : unavailable()
            }
        } catch (error) {
            if (
                error instanceof Error
                && ['CONVERSATION_WORKSPACE_ACCESS_DENIED', 'ACCOUNT_ADMISSION_DENIED'].includes(error.message)
            )
                return unavailable()

            throw error
        }
    }

    readonly open = async (
        target: ApprovalScope,
        input: Pick<ConversationPendingApproval, 'approvalId' | 'kind' | 'preview' | 'operationDetails'>,
    ) => {
        for (let retry = 0; retry < 3; retry++) {
            const result = await this.openOnce(target, input)

            if (result)
                return result
        }

        return { decision: 'deny' }
    }

    async confirmComposition(
        target: ApprovalScope,
        proposal: CompositionProposal,
        signal: AbortSignal,
        assertCurrent: () => Promise<void>,
    ): Promise<{
        proposalId: string
        decision: 'approve' | 'deny'
        expiresAt: number
    } | undefined> {
        if (
            target.workspaceId !== proposal.workspaceId
            || signal.aborted
        )
            return undefined

        const serialized = JSON.stringify(proposal)

        if (Buffer.byteLength(serialized) > 96 * 1024)
            return undefined

        const summary = `Composition ${proposal.change.action}: ${proposal.change.entryId}`
        const approvalId = `a_${createHash('sha256')
            .update(
                JSON.stringify([target.identity, proposal.id]),
            )
            .digest('hex')}`
        await assertCurrent()
        const opened = await this.open(
            target,
            {
                approvalId,
                kind: 'composition-change',
                preview: summary,
                operationDetails: {
                    kind: 'composition-change',
                    summary,
                    proposal: serialized,
                },
            },
        )
        const expiresAt = opened.expiresAt

        if (!expiresAt)
            return undefined

        try {
            while (
                this.ports.now() < expiresAt
                && !signal.aborted
            ) {
                await assertCurrent()
                const reply = await this.take(target, approvalId)

                if (reply.decision === 'allow')
                    return {
                        proposalId: proposal.id,
                        decision: 'approve',
                        expiresAt,
                    }

                if (!reply.pending)
                    return {
                        proposalId: proposal.id,
                        decision: 'deny',
                        expiresAt,
                    }

                await setTimeout(
                    500,
                    undefined,
                    { signal },
                )
            }
        } finally {
            try {
                await this.cancel(target, approvalId)
            } catch {
                // Approval consumption and expiry independently fence the decision.
            }
        }

        return undefined
    }

    private async openOnce(
        target: ApprovalScope,
        input: Pick<ConversationPendingApproval, 'approvalId' | 'kind' | 'preview' | 'operationDetails'>,
    ) {
        const { identity } = target
        const scope = await this.scope(
            target.organizationId,
            target.workspaceId,
            target.conversationAssetId,
            identity.sessionGeneration,
        )

        if (
            !scope
            || !(await this.active(
                scope.pk,
                scope.meta,
                identity,
            ))
        )
            return { decision: 'deny' }

        const {
            pk,
            meta,
        } = scope
        const sk = conversationApprovalKey(identity.sessionGeneration, input.approvalId)
        const existing = await this.repository.read<ApprovalRow>(pk, sk)

        if (existing)
            return this.matches(existing, target)
                && existing.kind === input.kind
                && existing.preview === input.preview
                && (input.kind !== 'composition-change' || JSON.stringify(existing.operationDetails) === JSON.stringify(input.operationDetails))
                ? { expiresAt: existing.expiresAt }
                : { decision: 'deny' }

        const access = await this.ports.authorize(
            target.workspaceId,
            target.requesterUserId,
            true,
        )

        if (
            access.organizationId !== target.organizationId
            || access.workspaceId !== target.workspaceId
            || access.userId !== target.requesterUserId
        )
            return { decision: 'deny' }

        const expiresAt = this.ports.now() + APPROVAL_WINDOW_MS
        // The external file-change request provides paths without the actual diff.
        const route = !identity.native
            && target.taskId
            && input.kind === 'command-execution'
            && isConversationApprovalPreview(input.kind, input.preview)
            ? await this.assignerFor(
                pk,
                meta,
                target.taskId,
                identity,
                target.requesterUserId,
            )
            : undefined
        const row: ApprovalRow = {
            ...input,
            participantId: identity.participantId,
            attemptId: identity.attemptId,
            identity,
            requesterUserId: target.requesterUserId,
            ...(route ? { assigner: route } : {}),
            expiresAt,
            revision: 1,
        }
        const operations = [
            ...access.fences,
            ...this.fences(
                pk,
                meta,
                identity,
            ).slice(route ? 1 : 0),
            this.repository.put(
                pk,
                sk,
                row,
            ),
        ]

        if (route) {
            const now = this.ports.now()
            const intentSeq = conversationSessionState(meta).sessionIntentSeq + 1
            const messageId = `approval-notice-${intentSeq}`
            const message: ConversationPeerMessage = {
                messageId,
                messageType: 'message',
                participantId: route.participantId,
                senderParticipantId: identity.participantId,
                sessionGeneration: identity.sessionGeneration,
                taskId: route.taskId,
                attemptId: identity.attemptId,
                approvalNotification: input.approvalId,
                text: `A helper requested approval for a native operation on task ${route.taskId}. Call inspect_session_approval with approvalRef ${input.approvalId} to review the action before responding.`,
                state: 'accepted',
                createdAt: now,
                updatedAt: now,
            }
            operations.push(
                this.repository.put(
                    pk,
                    'META',
                    {
                        ...meta,
                        revision: meta.revision + 1,
                        sessionIntentSeq: intentSeq,
                        updatedAt: now,
                    },
                    meta.revision,
                ),
            )
            operations.push(
                this.taskFence(pk, row),
                this.repository.put(
                    pk,
                    conversationSessionKeys.peerMessage(messageId),
                    message,
                ),
                this.repository.put(
                    pk,
                    `${assignerPrefix(identity.sessionGeneration, route.participantId)}${input.approvalId}`,
                    { approvalId: input.approvalId },
                ),
                ...new ConversationSessionOutbox(this.repository).write(
                    {
                        ...target,
                        account: access.account ?? target.account,
                    },
                    {
                        intentSeq,
                        commandId: messageId,
                        kind: 'deliver-peer-message',
                        sessionGeneration: identity.sessionGeneration,
                        participantId: route.participantId,
                        peerMessageId: messageId,
                        actorUserId: target.requesterUserId,
                        state: 'pending',
                        createdAt: now,
                    },
                    now,
                ),
            )
        }

        try {
            await this.repository.commit(operations)

            if (route)
                this.ports.dispatchScheduled?.(
                    this.ports.now(),
                )

            return { expiresAt }
        } catch (error) {
            if (!isTransactionConditionalCheckFailure(error))
                throw error

            return undefined
        }
    }

    readonly take = async (
        target: ApprovalScope,
        approvalId: string,
    ) => {
        const { identity } = target
        const scope = await this.scope(
            target.organizationId,
            target.workspaceId,
            target.conversationAssetId,
            identity.sessionGeneration,
        )

        if (
            !scope
            || !(await this.active(
                scope.pk,
                scope.meta,
                identity,
            ))
        )
            return { decision: 'deny' }

        const {
            pk,
            meta,
        } = scope
        const sk = conversationApprovalKey(identity.sessionGeneration, approvalId)
        const row = await this.repository.read<ApprovalRow>(pk, sk)

        if (
            !row
            || row.consumed
            || row.expiresAt <= this.ports.now()
            || !this.matches(row, target)
        )
            return { decision: 'deny' }

        if (!row.answer)
            return { pending: true }

        if (
            !this.eligible(
                meta,
                row,
                row.answer.userId,
            )
            || (row.answer.participantId !== undefined && !(await this.availableToAssigner(
                pk,
                meta,
                row,
                row.answer.participantId,
            )))
        )
            return { decision: 'deny' }

        try {
            const access = await this.ports.authorize(
                target.workspaceId,
                row.answer.userId,
                true,
            )

            if (
                access.organizationId !== target.organizationId
                || access.workspaceId !== target.workspaceId
                || access.userId !== row.answer.userId
                || row.expiresAt <= this.ports.now()
            )
                return { decision: 'deny' }

            await this.repository.commit([
                ...access.fences,
                ...this.fences(
                    pk,
                    meta,
                    identity,
                ),
                ...(row.answer.participantId ? [this.taskFence(pk, row)] : []),
                this.repository.put(
                    pk,
                    sk,
                    {
                        ...row,
                        revision: row.revision + 1,
                        consumed: true,
                    },
                    row.revision,
                ),
            ])

            return { decision: this.ports.now() < row.expiresAt ? row.answer.decision : 'deny' }
        } catch (error) {
            if (
                !isTransactionConditionalCheckFailure(error)
                && !(error instanceof Error && ['CONVERSATION_WORKSPACE_ACCESS_DENIED', 'ACCOUNT_ADMISSION_DENIED'].includes(error.message))
            )
                throw error

            return { decision: 'deny' }
        }
    }

    readonly cancel = async (
        target: ApprovalScope,
        approvalId: string,
    ): Promise<void> => {
        const { identity } = target
        const scope = await this.scope(
            target.organizationId,
            target.workspaceId,
            target.conversationAssetId,
            identity.sessionGeneration,
        )

        if (
            !scope
            || !(await this.active(
                scope.pk,
                scope.meta,
                identity,
            ))
        )
            return

        const {
            pk,
            meta,
        } = scope
        const sk = conversationApprovalKey(identity.sessionGeneration, approvalId)
        const row = await this.repository.read<ApprovalRow>(pk, sk)

        if (
            !row
            || row.consumed
            || !this.matches(row, target)
        )
            return

        try {
            const {
                operationDetails: _removed,
                ...canceled
            } = row
            await this.repository.commit([
                ...this.fences(
                    pk,
                    meta,
                    identity,
                ),
                this.repository.put(
                    pk,
                    sk,
                    {
                        ...canceled,
                        consumed: true,
                        revision: row.revision + 1,
                    },
                    row.revision,
                ),
            ])
        } catch (error) {
            if (!isTransactionConditionalCheckFailure(error))
                throw error
        }
    }

    readonly registerNative = async (input: NativeApprovalInput): Promise<NativeApprovalRegistration | undefined> => {
        const {
            owner,
            requesterUserId,
            operationId,
            expectedContinuation,
            kind,
            preview,
        } = input

        if (
            requesterUserId !== owner.job.userId
            || owner.abort.signal.aborted
        )
            return undefined

        const meta = await owner.read()
        const run = meta.run
        const operation = input.operationDetails?.kind === 'composition-change'
            ? input.operationDetails
            : agentPrivateSandboxOperation(input.operationDetails)

        if (
            !operation
            || (operation.kind !== 'write' && operation.kind !== 'script' && operation.kind !== 'composition-change')
            || !validNativePreview(input, operation)
        )
            return undefined

        if (
            typeof input.toolInvocationId !== 'string'
            || !input.toolInvocationId.length
            || input.toolInvocationId.length > 512
        )
            return undefined

        if (
            !run
            || nativeApprovalOperationId(
                owner,
                run,
                input.toolInvocationId,
                operation,
            ) !== operationId
        )
            return undefined

        if (
            !run
            || run.continuationEpoch !== expectedContinuation
        )
            return undefined

        const target: ApprovalScope = {
            organizationId: owner.job.organizationId,
            workspaceId: owner.job.workspaceId,
            conversationAssetId: owner.job.conversationAssetId,
            requesterUserId,
            identity: {
                participantId: CONVERSATION_DEFAULT_PARTICIPANT_ID,
                attemptId: run.runId,
                sessionGeneration: conversationSessionState(meta).sessionGeneration,
                ownerId: owner.ownerId,
                ownershipEpoch: owner.epoch,
                native: {
                    operationId,
                    turnId: run.turnId,
                    continuationEpoch: expectedContinuation,
                },
            },
        }
        const issued = owner.job.dueAt.toString(36).padStart(10, '0')
        const approvalId = `a_${issued}_${createHash('sha256').update(
            JSON.stringify(target),
        ).digest('hex')}`
        const opened = await this.open(
            target,
            {
                approvalId,
                kind,
                preview,
                operationDetails: operation,
            },
        )

        return 'expiresAt' in opened
            && opened.expiresAt
            ? {
                owner,
                target,
                approvalId,
                expiresAt: opened.expiresAt,
            }
            : undefined
    }

    readonly waitForNativeDecision = async (
        registration: NativeApprovalRegistration,
        signal: AbortSignal,
    ): Promise<boolean> => {
        const {
            owner,
            target,
            approvalId,
            expiresAt,
        } = registration
        const current = () => !signal.aborted && !owner.abort.signal.aborted && expiresAt > this.ports.now()
        const stop = AbortSignal.any([signal, owner.abort.signal])

        try {
            while (current()) {
                await owner.fences(target.identity.native!.continuationEpoch)

                if (!current())
                    return false

                const reply = await this.take(target, approvalId)

                if (reply.decision === 'allow')
                    return current()

                if (!reply.pending)
                    return false

                await setTimeout(
                    Math.min(
                        500,
                        Math.max(1, expiresAt - this.ports.now()),
                    ),
                    undefined,
                    { signal: stop },
                )
            }
        } catch (error) {
            if (
                !stop.aborted
                && !(error instanceof Error && ['CONVERSATION_OWNER_LOST', 'CONVERSATION_CONTINUATION_STOPPED', 'CONVERSATION_WORKSPACE_ACCESS_DENIED', 'ACCOUNT_ADMISSION_DENIED'].includes(error.message))
            )
                throw error
        } finally {
            try {
                await this.cancel(target, approvalId)
            } catch {
                // Scope and expiry still fence this approval if it could not be retired.
            }
        }

        return false
    }

    private async assignerFor(
        pk: string,
        meta: ConversationMeta,
        taskId: string,
        identity: ApprovalIdentity,
        userId: string,
    ): Promise<AssignerRoute | undefined> {
        const task = await this.repository.read<ConversationTask>(
            pk,
            conversationSessionKeys.task(taskId),
        )

        if (
            !task
            || task.sessionGeneration !== identity.sessionGeneration
            || task.assigneeParticipantId !== identity.participantId
            || task.currentAttemptId !== identity.attemptId
            || task.state !== 'running'
            || task.correction
            || task.delegatorParticipantId === identity.participantId
            || task.assignmentIntentSeq === undefined
        )
            return undefined

        const assigner = task.delegatorParticipantId
        const assignment = await this.repository.read<ConversationStoredSessionIntent>(
            pk,
            conversationSessionKeys.intent(task.assignmentIntentSeq),
        )

        if (
            assignment?.actorUserId !== userId
            || assignment.taskId !== taskId
            || assignment.sessionGeneration !== identity.sessionGeneration
            || (await isConversationParticipantDeparted(
                this.repository,
                pk,
                meta,
                assigner,
            ))
            || !(await isConversationParticipantTreeOpen(
                this.repository,
                pk,
                meta,
                assigner,
            ))
        )
            return undefined

        return {
            taskId,
            participantId: assigner,
            assignmentIntentSeq: task.assignmentIntentSeq,
        }
    }

    private taskFence(
        pk: string,
        row: ApprovalRow,
    ): TransactOperation {
        return {
            type: 'check',
            tableName: this.repository.tableName,
            key: {
                pk,
                sk: conversationSessionKeys.task(row.assigner!.taskId),
            },
            conditionExpression: '#generation = :generation AND #assignee = :assignee AND #assigner = :assigner AND #attempt = :attempt AND #assignment = :assignment AND #state = :running AND attribute_not_exists(#correction)',
            expressionAttributeNames: {
                '#generation': 'sessionGeneration',
                '#assignee': 'assigneeParticipantId',
                '#assigner': 'delegatorParticipantId',
                '#attempt': 'currentAttemptId',
                '#assignment': 'assignmentIntentSeq',
                '#state': 'state',
                '#correction': 'correction',
            },
            expressionAttributeValues: {
                ':generation': row.identity.sessionGeneration,
                ':assignee': row.participantId,
                ':assigner': row.assigner!.participantId,
                ':attempt': row.attemptId,
                ':assignment': row.assigner!.assignmentIntentSeq,
                ':running': 'running',
            },
        }
    }

    private async availableToAssigner(
        pk: string,
        meta: ConversationMeta,
        row: ApprovalRow | undefined,
        participantId: string,
    ): Promise<boolean> {
        if (
            row?.assigner?.participantId !== participantId
            || row.consumed
            || row.expiresAt <= this.ports.now()
            || !(await this.active(
                pk,
                meta,
                row.identity,
            ))
        )
            return false

        const route = await this.assignerFor(
            pk,
            meta,
            row.assigner.taskId,
            row.identity,
            row.requesterUserId,
        )

        return route?.participantId === participantId
            && route.assignmentIntentSeq === row.assigner.assignmentIntentSeq
    }

    async shouldNotifyAssigner(
        pk: string,
        meta: ConversationMeta,
        message: ConversationPeerMessage,
    ): Promise<boolean> {
        const row = await this.repository.read<ApprovalRow>(
            pk,
            conversationApprovalKey(message.sessionGeneration, message.approvalNotification!),
        )

        return !row?.answer && await this.availableToAssigner(
            pk,
            meta,
            row,
            message.participantId,
        )
    }

    private async assignerScope(target: AssignerApprovalScope) {
        const access = await this.ports.authorize(
            target.workspaceId,
            target.userId,
            true,
        )

        return access.organizationId === target.organizationId
            && access.workspaceId === target.workspaceId
            && access.userId === target.userId
            ? await this.scope(
                target.organizationId,
                target.workspaceId,
                target.conversationAssetId,
                target.sessionGeneration,
            )
            : undefined
    }

    toolsForAssigner(resolve: () => Promise<AssignerApprovalScope>) {
        return {
            inspect: async (approvalId?: string) => await this.inspectAsAssigner(await resolve(), approvalId),
            respond: async (approvalId: string, decision: ConversationApprovalDecision) => await this.respondAsAssigner(
                await resolve(),
                approvalId,
                decision,
            ),
        }
    }

    async inspectAsAssigner(
        target: AssignerApprovalScope,
        approvalId?: string,
    ): Promise<Record<string, unknown>> {
        const scope = await this.assignerScope(target)

        if (!scope)
            return { status: 'unavailable' }

        const {
            pk,
            meta,
        } = scope
        const pending = approvalId ? [{ approvalId }] : (await this.repository.query<{ approvalId: string }>(
            pk,
            assignerPrefix(target.sessionGeneration, target.participantId),
            {
                descending: true,
                limit: 40,
            },
        )).items
        const approvals = []

        for (const reference of pending) {
            const row = await this.repository.read<ApprovalRow>(
                pk,
                conversationApprovalKey(target.sessionGeneration, reference.approvalId),
            )

            if (
                row?.requesterUserId !== target.userId
                || row.answer
                || !(await this.availableToAssigner(
                    pk,
                    meta,
                    row,
                    target.participantId,
                ))
            )
                continue

            approvals.push({
                approvalRef: row.approvalId,
                taskRef: row.assigner!.taskId,
                participantRef: row.participantId,
                attemptRef: row.attemptId,
                kind: row.kind,
                preview: row.preview,
                expiresAt: row.expiresAt,
            })
        }

        const fences = await this.assignerFences(
            pk,
            meta,
            target,
        )

        if (!fences)
            return { status: 'unavailable' }

        try {
            await this.repository.commit(fences)

            return {
                status: 'ok',
                approvals,
            }
        } catch (error) {
            if (!isTransactionConditionalCheckFailure(error))
                throw error

            return { status: 'unavailable' }
        }
    }

    async respondAsAssigner(
        target: AssignerApprovalScope,
        approvalId: string,
        decision: ConversationApprovalDecision,
    ): Promise<ConversationApprovalResponse> {
        const scope = await this.assignerScope(target)

        if (!scope)
            return unavailable()

        const {
            pk,
            meta,
        } = scope
        const sk = conversationApprovalKey(target.sessionGeneration, approvalId)
        const row = await this.repository.read<ApprovalRow>(pk, sk)

        if (
            row?.requesterUserId !== target.userId
            || row.identity.native
            || row.kind !== 'command-execution'
            || !isConversationApprovalPreview(row.kind, row.preview)
            || !(await this.availableToAssigner(
                pk,
                meta,
                row,
                target.participantId,
            ))
        )
            return unavailable()

        const responderFences = await this.assignerFences(
            pk,
            meta,
            target,
        )

        if (
            !responderFences
            || row.expiresAt <= this.ports.now()
        )
            return unavailable()

        try {
            const [, ...requesterFences] = this.fences(
                pk,
                meta,
                row.identity,
            )
            await this.repository.commit([
                ...responderFences,
                ...requesterFences,
                this.taskFence(pk, row),
                ...(row.answer ? [] : [this.repository.put(
                    pk,
                    sk,
                    {
                        ...row,
                        answer: {
                            userId: target.userId,
                            participantId: target.participantId,
                            decision,
                        },
                        revision: row.revision + 1,
                    },
                    row.revision,
                )]),
            ])

            if (!row.answer)
                return { status: 'accepted' }

            return row.answer.participantId === target.participantId
                && row.answer.userId === target.userId
                && row.answer.decision === decision
                ? { status: 'accepted' }
                : conflict()
        } catch (error) {
            if (!isTransactionConditionalCheckFailure(error))
                throw error

            return unavailable()
        }
    }

    private async assignerFences(
        pk: string,
        meta: ConversationMeta,
        target: AssignerApprovalScope,
    ): Promise<TransactOperation[] | undefined> {
        const fences = await target.fences()
        const index = fences.findIndex(item => item.type === 'check' && item.key.pk === pk && item.key.sk === 'META')
        const current = fences[index]

        if (current?.type !== 'check')
            return undefined

        return fences.map(
            (operation, position) => position === index ? {
                ...current,
                conditionExpression: `${current.conditionExpression} AND #approvalRevision = :approvalRevision`,
                expressionAttributeNames: {
                    ...current.expressionAttributeNames,
                    '#approvalRevision': 'revision',
                },
                expressionAttributeValues: {
                    ...current.expressionAttributeValues,
                    ':approvalRevision': meta.revision,
                },
            } : operation,
        )
    }

    private matches = (
        row: ApprovalRow,
        target: ApprovalScope,
    ): boolean =>
        row.requesterUserId === target.requesterUserId
            && row.participantId === target.identity.participantId
            && row.attemptId === target.identity.attemptId
            && row.identity.sessionGeneration === target.identity.sessionGeneration
            && row.identity.ownershipEpoch === target.identity.ownershipEpoch
            && row.identity.ownerId === target.identity.ownerId
            && row.identity.native?.operationId === target.identity.native?.operationId
            && row.identity.native?.turnId === target.identity.native?.turnId
            && row.identity.native?.continuationEpoch === target.identity.native?.continuationEpoch
}
