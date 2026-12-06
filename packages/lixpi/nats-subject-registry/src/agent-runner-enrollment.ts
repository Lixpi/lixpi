import {
    conversationGraphScope,
    isAgentRunnerId,
} from '@lixpi/constants'
import { fromPublic } from '@nats-io/nkeys'

const runnerCapabilities = ['direct-terminal', 'claude-customer-sign-in', 'codex-customer-sign-in', 'built-in-agent'] as const
export type AgentRunnerCapability = typeof runnerCapabilities[number]

export type AgentRunnerEnrollment = {
    runnerId: string
    publicKey: string
    location: 'customer' | 'lixpi-hosted'
    customerId?: string
    profileIds: string[]
    capabilities?: AgentRunnerCapability[]
}

const identifier = (value: unknown): value is string => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:@-]{0,127}$/.test(value)

export const readAgentRunnerEnrollments = (serialized: string | undefined): AgentRunnerEnrollment[] => {
    const entries: unknown = JSON.parse(serialized || '[]')

    if (!Array.isArray(entries))
        throw new Error('Runner enrollments must be an array')

    const runnerIds = new Set<string>()
    const keys = new Set<string>()

    return entries.map(entry => {
        if (
            !entry
            || typeof entry !== 'object'
            || !isAgentRunnerId(entry.runnerId)
            || typeof entry.publicKey !== 'string'
            || !entry.publicKey.startsWith('U')
            || fromPublic(entry.publicKey).getPublicKey() !== entry.publicKey
            || !['customer', 'lixpi-hosted'].includes(entry.location)
            || (entry.location === 'customer' ? !identifier(entry.customerId) : entry.customerId !== undefined)
            || !Array.isArray(entry.profileIds)
            || !entry.profileIds.length
            || !entry.profileIds.every(identifier)
            || new Set(entry.profileIds).size !== entry.profileIds.length
            || (entry.capabilities !== undefined && (!Array.isArray(entry.capabilities)
                || !entry.capabilities.every(capability => runnerCapabilities.includes(capability))
                || (entry.location !== 'customer' && entry.capabilities.some(capability => capability !== 'built-in-agent'))
                || new Set(entry.capabilities).size !== entry.capabilities.length))
            || runnerIds.has(entry.runnerId)
            || keys.has(entry.publicKey)
        )
            throw new Error('Invalid or duplicate runner enrollment')

        runnerIds.add(entry.runnerId)
        keys.add(entry.publicKey)

        return {
            runnerId: entry.runnerId,
            publicKey: entry.publicKey,
            location: entry.location,
            ...(entry.location === 'customer' ? { customerId: entry.customerId } : {}),
            profileIds: [...entry.profileIds],
            ...(entry.capabilities !== undefined && { capabilities: [...entry.capabilities] }),
        }
    })
}

export const executesBuiltInAgent = (
    enrollment: AgentRunnerEnrollment,
    environment: Record<string, string | undefined>,
): boolean =>
    enrollment.capabilities?.includes('built-in-agent') === true
        && (enrollment.location === 'lixpi-hosted'
            || (environment.ENVIRONMENT === 'local' && enrollment.runnerId === environment.AGENT_NATIVE_SANDBOX_RUNNER_ID))

// A runner reaches only its own runs: it answers dispatches sent to it and
// publishes callbacks, outcomes and exit receipts under its own scope.
export const agentGraphRunnerPermissions = (runnerId: string) => {
    const scope = conversationGraphScope(runnerId)

    return {
        pub: [`${scope}.*.callback`, `${scope}.*.done`, `${scope}.*.exit`],
        sub: [`${scope}.dispatch`, `${scope}.*.response`, `${scope}.*.exit-ack`],
    }
}

export const agentGraphOwnerPermissions = (runnerId: string) => {
    const scope = conversationGraphScope(runnerId)

    return {
        pub: [`${scope}.dispatch`, `${scope}.*.response`],
        sub: [`${scope}.*.callback`, `${scope}.*.done`],
    }
}

export const agentRunnerRegistration = (
    enrollment: AgentRunnerEnrollment,
    environment: Record<string, string | undefined> = {},
) => {
    const token = Buffer.from(enrollment.runnerId).toString('hex')
    const prefix = `conversation.runner.${token}`
    const synadia = `conversation.synadia.${token}.*`
    const graph = executesBuiltInAgent(enrollment, environment) ? agentGraphRunnerPermissions(enrollment.runnerId) : undefined

    return {
        userId: `svc:agent-runner:${token}`,
        publicKey: enrollment.publicKey,
        account: 'AUTH',
        permissions: {
            pub: { allow: [`${prefix}.register`, `conversation.participant.${token}.*.execution`, `${synadia}.agents.hb.>`, ...(graph?.pub ?? [])] },
            sub: { allow: [`${prefix}.control`, `conversation.participant.${token}.*.deliver`, `_INBOX.runner.${token}.>`, `${synadia}.agents.prompt.>`, `${synadia}.agents.status.>`, `${synadia}.$SRV.>`, ...(graph?.sub ?? [])] },
            resp: {
                max: 4,
                ttl: 10_000_000_000,
            },
        },
    }
}
