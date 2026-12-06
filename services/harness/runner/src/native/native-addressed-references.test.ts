import { describe, expect, it, vi } from 'vitest'
import { type ConversationParticipantDelivery, type ConversationParticipantExecutionRequest } from '@lixpi/constants'
import { NativeParticipantExecution } from './native-participant-execution.ts'
import { type NativeHarness } from '@lixpi/agent-runtime/native-harness'

const target = {
    organizationId: 'org',
    customerId: 'customer',
    workspaceId: 'workspace',
    conversationId: 'conversation',
    sessionGeneration: 5,
    participantId: 'participant',
    instanceId: 'instance',
}
const delivery: ConversationParticipantDelivery = {
    protocolVersion: 1,
    workspaceId: target.workspaceId,
    conversationAssetId: target.conversationId,
    sessionGeneration: target.sessionGeneration,
    participantId: target.participantId,
    intentSeq: 7,
    attemptId: 'attempt',
    commandId: 'command',
    kind: 'deliver-message',
}
const reference = {
    referenceId: 1,
    assetId: 'selected',
    role: 'artifact',
    revision: 3,
    unexpectedBody: 'must not reach prompt',
}

const fixture = (operations: string[], references: unknown[]) => {
    const finish = Promise.withResolvers<ConversationParticipantExecutionRequest>()
    const session = {
        resumeHandle: 'thread',
        operations,
    }
    const harness = {
        start: vi.fn<NativeHarness['start']>(async () => ({
            turnId: 'turn',
            result: Promise.resolve({
                outcome: 'completed',
                text: 'answer',
            }),
        })),
        prepare: async () => session,
        close: () => {},
        isAvailable: () => true,
    }
    const execution = new NativeParticipantExecution(target, session, harness, {
        ownerId: 'scoped-runner',
        request: async request => {
            if (request.kind === 'accept')
                return {
                    grant: {
                        ...delivery,
                        ownerId: 'scoped-runner',
                        ownershipEpoch: 2,
                        leaseExpiresAt: Date.now() + 10_000,
                        duplicate: false,
                    },
                    content: {
                        kind: 'deliver-message',
                        instruction: 'Read the selection',
                        references,
                    },
                }

            if (request.kind === 'renew')
                return {
                    leaseExpiresAt: Date.now() + 10_000,
                    ...(request.nativeStart && { nativeStartGranted: true }),
                }

            if (request.kind === 'finish')
                finish.resolve(request)

            return {}
        },
        reserveSignal: async () => true,
        fence: async () => {},
    })

    return {
        execution,
        start: harness.start,
        finish: finish.promise,
    }
}

describe('addressed native turn references', () => {
    it('delivers an authorized selector to an MCP-enabled harness without embedding source bytes', async () => {
        const {
            execution,
            start,
            finish,
        } = fixture(['prompt', 'mcp'], [reference])

        try {
            expect(await execution.offer(delivery)).toEqual({ status: 'offered' })
            await expect(finish).resolves.toMatchObject({
                outcome: 'completed',
                assistantText: 'answer',
            })
            const prompt = start.mock.calls[0]?.[0]
            expect(prompt).toContain('inspect_inputs')
            expect(prompt).toContain('"referenceId":1')
            expect(prompt).toContain('"assetId":"selected"')
            expect(prompt).not.toContain(reference.unexpectedBody)
        } finally {
            execution.close()
        }
    })

    it.each([
        {
            operations: ['prompt'],
            references: [reference],
        },
        {
            operations: ['prompt', 'mcp'],
            references: [{
                ...reference,
                referenceId: 2,
            }],
        },
    ])('fails closed for unsupported harnesses or invalid selectors', async ({
        operations,
        references,
    }) => {
        const {
            execution,
            start,
            finish,
        } = fixture(operations, references)

        try {
            await execution.offer(delivery)
            await expect(finish).resolves.toMatchObject({ outcome: 'failed' })
            expect(start).not.toHaveBeenCalled()
        } finally {
            execution.close()
        }
    })
})

