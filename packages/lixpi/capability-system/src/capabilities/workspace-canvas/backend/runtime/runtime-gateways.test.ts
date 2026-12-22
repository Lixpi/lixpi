import {
    describe,
    expect,
    it,
    vi,
} from 'vitest'

import {
    type RuntimePrincipal,
    type RuntimeRevision,
    type RuntimeScope,
} from './runtime-contracts.ts'
import { RuntimeAccess } from './runtime-access.ts'
import { RuntimeOperationGateway } from './operation-gateway.ts'
import { RuntimeTransferController } from './transfer-controller.ts'
import {
    type OperationReceipt,
    type RuntimeAuthorization,
    type RuntimeReceipts,
    type TransferReceipt,
} from './runtime-ports.ts'

const principal: RuntimePrincipal = {
    tenantId: 'tenant',
    workspaceId: 'workspace',
    principalId: 'user',
    kind: 'user',
}
const clock = { now: () => 100 }
const grant = {
    grantId: 'grant',
    expiresAt: 1000,
}
const pin = {
    entryId: 'publisher/dataset',
    revision: 1,
}
const digest = 'a'.repeat(64)

class Receipts<T extends RuntimeScope & {
    receiptId: string
    version: number
}> implements RuntimeReceipts<T> {
    private readonly values = new Map<string, T>()

    async read(scope: RuntimeScope, receiptId: string): Promise<T | undefined> {
        const value = this.values.get(receiptId)

        return value?.tenantId === scope.tenantId
            && value.workspaceId === scope.workspaceId
            ? value
            : undefined
    }

    async create(receipt: T) {
        const existing = this.values.get(receipt.receiptId)

        if (existing)
            return {
                receipt: existing,
                created: false,
            }

        this.values.set(receipt.receiptId, receipt)

        return {
            receipt,
            created: true,
        }
    }

    async replace(receipt: T, expectedVersion: number) {
        if (this.values.get(receipt.receiptId)?.version !== expectedVersion)
            return false

        this.values.set(receipt.receiptId, receipt)

        return true
    }
}

const makeAccess = (authorization: RuntimeAuthorization = { authorize: async () => grant }) =>
    new RuntimeAccess(authorization, {
        decide: async ({ proposalDigest }) => ({
            state: 'approved',
            proposalDigest,
            expiresAt: 1000,
        }),
    }, clock)

const connection = {
    connectionId: 'dataset-api',
    tenantId: 'tenant',
    workspaceIds: ['workspace'],
    allowedOrigins: ['https://dataset.example'],
}
const targets = {
    read: async () => undefined,
    reserve: async () => 'unavailable' as const,
    release: async () => {},
}

describe('composition runtime gateways', () => {
    it('checks external origin and schemas before invoking, and replays the original receipt', async () => {
        const revision: RuntimeRevision = {
            pin,
            workloads: [],
            externalOperations: [{
                operationId: 'getDatasetVersion',
                endpoint: {
                    origin: 'https://dataset.example',
                    path: '/versions',
                    method: 'POST',
                },
                externalCharges: 'possible',
                inputSchema: {
                    type: 'object',
                    properties: { id: { type: 'string' } },
                    required: ['id'],
                    additionalProperties: false,
                },
                outputSchema: { type: 'string' },
                effect: 'read',
                idempotency: 'supported',
                timeoutMs: 10,
                maximumInputBytes: 1024,
                maximumOutputBytes: 1024,
                permissions: ['dataset.read'],
                errorCodes: [],
            }],
        }
        const call = vi.fn(async () => ({
            outcome: 'completed' as const,
            output: 'v1',
        }))
        const gateway = new RuntimeOperationGateway({
            workloads: {
                read: async () => undefined,
                create: async record => ({
                    record,
                    created: true,
                }),
                replace: async () => false,
                listUnfinished: async function* () {},
                listByPayer: async function* () {},
            },
            revisions: { read: async () => revision },
            targets,
            workloadOperations: { invoke: async () => { throw new Error('unexpected workload invocation') } },
            externalOperations: {
                readConnection: async () => connection,
                invoke: call,
            },
            receipts: new Receipts<OperationReceipt>(),
            clock,
        }, makeAccess())
        const request = {
            requestId: 'get-version',
            operationId: 'getDatasetVersion',
            target: {
                kind: 'external' as const,
                pin,
                connectionId: connection.connectionId,
            },
            input: { id: '1' },
        }
        await expect(gateway.invoke(principal, request)).rejects.toMatchObject({ code: 'RUNTIME_CONFIRMATION_REQUIRED' })
        await expect(gateway.preview(principal, {
            ...request,
            input: { id: 1 },
        })).rejects.toMatchObject({ code: 'RUNTIME_INPUT_INVALID' })
        expect(call).not.toHaveBeenCalled()
        const { proposalDigest } = await gateway.preview(principal, request)
        const receipt = await gateway.invoke(principal, {
            ...request,
            confirmedDigest: proposalDigest,
        })
        expect(receipt).toMatchObject({
            state: 'succeeded',
            output: 'v1',
        })
        expect(await gateway.invoke(principal, request)).toEqual(receipt)
        expect(call).toHaveBeenCalledTimes(1)
        await expect(gateway.invoke({
            ...principal,
            tenantId: 'foreign',
        }, request)).rejects.toMatchObject({ code: 'RUNTIME_ACCESS_DENIED' })
    })

    it('requires independent export and import permission for exactly the approved data subset', async () => {
        let permitImport = false
        const mover = vi.fn(async () => ({
            bytes: 10,
            digest,
        }))
        const controller = new RuntimeTransferController({
            sources: { describe: async () => ({
                tenantId: 'tenant',
                workspaceId: 'workspace',
                bytes: 10,
                digest,
            }) },
            mover: {
                move: mover,
                observe: async () => ({ state: 'absent' }),
                revoke: async () => {},
            },
            targets,
            externalOperations: {
                readConnection: async () => connection,
                invoke: async () => { throw new Error('unexpected invocation') },
            },
            receipts: new Receipts<TransferReceipt>(),
            clock,
        }, makeAccess({ authorize: async ({ action }) => action === 'data.import'
            && !permitImport
            ? undefined
            : grant }))
        const request = {
            requestId: 'transfer',
            source: {
                resourceId: 'dataset',
                revision: 'v1',
            },
            subset: {
                kind: 'paths' as const,
                paths: ['records.json'],
            },
            destination: {
                kind: 'external' as const,
                connectionId: connection.connectionId,
            },
            purpose: 'Training',
        }
        await expect(controller.preview(principal, request)).rejects.toMatchObject({ code: 'RUNTIME_ACCESS_DENIED' })
        permitImport = true
        const { proposalDigest } = await controller.preview(principal, request)
        await expect(controller.transfer(principal, {
            ...request,
            purpose: 'Other purpose',
            confirmedDigest: proposalDigest,
        })).rejects.toMatchObject({ code: 'RUNTIME_CONFIRMATION_REQUIRED' })
        expect(mover).not.toHaveBeenCalled()
        expect(await controller.transfer(principal, {
            ...request,
            confirmedDigest: proposalDigest,
        })).toMatchObject({
            state: 'completed',
            bytes: 10,
            digest,
        })
        expect(mover).toHaveBeenCalledTimes(1)
    })
})
