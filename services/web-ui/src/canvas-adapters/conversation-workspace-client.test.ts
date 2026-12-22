import { beforeEach, describe, expect, it, vi } from 'vitest'
import { getNatsUserSubjectToken, NATS_SUBJECTS, type ConversationEvent } from '@lixpi/constants'
import  { type AuthClientInstance } from '@lixpi/auth-client'
import  { type AssetService } from '$src/services/asset-service.ts'
import { servicesStore } from '$src/stores/servicesStore.ts'
import { assetDocumentsStore } from '$src/stores/assetDocumentsStore.ts'
import { ConversationWorkspaceClient } from './conversation-workspace-client.ts'

vi.mock('$src/stores/servicesStore.ts', () => ({ servicesStore: { getData: vi.fn() } }))
vi.mock('$src/stores/workspaceStore.ts', () => ({ workspaceStore: { getData: vi.fn() } }))

const auth = {
    getTokenSilently: vi.fn(async () => 'token'),
    userStore: { getData: () => 'user' },
    rejectAccess: vi.fn(),
    logout: vi.fn(),
}

beforeEach(() => vi.clearAllMocks())

describe('ConversationWorkspaceClient', () => {
    it('uses the authenticated workspace subjects for agent configuration decisions', async () => {
        const request = vi.fn(async () => ({}))
        vi.mocked(servicesStore.getData).mockReturnValue({ request } as never)
        const client = new ConversationWorkspaceClient(auth as unknown as AuthClientInstance, {} as AssetService)
        const configuration = client.ports.agentConfiguration!
        const scope = { workspaceId: 'workspace' }
        const update = {
            ...scope,
            expectedRevision: 3,
            selectModelRouting: true as const,
            settings: {
                lead: { harnessId: 'lixpi' as const },
                modelRouting: { kind: 'account-default' as const },
                nativeSubagents: {
                    codex: true,
                    'claude-code': false,
                },
            },
        }
        const pending = {
            ...scope,
            expectedRevision: 3,
            changeId: 'change',
        }
        const decision = {
            ...pending,
            obstacleDigest: 'current',
            decision: 'finish-current-work' as const,
        }
        const subjects = NATS_SUBJECTS.WORKSPACE_SUBJECTS.AGENT_CONFIGURATION
        await configuration.get(scope)
        await configuration.update(update)
        await configuration.decide(decision)
        await configuration.cancel(pending)
        expect(request.mock.calls).toEqual([
            [subjects.GET, {
                token: 'token',
                ...scope,
            }, 25_000],
            [subjects.UPDATE, {
                token: 'token',
                ...update,
            }, 25_000],
            [subjects.DECIDE, {
                token: 'token',
                ...decision,
            }, 25_000],
            [subjects.CANCEL, {
                token: 'token',
                ...pending,
            }, 25_000],
        ])
    })

    it('requests account harness inventory independently of saved orchestration settings', async () => {
        const inventory = [{
            harness: 'codex',
            connection: 'connected',
            runnerAvailability: 'available',
        }]
        const request = vi.fn(async () => ({ workspaceAgentInventory: inventory }))
        vi.mocked(servicesStore.getData).mockReturnValue({ request } as never)
        const client = new ConversationWorkspaceClient(auth as unknown as AuthClientInstance, {} as AssetService)
        expect(await client.ports.agentHarnessInventory!()).toEqual(inventory)
        expect(request).toHaveBeenCalledWith(NATS_SUBJECTS.USER_SUBJECTS.GET_USER, {
            token: 'token',
            includeWorkspaceAgentInventory: true,
        }, 25_000)
    })

    it('reads native observations and child activity on the authenticated session activity subject', async () => {
        const tree = {
            view: 'native-agents' as const,
            sessionGeneration: 2,
            items: [],
        }
        const detail = {
            view: 'native-agent-activity' as const,
            sessionGeneration: 2,
            observationId: 'observed-child',
            items: [],
        }
        const request = vi.fn()
            .mockResolvedValueOnce(tree)
            .mockResolvedValueOnce(detail)
            .mockResolvedValueOnce({ error: 'STALE_CONVERSATION_SESSION' })
            .mockResolvedValueOnce({ error: 'The server could not finish the request.' })
        vi.mocked(servicesStore.getData).mockReturnValue({ request } as never)
        const client = new ConversationWorkspaceClient(auth as unknown as AuthClientInstance, {} as AssetService)
        const scope = {
            protocolVersion: 1 as const,
            workspaceId: 'workspace',
            conversationAssetId: 'conversation',
            sessionGeneration: 2,
        }
        const treeRead = {
            ...scope,
            view: tree.view,
        }
        const detailRead = {
            ...scope,
            view: detail.view,
            observationId: detail.observationId,
            cursor: 'opaque-cursor',
        }
        await expect(client.ports.session?.nativeAgents?.(treeRead)).resolves.toBe(tree)
        await expect(client.ports.session?.nativeAgentActivity?.(detailRead)).resolves.toBe(detail)
        expect(request).toHaveBeenNthCalledWith(1, NATS_SUBJECTS.CONVERSATION_SUBJECTS.SESSION_ACTIVITY, {
            token: 'token',
            ...treeRead,
        })
        expect(request).toHaveBeenNthCalledWith(2, NATS_SUBJECTS.CONVERSATION_SUBJECTS.SESSION_ACTIVITY, {
            token: 'token',
            ...detailRead,
        })
        await expect(client.ports.session?.nativeAgentActivity?.(detailRead)).rejects.toMatchObject({
            code: 'STALE_CONVERSATION_SESSION',
        })
        await expect(client.ports.session?.nativeAgentActivity?.(detailRead)).rejects.toMatchObject({
            message: 'The server could not finish the request.',
        })
    })

    it('requests local reasoning models using only the authenticated conversation client identity', async () => {
        const conversationLocalModels = [{
            modelId: 'local:runner/reasoning',
            title: 'Workstation model',
        }]
        const request = vi.fn(async () => ({ conversationLocalModels }))
        vi.mocked(servicesStore.getData).mockReturnValue({ request } as never)
        const client = new ConversationWorkspaceClient(auth as unknown as AuthClientInstance, {} as AssetService)

        await expect(client.ports.listLocalReasoningModels!()).resolves.toEqual(conversationLocalModels)
        expect(request).toHaveBeenCalledExactlyOnceWith(NATS_SUBJECTS.USER_SUBJECTS.GET_USER, {
            token: 'token',
            includeConversationLocalModels: true,
        })
    })

    it('invalidates a cleared transcript and drops any late snapshot for the same asset', () => {
        const client = new ConversationWorkspaceClient(auth as unknown as AuthClientInstance, {} as AssetService)
        const previous = {
            role: 'conversation' as const,
            assetId: 'cleared-history',
            version: 5,
            doc: { content: ['old'] },
        }
        assetDocumentsStore.set(previous)

        try {
            client.ports.session!.revokeHistory!(previous.assetId)
            assetDocumentsStore.set({
                ...previous,
                version: 6,
            })
            expect(assetDocumentsStore.get(previous.assetId, previous.role)).toBeUndefined()
        } finally {
            assetDocumentsStore.reset()
        }
    })

    it('uses authenticated session subjects and preserves the server acknowledgement', async () => {
        const acknowledgement = {
            status: 'accepted',
            commandId: 'promote-1',
        }
        const request = vi.fn().mockResolvedValueOnce({ lifecycle: 'active' }).mockResolvedValueOnce(acknowledgement).mockResolvedValueOnce({ status: "accepted" })
        vi.mocked(servicesStore.getData).mockReturnValue({ request } as never)
        const client = new ConversationWorkspaceClient(auth as unknown as AuthClientInstance, {} as AssetService)
        const scope = {
            protocolVersion: 1 as const,
            workspaceId: 'workspace',
            conversationAssetId: 'conversation',
        }
        const command = {
            ...scope,
            commandId: 'promote-1',
            sessionGeneration: 2,
            command: {
                kind: 'promote' as const,
                participantId: 'helper',
                expectedLeadRevision: 3,
            },
        }

        const approval = {
            ...scope,
            sessionGeneration: 2,
            kind: 'respond' as const,
            approvalId: 'one-time',
            decision: 'deny' as const,
        }
        await client.ports.session!.status(scope)
        await expect(client.ports.session!.command(command)).resolves.toBe(acknowledgement)
        await client.ports.session!.approvals!(approval)
        expect(request).toHaveBeenNthCalledWith(3, NATS_SUBJECTS.CONVERSATION_SUBJECTS.SESSION_APPROVALS, {
            token: 'token',
            ...approval,
        })
        expect(request).toHaveBeenNthCalledWith(1, NATS_SUBJECTS.CONVERSATION_SUBJECTS.SESSION_STATUS, {
            token: 'token',
            ...scope,
        })
        expect(request).toHaveBeenNthCalledWith(2, NATS_SUBJECTS.CONVERSATION_SUBJECTS.SESSION_COMMAND, {
            token: 'token',
            ...command,
        })
    })

    it('rebinds the private status subject after reconnect and releases both listeners on disposal', () => {
        let reconnect = () => {}
        const unsubscribers: Array<ReturnType<typeof vi.fn>> = []
        const callbacks: Array<(event: ConversationEvent) => void> = []
        const removeReconnect = vi.fn()
        const nats = {
            subscribe: vi.fn((_subject: string, callback: (event: ConversationEvent) => void) => {
                callbacks.push(callback)
                const unsubscribe = vi.fn()
                unsubscribers.push(unsubscribe)

                return { unsubscribe }
            }),
            onReconnect: vi.fn((listener: () => void) => { reconnect = listener

            return removeReconnect }),
        }
        vi.mocked(servicesStore.getData).mockReturnValue(nats as never)
        const client = new ConversationWorkspaceClient(auth as unknown as AuthClientInstance, {} as AssetService)
        const receive = vi.fn()
        const dispose = client.ports.subscribe('workspace', 'conversation', receive)
        expect(nats.subscribe).toHaveBeenCalledWith(`${NATS_SUBJECTS.CONVERSATION_SUBJECTS.STATUS}.${getNatsUserSubjectToken('user')}.workspace.conversation`, expect.any(Function))
        reconnect()
        expect(unsubscribers[0]).toHaveBeenCalledOnce()
        expect(nats.subscribe).toHaveBeenCalledTimes(2)
        callbacks[1]({} as ConversationEvent)
        expect(receive).toHaveBeenCalledOnce()
        dispose()
        expect(unsubscribers[1]).toHaveBeenCalledOnce()
        expect(removeReconnect).toHaveBeenCalledOnce()
        callbacks[1]({} as ConversationEvent)
        reconnect()
        expect(receive).toHaveBeenCalledOnce()
        expect(nats.subscribe).toHaveBeenCalledTimes(2)
    })

    it('propagates an unavailable responder without clearing authentication and accepts a later successful request', async () => {
        const request = vi.fn().mockRejectedValueOnce(new Error('no responders')).mockResolvedValueOnce({ conversationAssetId: 'conversation' })
        vi.mocked(servicesStore.getData).mockReturnValue({ request } as never)
        const client = new ConversationWorkspaceClient(auth as unknown as AuthClientInstance, {} as AssetService)
        const input = {
            protocolVersion: 1 as const,
            workspaceId: 'workspace',
            conversationAssetId: 'conversation',
        }
        await expect(client.ports.get(input)).rejects.toThrow('no responders')
        expect(auth.rejectAccess).not.toHaveBeenCalled()
        expect(auth.logout).not.toHaveBeenCalled()
        await expect(client.ports.get(input)).resolves.toEqual({ conversationAssetId: 'conversation' })
        expect(request).toHaveBeenLastCalledWith(NATS_SUBJECTS.CONVERSATION_SUBJECTS.GET, {
            token: 'token',
            ...input,
        })
        expect(auth.getTokenSilently).toHaveBeenCalledTimes(2)
        expect(auth.getTokenSilently).toHaveBeenLastCalledWith()
    })

    it('subscribes only to the signed-in viewer workspace and reloads enrolled profiles with the normal token', async () => {
        let reconnect = () => {}
        const callbacks: Array<(event: ConversationEvent) => void> = []
        const unsubscribe = vi.fn()
        const removeReconnect = vi.fn()
        const options = {
            enrollmentAvailable: true,
            profiles: [],
            tiers: [],
        }
        const nats = {
            subscribe: vi.fn((_subject: string, callback: (event: ConversationEvent) => void) => {
                callbacks.push(callback)

                return { unsubscribe }
            }),
            onReconnect: vi.fn((listener: () => void) => {
                reconnect = listener

                return removeReconnect
            }),
            request: vi.fn(async () => ({ agentOrchestrationOptions: options })),
        }
        vi.mocked(servicesStore.getData).mockReturnValue(nats as never)
        const client = new ConversationWorkspaceClient(auth as unknown as AuthClientInstance, {} as AssetService)
        const receive = vi.fn()
        const reload = vi.fn()
        const dispose = client.ports.subscribeWorkspace!('workspace', receive, reload)
        expect(nats.subscribe).toHaveBeenCalledWith(`${NATS_SUBJECTS.CONVERSATION_SUBJECTS.STATUS}.${getNatsUserSubjectToken('user')}.workspace.*`, expect.any(Function))
        expect(() => client.ports.subscribeWorkspace!('>', receive, reload)).toThrow('workspace identity')
        reconnect()
        callbacks[0]({} as ConversationEvent)
        callbacks[1]({} as ConversationEvent)
        expect(receive).toHaveBeenCalledOnce()
        expect(reload).toHaveBeenCalledOnce()
        expect(await client.ports.enrolledAgentProfiles!()).toEqual(options)
        expect(nats.request).toHaveBeenCalledWith(NATS_SUBJECTS.USER_SUBJECTS.GET_USER, {
            token: 'token',
            includeAgentOrchestrationOptions: true,
        })
        dispose()
        reconnect()
        expect(nats.subscribe).toHaveBeenCalledTimes(2)
        expect(removeReconnect).toHaveBeenCalledOnce()
    })
})
