import {
    describe,
    expect,
    it,
    vi,
} from 'vitest'

import { RuntimeAccess } from './runtime-access.ts'
import { PaidComputePolicy, RuntimeMetering } from './paid-compute.ts'
import { WorkloadController } from './workload-controller.ts'
import {
    runtimeDigest,
    type RuntimePrincipal,
    type RuntimeTarget,
    type WorkloadDescriptor,
    type WorkloadRecord,
} from './runtime-contracts.ts'
import {
    type PayerAccount,
    type RuntimeBalance,
    type RuntimeBilling,
    type UsageJournal,
    type WorkloadDispatcher,
    type WorkloadObservation,
    type WorkloadStore,
} from './runtime-ports.ts'

describe('workload controller', () => {
    it('runs a customer job and a paid persistent service independently, suspending only paid compute after confirmed exhaustion', async () => {
        const principal: RuntimePrincipal = {
            tenantId: 'tenant',
            workspaceId: 'workspace',
            principalId: 'user',
            kind: 'user',
        }
        const pin = {
            entryId: 'pub/application',
            revision: 1,
        }
        const digest = `sha256:${'a'.repeat(64)}`
        const job: WorkloadDescriptor = {
            workloadId: 'training',
            lifecycle: 'job',
            artifact: {
                kind: 'image',
                repository: 'registry.example/training',
                digest,
            },
            entryPoint: ['python', 'train.py'],
            architectures: ['amd64'],
            resources: {
                cpuMillis: 100,
                memoryBytes: 1000,
                ephemeralBytes: 1000,
            },
            operations: [],
            cancellation: { graceMs: 10 },
            restartLimit: 0,
            mounts: [],
            network: [],
            secrets: [],
        }
        const service: WorkloadDescriptor = {
            ...job,
            workloadId: 'inference',
            lifecycle: 'service',
            artifact: {
                kind: 'source',
                repository: 'https://example.com/serve',
                commit: 'a'.repeat(40),
                recipePath: 'Dockerfile',
                lockfileDigest: digest,
            },
            entryPoint: ['node', 'server.ts'],
            health: {
                port: 8080,
                path: '/health',
                intervalMs: 1000,
                timeoutMs: 100,
            },
            mounts: [{
                mountId: 'models',
                path: '/models',
                access: 'read-write',
                persistent: true,
            }],
        }
        let now = 100
        let balance: RuntimeBalance | undefined = {
            availableMicros: 1000,
            sequence: 1,
        }
        const clock = { now: () => now }
        const records = new Map<string, WorkloadRecord>()
        const store: WorkloadStore = {
            read: async (scope, id) => {
                const record = records.get(id)

                return record?.tenantId === scope.tenantId
                    && record.workspaceId === scope.workspaceId
                    ? record
                    : undefined
            },
            create: async record => {
                const previous = records.get(record.runtimeId)

                if (previous)
                    return {
                        record: previous,
                        created: false,
                    }

                records.set(record.runtimeId, record)

                return {
                    record,
                    created: true,
                }
            },
            replace: async (record, version) => {
                if (records.get(record.runtimeId)?.version !== version)
                    return false

                records.set(record.runtimeId, record)

                return true
            },
            listUnfinished: async function* () { yield* records.values() },
            listByPayer: async function* ({ payerId }) { yield* [...records.values()].filter(record => record.payment?.payerId === payerId) },
        }
        const makeTarget = (kind: 'customer' | 'cloud'): RuntimeTarget => ({
            targetId: kind,
            kind,
            tenantId: principal.tenantId,
            workspaceIds: [principal.workspaceId],
            connected: true,
            identity: {
                generation: 'generation',
                expiresAt: 5000,
            },
            isolation: {
                boundary: 'microvm',
                dedicatedToWorkload: true,
                defaultDenyNetwork: true,
                freshWritableState: true,
                evidenceId: 'fixture',
            },
            architectures: ['amd64'],
            limits: {
                cpuMillis: 1000,
                memoryBytes: 10000,
                ephemeralBytes: 10000,
            },
            gpus: [],
        })
        const states = new Map<string, WorkloadObservation['state']>()
        const started = vi.fn(async command => {
            states.set(command.runtimeId, command.lifecycle === 'job' ? 'running' : 'ready')

            return { outcome: 'accepted' as const }
        })
        const stop = vi.fn(async command => void states.set(command.runtimeId, 'stopped'))
        const destroyVolumes = vi.fn(async () => {})
        const observeStorage = vi.fn(async () => [])
        const dispatcher: WorkloadDispatcher = {
            start: started,
            observeStorage,
            stop,
            destroyVolumes,
            observe: async request => ({
                ...request,
                observedAt: now,
                state: states.get(request.runtimeId) ?? 'absent',
                outputs: [],
                usage: [],
                usageComplete: true,
            }),
        }
        let rateId = 'rate'
        const billing: RuntimeBilling = {
            quote: async () => ({
                payerId: 'payer',
                currency: 'USD',
                rateId,
                estimatedRunMicros: null,
                recurringMicrosPerHour: 10,
                storageMicrosPerGibMonth: 1,
                transferCharges: 'none',
            }),
            readBalance: async () => balance,
            authorizeEnvelope: async () => ({
                state: 'authorized',
                expiresAt: 5000,
            }),
            closeEnvelope: async () => {},
            settle: async receipt => ({
                receiptId: receipt.receiptId,
                chargedMicros: 0,
            }),
        }
        const journal: UsageJournal = {
            lastSequence: async () => 0,
            append: async receipt => receipt,
            listUnsettled: async () => [],
            markSettled: async () => {},
            summarize: async () => ({
                settledMicros: 0,
                unsettledReceipts: 0,
            }),
        }
        let account: PayerAccount | undefined
        const metering = new RuntimeMetering(journal, billing)
        const policy = new PaidComputePolicy({
            read: async () => account,
            replace: async (next, version) => {
                if ((account?.version ?? 0) !== version)
                    return false

                account = next

                return true
            },
        }, store, { send: async () => {} }, billing, metering, clock, {
            exhaustionGraceMs: 50,
            lowBalanceMicros: 10,
        })
        let volumeGrant = true
        const access = new RuntimeAccess({ authorize: async ({ action }) => action === 'workload.destroy-data'
            && !volumeGrant
            ? undefined
            : ({
                grantId: 'grant',
                expiresAt: 5000,
            }) }, {
            decide: async ({
                proposalDigest,
                proposal,
            }) => {
                if (proposal.action === 'workload.destroy-data')
                    volumeGrant = false
                else
                    rateId = 'changed-during-review'

                return {
                    state: 'approved',
                    proposalDigest,
                    expiresAt: 5000,
                }
            },
        }, clock)
        const controller = new WorkloadController({
            store,
            revisions: { read: async ({ pin: requested }) => ({
                pin: requested,
                workloads: [job, requested.revision === 2 ? {
                    ...service,
                    mounts: [],
                } : service],
                externalOperations: [],
            }) },
            compatibility: { check: async () => ({
                state: 'compatible',
                affectedNodeIds: [],
                evidenceDigest: digest,
            }) },
            artifacts: { resolve: async ({ descriptor }) => descriptor.artifact.kind === 'image'
                ? {
                    state: 'ready',
                    image: {
                        ...descriptor.artifact,
                        architectures: ['amd64'],
                    },
                }
                : {
                    state: 'ready',
                    image: {
                        repository: 'registry.example/service',
                        digest,
                        architectures: ['amd64'],
                    },
                    build: {
                        ...descriptor.artifact,
                        boundary: 'microvm',
                    },
                },
            },
            targets: {
                read: async (_, targetId) => makeTarget(targetId === 'cloud' ? 'cloud' : 'customer'),
                reserve: async () => 'reserved',
                release: async () => {},
            },
            credentials: {
                issue: async () => 'handle',
                revoke: async () => {},
            },
            dispatchers: {
                customer: dispatcher,
                cloud: dispatcher,
            },
            billing,
            clock,
        }, access, metering, policy)
        const customerRequest = {
            requestId: 'train',
            pin,
            targetId: 'customer',
            workloadId: job.workloadId,
        }
        const cloudRequest = {
            requestId: 'serve',
            pin,
            targetId: 'cloud',
            workloadId: service.workloadId,
            spendingLimitMicros: 1000,
        }
        await expect(controller.launch({
            ...principal,
            kind: 'agent',
        }, cloudRequest))
            .rejects.toMatchObject({ code: 'RUNTIME_STATE_CHANGED' })
        await expect(controller.launch(principal, {
            ...customerRequest,
            requestId: 'replay',
            confirmedDigest: runtimeDigest(await controller.previewLaunch(principal, customerRequest)),
        })).rejects.toMatchObject({ code: 'RUNTIME_CONFIRMATION_REQUIRED' })
        expect(records.size).toBe(0)
        expect(started).not.toHaveBeenCalled()
        const training = await controller.launch(principal, {
            ...customerRequest,
            confirmedDigest: runtimeDigest(await controller.previewLaunch(principal, customerRequest)),
        })
        const inference = await controller.launch(principal, {
            ...cloudRequest,
            confirmedDigest: runtimeDigest(await controller.previewLaunch(principal, cloudRequest)),
        })
        expect(training.target.kind).toBe('customer')
        expect(inference.target.kind).toBe('cloud')
        expect(inference.retainedMountIds).toEqual(['models'])
        states.set(training.runtimeId, 'succeeded')
        await controller.recover()
        expect(records.get(training.runtimeId)?.phase).toBe('succeeded')
        expect(records.get(inference.runtimeId)?.phase).toBe('ready')
        const payer = {
            tenantId: principal.tenantId,
            payerId: 'payer',
        }
        balance = undefined
        await controller.enforceBalance(payer)
        expect(stop).not.toHaveBeenCalled()
        balance = {
            availableMicros: 0,
            sequence: 2,
        }
        await controller.enforceBalance(payer)
        now = 151
        await controller.enforceBalance(payer)
        await controller.recover()
        expect(records.get(inference.runtimeId)?.phase).toBe('suspended')
        await controller.reconcile(principal, inference.runtimeId)
        expect(observeStorage).toHaveBeenCalledWith(expect.objectContaining({
            runtimeId: inference.runtimeId,
            afterUsageSequence: 0,
        }))
        expect(records.get(inference.runtimeId)?.retainedMountIds).toEqual(['models'])
        expect(records.get(training.runtimeId)?.phase).toBe('succeeded')
        expect(destroyVolumes).not.toHaveBeenCalled()
        await expect(controller.rollout(principal, {
            runtimeId: inference.runtimeId,
            expectedVersion: records.get(inference.runtimeId)!.version,
            pin: {
                ...pin,
                revision: 2,
            },
        })).rejects.toMatchObject({
            code: 'RUNTIME_COMPATIBILITY_UNPROVEN',
            message: expect.stringContaining('retained volume'),
        })
        expect(records.get(inference.runtimeId)?.pin).toEqual(pin)
        const deletion = {
            runtimeId: inference.runtimeId,
            expectedVersion: records.get(inference.runtimeId)!.version,
            mountIds: ['models'],
        }
        await expect(controller.destroyData(principal, deletion))
            .rejects.toMatchObject({ code: 'RUNTIME_CONFIRMATION_REQUIRED' })
        await expect(controller.destroyData({
            ...principal,
            kind: 'agent',
        }, deletion))
            .rejects.toMatchObject({ code: 'RUNTIME_ACCESS_DENIED' })
        expect(destroyVolumes).not.toHaveBeenCalled()
        expect(records.get(inference.runtimeId)?.retainedMountIds).toEqual(['models'])
    })
})
