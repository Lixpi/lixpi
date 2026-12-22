import { describe, expect, it } from 'vitest'
import { runtimeHost } from './composition-runtime-host.ts'

describe.runIf(process.env.COMPOSITION_BROKER_PROOF === '1')('Composition broker HTTPS boundary', () => {
    it('uses an isolated issuer and rechecks the principal, action, exact resource and workspace', async () => {
        if (
            process.env.COMPOSITION_RUNTIME_HOST !== 'https://composition-broker-proof:8443'
            || process.env.COMPOSITION_RUNTIME_TOKEN_FILE !== '/proof/api.token'
            || process.env.NODE_EXTRA_CA_CERTS !== '/proof/ca.crt'
        )
            throw new Error('Use the disposable composition broker proof')

        const principal = {
            tenantId: 'proof-tenant',
            workspaceId: 'proof-workspace',
            principalId: 'proof-agent',
            kind: 'agent' as const,
        }
        const call = runtimeHost(principal)
        const request = {
            principal,
            action: 'workload.read',
            resource: { runtimeId: 'only-this-run' },
        }
        expect(await call('targets/qualified', {})).toEqual([])
        expect(await call('access/authorize', request)).toMatchObject({
            grantId: expect.stringMatching(/^[0-9a-f]{64}$/),
            expiresAt: expect.any(Number),
        })
        expect(await call('access/authorize', {
            ...request,
            action: 'compute.spend',
        })).toBeNull()
        expect(await call('access/authorize', {
            ...request,
            resource: { runtimeId: 'unrelated' },
        })).toBeNull()
        await expect(runtimeHost({
            ...principal,
            workspaceId: 'other',
        })('targets/qualified', {}))
            .rejects.toThrow('COMPOSITION_RUNTIME_UNAVAILABLE')
        await expect(call('access/authorize', {
            ...request,
            principal: {
                ...principal,
                kind: 'user',
            },
        })).rejects.toThrow('COMPOSITION_RUNTIME_UNAVAILABLE')
    })
})
