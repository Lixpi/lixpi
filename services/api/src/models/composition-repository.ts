import { createHash } from 'node:crypto'
import * as process from 'node:process'

import { getDynamoDbTableStageName } from '@lixpi/constants'
import {
    isTransactionConditionalCheckFailure,
    type SortKeyCondition,
    type TransactOperation,
} from '@lixpi/dynamodb-service'

import {
    CompositionError,
    type CompositionConsumerKind,
    type CompositionContracts,
    type CompositionEntry,
    type CompositionErrorCode,
    type CompositionFile,
    type CompositionImage,
    type CompositionJson,
    type CompositionPage,
    type CompositionPermission,
    type CompositionPin,
    type CompositionSummary,
} from './composition-contracts.ts'

type RecordKey = {
    pk: string
    sk: string
}

export type CompositionHeadRecord = RecordKey & CompositionEntry & {
    status: 'active' | 'deleted'
    // Never decreases, so a pruned revision number is not assigned again.
    allocatedRevision: number
    permissionVersion: number
    referenceVersion?: number
    deletedBy?: string
    deletedAt?: number
}

export type CompositionPublishedRecord = RecordKey & {
    status: 'published'
    entryId: string
    revision: number
    // Increases whenever a consumer binds to the revision. Pruning conditions
    // on it, so a binding made after the impact check cancels the prune.
    referenceVersion: number
    contentId: string
    contentDigest: string
    summary: CompositionSummary
    contracts: CompositionContracts
    dependencies: CompositionPin[]
    dependencyClosure: CompositionPin[]
    baseRevision: number
    publishedBy: string
    publishedAt: number
}

export type CompositionPrunedRecord = RecordKey & {
    status: 'pruned'
    entryId: string
    revision: number
    referenceVersion: number
    prunedBy: string
    prunedAt: number
    // Present until cleanup has released the content.
    contentId?: string
    dependencies?: CompositionPin[]
}

export type CompositionRevisionRecord = CompositionPublishedRecord | CompositionPrunedRecord

export type CompositionDraftRecord = RecordKey & {
    status: 'open' | 'discarded'
    entryId: string
    draftId: string
    version: number
    baseRevision: number
    contentJson: string
    createdBy: string
    createdAt: number
    updatedAt: number
}

export type CompositionContentRecord = RecordKey & { contentJson: string }

export type CompositionFileRecord = RecordKey & CompositionFile & {
    organizationId: string
    referenceKey: string
}

export type CompositionImageRecord = RecordKey & CompositionImage

export type CompositionStageRecord = RecordKey & {
    entryId: string
    contentId: string
    organizationId: string
    draftId: string
    draftVersion: number
    headVersion: number
    fingerprint: string
    status: 'open' | 'abandoned'
    updatedAt: number
    cleanedAt?: number
}

export type CompositionReleaseRecord = RecordKey & {
    organizationId: string
    blobHash: string
    referenceKey: string
}

export type CompositionPermissionRecord = RecordKey & {
    userId: string
    permissions: CompositionPermission[]
    updatedAt: number
}

export type CompositionReferenceRecord = RecordKey &
    (
        | {
            kind: CompositionConsumerKind
            organizationId: string
            workspaceId: string
            id: string
            boundPin: CompositionPin
        }
        | {
            kind: 'composition'
            boundPin: CompositionPin
        }
    )

export type CompositionConsumerRecord = RecordKey & {
    pin: CompositionPin
    // Revisions that carry a reverse row for this binding.
    referencedPins: CompositionPin[]
}

type ReceiptRecord = RecordKey & {
    fingerprint: string
    resultJson: string
}

export type CompositionDatabase = {
    transactRead: (request: {
        items: Array<{
            tableName: string
            key: Record<string, unknown>
        }>
    }) => Promise<Array<Record<string, unknown> | undefined>>
    queryItems: (request: {
        tableName: string
        keyConditions: Record<string, unknown>
        sortKeyCondition?: SortKeyCondition
        limit: number
        fetchAllItems: boolean
        scanIndexForward: boolean
        consistentRead: boolean
        exclusiveStartKey?: Record<string, unknown>
        origin: string
    }) => Promise<{
        items: unknown[]
        lastEvaluatedKey?: Record<string, unknown> | null
    } | undefined>
    transactWrite: (request: {
        operations: TransactOperation[]
        logConditionalCheckFailures: boolean
        origin: string
    }) => Promise<unknown>
}

const TRANSACTION_ATTEMPTS = 5
const TRANSACTION_READ_LIMIT = 100
const REVISION_DIGITS = 12

export const sha256 = (value: string | Uint8Array): string => createHash('sha256').update(value).digest('hex')

export const canonicalJson = (value: unknown): string => {
    if (
        value === null
        || typeof value === 'boolean'
        || typeof value === 'string'
    )
        return JSON.stringify(value)

    if (
        typeof value === 'number'
        && Number.isFinite(value)
    )
        return JSON.stringify(value)

    if (Array.isArray(value))
        return `[${value.map(item => canonicalJson(item)).join(',')}]`

    if (
        typeof value === 'object'
        && [Object.prototype, null].includes(
            Object.getPrototypeOf(value),
        )
    )
        return `{${Object.keys(value)
            .toSorted().map(key => `${JSON.stringify(key)}:${canonicalJson((value as Record<string, CompositionJson>)[key])}`)
            .join(',')}}`

    throw new CompositionError('COMPOSITION_INVALID_INPUT')
}

export const pinKey = (pin: CompositionPin): string => `${pin.entryId}#${String(pin.revision).padStart(REVISION_DIGITS, '0')}`

export const uniquePins = (pins: CompositionPin[]): CompositionPin[] =>
    [...new Map(
        pins.map(
            pin => [pinKey(pin), {
                entryId: pin.entryId,
                revision: pin.revision,
            }],
        ),
    ).values()].toSorted((left, right) => pinKey(left) < pinKey(right) ? -1 : 1)

const entryPartition = (entryId: string): string => `ENTRY#${entryId}`

export const compositionKeys = {
    stage: (entryId: string, contentId: string): RecordKey => ({
        pk: 'STAGING',
        sk: `ENTRY#${entryId}#${contentId}`,
    }),
    visibilityFence: (): RecordKey => ({
        pk: 'REGISTRY',
        sk: 'VISIBILITY',
    }),
    head: (entryId: string): RecordKey => ({
        pk: entryPartition(entryId),
        sk: 'HEAD',
    }),
    revision: (pin: CompositionPin): RecordKey => ({
        pk: entryPartition(pin.entryId),
        sk: `REVISION#${String(pin.revision).padStart(REVISION_DIGITS, '0')}`,
    }),
    content: (entryId: string, contentId: string): RecordKey => ({
        pk: entryPartition(entryId),
        sk: `CONTENT#${contentId}`,
    }),
    draft: (entryId: string, draftId: string): RecordKey => ({
        pk: entryPartition(entryId),
        sk: `DRAFT#${draftId}`,
    }),
    file: (
        entryId: string,
        contentId: string,
        path: string,
    ): RecordKey => ({
        pk: entryPartition(entryId),
        sk: `FILE#${contentId}#${sha256(path)}`,
    }),
    image: (
        entryId: string,
        contentId: string,
        repository: string,
        digest: string,
    ): RecordKey => ({
        pk: entryPartition(entryId),
        sk: `IMAGE#${contentId}#${sha256(`${repository}@${digest}`)}`,
    }),
    imageReference: (
        entryId: string,
        contentId: string,
        repository: string,
        digest: string,
    ): RecordKey => ({
        pk: `IMAGE#${repository}@${digest}`,
        sk: `COMPOSITION#${entryId}#${contentId}`,
    }),
    release: (entryId: string, referenceKey: string): RecordKey => ({
        pk: entryPartition(entryId),
        sk: `RELEASE#${sha256(referenceKey)}`,
    }),
    permission: (entryId: string, userId: string): RecordKey => ({
        pk: entryPartition(entryId),
        sk: `PERMISSION#${userId}`,
    }),
    receipt: (entryId: string, requestId: string): RecordKey => ({
        pk: entryPartition(entryId),
        sk: `RECEIPT#${requestId}`,
    }),
    publisher: (publisherId: string): RecordKey => ({
        pk: `PUBLISHER#${publisherId}`,
        sk: 'HEAD',
    }),
    publicListing: (entryId: string): RecordKey => ({
        pk: 'AUDIENCE#PUBLIC',
        sk: `ENTRY#${entryId}`,
    }),
    organizationListing: (organizationId: string, entryId: string): RecordKey => ({
        pk: `AUDIENCE#ORGANIZATION#${organizationId}`,
        sk: `ENTRY#${entryId}`,
    }),
    workspaceListing: (workspaceId: string, entryId: string): RecordKey => ({
        pk: `AUDIENCE#WORKSPACE#${workspaceId}`,
        sk: `ENTRY#${entryId}`,
    }),
    references: (pin: CompositionPin): string => `REFERENCES#${pinKey(pin)}`,
    compositionReference: (pin: CompositionPin, consumer: CompositionPin): RecordKey => ({
        pk: compositionKeys.references(pin),
        sk: `composition#${pinKey(consumer)}`,
    }),
    consumerReference: ({
        pin,
        kind,
        workspaceId,
        id,
        boundPin,
    }: {
        pin: CompositionPin
        kind: CompositionConsumerKind
        workspaceId: string
        id: string
        boundPin: CompositionPin
    }): RecordKey => ({
        pk: compositionKeys.references(pin),
        sk: `${kind}#${workspaceId}#${encodeURIComponent(id)}#${pinKey(boundPin)}`,
    }),
    consumer: ({
        kind,
        workspaceId,
        id,
        boundPin,
    }: {
        kind: CompositionConsumerKind
        workspaceId: string
        id: string
        boundPin: CompositionPin
    }): RecordKey => ({
        pk: `CONSUMER#${workspaceId}`,
        sk: `${kind}#${encodeURIComponent(id)}#${pinKey(boundPin)}`,
    }),
    cleanup: (entryId: string): RecordKey => ({
        pk: 'CLEANUP',
        sk: `ENTRY#${entryId}`,
    }),
}

const isTransactionConflict = (error: unknown): boolean => {
    const candidate = error as {
        name?: string
        CancellationReasons?: Array<{ Code?: string }>
    }

    return candidate?.name === 'TransactionCanceledException'
        && !isTransactionConditionalCheckFailure(error)
        && (candidate.CancellationReasons ?? []).some(reason => reason?.Code === 'TransactionConflict')
}

// Point reads use `transactRead` because `getItem` on the shared service turns
// a failed read into a missing item, which an authorization or a deletion check
// must not do. Writes are transactions so the account fence always applies.
export class CompositionRepository {
    constructor(private readonly database: CompositionDatabase) {}

    private tableName(): string {
        return getDynamoDbTableStageName(
            'COMPOSITIONS',
            process.env.ORG_NAME!,
            process.env.STAGE!,
        )
    }

    async read(keys: RecordKey[]): Promise<Array<Record<string, unknown> | undefined>> {
        if (keys.length > TRANSACTION_READ_LIMIT)
            throw new CompositionError('COMPOSITION_LIMIT_EXCEEDED')

        return await this.retryConflicts(
            async () => await this.database.transactRead({
                items: keys.map(
                    ({
                        pk,
                        sk,
                    }) => ({
                        tableName: this.tableName(),
                        key: {
                            pk,
                            sk,
                        },
                    }),
                ),
            }),
        )
    }

    async readOne<Item>(key: RecordKey): Promise<Item | undefined> {
        return (await this.read([key]))[0] as Item | undefined
    }

    async queryAll<Item>(
        pk: string,
        prefix: string,
    ): Promise<Item[]> {
        const result = await this.database.queryItems({
            tableName: this.tableName(),
            keyConditions: { pk },
            ...(prefix && { sortKeyCondition: {
                key: 'sk',
                operator: 'begins_with',
                value: prefix,
            } }),
            limit: 1000,
            fetchAllItems: true,
            scanIndexForward: true,
            consistentRead: true,
            origin: 'Composition.queryAll',
        })

        if (!result)
            throw new Error('COMPOSITION_QUERY_FAILED')

        return result.items as Item[]
    }

    async queryEntry<Item>(
        entryId: string,
        prefix: string,
    ): Promise<Item[]> {
        return await this.queryAll<Item>(
            entryPartition(entryId),
            prefix,
        )
    }

    async queryPage<Item>({
        pk,
        prefix,
        limit,
        cursor,
        newestFirst = false,
    }: {
        pk: string
        prefix: string
        limit: number
        cursor?: string
        newestFirst?: boolean
    }): Promise<CompositionPage<Item>> {
        const startKey = cursor === undefined ? undefined : Buffer.from(cursor, 'base64url').toString('utf8')

        if (
            startKey !== undefined
            && !startKey.startsWith(prefix)
        )
            throw new CompositionError('COMPOSITION_INVALID_INPUT')

        const result = await this.database.queryItems({
            tableName: this.tableName(),
            keyConditions: { pk },
            sortKeyCondition: {
                key: 'sk',
                operator: 'begins_with',
                value: prefix,
            },
            limit,
            fetchAllItems: false,
            scanIndexForward: !newestFirst,
            consistentRead: true,
            ...(startKey !== undefined && { exclusiveStartKey: {
                pk,
                sk: startKey,
            } }),
            origin: 'Composition.queryPage',
        })

        if (!result)
            throw new Error('COMPOSITION_QUERY_FAILED')

        const nextKey = result.lastEvaluatedKey?.sk

        return {
            items: result.items as Item[],
            ...(typeof nextKey === 'string' && { cursor: Buffer.from(nextKey, 'utf8').toString('base64url') }),
        }
    }

    async write(
        operations: TransactOperation[],
        origin: string,
    ): Promise<void> {
        await this.retryConflicts(
            async () => await this.database.transactWrite({
                operations,
                logConditionalCheckFailures: false,
                origin: `Composition.${origin}`,
            }),
        )
    }

    // Audience and pruning changes advance this infrequent visibility epoch.
    // Whole-history audience changes can thus fence arbitrary dependency
    // counts without affecting publications or reference-binding throughput.
    async readVisibilityFence(): Promise<number | undefined> {
        return (await this.readOne<{ version: number }>(
            compositionKeys.visibilityFence(),
        ))?.version
    }

    advanceVisibilityFence(version: number | undefined): TransactOperation {
        const key = compositionKeys.visibilityFence()

        return version === undefined
            ? this.create({
                ...key,
                version: 1,
            })
            : this.replace(
                {
                    ...key,
                    version: version + 1,
                },
                { version },
            )
    }

    // Commits a mutation with a receipt. A retry with the same request ID and
    // input returns the first result, including when the acknowledgement of a
    // successful commit was lost.
    async commitOnce<Result>({
        entryId,
        requestId,
        input,
        origin,
        conflictCode = 'COMPOSITION_STALE_VERSION',
        prepare,
    }: {
        entryId: string
        requestId: string
        input: unknown
        origin: string
        conflictCode?: CompositionErrorCode
        prepare: () => Promise<{
            operations: TransactOperation[]
            result: Result
        }>
    }): Promise<Result> {
        if (!/^[a-zA-Z0-9_.:-]{1,128}$/.test(requestId))
            throw new CompositionError('COMPOSITION_INVALID_INPUT')

        const fingerprint = sha256(
            canonicalJson({
                origin,
                input,
            }),
        )
        const key = compositionKeys.receipt(entryId, requestId)
        const readReceipt = async (): Promise<{ result: Result } | undefined> => {
            const receipt = await this.readOne<ReceiptRecord>(key)

            if (!receipt)
                return undefined

            if (receipt.fingerprint !== fingerprint)
                throw new CompositionError('COMPOSITION_REQUEST_ID_CONFLICT')

            return { result: JSON.parse(receipt.resultJson) as Result }
        }
        const earlier = await readReceipt()

        if (earlier)
            return earlier.result

        try {
            const {
                operations,
                result,
            } = await prepare()
            await this.write(
                [...operations, this.create({
                    ...key,
                    fingerprint,
                    resultJson: JSON.stringify(result),
                    createdAt: Date.now(),
                })],
                origin,
            )

            return result
        } catch (error) {
            const concurrent = await readReceipt()

            if (concurrent)
                return concurrent.result

            if (isTransactionConditionalCheckFailure(error))
                throw new CompositionError(conflictCode)

            throw error
        }
    }

    create(item: RecordKey & Record<string, unknown>): TransactOperation {
        return {
            type: 'put',
            tableName: this.tableName(),
            item,
            conditionExpression: 'attribute_not_exists(#pk)',
            expressionAttributeNames: { '#pk': 'pk' },
        }
    }

    // Writes a row whose latest value wins, such as a cleanup marker.
    put(item: RecordKey & Record<string, unknown>): TransactOperation {
        return {
            type: 'put',
            tableName: this.tableName(),
            item,
        }
    }

    // Replaces a row only while the named attributes still have these values.
    replace(
        item: RecordKey & Record<string, unknown>,
        expected: Record<string, unknown>,
    ): TransactOperation {
        return {
            type: 'put',
            tableName: this.tableName(),
            item,
            ...this.expect(expected),
        }
    }

    update(
        {
            pk,
            sk,
        }: RecordKey,
        updates: Record<string, unknown>,
        expected: Record<string, unknown>,
    ): TransactOperation {
        return {
            type: 'update',
            tableName: this.tableName(),
            key: {
                pk,
                sk,
            },
            updates,
            ...this.expect(expected),
        }
    }

    increment(
        {
            pk,
            sk,
        }: RecordKey,
        attribute: string,
        expected: Record<string, unknown>,
    ): TransactOperation {
        const condition = this.expect(expected)

        return {
            type: 'update',
            tableName: this.tableName(),
            key: {
                pk,
                sk,
            },
            updateExpression: 'ADD #counter :one',
            conditionExpression: condition.conditionExpression,
            expressionAttributeNames: {
                ...condition.expressionAttributeNames,
                '#counter': attribute,
            },
            expressionAttributeValues: {
                ...condition.expressionAttributeValues,
                ':one': 1,
            },
        }
    }

    check(
        {
            pk,
            sk,
        }: RecordKey,
        expected: Record<string, unknown>,
    ): TransactOperation {
        return {
            type: 'check',
            tableName: this.tableName(),
            key: {
                pk,
                sk,
            },
            ...this.expect(expected),
        }
    }

    remove(
        {
            pk,
            sk,
        }: RecordKey,
        expected?: Record<string, unknown>,
    ): TransactOperation {
        return {
            type: 'delete',
            tableName: this.tableName(),
            key: {
                pk,
                sk,
            },
            ...(expected && this.expect(expected)),
        }
    }

    // Claims a publisher namespace for an organization, or confirms the claim.
    claimPublisher(
        publisherId: string,
        organizationId: string,
    ): TransactOperation {
        return {
            type: 'update',
            tableName: this.tableName(),
            key: compositionKeys.publisher(publisherId),
            updateExpression: 'SET #organizationId = :organizationId',
            conditionExpression: 'attribute_not_exists(#pk) OR #organizationId = :organizationId',
            expressionAttributeNames: {
                '#pk': 'pk',
                '#organizationId': 'organizationId',
            },
            expressionAttributeValues: { ':organizationId': organizationId },
        }
    }

    audit({
        entryId,
        action,
        userId,
        workspaceId,
        details,
    }: {
        entryId: string
        action: string
        userId: string
        workspaceId: string
        details: Record<string, unknown>
    }): TransactOperation {
        const at = Date.now()

        return this.create({
            pk: entryPartition(entryId),
            sk: `AUDIT#${String(at).padStart(16, '0')}#${crypto.randomUUID()}`,
            action,
            userId,
            workspaceId,
            detailsJson: canonicalJson(details),
            at,
        })
    }

    // Marks an entry as having released content that cleanup must finish.
    requestCleanup(entryId: string): TransactOperation {
        return this.put({
            ...compositionKeys.cleanup(entryId),
            entryId,
            token: crypto.randomUUID(),
        })
    }

    // Holds an entry open, with unchanged permissions, for a write that does
    // not change the entry itself.
    fenceHead(head: CompositionHeadRecord): TransactOperation {
        return this.check(
            head,
            {
                status: 'active',
                permissionVersion: head.permissionVersion,
            },
        )
    }

    updateHead(
        head: CompositionHeadRecord,
        updates: Partial<Omit<CompositionHeadRecord, 'pk' | 'sk'>>,
    ): TransactOperation {
        return this.update(
            head,
            {
                ...updates,
                version: head.version + 1,
                updatedAt: Date.now(),
            },
            {
                status: 'active',
                version: head.version,
                referenceVersion: head.referenceVersion,
            },
        )
    }

    advanceReferences(head: CompositionHeadRecord): TransactOperation {
        return this.increment(
            head,
            'referenceVersion',
            {
                status: head.status,
                version: head.version,
                referenceVersion: head.referenceVersion,
            },
        )
    }

    // Placeholders are prefixed so they cannot collide with the ones the
    // database service derives from `updates`.
    private expect(expected: Record<string, unknown>): {
        conditionExpression: string
        expressionAttributeNames: Record<string, string>
        expressionAttributeValues: Record<string, unknown>
    } {
        const attributes = Object.entries(expected)

        return {
            conditionExpression: attributes.map(
                ([, value], index) => value === undefined ? `attribute_not_exists(#expected${index})` : `#expected${index} = :expected${index}`,
            ).join(' AND '),
            expressionAttributeNames: Object.fromEntries(
                attributes.map(([name], index) => [`#expected${index}`, name]),
            ),
            expressionAttributeValues: Object.fromEntries(
                attributes.flatMap(([, value], index) => value === undefined ? [] : [[`:expected${index}`, value]]),
            ),
        }
    }

    private async retryConflicts<Result>(run: () => Promise<Result>): Promise<Result> {
        for (let attempt = 1; ; attempt += 1) {
            try {
                return await run()
            } catch (error) {
                if (
                    !isTransactionConflict(error)
                    || attempt === TRANSACTION_ATTEMPTS
                )
                    throw error

                await new Promise(resolve => setTimeout(resolve, attempt * 20 * (1 + Math.random())))
            }
        }
    }
}
