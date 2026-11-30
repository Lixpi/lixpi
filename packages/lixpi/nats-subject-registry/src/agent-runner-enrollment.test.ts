import { createUser } from '@nats-io/nkeys'
import { describe, expect, it } from 'vitest'
import { agentRunnerRegistration, readAgentRunnerEnrollments } from './agent-runner-enrollment.ts'

const fixture = () => ({
    runnerId: 'local-1',
    publicKey: createUser().getPublicKey(),
    location: 'customer',
    customerId: 'account-a',
    profileIds: ['codex'],
})

describe('agent runner service registration', () => {
    it('admits explicit terminal and subscription capabilities only on customer enrollments', () => {
        const capabilities = ['direct-terminal', 'claude-customer-sign-in']
        const [customer] = readAgentRunnerEnrollments(JSON.stringify([{
            ...fixture(),
            capabilities,
        }]))
        expect(customer.capabilities).toEqual(capabilities)
        expect(() => readAgentRunnerEnrollments(JSON.stringify([{
            ...fixture(),
            location: 'lixpi-hosted',
            customerId: undefined,
            capabilities,
        }]))).toThrow()
        expect(() => readAgentRunnerEnrollments(JSON.stringify([{
            ...fixture(),
            capabilities: ['unscoped'],
        }]))).toThrow()
    })

    it('scopes each request, inbox and control subscription to one runner', () => {
        const [runner] = readAgentRunnerEnrollments(JSON.stringify([fixture()]))
        const token = Buffer.from(runner.runnerId).toString('hex')
        const registration = agentRunnerRegistration(runner)
        expect(registration.permissions.pub.allow).toEqual([
            `conversation.runner.${token}.register`,
            `conversation.participant.${token}.*.execution`,
            `conversation.synadia.${token}.*.agents.hb.>`,
        ])
        expect(registration.permissions.sub.allow).toEqual([
            `conversation.runner.${token}.control`,
            `conversation.participant.${token}.*.deliver`,
            `_INBOX.runner.${token}.>`,
            `conversation.synadia.${token}.*.agents.prompt.>`,
            `conversation.synadia.${token}.*.agents.status.>`,
            `conversation.synadia.${token}.*.$SRV.>`,
        ])
    })

    it('rejects shared keys, duplicate runner IDs and missing customer binding', () => {
        const first = fixture()

        for (const entries of [[first, first], [first, {
            ...first,
            runnerId:'local-2',
        }], [{
            ...first,
            customerId:'',
        }]])
            expect(() => readAgentRunnerEnrollments(JSON.stringify(entries))).toThrow()
    })
})
