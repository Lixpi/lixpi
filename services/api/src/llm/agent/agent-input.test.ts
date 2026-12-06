import { describe, expect, it, vi } from 'vitest'
import { AgentInput } from './agent-input.ts'
import { createInProcessAgentDriver } from './conversation-agent-test-driver.ts'
import { ConversationCheckpointSaver } from './conversation-checkpoint-saver.ts'
import { createConversationExecutionFixture, MemoryAgentPayloads } from './conversation-test-support.ts'

const questionFixture = async (assertCurrent = async () => {}) => {
    const {
        owner,
        repository,
        partition,
    } = await createConversationExecutionFixture()
    const payloads = new MemoryAgentPayloads()
    const checkpointer = new ConversationCheckpointSaver(repository, payloads, {
        partition,
        threadId: 'input-thread',
        assertRead: async () => void (await owner.fences(0)),
        writeFences: () => owner.fences(0),
    })

    return () => new AgentInput(
        createInProcessAgentDriver(),
        {
            authority: {
                key: 'conversation',
                customerId: 'user',
            },
            signal: owner.abort.signal,
        },
        {
            checkpointer,
            assertCurrent,
        },
    )
}

describe('necessary conversation input', () => {
    it('retains an interrupt across owner recovery and resumes that exact question once', async () => {
        const input = await questionFixture()
        const request = {
            threadId: 'input-thread',
            question: 'Which source should I use?',
        }
        const first = await input().ask(request)
        expect(first.interruptId).toEqual(expect.any(String))
        const recovered = await input().ask(request)
        expect(recovered.interruptId).toBe(first.interruptId)
        const answered = await input().ask({
            ...request,
            answer: {
                interruptId: first.interruptId!,
                text: 'Use the attached clip.',
            },
        })
        expect(answered).toEqual({ answer: 'Use the attached clip.' })
        expect(await input().ask(request)).toEqual(answered)
    })

    it('asks nothing once the conversation has another owner', async () => {
        const assertCurrent = vi.fn(async () => {
            throw new Error('CONVERSATION_OWNER_CHANGED')
        })
        const input = await questionFixture(assertCurrent)
        await expect(input().ask({
            threadId: 'input-thread',
            question: 'Which source should I use?',
        })).rejects.toThrow('CONVERSATION_OWNER_CHANGED')
    })
})
