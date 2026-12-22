import {
    describe,
    expect,
    it,
    vi,
} from 'vitest'

import { PaidComputePolicy, RuntimeMetering } from './paid-compute.ts'
import {
    type UsageReceipt,
    type WorkloadRecord,
} from './runtime-contracts.ts'
import {
    type PayerAccount,
    type RuntimeBalance,
    type UsageJournal,
} from './runtime-ports.ts'

describe('paid compute policy', () => {
    it('holds new allocations during an outage without treating it as confirmed exhaustion, then preserves grace across retries', async () => {
        let now = 100
        let available: RuntimeBalance | undefined = {
            availableMicros: 100,
            sequence: 1,
        }
        let account: PayerAccount | undefined
        const notices = vi.fn(async () => {})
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
        const policy = new PaidComputePolicy({
            read: async () => account,
            replace: async (next, version) => {
                if ((account?.version ?? 0) !== version)
                    return false

                account = next

                return true
            },
        }, { listByPayer: async function* () {} }, { send: notices }, { readBalance: async () => available }, new RuntimeMetering(journal, {
            settle: async receipt => ({
                receiptId: receipt.receiptId,
                chargedMicros: 0,
            }),
        }), { now: () => now }, {
            exhaustionGraceMs: 50,
            lowBalanceMicros: 10,
        })
        const payer = {
            tenantId: 'tenant',
            payerId: 'payer',
        }
        expect(await policy.evaluate(payer)).toEqual({
            admission: 'open',
            suspensionDue: false,
        })
        available = undefined
        expect(await policy.evaluate(payer)).toEqual({
            admission: 'settlement-unknown',
            suspensionDue: false,
        })
        await expect(policy.requireAdmission(payer)).rejects.toMatchObject({ code: 'RUNTIME_SETTLEMENT_UNAVAILABLE' })
        expect(account?.exhaustion).toBeUndefined()
        available = {
            availableMicros: 5,
            sequence: 2,
        }
        await policy.evaluate(payer)
        expect(notices).toHaveBeenCalledWith(expect.objectContaining({ kind: 'balance-low' }))
        available = {
            availableMicros: 0,
            sequence: 3,
        }
        expect(await policy.evaluate(payer)).toEqual({
            admission: 'balance-exhausted',
            suspensionDue: false,
            suspendAt: 150,
        })
        now = 175
        available = undefined
        expect(await policy.evaluate(payer)).toEqual({
            admission: 'settlement-unknown',
            suspensionDue: false,
        })
        available = {
            availableMicros: 0,
            sequence: 3,
        }
        expect(await policy.evaluate(payer)).toEqual({
            admission: 'balance-exhausted',
            suspensionDue: true,
            suspendAt: 150,
        })
        available = {
            availableMicros: 1000,
            sequence: 4,
        }
        expect(await policy.evaluate(payer)).toEqual({
            admission: 'open',
            suspensionDue: false,
        })
        expect(account?.exhaustion).toBeUndefined()
    })

    it('deduplicates usage on recovery from a settlement failure', async () => {
        const receipts = new Map<string, UsageReceipt>()
        const settled = new Set<string>()
        let online = false
        const journal: UsageJournal = {
            lastSequence: async streamId => Math.max(0, ...[...receipts.values()].filter(receipt => receipt.streamId === streamId).map(receipt => receipt.sequence)),
            append: async receipt => {
                const previous = receipts.get(receipt.receiptId)

                if (previous)
                    return previous

                receipts.set(receipt.receiptId, receipt)

                return receipt
            },
            listUnsettled: async () => [...receipts.values()].filter(receipt => !settled.has(receipt.receiptId)),
            markSettled: async receiptId => void settled.add(receiptId),
            summarize: async () => ({
                settledMicros: settled.size,
                unsettledReceipts: receipts.size - settled.size,
            }),
        }
        const charge = vi.fn(async (receipt: UsageReceipt) => {
            if (!online)
                throw new Error('settlement outage')

            return {
                receiptId: receipt.receiptId,
                chargedMicros: 1,
            }
        })
        const metering = new RuntimeMetering(journal, { settle: charge })
        const workload = {
            tenantId: 'tenant',
            runtimeId: 'workload',
            payment: {
                payerId: 'payer',
                rateId: 'rate',
                currency: 'USD',
                spendingLimitMicros: 100,
            },
        } as WorkloadRecord
        const interval = {
            sequence: 1,
            resource: 'cpu-millis' as const,
            quantity: 1000,
            startedAt: 1,
            endedAt: 2,
        }
        expect(await metering.record(workload, 'compute', [interval])).toBe(true)
        expect(await metering.record(workload, 'compute', [interval])).toBe(true)
        expect(receipts.size).toBe(1)
        const payer = {
            tenantId: 'tenant',
            payerId: 'payer',
        }
        expect(await metering.settle(payer)).toBe(false)
        online = true
        expect(await metering.settle(payer)).toBe(true)
        expect(await metering.settle(payer)).toBe(true)
        expect(charge).toHaveBeenCalledTimes(2)
        expect(charge.mock.calls[0]?.[0].receiptId).toBe(charge.mock.calls[1]?.[0].receiptId)
        expect(settled.size).toBe(1)
    })
})
