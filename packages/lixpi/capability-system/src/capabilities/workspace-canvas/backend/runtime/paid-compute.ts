import {
    isTerminalPhase,
    RuntimeError,
    runtimeDigest,
    type MeasuredInterval,
    type RuntimePayer,
    type UsageReceipt,
    type WorkloadRecord,
} from './runtime-contracts.ts'
import {
    type PaidComputeNotices,
    type PayerAccount,
    type PayerAccounts,
    type RuntimeBalance,
    type RuntimeBilling,
    type RuntimeClock,
    type UsageJournal,
    type WorkloadStore,
} from './runtime-ports.ts'

const SETTLEMENT_BATCH = 100
const WRITE_ATTEMPTS = 5

export type PaidComputeSettings = {
    // How long existing paid compute continues after billing first confirms
    // that the balance is exhausted.
    exhaustionGraceMs: number
    lowBalanceMicros: number
}

export type PaidComputeState = {
    admission: 'open' | 'balance-exhausted' | 'settlement-unknown'
    suspensionDue: boolean
    suspendAt?: number
}

export const computeStreamId = (
    runtimeId: string,
    epoch: number,
): string => `${runtimeId}:compute:${epoch}`

export const storageStreamId = (runtimeId: string): string => `${runtimeId}:storage`

// Measured use is written to the journal first and charged afterwards. Losing
// the billing service therefore delays a charge but never loses the usage.
export class RuntimeMetering {
    constructor(
        private readonly journal: UsageJournal,
        private readonly billing: Pick<RuntimeBilling, 'settle'>,
    ) {}

    readCursor(streamId: string): Promise<number> {
        return this.journal.lastSequence(streamId)
    }

    summarize(runtimeId: string): Promise<{
        settledMicros: number
        unsettledReceipts: number
    }> {
        return this.journal.summarize(runtimeId)
    }

    // Returns false when an interval is missing. Later intervals are left at
    // the target until the gap is filled, so a gap can never be charged over.
    async record(
        workload: WorkloadRecord,
        streamId: string,
        intervals: MeasuredInterval[],
    ): Promise<boolean> {
        if (!workload.payment)
            return true

        let sequence = await this.journal.lastSequence(streamId)
        const ordered = [...intervals].sort((left, right) => left.sequence - right.sequence)

        for (const interval of ordered) {
            this.assertInterval(interval)

            if (interval.sequence > sequence + 1)
                return false

            const receipt: UsageReceipt = {
                receiptId: runtimeDigest([
                    workload.tenantId,
                    streamId,
                    interval.sequence,
                ]),
                streamId,
                tenantId: workload.tenantId,
                settlementWorkspaceId: workload.workspaceId,
                payerId: workload.payment.payerId,
                runtimeId: workload.runtimeId,
                rateId: workload.payment.rateId,
                sequence: interval.sequence,
                resource: interval.resource,
                quantity: interval.quantity,
                startedAt: interval.startedAt,
                endedAt: interval.endedAt,
            }
            const saved = await this.journal.append(receipt)

            if (runtimeDigest(saved) !== runtimeDigest(receipt))
                throw new RuntimeError(
                    'RUNTIME_METERING_CONFLICT',
                    'A usage interval was reported twice with different values.',
                    { receiptId: receipt.receiptId },
                )

            sequence = Math.max(sequence, interval.sequence)
        }

        return true
    }

    // Returns false when billing could not confirm a receipt. The receipt
    // stays unsettled and is sent again under the same ID.
    async settle(payer: RuntimePayer): Promise<boolean> {
        while (true) {
            const receipts = await this.journal.listUnsettled(payer, SETTLEMENT_BATCH)

            if (receipts.length === 0)
                return true

            for (const receipt of receipts) {
                const chargedMicros = await this.charge(receipt)

                if (chargedMicros === undefined)
                    return false

                await this.journal.markSettled(receipt.receiptId, chargedMicros)
            }
        }
    }

    private async charge(receipt: UsageReceipt): Promise<number | undefined> {
        try {
            const result = await this.billing.settle(receipt)

            return result.receiptId === receipt.receiptId
                && Number.isSafeInteger(result.chargedMicros)
                && result.chargedMicros >= 0
                ? result.chargedMicros
                : undefined
        } catch {
            return undefined
        }
    }

    private assertInterval(interval: MeasuredInterval): void {
        if (
            !Number.isSafeInteger(interval.sequence)
            || interval.sequence < 1
            || !Number.isFinite(interval.quantity)
            || interval.quantity < 0
            || !Number.isSafeInteger(interval.startedAt)
            || !Number.isSafeInteger(interval.endedAt)
            || interval.endedAt <= interval.startedAt
        )
            throw new RuntimeError('RUNTIME_METERING_CONFLICT', 'A usage interval is invalid.')
    }
}

// Tells a confirmed empty balance apart from a billing service that does not
// answer. Only the first can start a grace period or suspend compute. Both
// block new paid allocations.
export class PaidComputePolicy {
    constructor(
        private readonly accounts: PayerAccounts,
        private readonly workloads: Pick<WorkloadStore, 'listByPayer'>,
        private readonly notices: PaidComputeNotices,
        private readonly billing: Pick<RuntimeBilling, 'readBalance'>,
        private readonly metering: RuntimeMetering,
        private readonly clock: RuntimeClock,
        private readonly settings: PaidComputeSettings,
    ) {
        if (
            !Number.isSafeInteger(settings.exhaustionGraceMs)
            || settings.exhaustionGraceMs < 0
            || !Number.isSafeInteger(settings.lowBalanceMicros)
            || settings.lowBalanceMicros < 0
        )
            throw new RuntimeError('RUNTIME_INPUT_INVALID', 'The paid compute settings must be non-negative integers.')
    }

    // Outstanding use is settled before the balance is read, because a balance
    // that ignores it would admit work the payer cannot cover.
    async evaluate(payer: RuntimePayer): Promise<PaidComputeState> {
        const settled = await this.metering.settle(payer)
        const balance = settled ? await this.readBalance(payer) : undefined

        for (let attempt = 0; attempt < WRITE_ATTEMPTS; attempt += 1) {
            const current = await this.accounts.read(payer) ?? {
                tenantId: payer.tenantId,
                payerId: payer.payerId,
                settlement: 'unavailable' as const,
                version: 0,
            }
            const next = {
                ...this.transition(current, balance),
                version: current.version + 1,
            }

            if (!(await this.accounts.replace(next, current.version)))
                continue

            await this.deliverNotice(next)

            return this.describe(next)
        }

        throw new RuntimeError('RUNTIME_STATE_CHANGED', 'The payer account kept changing. Try again.')
    }

    async requireAdmission(payer: RuntimePayer): Promise<void> {
        const { admission } = await this.evaluate(payer)

        if (admission === 'balance-exhausted')
            throw new RuntimeError('RUNTIME_BALANCE_EXHAUSTED', 'The available balance is exhausted.')

        if (admission === 'settlement-unknown')
            throw new RuntimeError('RUNTIME_SETTLEMENT_UNAVAILABLE', 'Billing cannot confirm the balance, so new paid compute is paused.')
    }

    private async readBalance(payer: RuntimePayer): Promise<RuntimeBalance | undefined> {
        try {
            const balance = await this.billing.readBalance(payer)

            return balance
                && Number.isSafeInteger(balance.availableMicros)
                && Number.isSafeInteger(balance.sequence)
                ? balance
                : undefined
        } catch {
            return undefined
        }
    }

    private transition(
        current: PayerAccount,
        balance: RuntimeBalance | undefined,
    ): PayerAccount {
        // An existing deadline survives an outage unchanged. It takes effect
        // only when billing confirms the balance again.
        if (!balance)
            return {
                ...current,
                settlement: 'unavailable',
            }

        // Another controller already saw a newer balance.
        if (
            current.confirmed
            && balance.sequence < current.confirmed.sequence
        )
            return current

        const now = this.clock.now()
        const confirmed = {
            ...current,
            settlement: 'available' as const,
            confirmed: balance,
        }

        if (balance.availableMicros <= 0) {
            if (current.exhaustion)
                return confirmed

            const deadline = now + this.settings.exhaustionGraceMs

            return {
                ...confirmed,
                exhaustion: {
                    confirmedAt: now,
                    deadline,
                },
                pendingNotice: {
                    noticeId: this.createNoticeId(
                        current,
                        'balance-exhausted',
                        now,
                    ),
                    kind: 'balance-exhausted',
                    suspendAt: deadline,
                },
            }
        }

        const funded = {
            ...confirmed,
            exhaustion: undefined,
        }

        if (balance.availableMicros > this.settings.lowBalanceMicros)
            return {
                ...funded,
                lowSince: undefined,
                pendingNotice: undefined,
            }

        if (current.lowSince !== undefined)
            return {
                ...funded,
                pendingNotice: current.pendingNotice?.kind === 'balance-low' ? current.pendingNotice : undefined,
            }

        return {
            ...funded,
            lowSince: now,
            pendingNotice: {
                noticeId: this.createNoticeId(
                    current,
                    'balance-low',
                    now,
                ),
                kind: 'balance-low',
            },
        }
    }

    private describe(account: PayerAccount): PaidComputeState {
        if (account.settlement === 'unavailable')
            return {
                admission: 'settlement-unknown',
                suspensionDue: false,
            }

        if (!account.exhaustion)
            return {
                admission: 'open',
                suspensionDue: false,
            }

        return {
            admission: 'balance-exhausted',
            suspensionDue: this.clock.now() >= account.exhaustion.deadline,
            suspendAt: account.exhaustion.deadline,
        }
    }

    // The notice stays on the account until it was sent, so a failed delivery
    // or a restart repeats it under the same ID.
    private async deliverNotice(account: PayerAccount): Promise<void> {
        if (
            !account.pendingNotice
            || account.settlement === 'unavailable'
        )
            return

        const payer = {
            tenantId: account.tenantId,
            payerId: account.payerId,
        }
        const runtimeIds: string[] = []

        for await (const workload of this.workloads.listByPayer(payer)) {
            if (!isTerminalPhase(workload.phase))
                runtimeIds.push(workload.runtimeId)
        }

        try {
            await this.notices.send({
                ...payer,
                ...account.pendingNotice,
                runtimeIds,
            })
        } catch {
            return
        }

        await this.accounts.replace(
            {
                ...account,
                pendingNotice: undefined,
                version: account.version + 1,
            },
            account.version,
        )
    }

    private createNoticeId(
        payer: RuntimePayer,
        kind: string,
        startedAt: number,
    ): string {
        return runtimeDigest([
            payer.tenantId,
            payer.payerId,
            kind,
            startedAt,
        ])
    }
}
