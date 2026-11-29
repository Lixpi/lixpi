import {
    type ConversationParticipantBinding,
    type ConversationParticipantBindingScope,
    type ConversationParticipantDelivery,
} from '@lixpi/constants'
import {
    type default as NatsService,
    type MessageHandler,
} from '@lixpi/nats-service'
import {
    type ConversationDeliveryOffer,
    type ConversationParticipantDeliveryPort,
} from './conversation-participant-router.ts'
import { trySynadiaDelivery } from './conversation-synadia-caller.ts'

export type ConversationParticipantBindingResolver = (request: ConversationParticipantBindingScope) => Promise<(ConversationParticipantBinding & { supportedOperations?: string[] }) | undefined>

type DeliveryReply = {
    status: 'offered' | 'unreachable'
}

const token = (value: string): string => Buffer.from(value).toString('hex')

export const conversationParticipantSubject = (
    binding: Pick<ConversationParticipantBinding, 'runnerId' | 'instanceId'>,
    endpoint: 'deliver' | 'execution',
): string => `conversation.participant.${token(binding.runnerId)}.${token(binding.instanceId)}.${endpoint}`

export const isConversationParticipantBindingScope = (
    scope: Omit<ConversationParticipantBindingScope, 'organizationId'>,
    binding: ConversationParticipantBindingScope,
): boolean =>
    scope.workspaceId === binding.workspaceId
        && scope.conversationAssetId === binding.conversationAssetId
        && scope.participantId === binding.participantId
        && scope.sessionGeneration === binding.sessionGeneration

export class ConversationNatsParticipantCaller implements ConversationParticipantDeliveryPort {
    constructor(
        private readonly nats: Pick<NatsService, 'request'> & Partial<Pick<NatsService, 'getConnection'>>,
        private readonly resolve: ConversationParticipantBindingResolver,
    ) {}

    async offer(
        delivery: ConversationParticipantDelivery,
        organizationId: string,
    ): Promise<ConversationDeliveryOffer> {
        const binding = await this.resolve({
            organizationId,
            workspaceId: delivery.workspaceId,
            conversationAssetId: delivery.conversationAssetId,
            participantId: delivery.participantId,
            sessionGeneration: delivery.sessionGeneration,
        })

        if (
            !binding
            || binding.organizationId !== organizationId
            || !isConversationParticipantBindingScope(delivery, binding)
        )
            return 'unreachable'

        const connection = this.nats.getConnection?.()

        if (!connection)
            return this.offerNative(binding, delivery)

        if (
            delivery.kind !== 'deliver-task'
            && delivery.kind !== 'deliver-message'
        )
            return {
                status: await this.offerNative(binding, delivery),
                transport: 'native',
                reason: 'native-control-operation',
            }

        if (!binding.supportedOperations?.includes('synadia-delivery'))
            return {
                status: await this.offerNative(binding, delivery),
                transport: 'native',
                reason: 'sdk-channel-unsupported',
            }

        let status: DeliveryReply['status'] | undefined

        try {
            status = await trySynadiaDelivery(
                connection,
                binding,
                delivery,
            )
        } catch {
            return {
                status: 'unreachable',
                transport: 'synadia',
                reason: 'sdk-offer-unconfirmed',
            }
        }

        return status ? {
            status,
            transport: 'synadia',
        } : {
            status: await this.offerNative(binding, delivery),
            transport: 'native',
            reason: 'sdk-discovery-unavailable',
        }
    }

    private async offerNative(
        binding: ConversationParticipantBinding,
        delivery: ConversationParticipantDelivery,
    ): Promise<DeliveryReply['status']> {
        try {
            const reply = await this.nats.request<ConversationParticipantDelivery, DeliveryReply>(
                conversationParticipantSubject(binding, 'deliver'),
                delivery,
            )

            if (
                reply?.status === 'offered'
                || reply?.status === 'unreachable'
            )
                return reply.status

            throw new Error('CONVERSATION_DELIVERY_REPLY_INVALID')
        } catch (error) {
            if (
                error instanceof Error
                && (('code' in error && error.code === '503') || /no responders/iu.test(error.message))
            )
                return 'unreachable'

            throw error
        }
    }
}

const deliveryKinds = new Set<ConversationParticipantDelivery['kind']>([
    'deliver-message',
    'deliver-task',
    'steer',
    'interrupt',
    'notify-delegator',
])

// The bound runner's broker grant limits delivery to its own participant subjects.
export const conversationNatsDeliveryEndpoint = (
    binding: ConversationParticipantBinding,
    offer: (delivery: ConversationParticipantDelivery) => Promise<DeliveryReply['status']>,
) => {
    const subject = conversationParticipantSubject(binding, 'deliver')
    const handler: MessageHandler = async (
        error,
        message,
    ) => {
        if (
            error
            || message.subject !== subject
            || !message.reply
            || message.data.byteLength > 8192
        )
            return

        let delivery: ConversationParticipantDelivery

        try {
            delivery = message.json<ConversationParticipantDelivery>()
        } catch {
            return
        }

        if (
            !delivery
            || delivery.protocolVersion !== 1
            || !isConversationParticipantBindingScope(delivery, binding)
            || !Number.isSafeInteger(delivery.intentSeq)
            || delivery.intentSeq < 1
            || !deliveryKinds.has(delivery.kind)
        )
            return

        try {
            const status = await offer(delivery)
            message.respond(
                JSON.stringify({ status } satisfies DeliveryReply),
            )
        } catch {
            // Let the caller retry the durable intent after it times out.
        }
    }

    return {
        name: 'lixpi-delivery',
        subject,
        handler,
    }
}
