import {
    CONVERSATION_DEFAULT_PARTICIPANT_ID,
    type AccountWorkContext,
    type ConversationSessionIntent,
    type ConversationTask,
} from '@lixpi/constants'
import {
    type TransactOperation,
} from '@lixpi/dynamodb-service'
import {
    conversationDueKey,
    conversationDuePartition,
    conversationPartition,
    conversationSequenceKey,
    conversationSessionKeys,
    type ConversationDispatch,
    type ConversationRepository,
    type ConversationStoredSessionIntent,
} from './conversation-repository.ts'

import { workflowInputsReady } from './conversation-workflow-inputs.ts'

export type ConversationOutboxScope = {
    organizationId: string
    workspaceId: string
    conversationAssetId: string
    account?: AccountWorkContext
}

export const sessionIntentJobId = (intentSeq: number): string => `intent-${intentSeq}`
export const workflowMcpRequiredReason = 'CONVERSATION_WORKFLOW_MCP_REQUIRED'

const participantQueue = (participantId: string): string => `PARTICIPANT_QUEUE#${participantId}#`

const queueKey = (
    participantId: string,
    intent: ConversationSessionIntent,
): string =>
    `${participantQueue(participantId)}${intent.recoveryOrigin === 'task-correction' ? '!CORRECTION#' : ''}${conversationSequenceKey(intent.intentSeq)}`

const queuedParticipant = (intent: ConversationSessionIntent): string | undefined => (intent.kind === 'deliver-task' || intent.kind === 'deliver-message')
    && intent.participantId !== CONVERSATION_DEFAULT_PARTICIPANT_ID
    ? intent.participantId
    : undefined

// Builds the rows that commit an intent and publish it through the same
// DynamoDB outbox the built-in agent uses. The due row is swept to JetStream;
// the conversation row is what the consumer trusts, so a redelivered message
// without it does nothing.
export class ConversationSessionOutbox {
    constructor(private readonly repository: ConversationRepository) {}

    dispatch(
        scope: ConversationOutboxScope,
        intent: ConversationStoredSessionIntent,
        dueAt: number,
    ): ConversationDispatch {
        const account = intent.account ?? scope.account

        return {
            jobId: sessionIntentJobId(intent.intentSeq),
            purpose: 'session-intent',
            intentSeq: intent.intentSeq,
            ...(intent.deliveryRevision === undefined ? {} : { deliveryRevision: intent.deliveryRevision }),
            organizationId: scope.organizationId,
            workspaceId: scope.workspaceId,
            conversationAssetId: scope.conversationAssetId,
            userId: intent.actorUserId ?? '',
            turnId: intent.turnId ?? sessionIntentJobId(intent.intentSeq),
            dueAt,
            ...(account ? { account } : {}),
        }
    }

    // Writes a new intent with its outbox rows.
    write(
        scope: ConversationOutboxScope,
        intent: ConversationSessionIntent,
        dueAt: number,
    ): TransactOperation[] {
        const pk = conversationPartition(scope.organizationId, scope.conversationAssetId)
        const participantId = queuedParticipant(intent)

        return [
            this.repository.put(
                pk,
                conversationSessionKeys.intent(intent.intentSeq),
                {
                    ...intent,
                    ...(scope.account ? { account: scope.account } : {}),
                } satisfies ConversationStoredSessionIntent,
            ),
            ...(participantId ? [this.repository.put(
                pk,
                queueKey(participantId, intent),
                { intentSeq: intent.intentSeq },
            )] : []),
            ...this.publish(
                scope,
                intent,
                dueAt,
            ),
        ]
    }

    transition(
        pk: string,
        intent: ConversationStoredSessionIntent,
        change: Pick<ConversationStoredSessionIntent, 'state' | 'turnId' | 'reason' | 'account'>,
        now: number,
    ): {
        next: ConversationStoredSessionIntent
        operation: TransactOperation
    } {
        const {
            reason: _reason,
            ...kept
        } = intent
        const revision = intent.deliveryRevision
        const next = {
            ...kept,
            ...change,
            deliveryRevision: (revision ?? 0) + 1,
            updatedAt: now,
        }

        return {
            next,
            operation: {
                ...this.repository.replace(
                    pk,
                    conversationSessionKeys.intent(intent.intentSeq),
                    next,
                ),
                conditionExpression: revision === undefined
                    ? '#state = :state AND attribute_not_exists(#revision)'
                    : '#state = :state AND #revision = :revision',
                expressionAttributeNames: {
                    '#state': 'state',
                    '#revision': 'deliveryRevision',
                },
                expressionAttributeValues: {
                    ':state': intent.state,
                    ...(revision === undefined ? {} : { ':revision': revision }),
                },
            },
        }
    }

    async isFirst(
        pk: string,
        intent: ConversationSessionIntent,
    ): Promise<boolean> {
        const participantId = queuedParticipant(intent)

        if (!participantId)
            return true

        let after: string | undefined

        do {
            const page = await this.repository.query<{ intentSeq: number }>(
                pk,
                participantQueue(participantId),
                {
                    after,
                    limit: 16,
                },
            )

            for (const row of page.items) {
                if (row.intentSeq === intent.intentSeq)
                    return true

                const earlier = await this.repository.read<ConversationStoredSessionIntent>(
                    pk,
                    conversationSessionKeys.intent(row.intentSeq),
                )
                const task = earlier?.kind === 'deliver-task'
                    && earlier.taskId
                    ? await this.repository.read<ConversationTask>(
                        pk,
                        conversationSessionKeys.task(earlier.taskId),
                    )
                    : undefined

                if (earlier?.reason === workflowMcpRequiredReason)
                    continue

                if (
                    !task
                    || (await workflowInputsReady(
                        this.repository,
                        pk,
                        task,
                    ))
                )
                    return false
            }

            after = page.cursor
        } while (after)

        return true
    }

    dequeue(
        pk: string,
        intent: ConversationSessionIntent,
    ): TransactOperation[] {
        const participantId = queuedParticipant(intent)

        return participantId ? [this.repository.remove(
            pk,
            queueKey(participantId, intent),
        )] : []
    }

    // Schedules an existing intent for delivery again, such as when its
    // participant reconnects. The intent row itself is updated by the caller.
    publish(
        scope: ConversationOutboxScope,
        intent: ConversationStoredSessionIntent,
        dueAt: number,
    ): TransactOperation[] {
        const pk = conversationPartition(scope.organizationId, scope.conversationAssetId)
        const job = this.dispatch(
            scope,
            intent,
            dueAt,
        )

        return [
            this.repository.replace(
                pk,
                `DISPATCH#${job.jobId}`,
                job,
            ),
            this.repository.replace(
                conversationDuePartition(scope.conversationAssetId),
                conversationDueKey(job),
                job,
            ),
        ]
    }
}
