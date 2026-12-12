import { AccountRequestContext } from '../../services/account-request-context.ts'
import { RunnerAccountIdentity } from '../../services/runner-account-identity.ts'
import {
    runnerBindingAdmissionFence,
    runnerSignInAllows,
    type BoundRunnerParticipant,
} from '../../services/agent-runner-bindings.ts'
import {
    CONVERSATION_DEFAULT_PARTICIPANT_ID,
    type ConversationDeliveryFailureNotice,
    type ConversationEvent,
    type ConversationMessageNode,
    type ConversationParticipant,
    type ConversationPeerMessage,
    type ConversationSessionIntent,
    type ConversationTurn,
} from '@lixpi/constants'
import {
    isTransactionConditionalCheckFailure,
    type TransactOperation,
} from '@lixpi/dynamodb-service'
import {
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
import {
    type ConversationParticipantRouterPorts,
} from './conversation-participant-router.ts'

const departed = async (
    repository: ConversationRepository,
    pk: string,
    meta: ConversationMeta,
    participantId: string,
): Promise<boolean> => (await isConversationParticipantDeparted(
    repository,
    pk,
    meta,
    participantId,
)) || !(await isConversationParticipantTreeOpen(
    repository,
    pk,
    meta,
    participantId,
))

export const departedFailureWakeTurn = async (
    repository: ConversationRepository,
    pk: string,
    meta: ConversationMeta,
    intent: ConversationSessionIntent,
): Promise<ConversationTurn | undefined> => {
    if (
        intent.kind !== 'deliver-message'
        || !intent.participantId
        || !intent.turnId
        || !isConversationGenerationOpen(meta, intent.sessionGeneration)
    )
        return undefined

    const turn = await repository.read<ConversationTurn>(pk, `TURN#${intent.turnId}`)

    return turn?.sessionDeliveryFailure
        && turn.state === 'queued'
        && turn.recipientParticipantId === intent.participantId
        && turn.clientMessageId === intent.commandId
        && await departed(
            repository,
            pk,
            meta,
            intent.participantId,
        )
        ? turn
        : undefined
}

const prompt = (
    failure: ConversationDeliveryFailureNotice,
    inheritedFromParticipantId?: string,
): ConversationMessageNode => ({
    type: 'aiUserMessage',
    content: [{
        type: 'paragraph',
        content: [{
            type: 'text',
            text: [
                `Session ${failure.delivery} failure for participant ${failure.recipientParticipantId}. Reason: ${failure.reason}.`,
                ...(inheritedFromParticipantId
                    ? [`The assigning participant ${inheritedFromParticipantId} has left the session. Review this failure as the current lead.`]
                    : []),
                ...(failure.failedIntentSeq === undefined ? [] : [`Delivery intent: ${failure.failedIntentSeq}.`]),
                ...(failure.peerMessageId ? [`Peer message: ${failure.peerMessageId} from ${failure.senderParticipantId}.`] : []),
                ...(failure.wakeIntentSeq === undefined ? [] : [`Report pickup: ${failure.wakeIntentSeq}.`]),
                ...(failure.reportSeqs?.length ? [`Reports: ${failure.reportSeqs.join(', ')}.`] : []),
                ...(failure.taskId ? [`Task: ${failure.taskId}.`] : []),
                ...(failure.attemptId ? [`Attempt: ${failure.attemptId}.`] : []),
                ...(failure.turnId ? [`Turn: ${failure.turnId}.`] : []),
                'Inspect the referenced records with inspect_session_graph before deciding whether to retry delivery or recover the work. Verify any effects before repeating work that may already have run.',
            ].join('\n'),
        }],
    }],
})

export class ConversationDeliveryFailures {
    private async allowsBoundSignIn(binding: BoundRunnerParticipant): Promise<boolean> {
        if (
            !binding.claudeProfileScope
            && !binding.codexProfileScope
        )
            return true

        const identity = await RunnerAccountIdentity.forStoredSubject(binding.userId)

        return RunnerAccountIdentity.run(
            identity,
            () => runnerSignInAllows(
                binding,
                binding.userId,
                binding.account,
            ),
        )
    }

    private readonly outbox: ConversationSessionOutbox

    constructor(private readonly repository: ConversationRepository) {
        this.outbox = new ConversationSessionOutbox(repository)
    }

    // The wake records references only. Its recipient and account are resolved
    // again before the system submits the diagnostic as an addressed turn.
    wake(
        meta: ConversationMeta,
        assignerParticipantId: string,
        failure: ConversationDeliveryFailureNotice,
        now: number,
    ): {
        intentSeq: number
        operations: TransactOperation[]
    } {
        const session = conversationSessionState(meta)
        const intentSeq = session.sessionIntentSeq + 1

        return {
            intentSeq,
            operations: this.outbox.write(
                meta,
                {
                    kind: 'wake-delivery-failure',
                    intentSeq,
                    commandId: `delivery-failure-wake-${intentSeq}`,
                    sessionGeneration: session.sessionGeneration,
                    participantId: assignerParticipantId,
                    deliveryFailure: failure,
                    state: 'pending',
                    createdAt: now,
                },
                now,
            ),
        }
    }

    async deliver(
        pk: string,
        meta: ConversationMeta,
        intent: ConversationStoredSessionIntent,
        ports: ConversationParticipantRouterPorts,
    ): Promise<'done' | 'defer' | { rejected: string }> {
        const {
            deliveryFailure,
            participantId,
        } = intent

        if (
            !deliveryFailure
            || !participantId
        )
            return { rejected: 'CONVERSATION_FAILURE_WAKE_INVALID' }

        const session = conversationSessionState(meta)
        const inherited = await departed(
            this.repository,
            pk,
            meta,
            participantId,
        )
        const recipient = inherited ? session.leadParticipantId : participantId

        if (
            inherited
            && (recipient === participantId || (await departed(
                this.repository,
                pk,
                meta,
                recipient,
            )))
        )
            return 'defer'

        const recipientParticipant = recipient === CONVERSATION_DEFAULT_PARTICIPANT_ID ? undefined : await this.repository.read<ConversationParticipant>(
            pk,
            conversationSessionKeys.participant(recipient),
        )
        const native = recipient === CONVERSATION_DEFAULT_PARTICIPANT_ID
            || (recipientParticipant?.harness === 'lixpi' && recipientParticipant.state === 'available')

        if (
            !native
            && !ports.delivery
        )
            return 'defer'

        const binding = native ? undefined : await this.repository.read<BoundRunnerParticipant>(
            pk,
            `PARTICIPANT_BINDING#${session.sessionGeneration}#${recipient}`,
        )

        if (
            !native
            && (!binding ||
                binding.participantId !== recipient ||
                binding.sessionGeneration !== session.sessionGeneration ||
                binding.organizationId !== meta.organizationId ||
                binding.workspaceId !== meta.workspaceId ||
                binding.conversationAssetId !== meta.conversationAssetId ||
                binding.leaseExpiresAt <= ports.now() ||
                !(await this.allowsBoundSignIn(binding)))
        )
            return 'defer'

        const launchSeq = native ? recipientParticipant?.spawnedBy?.launchIntentSeq : undefined
        const launch = launchSeq === undefined ? undefined : await this.repository.read<ConversationStoredSessionIntent>(
            pk,
            conversationSessionKeys.intent(launchSeq),
        )

        if (
            native
            && recipientParticipant
            && (launch?.kind !== 'launch-child' || launch.participantId !== recipient || launch.sessionGeneration !== session.sessionGeneration || !launch.actorUserId || (recipientParticipant.nativeWorkerFunding && recipientParticipant.nativeWorkerFunding.userId !== launch.actorUserId))
        )
            return 'defer'

        const userId = binding?.userId
            ?? launch?.actorUserId
            ?? meta.ownerUserId
        const account = binding
            ? binding.account
            : launch
                ? launch.account
                : meta.ownerAccount
        const result = await AccountRequestContext.resumeWork(
            account,
            async () => await ports.service().submit(
                {
                    protocolVersion: 1,
                    workspaceId: meta.workspaceId,
                    conversationAssetId: meta.conversationAssetId,
                    clientMessageId: `${intent.commandId}-${intent.deliveryRevision ?? 0}`,
                    recipientParticipantId: recipient,
                    settingsRevision: meta.settingsRevision,
                    fragment: prompt(deliveryFailure, inherited ? participantId : undefined),
                    references: [],
                },
                userId,
                {
                    sessionDeliveryFailure: {
                        wakeIntentSeq: intent.intentSeq,
                        ...(inherited ? { inheritedFromParticipantId: participantId } : {}),
                        failure: deliveryFailure,
                    },
                    sessionDelivery: {
                        generation: intent.sessionGeneration,
                        expectedRouting: {
                            organizationId: meta.organizationId,
                            metaRevision: meta.revision,
                        },
                        operations: acknowledgement => [
                            ...(binding ? [runnerBindingAdmissionFence(
                                this.repository,
                                pk,
                                binding,
                                ports.now(),
                            )] : []),
                            this.outbox.transition(
                                pk,
                                intent,
                                {
                                    state: 'delivered',
                                    turnId: acknowledgement.turnId,
                                },
                                ports.now(),
                            ).operation,
                        ],
                    },
                },
            ),
            userId,
        )

        if (result.status !== 'rejected')
            return 'done'

        if (['CONVERSATION_BUSY', 'CONVERSATION_QUEUE_FULL', 'CONVERSATION_PARTICIPANT_UNAVAILABLE'].includes(result.error.code))
            return 'defer'

        return { rejected: result.error.code }
    }

    async cancelDispatchedWake(
        pk: string,
        meta: ConversationMeta,
        intent: ConversationStoredSessionIntent,
        turn: ConversationTurn,
        reason: string,
        ports: ConversationParticipantRouterPorts,
    ): Promise<'done' | 'defer'> {
        const now = ports.now()
        const wake = reason === 'CONVERSATION_PARTICIPANT_UNAVAILABLE'
            && turn.state === 'queued'
            && isConversationGenerationOpen(meta, intent.sessionGeneration)
            && turn.sessionDeliveryFailure
            ? await this.repository.read<ConversationStoredSessionIntent>(
                pk,
                conversationSessionKeys.intent(turn.sessionDeliveryFailure.wakeIntentSeq),
            )
            : undefined
        const reroute = wake?.kind === 'wake-delivery-failure'
            && wake.state === 'delivered'
            && wake.turnId === turn.turnId
            && wake.sessionGeneration === intent.sessionGeneration
            ? this.outbox.transition(
                pk,
                wake,
                {
                    state: 'pending',
                    turnId: undefined,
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
                        updatedAt: now,
                    },
                    meta.revision,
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
                ...(reroute ? [reroute.operation, ...this.outbox.publish(
                    meta,
                    reroute.next,
                    now,
                )] : []),
                ...(turn.state === 'queued' ? [this.repository.replace(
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

        if (reroute)
            ports.dispatchScheduled?.(now)

        return 'done'
    }

    async prepareProcessingFailure(
        pk: string,
        meta: ConversationMeta,
        turn: ConversationTurn,
        reason: string,
        now: number,
        execution?: {
            intentSeq?: number
            attemptId: string
        },
    ): Promise<{
        event: Extract<ConversationEvent, { type: 'session.delivery.processing-failed' }>
        intentSeq: number
        operations: TransactOperation[]
    } | undefined> {
        const session = conversationSessionState(meta)
        const recipientParticipantId = turn.recipientParticipantId ?? CONVERSATION_DEFAULT_PARTICIPANT_ID

        if (
            turn.sessionDeliveryFailure
            || !isConversationGenerationOpen(meta, session.sessionGeneration)
        )
            return undefined

        const peer = turn.sessionPeerMessage ? await this.repository.read<ConversationPeerMessage>(
            pk,
            conversationSessionKeys.peerMessage(turn.sessionPeerMessage.messageId),
        ) : undefined

        if (peer?.approvalNotification)
            return undefined

        const pickup = turn.sessionReportPickup
        const wake = pickup ? await this.repository.read<ConversationStoredSessionIntent>(
            pk,
            conversationSessionKeys.intent(pickup.wakeIntentSeq),
        ) : undefined
        const common = {
            recipientParticipantId,
            turnId: turn.turnId,
            reason,
            ...(execution?.intentSeq === undefined ? {} : { failedIntentSeq: execution.intentSeq }),
            ...(execution ? { attemptId: execution.attemptId } : {}),
        }
        let assignerParticipantId: string
        let notice: ConversationDeliveryFailureNotice

        if (
            peer?.sessionGeneration === session.sessionGeneration
            && turn.sessionPeerMessage
        ) {
            assignerParticipantId = peer.assignerParticipantId ?? peer.senderParticipantId
            notice = {
                delivery: 'peer-processing',
                ...(turn.sessionPeerMessage.deliveryIntentSeq === undefined ? {} : { failedIntentSeq: turn.sessionPeerMessage.deliveryIntentSeq }),
                ...common,
                peerMessageId: peer.messageId,
                senderParticipantId: peer.senderParticipantId,
                ...(peer.taskId ? { taskId: peer.taskId } : {}),
            }
        } else if (
            pickup
            && wake?.sessionGeneration === session.sessionGeneration
            && wake.participantId
        ) {
            assignerParticipantId = wake.inheritedFromParticipantId ?? wake.participantId
            notice = {
                delivery: 'report-processing',
                failedIntentSeq: pickup.wakeIntentSeq,
                ...common,
                wakeIntentSeq: pickup.wakeIntentSeq,
                reportSeqs: pickup.reportSeqs ?? [],
            }
        } else
            return undefined

        const event: Extract<ConversationEvent, { type: 'session.delivery.processing-failed' }> = {
            protocolVersion: 1,
            workspaceId: meta.workspaceId,
            conversationAssetId: meta.conversationAssetId,
            epoch: meta.epoch,
            turnId: turn.turnId,
            runId: meta.run?.turnId === turn.turnId ? meta.run.runId : null,
            eventSeq: meta.eventSeq + 1,
            createdAt: now,
            type: 'session.delivery.processing-failed',
            payload: {
                ...notice,
                assignerParticipantId,
                sessionGeneration: session.sessionGeneration,
            },
        }
        const pending = this.wake(
            meta,
            assignerParticipantId,
            notice,
            now,
        )

        return {
            event,
            intentSeq: pending.intentSeq,
            operations: pending.operations,
        }
    }
}
