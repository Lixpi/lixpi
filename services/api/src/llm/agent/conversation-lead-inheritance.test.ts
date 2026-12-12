import { beforeEach, describe, expect, it } from 'vitest'
import { type ConversationSessionAcknowledgement } from '@lixpi/constants'
import { ConversationLeadInheritance } from './conversation-lead-inheritance.ts'
import {
    ConversationRepository,
    conversationPartition,
    type ConversationMeta,
} from './conversation-repository.ts'
import { AtomicConversationTestDatabase } from './conversation-test-support.ts'

type Database = ConstructorParameters<typeof ConversationRepository>[0]
const WORKSPACE_ID = 'workspace-1'
const USER_ID = 'user-1'

describe(ConversationLeadInheritance, () => {
    let repository: ConversationRepository
    let inheritance: ConversationLeadInheritance
    let reply: ConversationSessionAcknowledgement
    const pk = conversationPartition('org-1', 'conversation-1')

    beforeEach(async () => {
        repository = new ConversationRepository(
            new AtomicConversationTestDatabase() as unknown as Database,
            'Conversations',
        )
        inheritance = new ConversationLeadInheritance(
            repository,
            {
                command: async () => reply,
                now: () => 5,
            },
        )
        await repository.commit([repository.put(
            pk,
            'META',
            {
                protocolVersion: 1,
                organizationId: 'org-1',
                workspaceId: WORKSPACE_ID,
                conversationAssetId: 'conversation-1',
                ownerUserId: USER_ID,
                revision: 1,
                inheritedLead: inheritance.plan('conversation-1', {
                    harness: 'codex',
                    displayName: 'Codex',
                    runnerId: 'runner-1',
                    profileId: 'profile-1',
                }),
            },
        )])
    })

    const advance = async () => {
        const current = (await repository.read<ConversationMeta>(pk, 'META'))!

        await inheritance.advance(
            {
                workspaceId: WORKSPACE_ID,
                conversationAssetId: 'conversation-1',
            },
            pk,
            current,
            USER_ID,
        )

        return (await repository.read<ConversationMeta>(pk, 'META'))!
    }

    it('keeps a launch pending after a refusal a later attempt can pass', async () => {
        reply = {
            status: 'rejected',
            commandId: 'id',
            error: {
                code: 'CONVERSATION_BUSY',
                message: 'Busy',
            },
        }

        expect((await advance()).inheritedLead?.failedReason).toBeUndefined()
    })

    it('records a refused launch request as failed and stops retrying it', async () => {
        reply = {
            status: 'rejected',
            commandId: 'id',
            error: {
                code: 'CONVERSATION_SESSION_ACTOR_MISMATCH',
                message: 'Refused',
            },
        }
        const failed = await advance()

        expect(failed.inheritedLead?.failedReason).toBe('CONVERSATION_SESSION_ACTOR_MISMATCH')
        expect(failed.revision).toBe(2)
        expect(await inheritance.describe(pk, failed)).toMatchObject({
            state: 'failed',
            reason: 'CONVERSATION_SESSION_ACTOR_MISMATCH',
        })
        expect((await advance()).revision).toBe(2)
    })

    it('derives a stable participant and command for each conversation', () => {
        const template = {
            harness: 'codex' as const,
            displayName: 'Codex',
        }

        expect(inheritance.plan('conversation-1', template)).toEqual(inheritance.plan('conversation-1', template))
        expect(inheritance.plan('conversation-1', template).participantId).not.toBe(inheritance.plan('conversation-2', template).participantId)
    })
})

