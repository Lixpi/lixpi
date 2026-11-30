import {
    type ConversationEvent,
    type ConversationMessageNode,
    type ConversationPeerMessage,
    type ConversationTurn,
} from '@lixpi/constants'
import { isTransactionConditionalCheckFailure } from '@lixpi/dynamodb-service'
import {
    conversationSequenceKey,
    conversationSessionKeys,
    isConversationGenerationOpen,
    type ConversationMeta,
    type ConversationRepository,
    type ConversationStoredSessionIntent,
} from './conversation-repository.ts'
import { ConversationApprovals } from './conversation-approvals.ts'
import { ConversationDeliveryFailures } from './conversation-delivery-failures.ts'
import { ConversationSessionOutbox } from './conversation-session-outbox.ts'
import {
    type ConversationParticipantRouterPorts,
} from './conversation-participant-router.ts'

const fragment = (message: ConversationPeerMessage): ConversationMessageNode => ({
    type: 'aiUserMessage',
    content: [{
        type: 'paragraph',
        content: [{
            type: 'text',
            text: [
                `Session ${message.messageType} ${message.messageId} from participant ${message.senderParticipantId}.`,
                ...(message.replyTo ? [`In reply to ${message.replyTo}.`] : []),
                message.text,
                ...(message.approvalNotification
                    ? ['Use respond_session_approval for your decision.']
                    : [message.messageType === 'question'
                        ? 'Use send_session_message with messageType answer and replyTo set to this message reference to answer the question.'
                        : 'Use send_session_message with this message reference to send a substantive reply. Skip acknowledgment-only replies unless the sender requested a confirmation.']),
            ].join('\n'),
        }],
    }],
})

export class ConversationPeerDelivery {
    private readonly outbox: ConversationSessionOutbox

    constructor(
        private readonly repository: ConversationRepository,
        private readonly ports: ConversationParticipantRouterPorts,
    ) {
        this.outbox = new ConversationSessionOutbox(repository)
    }

    async deliver(
        pk: string,
        meta: ConversationMeta,
        intent: ConversationStoredSessionIntent,
    ): Promise<'done' | 'defer'> {
        const message = await this.message(pk, intent.peerMessageId)

        if (
            !message
            || message.state !== 'accepted'
            || message.sessionGeneration !== intent.sessionGeneration
            || message.participantId !== intent.participantId
        )
            return 'done'

        if (
            message.messageType === 'acknowledgement'
            || message.nativeAnswer
        )
            return await this.settle(
                pk,
                meta,
                intent,
                message,
                'delivered',
            )

        if (
            message.approvalNotification
            && !(await new ConversationApprovals(this.repository, this.ports).shouldNotifyAssigner(
                pk,
                meta,
                message,
            ))
        )
            return await this.settle(
                pk,
                meta,
                intent,
                message,
                'failed',
                'CONVERSATION_APPROVAL_UNAVAILABLE',
            )

        if (!intent.actorUserId)
            return await this.settle(
                pk,
                meta,
                intent,
                message,
                'failed',
                'CONVERSATION_PEER_SENDER_UNAVAILABLE',
            )

        const {
            text,
            ...metadata
        } = message
        const result = await this.ports.service().submit(
            {
                protocolVersion: 1,
                workspaceId: meta.workspaceId,
                conversationAssetId: meta.conversationAssetId,
                clientMessageId: `session-${message.messageId}`,
                fragment: fragment(message),
                references: [],
                recipientParticipantId: message.participantId,
                settingsRevision: meta.settingsRevision,
            },
            intent.actorUserId,
            {
                sessionPeerMessage: {
                    ...metadata,
                    deliveryIntentSeq: intent.intentSeq,
                },
                sessionDelivery: {
                    generation: intent.sessionGeneration,
                    ...(message.approvalNotification ? {
                        expectedRouting: {
                            organizationId: meta.organizationId,
                            metaRevision: meta.revision,
                        },
                    } : {}),
                    operations: acknowledgement => {
                        const now = this.ports.now()

                        return [
                            this.repository.replace(
                                pk,
                                conversationSessionKeys.peerMessage(message.messageId),
                                {
                                    ...message,
                                    turnId: acknowledgement.turnId,
                                    state: 'delivered',
                                    updatedAt: now,
                                } satisfies ConversationPeerMessage,
                            ),
                            this.outbox.transition(
                                pk,
                                intent,
                                {
                                    state: 'delivered',
                                    turnId: acknowledgement.turnId,
                                },
                                now,
                            ).operation,
                        ]
                    },
                },
            },
        )

        if (result.status !== 'rejected')
            return 'done'

        if (['CONVERSATION_BUSY', 'CONVERSATION_QUEUE_FULL'].includes(result.error.code))
            return 'defer'

        return await this.settle(
            pk,
            meta,
            intent,
            message,
            'failed',
            result.error.code,
        )
    }

    async fail(
        pk: string,
        meta: ConversationMeta,
        intent: ConversationStoredSessionIntent,
        reason: string,
        turn?: ConversationTurn,
    ): Promise<'done' | 'defer'> {
        const message = await this.message(pk, turn?.sessionPeerMessage?.messageId ?? intent.peerMessageId)

        if (
            !message
            || message.sessionGeneration !== intent.sessionGeneration
            || message.participantId !== intent.participantId
        )
            return 'done'

        return await this.settle(
            pk,
            meta,
            intent,
            message,
            'failed',
            reason,
            turn,
        )
    }

    private async settle(
        pk: string,
        meta: ConversationMeta,
        intent: ConversationStoredSessionIntent,
        message: ConversationPeerMessage,
        state: 'delivered' | 'failed',
        reason?: string,
        turn?: ConversationTurn,
    ): Promise<'done' | 'defer'> {
        if (!isConversationGenerationOpen(meta, intent.sessionGeneration))
            return 'done'

        const now = this.ports.now()
        const {
            text,
            ...metadata
        } = message
        const payload = {
            ...metadata,
            state,
            updatedAt: now,
            ...(reason ? { reason } : {}),
        }
        const notify = new Set([
            message.senderParticipantId,
            message.assignerParticipantId ?? message.senderParticipantId,
        ])
        const event: ConversationEvent = {
            protocolVersion: 1,
            workspaceId: meta.workspaceId,
            conversationAssetId: meta.conversationAssetId,
            epoch: meta.epoch,
            turnId: turn?.turnId ?? null,
            runId: null,
            eventSeq: meta.eventSeq + 1,
            createdAt: now,
            type: 'session.peer-message.changed',
            payload,
        }

        const wake = state === 'failed'
            && reason
            && !message.approvalNotification
            ? new ConversationDeliveryFailures(this.repository).wake(
                meta,
                message.assignerParticipantId ?? message.senderParticipantId,
                {
                    delivery: 'peer-message',
                    failedIntentSeq: intent.intentSeq,
                    recipientParticipantId: message.participantId,
                    peerMessageId: message.messageId,
                    senderParticipantId: message.senderParticipantId,
                    ...(message.taskId ? { taskId: message.taskId } : {}),
                    ...(message.attemptId ? { attemptId: message.attemptId } : {}),
                    ...(turn ? { turnId: turn.turnId } : {}),
                    reason,
                },
                now,
            )
            : undefined

        try {
            await this.repository.commit([
                this.repository.put(
                    pk,
                    'META',
                    {
                        ...meta,
                        revision: meta.revision + 1,
                        eventSeq: event.eventSeq,
                        ...(wake ? { sessionIntentSeq: wake.intentSeq } : {}),
                        updatedAt: now,
                    },
                    meta.revision,
                ),
                this.repository.replace(
                    pk,
                    conversationSessionKeys.peerMessage(message.messageId),
                    {
                        ...payload,
                        text,
                    },
                ),
                this.repository.put(
                    pk,
                    `EVENT#${conversationSequenceKey(event.eventSeq)}`,
                    event,
                ),
                ...(state === 'failed' ? [...notify].map(
                    participantId => this.repository.put(
                        pk,
                        `${conversationSessionKeys.peerFailures(participantId)}${conversationSequenceKey(event.eventSeq)}`,
                        payload,
                    ),
                ) : []),
                this.outbox.transition(
                    pk,
                    intent,
                    {
                        state: state === 'delivered' ? state : 'cancelled',
                        ...(reason ? { reason } : {}),
                    },
                    now,
                ).operation,
                ...this.outbox.dequeue(pk, intent),
                ...(wake?.operations ?? []),
                ...(turn?.state === 'queued' ? [this.repository.replace(
                    pk,
                    `TURN#${turn.turnId}`,
                    {
                        ...turn,
                        state: 'failed',
                    } satisfies ConversationTurn,
                )] : []),
            ])
        } catch (error) {
            if (isTransactionConditionalCheckFailure(error))
                return 'defer'

            throw error
        }

        if (wake)
            this.ports.dispatchScheduled?.(now)

        await this.ports.publish?.(event)

        return 'done'
    }

    private async message(
        pk: string,
        messageId?: string,
    ): Promise<ConversationPeerMessage | undefined> {
        if (!messageId)
            return undefined

        const row = await this.repository.read<ConversationPeerMessage & {
            pk?: string
            sk?: string
        }>(
            pk,
            conversationSessionKeys.peerMessage(messageId),
        )

        if (!row)
            return undefined

        const {
            pk: _pk,
            sk: _sk,
            ...message
        } = row

        return message
    }
}
