import {
    describe,
    expect,
    it,
    vi,
} from 'vitest'
import {
    type ConversationParticipantBinding,
    type ConversationParticipantDelivery,
} from '@lixpi/constants'
import {
    ConversationNatsParticipantCaller,
    conversationParticipantSubject,
    conversationNatsDeliveryEndpoint,
} from './conversation-participant-nats.ts'

const binding: ConversationParticipantBinding = {
    organizationId: 'org-1',
    workspaceId: 'workspace-1',
    conversationAssetId: 'conversation-1',
    sessionGeneration: 2,
    participantId: 'codex-1',
    runnerId: 'runner-1',
    instanceId: 'instance-1',
}

const delivery: ConversationParticipantDelivery = {
    protocolVersion: 1,
    workspaceId: binding.workspaceId,
    conversationAssetId: binding.conversationAssetId,
    sessionGeneration: binding.sessionGeneration,
    participantId: binding.participantId,
    intentSeq: 9,
    kind: 'deliver-task',
    commandId: 'delegate-1',
    attemptId: 'attempt-9',
    taskId: 'task-1',
}

describe('bound NATS participant delivery', () => {
    it('sends intent references only to the instance bound to the full API scope', async () => {
        const request = vi.fn().mockResolvedValue({ status: 'offered' })
        const resolve = vi.fn().mockResolvedValue(binding)
        const caller = new ConversationNatsParticipantCaller({ request }, resolve)

        expect(await caller.offer(delivery, binding.organizationId)).toBe('offered')
        expect(resolve).toHaveBeenCalledWith({
            organizationId: binding.organizationId,
            workspaceId: binding.workspaceId,
            conversationAssetId: binding.conversationAssetId,
            sessionGeneration: binding.sessionGeneration,
            participantId: binding.participantId,
        })
        expect(request).toHaveBeenCalledWith(conversationParticipantSubject(binding, 'deliver'), delivery)
        expect(await caller.offer({
            ...delivery,
            workspaceId: 'other-workspace',
        }, binding.organizationId)).toBe('unreachable')
        expect(await caller.offer(delivery, 'other-organization')).toBe('unreachable')
        expect(request).toHaveBeenCalledTimes(1)
    })

    it('rejects stale scope and keeps a durable delivery retryable after a handler error', async () => {
        const offer = vi.fn()
            .mockRejectedValueOnce(new Error('RUNNER_REPLY_LOST'))
            .mockResolvedValueOnce('offered')
        const respond = vi.fn()
        const endpoint = conversationNatsDeliveryEndpoint(binding, offer)
        const deliver = async (payload: ConversationParticipantDelivery) => await endpoint.handler(null, {
            subject: endpoint.subject,
            reply: '_INBOX.api.1',
            data: new TextEncoder().encode(JSON.stringify(payload)),
            json: () => payload,
            respond,
        } as unknown as Parameters<typeof endpoint.handler>[1])

        await deliver({
            ...delivery,
            sessionGeneration: 1,
        })
        expect(offer).not.toHaveBeenCalled()
        await deliver({
            ...delivery,
            kind: 'launch-child',
        })
        expect(offer).not.toHaveBeenCalled()
        await deliver(delivery)
        expect(respond).not.toHaveBeenCalled()
        await deliver(delivery)
        expect(offer).toHaveBeenCalledTimes(2)
        expect(respond).toHaveBeenCalledExactlyOnceWith(JSON.stringify({ status: 'offered' }))
    })
})
