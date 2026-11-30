import {
    describe,
    expect,
    it,
    vi,
} from 'vitest'
import { createWorkspaceAgentInventory } from './workspace-agent-inventory.ts'
import { getAgentRunnerClaudeProfileScope, getAgentRunnerCustomerId } from './account-orchestration-options.ts'
import { type AgentRunnerDirectory } from './agent-runner-directory.ts'

const runnerId = 'customer-runner'
const stage = 'Shelby-local'
const identityKey = 'verified-issuer-and-subject'
const customerId = getAgentRunnerCustomerId(identityKey)

const fixture = () => {
    const directory = {
        enrollment: vi.fn<AgentRunnerDirectory['enrollment']>().mockReturnValue({
            runnerId,
            location: 'customer',
            customerId,
            profileIds: ['claude', 'codex'],
            capabilities: ['claude-customer-sign-in', 'codex-customer-sign-in'],
        } as ReturnType<AgentRunnerDirectory['enrollment']>),
        inventory: vi.fn<AgentRunnerDirectory['inventory']>().mockResolvedValue({
            runnerId,
            location: 'customer',
            capacity: 4,
            freeSlots: 4,
            accepting: true,
            activeInstances: 0,
            profiles: [{
                profileId: 'claude',
                harness: 'claude-code',
                owner: 'customer',
                authModes: ['customer-sign-in'],
            }, {
                profileId: 'codex',
                harness: 'codex',
                owner: 'customer',
                authModes: ['customer-sign-in'],
            }],
        }),
    }
    const claudeAccount = vi.fn<Parameters<typeof createWorkspaceAgentInventory>[0]['claudeAccount']>().mockResolvedValue('signed-in')
    const codexAccount = vi.fn<Parameters<typeof createWorkspaceAgentInventory>[0]['codexAccount']>().mockResolvedValue('signed-in')
    const read = createWorkspaceAgentInventory({
        runnerId,
        stage,
        directory,
        claudeAccount,
        codexAccount,
        environment: {
            ENVIRONMENT: 'local',
            AGENT_NATIVE_SANDBOX_RUNNER_ID: runnerId,
        },
    })

    return {
        read,
        directory,
        claudeAccount,
        codexAccount,
    }
}

describe(createWorkspaceAgentInventory, () => {
    it('reports both connected accounts before any preference or participant exists', async () => {
        const {
            read,
            directory,
            claudeAccount,
            codexAccount,
        } = fixture()
        expect(await read(identityKey)).toEqual([
            {
                harness: 'claude-code',
                connection: 'connected',
                runnerAvailability: 'available',
            },
            {
                harness: 'codex',
                connection: 'connected',
                runnerAvailability: 'available',
            },
        ])
        expect(directory.inventory).toHaveBeenCalledWith(runnerId, customerId)
        const actor = {
            customerId,
            profileScope: getAgentRunnerClaudeProfileScope(stage, identityKey),
        }
        expect(claudeAccount).toHaveBeenCalledWith(actor)
        expect(codexAccount).toHaveBeenCalledWith(actor)
        await read(identityKey)
        expect(claudeAccount).toHaveBeenCalledOnce()
        expect(codexAccount).toHaveBeenCalledOnce()
    })

    it('keeps signed-out and unknown status distinct and never probes another customer', async () => {
        const {
            read,
            directory,
            claudeAccount,
            codexAccount,
        } = fixture()
        claudeAccount.mockRejectedValueOnce(new Error('probe unavailable'))
        codexAccount.mockResolvedValueOnce('signed-out')
        expect(await read('unrelated-customer')).toEqual([])
        expect(directory.inventory).not.toHaveBeenCalled()
        expect(claudeAccount).not.toHaveBeenCalled()
        expect(codexAccount).not.toHaveBeenCalled()
        expect(await read(identityKey)).toEqual([
            {
                harness: 'claude-code',
                connection: 'unavailable',
                runnerAvailability: 'available',
            },
            {
                harness: 'codex',
                connection: 'disconnected',
                runnerAvailability: 'available',
            },
        ])
    })

    it('separates resolved connections from runner capacity and suppresses stale evidence offline', async () => {
        const {
            read,
            directory,
            claudeAccount,
            codexAccount,
        } = fixture()
        const online = (await directory.inventory(runnerId, customerId))!
        directory.inventory.mockResolvedValueOnce({
            ...online,
            freeSlots: 0,
        })
        expect(await read(identityKey)).toEqual([
            {
                harness: 'claude-code',
                connection: 'connected',
                runnerAvailability: 'busy',
            },
            {
                harness: 'codex',
                connection: 'connected',
                runnerAvailability: 'busy',
            },
        ])
        directory.inventory.mockResolvedValueOnce(undefined)
        expect(await read(identityKey)).toEqual([
            {
                harness: 'claude-code',
                connection: 'unavailable',
                runnerAvailability: 'offline',
            },
            {
                harness: 'codex',
                connection: 'unavailable',
                runnerAvailability: 'offline',
            },
        ])
        expect(claudeAccount).toHaveBeenCalledOnce()
        expect(codexAccount).toHaveBeenCalledOnce()
    })
})
