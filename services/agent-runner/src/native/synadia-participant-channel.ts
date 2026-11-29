import { AgentService } from '@synadia-ai/agent-service'
import {
    scopedSynadiaConnection,
    synadiaParticipantScope,
} from '@lixpi/nats-service/synadia-scope'
import {
    type default as NatsService,
} from '@lixpi/nats-service'
import {
    type ConversationParticipantDelivery,
} from '@lixpi/constants'
import {
    type NativeParticipantExecution,
} from './native-participant-execution.ts'

export const startSynadiaParticipantChannel = async (
    connection: NonNullable<ReturnType<NatsService['getConnection']>>,
    runnerId: string,
    instanceId: string,
    harness: string,
    execution: NativeParticipantExecution,
): Promise<AgentService> => {
    const service = new AgentService({
        nc: scopedSynadiaConnection(
            connection,
            synadiaParticipantScope(runnerId, instanceId),
        ),
        agent: harness,
        owner: 'lixpi',
        name: 'participant',
        maxPayload: '16KB',
        attachmentsOk: false,
        keepaliveIntervalS: null,
        heartbeatIntervalS: 10,
        extraMetadata: { lixpi_binding: instanceId },
    })
    service.onPrompt(async (envelope, response) => {
        let delivery: ConversationParticipantDelivery | undefined

        try {
            if (Buffer.byteLength(envelope.prompt) <= 8192)
                delivery = JSON.parse(envelope.prompt) as ConversationParticipantDelivery
        } catch {
            await response.send(
                JSON.stringify({ status: 'unreachable' }),
            )

            return
        }

        const offered = delivery?.kind === 'deliver-task'
            || delivery?.kind === 'deliver-message'
            ? await execution.offer(delivery)
            : { status: 'unreachable' }
        await response.send(
            JSON.stringify(offered),
        )
    })
    await service.start()

    return service
}
