import {
    Agents,
    type Agent,
} from '@synadia-ai/agents'
import {
    scopedSynadiaConnection,
    synadiaParticipantScope,
} from '@lixpi/nats-service/synadia-scope'
import {
    type ConversationParticipantBinding,
    type ConversationParticipantDelivery,
} from '@lixpi/constants'
import {
    type NatsConnection,
} from '@nats-io/transport-node'

type OfferStatus = 'offered' | 'unreachable'

export const trySynadiaDelivery = async (
    connection: NatsConnection,
    binding: ConversationParticipantBinding,
    delivery: ConversationParticipantDelivery,
): Promise<OfferStatus | undefined> => {
    const scope = synadiaParticipantScope(binding.runnerId, binding.instanceId)
    const client = new Agents({
        nc: scopedSynadiaConnection(connection, scope),
        streamInactivityTimeoutMs: 5_000,
    })

    try {
        let agent: Agent | undefined

        try {
            const discovered = await client.discover({ timeoutMs: 250 })
            const matching = discovered.filter(entry => entry.metadata.lixpi_binding === binding.instanceId)

            if (matching.length === 1)
                agent = matching[0]
        } catch {
            return undefined
        }

        if (!agent)
            return undefined

        const stream = await agent.prompt(
            JSON.stringify(delivery),
            { maxWaitMs: 8_000 },
        )
        let status: OfferStatus | undefined

        for await (const chunk of stream) {
            if (chunk.type !== 'response')
                continue

            const reply = JSON.parse(chunk.text) as { status?: OfferStatus }

            if (
                status
                || (reply.status !== 'offered' && reply.status !== 'unreachable')
            )
                throw new Error('CONVERSATION_DELIVERY_REPLY_INVALID')

            status = reply.status
        }

        if (!status)
            throw new Error('CONVERSATION_DELIVERY_REPLY_INVALID')

        return status
    } finally {
        await client.close()
    }
}
