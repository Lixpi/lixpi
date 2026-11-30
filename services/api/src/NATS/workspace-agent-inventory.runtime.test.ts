import { expect, it } from 'vitest'
import {
    NATS_SUBJECTS,
    type AgentHarnessInventoryEntry,
    type ConversationSnapshot,
} from '@lixpi/constants'
import {
    connectAgentProofClient,
    createShelbyLocalProofWorkspace,
    readShelbyLocalProofIdentity,
} from './live-agent-session-local-fixture.ts'

it.runIf(process.env.LIXPI_WORKSPACE_AGENT_INVENTORY_RUNTIME_TEST === 'true')('reads the connected Claude Code and Codex accounts in an empty Shelby-local workspace', async () => {
    const local = await readShelbyLocalProofIdentity()
    const {
        request,
        close,
    } = await connectAgentProofClient(local)
    let workspaceId: string | undefined

    try {
        workspaceId = (await createShelbyLocalProofWorkspace(request)).workspaceId
        const { conversations } = await request<{ conversations: ConversationSnapshot[] }>(NATS_SUBJECTS.CONVERSATION_SUBJECTS.LIST, {
            protocolVersion: 1,
            workspaceId,
        })
        expect(conversations).toEqual([])
        const {
            userId,
            workspaceAgentInventory,
        } = await request<{
            userId: string
            workspaceAgentInventory: AgentHarnessInventoryEntry[]
        }>(NATS_SUBJECTS.USER_SUBJECTS.GET_USER, { includeWorkspaceAgentInventory: true }, 25_000)
        expect(userId).toBe(local.userId)
        expect(workspaceAgentInventory).toEqual(expect.arrayContaining([
            expect.objectContaining({
                harness: 'claude-code',
                connection: 'connected',
            }),
            expect.objectContaining({
                harness: 'codex',
                connection: 'connected',
            }),
        ]))
        expect(workspaceAgentInventory.every(entry => ['available', 'busy'].includes(entry.runnerAvailability))).toBe(true)
    } finally {
        try {
            if (workspaceId)
                expect(await request(NATS_SUBJECTS.WORKSPACE_SUBJECTS.DELETE_WORKSPACE, { workspaceId })).toMatchObject({ deletedWorkspaceIds: [workspaceId] })
        } finally {
            await close()
        }
    }
}, 35_000)
