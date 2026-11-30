import {
    type default as NatsService,
    type MessageHandler,
} from '@lixpi/nats-service'
import {
    type ConversationParticipantExecutionEndpoint,
} from '../llm/agent/conversation-participant-execution-endpoint.ts'
import {
    type AgentRunnerBindings,
} from './agent-runner-bindings.ts'

const ownToken = /^[0-9a-f]{2,512}$/

export class AgentRunnerExecutionSubscriber {
    private subscription?: { unsubscribe: () => void }
    private inflight = 0

    constructor(
        private readonly service: NatsService,
        private readonly bindings: AgentRunnerBindings,
        private readonly endpoint: ConversationParticipantExecutionEndpoint,
    ) {}

    start(): void {
        if (this.subscription)
            return

        const connection = this.service.getConnection()

        if (!connection)
            throw new Error('Runner execution requires a service connection')

        this.subscription = connection.subscribe(
            'conversation.participant.*.*.execution',
            {
                queue:'agent-participant-execution',
                callback:(error, message) => {
                    if (!error)
                        void this.handle(message)
                },
            },
        )
    }

    stop(): void {
        this.subscription?.unsubscribe()
        this.subscription = undefined
    }

    private async handle(message: Parameters<MessageHandler>[1]): Promise<void> {
        const [, , runner, instance] = message.subject.split('.')

        if (
            !ownToken.test(runner)
            || !ownToken.test(instance)
            || !message.reply?.startsWith(`_INBOX.runner.${runner}.`)
        )
            return

        const denied = JSON.stringify({
            code:'CONVERSATION_DELIVERY_UNAVAILABLE',
            message:'This delivery is unavailable to this participant.',
        })

        if (
            message.data.byteLength > 65_536
            || this.inflight >= 128
        ) {
            message.respond(denied)

            return
        }

        this.inflight++

        try {
            const runnerId = Buffer.from(runner, 'hex').toString()
            const instanceId = Buffer.from(instance, 'hex').toString()

            if (
                Buffer.from(runnerId).toString('hex') !== runner
                || Buffer.from(instanceId).toString('hex') !== instance
            ) {
                message.respond(denied)

                return
            }

            const binding = await this.bindings.byInstance(runnerId, instanceId)
            const response = binding ? await this.endpoint.execute(
                binding,
                message.json(),
            ) : undefined
            message.respond(response ? JSON.stringify(response) : denied)
        } catch {
            message.respond(denied)
        } finally {
            this.inflight--
        }
    }
}
