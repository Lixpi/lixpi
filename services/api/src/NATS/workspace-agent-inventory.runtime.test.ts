import { randomUUID } from 'node:crypto'
import { setTimeout } from 'node:timers/promises'
import { expect, it } from 'vitest'
import {
    NATS_SUBJECTS,
    type AgentHarnessInventoryEntry,
    type ConversationSessionAcknowledgement,
    type ConversationSessionStatus,
    type ConversationSnapshot,
    type WorkspaceAgentConfigurationState,
    type WorkspaceAgentConfigurationResult,
} from '@lixpi/constants'
import {
    connectAgentProofClient,
    createShelbyLocalProofWorkspace,
    readShelbyLocalAgentProof,
    readShelbyLocalProofIdentity,
    verifyShelbyLocalEnrollment,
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

it.runIf(process.env.LIXPI_WORKSPACE_CONNECTED_LEAD_RUNTIME_TEST === 'true')('selects a shared Codex and Claude Code lead for two empty Shelby-local chats without launching work', async () => {
    const local = await readShelbyLocalAgentProof()
    const {
        request,
        close,
    } = await connectAgentProofClient(local)
    const subjects = NATS_SUBJECTS.CONVERSATION_SUBJECTS
    let workspaceId: string | undefined
    let conversationAssetId: string | undefined
    const conversationIds: string[] = []
    const configurationSubjects = NATS_SUBJECTS.WORKSPACE_SUBJECTS.AGENT_CONFIGURATION

    const status = async () => await request<ConversationSessionStatus>(subjects.SESSION_STATUS, {
        protocolVersion: 1,
        workspaceId,
        conversationAssetId,
    })

    const waitFor = async (
        ready: (current: ConversationSessionStatus) => boolean | Promise<boolean>,
        description: string,
    ): Promise<ConversationSessionStatus> => {
        const until = Date.now() + 45_000

        do {
            const current = await status()

            if (await ready(current))
                return current

            await setTimeout(350)
        } while (Date.now() < until)

        throw new Error(description)
    }

    try {
        await verifyShelbyLocalEnrollment(request, local)
        workspaceId = (await createShelbyLocalProofWorkspace(request)).workspaceId

        for (let index = 0; index < 2; index++) {
            const created = await request<ConversationSnapshot>(subjects.CREATE, {
                protocolVersion: 1,
                workspaceId,
                clientConversationId: randomUUID(),
            })
            conversationIds.push(created.conversationAssetId)
        }

        for (const harness of ['codex', 'claude-code'] as const) {
            const configuration = await request<WorkspaceAgentConfigurationState>(configurationSubjects.GET, { workspaceId })
            const option = configuration.leadOptions.find(entry => entry.available && entry.lead.harnessId === harness)
            expect(option, `${harness} must have an available workspace lead option`).toBeDefined()
            const result = await request<WorkspaceAgentConfigurationResult>(configurationSubjects.UPDATE, {
                workspaceId,
                expectedRevision: configuration.revision,
                settings: {
                    ...configuration.applied.settings,
                    lead: option!.lead,
                },
            })
            expect(result.status).toBe('applied')
            expect(result.state.applied.settings.lead).toEqual(option!.lead)

            for (const id of conversationIds) {
                conversationAssetId = id
                const address = {
                    protocolVersion: 1,
                    workspaceId,
                    conversationAssetId,
                }
                await request<ConversationSnapshot>(subjects.GET, address)
                const current = await status()
                expect(current.workspaceLead).toEqual(option!.lead)
                expect(current.pendingLeadChange).toBeUndefined()
                const snapshot = await request<ConversationSnapshot>(subjects.GET, address)
                expect(snapshot.conversationAssetId).toBe(conversationAssetId)
                expect(snapshot.messages).toEqual([])
                expect(snapshot.queuedTurns).toEqual([])
                expect(snapshot.queueRevision).toBe(1)
                expect(snapshot.run).toBeUndefined()
                expect(current.outstandingTasks).toEqual([])
            }
        }
    } finally {
        try {
            for (const id of conversationIds) {
                conversationAssetId = id

                try {
                    const current = await status()
                    const cleanup = await request<ConversationSessionAcknowledgement>(subjects.SESSION_COMMAND, {
                        protocolVersion: 1,
                        workspaceId,
                        conversationAssetId,
                        sessionGeneration: current.sessionGeneration,
                        commandId: randomUUID(),
                        command: { kind: 'clear' },
                    })

                    if (cleanup.status === 'rejected')
                        throw new Error(`Clear was rejected (${cleanup.error.code}).`)

                    await waitFor(current => current.lifecycle === 'cleared', 'The disposable chat did not finish clearing.')
                } catch (error) {
                    throw new Error(`Could not confirm cleanup for disposable workspace ${workspaceId} and chat ${conversationAssetId}.`, { cause: error })
                }
            }

            if (workspaceId) {
                const { deletedWorkspaceIds } = await request<{ deletedWorkspaceIds: string[] }>(
                    NATS_SUBJECTS.WORKSPACE_SUBJECTS.DELETE_WORKSPACE,
                    { workspaceId },
                )
                expect(deletedWorkspaceIds).toEqual([workspaceId])
            }
        } finally {
            await close()
        }
    }
}, 360_000)
