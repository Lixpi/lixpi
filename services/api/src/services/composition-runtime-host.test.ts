import { afterEach, describe, expect, it, vi } from 'vitest'
import { qualifiedTarget, runtimeHost, type TargetEvidence } from './composition-runtime-host.ts'

const scope = {
    organizationId: 'tenant',
    workspaceId: 'workspace',
    userId: 'owner',
}
const evidence = (): TargetEvidence => ({
    target: {
        tenantId: 'tenant',
        workspaceIds: ['workspace'],
        targetId: 'local',
        kind: 'customer',
        connected: true,
        identity: {
            generation: 'one',
            expiresAt: Date.now() + 90000,
        },
        isolation: {
            boundary: 'vm',
            dedicatedToWorkload: true,
            defaultDenyNetwork: true,
            freshWritableState: true,
            evidenceId: 'verification',
        },
        limits: {
            cpuMillis: 2000,
            memoryBytes: 100000,
            ephemeralBytes: 10000,
        },
        architectures: ['arm64'],
        gpus: [{
            model: 'fixture',
            count: 1,
        }],
    },
    validatedGeneration: 'one',
    isolationChecked: true,
    meteringChecked: true,
    startupMs: 25,
    measuredCostMicros: 0,
    gpuModels: ['fixture'],
    expiresAt: Date.now() + 60000,
})

describe('Runtime target qualification', () => {
    afterEach(() => vi.unstubAllEnvs())

    it('binds qualification to the tenant, target generation, GPU and original evidence deadline', () => {
        const proof = evidence()
        expect(qualifiedTarget(scope, proof).identity.expiresAt).toBe(proof.expiresAt)

        for (const patch of [
            { validatedGeneration: 'two' }, { gpuModels: [] }, { isolationChecked: false },
            { meteringChecked: false }, { startupMs: 0 }, { measuredCostMicros: -1 }, { expiresAt: 1 },
        ])
            expect(() => qualifiedTarget(scope, {
                ...proof,
                ...patch,
            })).toThrow('COMPOSITION_TARGET_UNVERIFIED')

        expect(() => qualifiedTarget({
            ...scope,
            organizationId: 'other',
        }, proof)).toThrow()
        proof.target.isolation.boundary = 'container'
        expect(() => qualifiedTarget(scope, proof)).toThrow()
    })

    it('cannot dispatch to an unconfigured or insecure host', async () => {
        const fetcher = vi.fn()
        const call = runtimeHost({
            tenantId: 'tenant',
            workspaceId: 'workspace',
            principalId: 'owner',
            kind: 'agent',
        }, fetcher)
        vi.stubEnv('COMPOSITION_RUNTIME_HOST', '')
        await expect(call('cloud/start', {})).rejects.toThrow('COMPOSITION_RUNTIME_NOT_CONFIGURED')
        vi.stubEnv('COMPOSITION_RUNTIME_HOST', 'http://insecure.invalid')
        vi.stubEnv('COMPOSITION_RUNTIME_TOKEN_FILE', '/missing')
        await expect(call('cloud/start', {})).rejects.toThrow('INVALID_COMPOSITION_RUNTIME_HOST')
        expect(fetcher).not.toHaveBeenCalled()
    })
})
