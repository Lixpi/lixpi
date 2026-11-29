import {
    type AgentHarnessInventoryEntry,
    type CodexAccountActor,
} from '@lixpi/constants'
import {
    getAgentRunnerClaudeProfileScope,
    getAgentRunnerCustomerId,
} from './account-orchestration-options.ts'
import {
    allowsLocalClaudeRunner,
    type AgentRunnerDirectory,
} from './agent-runner-directory.ts'

type AccountCheck = (actor: CodexAccountActor) => Promise<'signed-in' | 'signed-out' | undefined>
type Harness = AgentHarnessInventoryEntry['harness']

export const createWorkspaceAgentInventory = (config: {
    stage: string
    runnerId?: string
    directory: Pick<AgentRunnerDirectory, 'enrollment' | 'inventory'>
    claudeAccount: AccountCheck
    codexAccount: AccountCheck
    environment?: NodeJS.ProcessEnv
}) => {
    let evidence: {
        customerId: string
        expiresAt: number
        connections: Promise<Array<readonly [Harness, AgentHarnessInventoryEntry['connection']]>>
    } | undefined

    return async (identityKey: string): Promise<AgentHarnessInventoryEntry[]> => {
        if (!config.runnerId)
            return []

        const customerId = getAgentRunnerCustomerId(identityKey)
        const enrollment = config.directory.enrollment(config.runnerId)

        if (
            enrollment?.location !== 'customer'
            || enrollment.customerId !== customerId
        )
            return []

        const checks = new Map<Harness, AccountCheck>()

        if (allowsLocalClaudeRunner(
            enrollment,
            'claude-customer-sign-in',
            config.environment,
        ))
            checks.set('claude-code', config.claudeAccount)

        if (enrollment.capabilities?.includes('codex-customer-sign-in'))
            checks.set('codex', config.codexAccount)

        if (!checks.size)
            return []

        const inventory = await config.directory.inventory(enrollment.runnerId, customerId)

        if (!inventory) {
            evidence = undefined

            return [...checks.keys()].map(
                harness => ({
                    harness,
                    connection: 'unavailable',
                    runnerAvailability: 'offline',
                }),
            )
        }

        const now = Date.now()

        if (
            evidence?.customerId !== customerId
            || evidence.expiresAt <= now
        ) {
            const actor = {
                customerId,
                profileScope: getAgentRunnerClaudeProfileScope(config.stage, identityKey),
            }
            const connections = Promise.all(
                [...checks].map(async ([harness, account]) => {
                    let connection: AgentHarnessInventoryEntry['connection'] = 'unavailable'

                    try {
                        const state = await account(actor)

                        if (state === 'signed-in')
                            connection = 'connected'
                        else if (state === 'signed-out')
                            connection = 'disconnected'
                    } catch {
                        // An unreachable account probe does not imply sign-out.
                    }

                    return [harness, connection] as const
                }),
            )
            evidence = {
                customerId,
                expiresAt: now + 30_000,
                connections,
            }
        }

        const connections = new Map(await evidence.connections)

        return [...checks.keys()].map(harness => {
            const matching = inventory.profiles.some(
                profile => profile.harness === harness && profile.owner === 'customer' && profile.authModes?.includes('customer-sign-in'),
            )
            let runnerAvailability: AgentHarnessInventoryEntry['runnerAvailability'] = 'unavailable'

            if (matching)
                runnerAvailability = inventory.accepting
                    && inventory.freeSlots > 0
                    ? 'available'
                    : 'busy'

            return {
                harness,
                connection: connections.get(harness) ?? 'unavailable',
                runnerAvailability,
            }
        })
    }
}
