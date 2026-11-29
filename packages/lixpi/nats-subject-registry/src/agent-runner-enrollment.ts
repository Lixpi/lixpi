import { fromPublic } from '@nats-io/nkeys'

const runnerCapabilities = ['direct-terminal', 'claude-customer-sign-in', 'codex-customer-sign-in'] as const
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
            || !identifier(entry.runnerId)
            || typeof entry.publicKey !== 'string'
            || !entry.publicKey.startsWith('U')
            || fromPublic(entry.publicKey).getPublicKey() !== entry.publicKey
            || !['customer', 'lixpi-hosted'].includes(entry.location)
            || (entry.location === 'customer' ? !identifier(entry.customerId) : entry.customerId !== undefined)
            || !Array.isArray(entry.profileIds)
            || !entry.profileIds.length
            || !entry.profileIds.every(identifier)
            || new Set(entry.profileIds).size !== entry.profileIds.length
            || (entry.capabilities !== undefined && (entry.location !== 'customer'
                || !Array.isArray(entry.capabilities)
                || !entry.capabilities.every(capability => runnerCapabilities.includes(capability))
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

export const agentRunnerRegistration = (enrollment: AgentRunnerEnrollment) => {
    const token = Buffer.from(enrollment.runnerId).toString('hex')
    const prefix = `conversation.runner.${token}`
    const synadia = `conversation.synadia.${token}.*`

    return {
        userId: `svc:agent-runner:${token}`,
        publicKey: enrollment.publicKey,
        account: 'AUTH',
        permissions: {
            pub: { allow: [`${prefix}.register`, `conversation.participant.${token}.*.execution`, `${synadia}.agents.hb.>`] },
            sub: { allow: [`${prefix}.control`, `conversation.participant.${token}.*.deliver`, `_INBOX.runner.${token}.>`, `${synadia}.agents.prompt.>`, `${synadia}.agents.status.>`, `${synadia}.$SRV.>`] },
            resp: {
                max: 4,
                ttl: 10_000_000_000,
            },
        },
    }
}
