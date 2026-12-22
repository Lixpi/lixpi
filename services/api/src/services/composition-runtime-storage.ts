import {
    isTransactionConditionalCheckFailure,
    type TransactOperation,
} from '@lixpi/dynamodb-service'
import { getDynamoDbTableStageName } from '@lixpi/constants'
import {
    type OperationReceipt,
    type PayerAccount,
    type PayerAccounts,
    type RuntimePayer,
    type RuntimeReceipts,
    type RuntimeResources,
    type RuntimeScope,
    type RuntimeTarget,
    type RuntimeTargets,
    type TransferReceipt,
    type UsageJournal,
    type UsageReceipt,
    type WorkloadRecord,
    type WorkloadStore,
} from '@lixpi/capability-system/backend'
import { compositionRegistry } from '../capability-system/composition-adapter.ts'
import {
    canonicalJson,
    CompositionRepository,
    sha256,
} from '../models/composition-repository.ts'
import {
    type CompositionRegistry,
} from './composition-registry.ts'

type Key = {
    pk: string
    sk: string
}
type Row<T> = Key & { value: T }
type TargetRecord = RuntimeTarget & {
    version: number
    reservations: Record<string, RuntimeResources>
}
type UsageRecord = {
    receipt: UsageReceipt
    chargedMicros?: number
}

const scopedId = (scope: RuntimeScope): string => sha256(
    canonicalJson([scope.tenantId, scope.workspaceId]),
)
const workloadKey = (
    scope: RuntimeScope,
    runtimeId: string,
): Key => ({
    pk: 'RUNTIME#WORKLOADS',
    sk: `WORKLOAD#${scopedId(scope)}#${runtimeId}`,
})
const targetKey = (targetId: string): Key => ({
    pk: 'RUNTIME#TARGETS',
    sk: `TARGET#${targetId}`,
})
const payerId = (payer: RuntimePayer): string => sha256(
    canonicalJson([payer.tenantId, payer.payerId]),
)
const payerKey = (payer: RuntimePayer): Key => ({
    pk: `RUNTIME#PAYER#${payerId(payer)}`,
    sk: 'HEAD',
})
const streamKey = (streamId: string): Key => ({
    pk: `RUNTIME#STREAM#${sha256(streamId)}`,
    sk: 'HEAD',
})
const usageKey = (receiptId: string): Key => ({
    pk: `RUNTIME#USAGE#${receiptId}`,
    sk: 'HEAD',
})
const pendingKey = (receipt: UsageReceipt): Key => ({
    pk: payerKey(receipt).pk,
    sk: `PENDING#${receipt.receiptId}`,
})
const summaryKey = (receipt: UsageReceipt): Key => ({
    pk: `RUNTIME#SUMMARY#${receipt.runtimeId}`,
    sk: `RECEIPT#${receipt.receiptId}`,
})

const scopeForWorkload = (workload: WorkloadRecord) => ({
    organizationId: workload.tenantId,
    workspaceId: workload.workspaceId,
    userId: workload.requestedBy.principalId,
})
const consumerForWorkload = (workload: WorkloadRecord) => ({
    kind: workload.descriptor.lifecycle === 'job' ? 'job' as const : 'deployment' as const,
    id: workload.runtimeId,
})

// The same table holds registry and runtime rows so each workload creation,
// upgrade and destruction can update its immutable revision references in
// the same DynamoDB transaction. No subsequent process has to infer whether
// a run first started or a deletion won the race.
export class CompositionRuntimeStorage {
    constructor(
        private readonly repository = new CompositionRepository(dynamoDBService),
        private readonly registry: CompositionRegistry = compositionRegistry(),
    ) {}

    async bindingFence(
        scope: RuntimeScope,
        runtimeId: string,
        pin: WorkloadRecord['pin'],
    ): Promise<TransactOperation> {
        const record = await this.workloads.read(scope, runtimeId)

        if (
            !record
            || record.pin.entryId !== pin.entryId
            || record.pin.revision !== pin.revision
            || record.dataDestruction
        )
            throw new Error('COMPOSITION_DEPLOYMENT_MISMATCH')

        return this.repository.check(
            workloadKey(scope, runtimeId),
            { version: record.version },
        )
    }

    readonly workloads: WorkloadStore = {
        read: async (scope, runtimeId) => await this.readValue<WorkloadRecord>(
            workloadKey(scope, runtimeId),
        ),
        create: async record => {
            const key = workloadKey(record, record.runtimeId)
            const saved = await this.repository.readOne<Row<WorkloadRecord> & { deleted?: boolean }>(key)

            if (saved?.deleted)
                throw new Error('RUNTIME_INSTANCE_DESTROYED')

            const existing = await this.readValue<WorkloadRecord>(key)

            if (existing)
                return {
                    record: existing,
                    created: false,
                }

            const references = await this.registry.bindReference(
                scopeForWorkload(record),
                consumerForWorkload(record),
                record.pin,
            )

            if (!references.changed)
                throw new Error('RUNTIME_REFERENCE_INVENTORY_CONFLICT')

            try {
                await this.repository.write(
                    [
                        this.repository.create({
                            ...key,
                            value: record,
                            version: record.version,
                        }),
                        ...references.operations,
                    ],
                    'runtime.createWorkload',
                )

                return {
                    record,
                    created: true,
                }
            } catch (error) {
                const concurrent = await this.readValue<WorkloadRecord>(key)

                if (!concurrent)
                    throw error

                return {
                    record: concurrent,
                    created: false,
                }
            }
        },
        replace: async (
            record,
            expectedVersion,
            canvasRevision,
        ) => {
            const key = workloadKey(record, record.runtimeId)
            const previous = await this.readValue<WorkloadRecord>(key)

            if (
                !previous
                || previous.version !== expectedVersion
                || record.version !== expectedVersion + 1
                || previous.tenantId !== record.tenantId
                || previous.workspaceId !== record.workspaceId
            )
                return false

            const consumer = consumerForWorkload(record)

            const fences: TransactOperation[] = []

            if (
                previous.pin.entryId !== record.pin.entryId
                || previous.pin.revision !== record.pin.revision
            ) {
                if (!Number.isSafeInteger(canvasRevision))
                    return false

                fences.push({
                    type: 'check',
                    tableName: getDynamoDbTableStageName(
                        'WORKSPACES',
                        process.env.ORG_NAME!,
                        process.env.STAGE!,
                    ),
                    key: { workspaceId: record.workspaceId },
                    conditionExpression: '(canvasStateUpdatedAt = :revision OR (attribute_not_exists(canvasStateUpdatedAt) AND updatedAt = :revision)) AND attribute_not_exists(deletingAt) AND organizationId = :tenant',
                    expressionAttributeValues: {
                        ':revision': canvasRevision,
                        ':tenant': record.tenantId,
                    },
                })
            }

            if (consumer.kind !== consumerForWorkload(previous).kind)
                throw new Error('RUNTIME_LIFECYCLE_CHANGE_INVALID')

            const references = await this.registry.prepareReferenceChanges(
                scopeForWorkload(record),
                [{
                    consumer,
                    previous: previous.pin,
                    next: record.pin,
                }],
            )

            try {
                await this.repository.write(
                    [
                        this.repository.replace(
                            {
                                ...key,
                                value: record,
                                version: record.version,
                            },
                            { version: expectedVersion },
                        ),
                        ...references.operations,
                        ...fences,
                    ],
                    'runtime.replaceWorkload',
                )

                return true
            } catch (error) {
                if (isTransactionConditionalCheckFailure(error))
                    return false

                throw error
            }
        },
        listUnfinished: () => this.listWorkloads(record => !record.resourcesReleased || Boolean(record.dataDestruction)),
        listByPayer: payer => this.listWorkloads(record => record.tenantId === payer.tenantId && record.payment?.payerId === payer.payerId),
    }

    readonly operations = this.receipts<OperationReceipt>('OPERATIONS')
    readonly transfers = this.receipts<TransferReceipt>('TRANSFERS')

    readonly accounts: PayerAccounts = {
        read: async payer => await this.readValue<PayerAccount>(
            payerKey(payer),
        ),
        replace: async (account, expectedVersion) => await this.replaceValue(
            payerKey(account),
            account,
            expectedVersion,
        ),
    }

    readonly journal: UsageJournal = {
        lastSequence: async streamId => (await this.readValue<number>(
            streamKey(streamId),
        )) ?? 0,
        append: async receipt => {
            const key = usageKey(receipt.receiptId)
            const prior = await this.readValue<UsageRecord>(key)

            if (prior)
                return prior.receipt

            const cursor = streamKey(receipt.streamId)
            const previous = await this.readValue<number>(cursor)

            if (receipt.sequence !== (previous ?? 0) + 1)
                throw new Error('RUNTIME_USAGE_SEQUENCE_CONFLICT')

            const row: UsageRecord = { receipt }

            try {
                await this.repository.write(
                    [
                        this.repository.create({
                            ...key,
                            value: row,
                        }),
                        this.repository.create({
                            ...pendingKey(receipt),
                            value: receipt,
                        }),
                        this.repository.create({
                            ...summaryKey(receipt),
                            value: row,
                        }),
                        previous === undefined
                            ? this.repository.create({
                                ...cursor,
                                value: receipt.sequence,
                            })
                            : this.repository.replace(
                                {
                                    ...cursor,
                                    value: receipt.sequence,
                                },
                                { value: previous },
                            ),
                    ],
                    'runtime.appendUsage',
                )
            } catch (error) {
                const concurrentlySaved = await this.readValue<UsageRecord>(key)

                if (concurrentlySaved)
                    return concurrentlySaved.receipt

                throw error
            }

            return receipt
        },
        listUnsettled: async (payer, limit) => {
            const page = await this.repository.queryPage<Row<UsageReceipt>>({
                pk: payerKey(payer).pk,
                prefix: 'PENDING#',
                limit,
            })

            return page.items.map(row => row.value)
        },
        markSettled: async (receiptId, chargedMicros) => {
            const key = usageKey(receiptId)
            const previous = await this.readValue<UsageRecord>(key)

            if (!previous)
                throw new Error('RUNTIME_USAGE_RECEIPT_MISSING')

            if (previous.chargedMicros !== undefined) {
                if (previous.chargedMicros !== chargedMicros)
                    throw new Error('RUNTIME_USAGE_SETTLEMENT_CONFLICT')

                return
            }

            const value = {
                ...previous,
                chargedMicros,
            }

            try {
                await this.repository.write(
                    [
                        this.repository.replace(
                            {
                                ...key,
                                value,
                            },
                            { value: previous },
                        ),
                        this.repository.replace(
                            {
                                ...summaryKey(previous.receipt),
                                value,
                            },
                            { value: previous },
                        ),
                        this.repository.remove(
                            pendingKey(previous.receipt),
                        ),
                    ],
                    'runtime.settleUsage',
                )
            } catch (error) {
                const current = await this.readValue<UsageRecord>(key)

                if (current?.chargedMicros !== chargedMicros)
                    throw error
            }
        },
        summarize: async runtimeId => {
            const rows = await this.repository.queryAll<Row<UsageRecord>>(`RUNTIME#SUMMARY#${runtimeId}`, 'RECEIPT#')

            return {
                settledMicros: rows.reduce((sum, row) => sum + (row.value.chargedMicros ?? 0), 0),
                unsettledReceipts: rows.filter(row => row.value.chargedMicros === undefined).length,
            }
        },
    }

    readonly targets: RuntimeTargets = {
        read: async (scope, targetId) => {
            const target = await this.readValue<TargetRecord>(
                targetKey(targetId),
            )

            if (
                !target
                || target.tenantId !== scope.tenantId
                || !target.workspaceIds.includes(scope.workspaceId)
            )
                return undefined

            const {
                reservations,
                version,
                ...metadata
            } = target

            return metadata
        },
        reserve: async ({
            targetId,
            reservationId,
            resources,
        }) => {
            const key = targetKey(targetId)

            for (let attempt = 0; attempt < 5; attempt++) {
                const target = await this.readValue<TargetRecord>(key)

                if (
                    !target
                    || !target.connected
                    || target.identity.expiresAt <= Date.now()
                )
                    return 'unavailable'

                const existing = target.reservations[reservationId]

                if (existing)
                    return canonicalJson(existing) === canonicalJson(resources) ? 'reserved' : 'unavailable'

                const reservations = [...Object.values(target.reservations), resources]

                if (
                    reservations.length > 128
                    || !this.fits(target, reservations)
                )
                    return 'unavailable'

                if (await this.replaceValue(
                    key,
                    {
                        ...target,
                        version: target.version + 1,
                        reservations: {
                            ...target.reservations,
                            [reservationId]: resources,
                        },
                    },
                    target.version,
                ))
                    return 'reserved'
            }

            return 'unavailable'
        },
        release: async ({
            targetId,
            reservationId,
        }) => {
            const key = targetKey(targetId)

            for (let attempt = 0; attempt < 5; attempt++) {
                const target = await this.readValue<TargetRecord>(key)

                if (!target)
                    throw new Error('RUNTIME_TARGET_INVENTORY_UNKNOWN')

                if (!(reservationId in target.reservations))
                    return

                const {
                    [reservationId]: released,
                    ...reservations
                } = target.reservations

                if (await this.replaceValue(
                    key,
                    {
                        ...target,
                        reservations,
                        version: target.version + 1,
                    },
                    target.version,
                ))
                    return
            }

            throw new Error('RUNTIME_TARGET_RESERVATION_CONFLICT')
        },
    }

    async enrollTarget(target: RuntimeTarget): Promise<boolean> {
        const key = targetKey(target.targetId)
        const existing = await this.readValue<TargetRecord>(key)

        if (
            existing
            && (existing.tenantId !== target.tenantId || (Object.keys(existing.reservations).length > 0 && (existing.identity.generation !== target.identity.generation || existing.workspaceIds
                .some(id => !target.workspaceIds.includes(id)) || !this.fits(
                    target,
                    Object.values(existing.reservations),
                ))))
        )
            return false

        return await this.replaceValue(
            key,
            {
                ...target,
                reservations: existing?.reservations ?? {},
                version: (existing?.version ?? 0) + 1,
            },
            existing?.version ?? 0,
        )
    }

    async listTargets(scope: RuntimeScope): Promise<RuntimeTarget[]> {
        const rows = await this.repository.queryAll<Row<TargetRecord>>('RUNTIME#TARGETS', 'TARGET#')

        return rows.filter(({ value }) => value.tenantId === scope.tenantId && value.workspaceIds.includes(scope.workspaceId)).map(
            ({ value: {
                reservations,
                version,
                ...target
            } }) => target,
        )
    }

    async destroyWorkload(
        scope: RuntimeScope & { principalId: string },
        runtimeId: string,
        expectedVersion: number,
    ): Promise<boolean> {
        const key = workloadKey(scope, runtimeId)
        const record = await this.readValue<WorkloadRecord>(key)

        if (
            !record
            || record.version !== expectedVersion
            || !record.resourcesReleased
            || record.retainedMountIds.length
            || record.dataDestruction
            || !['stopped', 'suspended', 'succeeded', 'cancelled', 'failed'].includes(record.phase)
        )
            return false

        const references = await this.registry.unbindReference(
            {
                organizationId: scope.tenantId,
                workspaceId: scope.workspaceId,
                userId: scope.principalId,
            },
            consumerForWorkload(record),
            record.pin,
        )

        try {
            await this.repository.write(
                [
                    this.repository.replace(
                        {
                            ...key,
                            deleted: true,
                            version: record.version + 1,
                            runtimeId,
                            destroyedAt: Date.now(),
                        },
                        { version: record.version },
                    ),
                    ...references.operations,
                ],
                'runtime.destroyWorkload',
            )

            return true
        } catch (error) {
            if (isTransactionConditionalCheckFailure(error))
                return false

            throw error
        }
    }

    private async readValue<T>(key: Key): Promise<T | undefined> {
        return (await this.repository.readOne<Row<T>>(key))?.value
    }

    private async replaceValue<T extends { version: number }>(
        key: Key,
        value: T,
        expectedVersion: number,
    ): Promise<boolean> {
        try {
            const item = {
                ...key,
                value,
                version: value.version,
            }
            await this.repository.write(
                [
                    expectedVersion === 0 ? this.repository.create(item) : this.repository.replace(item, { version: expectedVersion }),
                ],
                'runtime.replaceValue',
            )

            return true
        } catch (error) {
            if (isTransactionConditionalCheckFailure(error))
                return false

            throw error
        }
    }

    listWorkspace(scope: RuntimeScope): AsyncIterable<WorkloadRecord> {
        return this.listWorkloads(record => record.tenantId === scope.tenantId && record.workspaceId === scope.workspaceId)
    }

    listForMaintenance(): AsyncIterable<WorkloadRecord> {
        return this.listWorkloads(record => !record.resourcesReleased || !!record.dataDestruction || !!record.payment)
    }

    private async *listWorkloads(filter: (record: WorkloadRecord) => boolean): AsyncIterable<WorkloadRecord> {
        for (const row of await this.repository.queryAll<Row<WorkloadRecord> & { deleted?: boolean }>('RUNTIME#WORKLOADS', 'WORKLOAD#')) {
            if (
                !row.deleted
                && filter(row.value)
            )
                yield row.value
        }
    }

    private receipts<T extends RuntimeScope & {
        receiptId: string
        version: number
    }>(family: string): RuntimeReceipts<T> {
        const key = (
            scope: RuntimeScope,
            id: string,
        ): Key => ({
            pk: `RUNTIME#${family}#${scopedId(scope)}`,
            sk: `RECEIPT#${id}`,
        })

        return {
            read: async (scope, id) => await this.readValue<T>(
                key(scope, id),
            ),
            create: async receipt => {
                const receiptKey = key(receipt, receipt.receiptId)

                if (await this.replaceValue(
                    receiptKey,
                    receipt,
                    0,
                ))
                    return {
                        receipt,
                        created: true,
                    }

                const saved = await this.readValue<T>(receiptKey)

                if (!saved)
                    throw new Error('RUNTIME_RECEIPT_CONFLICT')

                return {
                    receipt: saved,
                    created: false,
                }
            },
            replace: async (receipt, version) => await this.replaceValue(
                key(receipt, receipt.receiptId),
                receipt,
                version,
            ),
        }
    }

    private fits(
        target: RuntimeTarget,
        reservations: RuntimeResources[],
    ): boolean {
        for (const resource of ['cpuMillis', 'memoryBytes', 'ephemeralBytes'] as const) {
            if (reservations.reduce((sum, reservation) => sum + reservation[resource], 0) > target.limits[resource])
                return false
        }

        const usage = new Map<string, number>()

        for (const reservation of reservations) {
            if (reservation.gpu)
                usage.set(reservation.gpu.model, (usage.get(reservation.gpu.model) ?? 0) + reservation.gpu.count)
        }

        return [...usage].every(([model, count]) => count <= (target.gpus.find(gpu => gpu.model === model)?.count ?? 0))
    }
}
