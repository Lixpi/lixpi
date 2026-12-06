import {
    type AgentEnvironmentControl,
} from '@lixpi/agent-runtime/wire'
import {
    type ConversationParticipantBindingScope,
} from '@lixpi/constants'
import NatsService from '@lixpi/nats-service'
import { conversationPayloadHash } from './conversation-protocol.ts'

export const environmentParticipantKey = (
    customerId: string,
    scope: ConversationParticipantBindingScope,
): string => conversationPayloadHash([
    customerId,
    scope.organizationId,
    scope.workspaceId,
    scope.conversationAssetId,
    scope.sessionGeneration,
    scope.participantId,
])

export const controlBuiltInEnvironment = async (
    runnerId: string,
    request: AgentEnvironmentControl,
): Promise<boolean> => {
    const service = NatsService.getInstance()

    if (!service)
        return false

    try {
        const response = await service.request<AgentEnvironmentControl, { ok?: boolean }>(
            `conversation.runner.${Buffer.from(runnerId).toString('hex')}.control`,
            request,
            15_000,
        )

        return response?.ok === true
    } catch {
        return false
    }
}
