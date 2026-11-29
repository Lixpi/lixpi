import { randomUUID } from 'node:crypto'
import * as process from 'node:process'
import { isDeepStrictEqual } from 'node:util'
import { warn } from '@lixpi/debug-tools'
import {
    isTransactionConditionalCheckFailure,
    type TransactOperation,
} from '@lixpi/dynamodb-service'
import {
    ACCOUNT_MODEL_PROFILE_MAX_PAGE_SIZE,
    ACCOUNT_MODEL_PROFILE_PAGE_SIZE,
    defaultAgentModelConfigurations,
    getDynamoDbTableStageName,
    type AccountModelProfile,
    type AccountModelProfileDefault,
    type AccountModelProfileDefaultResult,
    type AccountModelProfileListRequest,
    type AccountModelProfileResult,
    type AccountModelProfilesPage,
    type AgentModelConfigurationProfile,
    type AgentModelConfigurations,
} from '@lixpi/constants'
import { assertEnrolledCustomerRunnerProfiles } from './account-orchestration-options.ts'
import { AccountRequestContext } from './account-request-context.ts'
import {
    normalizeAccountModelProfileName,
    parseAccountModelProfile,
    parseAccountModelProfileDraft,
    parseAccountModelProfileId,
    parseAccountModelProfileRevision,
} from './account-model-profile-validation.ts'

// Each account partition holds three record shapes:
//   DEFAULT          the revisioned pointer to the account default profile
//   PROFILE#<id>     one revisioned profile, listed by its sort-key prefix
//   NAME#<name>      a case-insensitive name reservation for one profile
// The partition exists once the account has been initialized. Until then the
// account uses the profiles embedded in its orchestration preferences, or
// the built-in default, and the first profile request imports them.
const DEFAULT_KEY = 'DEFAULT'
const PROFILE_PREFIX = 'PROFILE#'
const NAME_PREFIX = 'NAME#'
const MAX_CURSOR_LENGTH = 1_024

type ProfileItem = {
    userId: string
    recordKey: string
    profileId: string
    profile: AgentModelConfigurationProfile
    revision: number
    createdAt: number
    updatedAt: number
}

type DefaultItem = {
    userId: string
    recordKey: string
    profileId: string
    revision: number
    catalogRevision?: number
    updatedAt: number
}

type ProfileSeed = {
    defaultProfileId: string
    profiles: AgentModelConfigurationProfile[]
    complete: boolean
}

const failure = (code: string): Error => new Error(code)

const profileKey = (profileId: string): string => `${PROFILE_PREFIX}${profileId}`

const nameKey = (name: string): string => `${NAME_PREFIX}${normalizeAccountModelProfileName(name)}`

const recordKeyName = { '#recordKey': 'recordKey' }

const toDefault = (item: DefaultItem): AccountModelProfileDefault => ({
    profileId: item.profileId,
    revision: item.revision,
})

const toRecord = (item: ProfileItem): AccountModelProfile => ({
    profile: item.profile,
    revision: item.revision,
    createdAt: item.createdAt,
    updatedAt: item.updatedAt,
})

const optionalProfileId = (value: string | undefined): string | undefined => {
    try {
        return value === undefined ? undefined : parseAccountModelProfileId(value)
    } catch {
        return undefined
    }
}

const builtInProfile = (): AgentModelConfigurationProfile => defaultAgentModelConfigurations().profiles[0]

// A condition can fail in this request's own operations or in the admission
// fence that the account database adds in front of them. Only the first case
// is a profile conflict; a failed fence must surface unchanged.
const failedOwnCondition = (
    error: unknown,
    count: number,
): boolean => {
    const reasons = (error as { CancellationReasons?: Array<{ Code?: string }> })?.CancellationReasons

    if (!reasons)
        return isTransactionConditionalCheckFailure(error)

    return reasons.slice(-count).some(reason => reason?.Code === 'ConditionalCheckFailed')
}

export class AccountModelProfiles {
    private readonly tableName = (): string => getDynamoDbTableStageName(
        'ACCOUNT_MODEL_PROFILES',
        process.env.ORG_NAME,
        process.env.STAGE,
    )

    private readonly usersTableName = (): string => getDynamoDbTableStageName(
        'USERS',
        process.env.ORG_NAME,
        process.env.STAGE,
    )

    // Transactional reads are strongly consistent and propagate failures, so a
    // read error is never mistaken for a missing record.
    private async read(
        userId: string,
        recordKeys: string[],
    ): Promise<Array<Record<string, unknown> | undefined>> {
        return await dynamoDBService.transactRead({
            items: recordKeys.map(
                recordKey => ({
                    tableName: this.tableName(),
                    key: {
                        userId,
                        recordKey,
                    },
                }),
            ),
            abortSignal: AccountRequestContext.current()?.signal,
        })
    }

    private async write(
        operations: TransactOperation[],
        origin: string,
    ): Promise<boolean> {
        try {
            await dynamoDBService.transactWrite({
                operations,
                origin,
                logConditionalCheckFailures: false,
            })

            return true
        } catch (error) {
            if (failedOwnCondition(error, operations.length))
                return false

            throw error
        }
    }

    private async legacy(userId: string): Promise<AgentModelConfigurations | undefined> {
        const [user] = await dynamoDBService.transactRead({
            items: [{
                tableName: this.usersTableName(),
                key: { userId },
            }],
            abortSignal: AccountRequestContext.current()?.signal,
        })
        const orchestration = user?.agentOrchestrationPreferences as { modelConfigurations?: AgentModelConfigurations } | undefined

        return orchestration?.modelConfigurations
    }

    // Embedded profiles were validated when they were saved. They are checked
    // again so the imported records satisfy the current profile contract.
    private seed(legacy: AgentModelConfigurations | undefined): ProfileSeed {
        const names = new Set<string>()
        let complete = true
        const profiles = (legacy?.profiles ?? []).flatMap(candidate => {
            try {
                const profile = parseAccountModelProfile(candidate)
                const name = normalizeAccountModelProfileName(profile.name)

                if (names.has(name))
                    throw failure('ACCOUNT_MODEL_PROFILE_NAME_TAKEN')

                names.add(name)

                return [profile]
            } catch (error) {
                complete = false
                warn('Skipped an embedded model profile that no longer validates:', error)

                return []
            }
        })

        if (!profiles.length) {
            const profile = builtInProfile()

            return {
                defaultProfileId: profile.id,
                profiles: [profile],
                complete,
            }
        }

        return {
            defaultProfileId: profiles.some(profile => profile.id === legacy?.activeProfileId) ? legacy!.activeProfileId : profiles[0].id,
            profiles,
            complete,
        }
    }

    private changeCatalog(
        userId: string,
        deletingProfileId?: string,
    ): TransactOperation {
        return {
            type: 'update',
            tableName: this.tableName(),
            key: {
                userId,
                recordKey: DEFAULT_KEY,
            },
            updateExpression: 'ADD #catalog :one',
            conditionExpression: deletingProfileId === undefined ? 'attribute_exists(#default)' : '#default <> :deleted',
            expressionAttributeNames: {
                '#catalog': 'catalogRevision',
                '#default': 'profileId',
            },
            expressionAttributeValues: {
                ':one': 1,
                ...(deletingProfileId !== undefined && { ':deleted': deletingProfileId }),
            },
        }
    }

    private profileItem(
        userId: string,
        profile: AgentModelConfigurationProfile,
        revision: number,
        createdAt: number,
    ): ProfileItem {
        return {
            userId,
            recordKey: profileKey(profile.id),
            profileId: profile.id,
            profile,
            revision,
            createdAt,
            updatedAt: createdAt,
        }
    }

    private nameReservation(
        userId: string,
        profile: AgentModelConfigurationProfile,
    ): TransactOperation {
        return {
            type: 'put',
            tableName: this.tableName(),
            item: {
                userId,
                recordKey: nameKey(profile.name),
                profileId: profile.id,
            },
            conditionExpression: 'attribute_not_exists(#recordKey)',
            expressionAttributeNames: recordKeyName,
        }
    }

    private nameRelease(
        userId: string,
        profile: AgentModelConfigurationProfile,
    ): TransactOperation {
        return {
            type: 'delete',
            tableName: this.tableName(),
            key: {
                userId,
                recordKey: nameKey(profile.name),
            },
            conditionExpression: 'attribute_not_exists(#recordKey) OR #profileId = :profileId',
            expressionAttributeNames: {
                ...recordKeyName,
                '#profileId': 'profileId',
            },
            expressionAttributeValues: { ':profileId': profile.id },
        }
    }

    private async currentDefault(userId: string): Promise<AccountModelProfileDefault> {
        const [pointer] = await this.read(userId, [DEFAULT_KEY])

        if (!pointer)
            throw failure('ACCOUNT_MODEL_PROFILE_DEFAULT_STALE')

        return toDefault(pointer as DefaultItem)
    }

    // Imports the account's embedded profiles, or the built-in default, as
    // separate records and writes the default pointer last. Every import write
    // also requires the pointer to be absent, so a concurrent import that has
    // already finished stops this one before it writes anything stale.
    private async initialize(userId: string): Promise<AccountModelProfileDefault> {
        const [existing] = await this.read(userId, [DEFAULT_KEY])

        if (existing)
            return toDefault(existing as DefaultItem)

        const legacy = await this.legacy(userId)
        const seed = this.seed(legacy)
        const now = Date.now()
        const pointerAbsent: TransactOperation = {
            type: 'check',
            tableName: this.tableName(),
            key: {
                userId,
                recordKey: DEFAULT_KEY,
            },
            conditionExpression: 'attribute_not_exists(#recordKey)',
            expressionAttributeNames: recordKeyName,
        }

        for (const [index, profile] of seed.profiles.entries()) {
            const imported = await this.write(
                [
                    pointerAbsent,
                    {
                        type: 'put',
                        tableName: this.tableName(),
                        item: this.profileItem(
                            userId,
                            profile,
                            1,
                            now + index,
                        ),
                        conditionExpression: 'attribute_not_exists(#recordKey)',
                        expressionAttributeNames: recordKeyName,
                    },
                    this.nameReservation(userId, profile),
                ],
                'AccountModelProfiles.import',
            )

            if (!imported) {
                const [finished] = await this.read(userId, [DEFAULT_KEY])

                // Otherwise a concurrent import wrote this profile already.
                if (finished)
                    return toDefault(finished as DefaultItem)
            }
        }

        const pointer: DefaultItem = {
            userId,
            recordKey: DEFAULT_KEY,
            profileId: seed.defaultProfileId,
            revision: 1,
            catalogRevision: 1,
            updatedAt: now,
        }
        const published = await this.write(
            [
                {
                    type: 'put',
                    tableName: this.tableName(),
                    item: pointer,
                    conditionExpression: 'attribute_not_exists(#recordKey)',
                    expressionAttributeNames: recordKeyName,
                },
                {
                    type: 'check',
                    tableName: this.tableName(),
                    key: {
                        userId,
                        recordKey: profileKey(seed.defaultProfileId),
                    },
                    conditionExpression: 'attribute_exists(#recordKey)',
                    expressionAttributeNames: recordKeyName,
                },
            ],
            'AccountModelProfiles.publishDefault',
        )

        if (!published)
            return await this.currentDefault(userId)

        if (
            legacy
            && seed.complete
        )
            await this.removeLegacy(userId)

        return toDefault(pointer)
    }

    // The imported records replace the embedded copy. A skipped embedded
    // profile keeps the copy in place so nothing the account saved is lost.
    private async removeLegacy(userId: string): Promise<void> {
        const operations: TransactOperation[] = [{
            type: 'update',
            tableName: this.usersTableName(),
            key: { userId },
            updateExpression: 'REMOVE #orchestration.#modelConfigurations',
            conditionExpression: 'attribute_exists(#orchestration.#modelConfigurations)',
            expressionAttributeNames: {
                '#orchestration': 'agentOrchestrationPreferences',
                '#modelConfigurations': 'modelConfigurations',
            },
        }]

        try {
            // A transaction carries the account admission fence inside a
            // request scope, like every other account write.
            await dynamoDBService.transactWrite({
                operations,
                origin: 'AccountModelProfiles.removeLegacy',
                logConditionalCheckFailures: false,
            })
        } catch (error) {
            if (!failedOwnCondition(error, operations.length))
                warn('Could not remove the embedded model profiles after importing them:', error)
        }
    }

    private parseCursor(
        userId: string,
        cursor: unknown,
    ): Record<string, unknown> | undefined {
        if (cursor === undefined)
            return undefined

        try {
            if (
                typeof cursor !== 'string'
                || !cursor
                || cursor.length > MAX_CURSOR_LENGTH
            )
                throw failure('ACCOUNT_MODEL_PROFILE_CURSOR_INVALID')

            const decoded = Buffer.from(cursor, 'base64url').toString('utf8')
            const key = JSON.parse(decoded) as Record<string, unknown>

            if (
                !key
                || typeof key !== 'object'
                || key.userId !== userId
                || typeof key.recordKey !== 'string'
                || !key.recordKey.startsWith(PROFILE_PREFIX)
                || !optionalProfileId(
                    key.recordKey.slice(PROFILE_PREFIX.length),
                )
            )
                throw failure('ACCOUNT_MODEL_PROFILE_CURSOR_INVALID')

            const fields = Object.keys(key).length

            // Restart a cursor issued in the old creation-time order so no
            // profile can be skipped in the new sort-key order.
            if (
                fields === 3
                && Number.isSafeInteger(key.createdAt)
            )
                return undefined

            if (fields !== 2)
                throw failure('ACCOUNT_MODEL_PROFILE_CURSOR_INVALID')

            return {
                userId,
                recordKey: key.recordKey,
            }
        } catch {
            throw failure('ACCOUNT_MODEL_PROFILE_CURSOR_INVALID')
        }
    }

    private parseLimit(limit: unknown): number {
        if (limit === undefined)
            return ACCOUNT_MODEL_PROFILE_PAGE_SIZE

        if (
            typeof limit !== 'number'
            || !Number.isSafeInteger(limit)
            || limit < 1
            || limit > ACCOUNT_MODEL_PROFILE_MAX_PAGE_SIZE
        )
            throw failure('ACCOUNT_MODEL_PROFILE_INVALID')

        return limit
    }

    // The effective profile for a session: the selected profile when it still
    // exists, otherwise the account default. Every call reads the current
    // records, so edits and default changes apply to running sessions at once.
    async configured(
        userId: string,
        overrideId?: string,
    ): Promise<AgentModelConfigurationProfile | undefined> {
        if (!userId)
            return undefined

        const selectedId = optionalProfileId(overrideId)
        const [pointer, selected] = await this.read(userId, selectedId ? [DEFAULT_KEY, profileKey(selectedId)] : [DEFAULT_KEY])

        if (selected)
            return (selected as ProfileItem).profile

        if (!pointer) {
            const seed = this.seed(await this.legacy(userId))

            return seed.profiles.find(profile => profile.id === selectedId)
                ?? seed.profiles.find(profile => profile.id === seed.defaultProfileId)
        }

        let defaultId = (pointer as DefaultItem).profileId

        for (;;) {
            const [latest, current] = await this.read(userId, [DEFAULT_KEY, profileKey(defaultId)])

            if (!latest)
                throw failure('ACCOUNT_MODEL_PROFILE_NOT_FOUND')

            const latestId = (latest as DefaultItem).profileId

            if (latestId === defaultId) {
                if (!current)
                    throw failure('ACCOUNT_MODEL_PROFILE_NOT_FOUND')

                return (current as ProfileItem).profile
            }

            defaultId = latestId
        }
    }

    // Strict existence for session selection. It never substitutes the default.
    async has(
        userId: string,
        profileId: string,
    ): Promise<boolean> {
        const id = optionalProfileId(profileId)

        if (
            !userId
            || !id
        )
            return false

        const [pointer, record] = await this.read(userId, [DEFAULT_KEY, profileKey(id)])

        if (record)
            return true

        if (pointer)
            return false

        return this.seed(await this.legacy(userId)).profiles.some(profile => profile.id === id)
    }

    async list(
        userId: string,
        request: AccountModelProfileListRequest = {},
    ): Promise<AccountModelProfilesPage> {
        const limit = this.parseLimit(request.limit)
        const exclusiveStartKey = this.parseCursor(userId, request.cursor)
        await this.initialize(userId)
        const [stored] = await this.read(userId, [DEFAULT_KEY])
        const pointer = stored as DefaultItem
        const result = await dynamoDBService.queryItems({
            tableName: this.tableName(),
            keyConditions: { userId },
            sortKeyCondition: {
                key: 'recordKey',
                operator: 'begins_with',
                value: PROFILE_PREFIX,
            },
            limit,
            scanIndexForward: true,
            consistentRead: true,
            exclusiveStartKey,
            origin: 'AccountModelProfiles.list',
        })
        const profiles: AccountModelProfile[] = []
        let lastKey = result?.lastEvaluatedKey as Record<string, unknown> | undefined
        let pageBytes = 0
        let previous: ProfileItem | undefined

        for (const item of (result?.items ?? []) as ProfileItem[]) {
            const record = toRecord(item)
            const bytes = Buffer.byteLength(
                JSON.stringify(record),
            )

            if (
                previous
                && pageBytes + bytes > 512 * 1024
            ) {
                lastKey = {
                    userId,
                    recordKey: previous.recordKey,
                }

                break
            }

            profiles.push(record)
            pageBytes += bytes
            previous = item
        }

        return {
            default: toDefault(pointer),
            catalogRevision: pointer.catalogRevision ?? 0,
            profiles,
            ...(lastKey ? { cursor: Buffer.from(
                JSON.stringify(lastKey),
            ).toString('base64url') } : {}),
        }
    }

    async get(
        userId: string,
        profileId: unknown,
    ): Promise<AccountModelProfileResult> {
        const id = parseAccountModelProfileId(profileId)
        await this.initialize(userId)
        const [pointer, record] = await this.read(userId, [DEFAULT_KEY, profileKey(id)])

        if (!record)
            throw failure('ACCOUNT_MODEL_PROFILE_NOT_FOUND')

        return {
            default: toDefault(pointer as DefaultItem),
            profile: toRecord(record as ProfileItem),
        }
    }

    async create(
        userId: string,
        value: unknown,
    ): Promise<AccountModelProfileResult> {
        const draft = parseAccountModelProfileDraft(value)
        await assertEnrolledCustomerRunnerProfiles(draft.customHarnesses)
        const pointer = await this.initialize(userId)
        const profile: AgentModelConfigurationProfile = {
            id: randomUUID(),
            ...draft,
        }
        const item = this.profileItem(
            userId,
            profile,
            1,
            Date.now(),
        )
        const created = await this.write(
            [
                {
                    type: 'put',
                    tableName: this.tableName(),
                    item,
                    conditionExpression: 'attribute_not_exists(#recordKey)',
                    expressionAttributeNames: recordKeyName,
                },
                this.nameReservation(userId, profile),
                this.changeCatalog(userId),
            ],
            'AccountModelProfiles.create',
        )

        if (!created)
            throw failure('ACCOUNT_MODEL_PROFILE_NAME_TAKEN')

        return {
            default: pointer,
            profile: toRecord(item),
        }
    }

    async update(
        userId: string,
        value: unknown,
        baseRevision: unknown,
    ): Promise<AccountModelProfileResult> {
        const profile = parseAccountModelProfile(value)
        const base = parseAccountModelProfileRevision(baseRevision)
        await this.initialize(userId)
        const [current] = await this.read(userId, [profileKey(profile.id)])

        if (!current)
            throw failure('ACCOUNT_MODEL_PROFILE_NOT_FOUND')

        const saved = current as ProfileItem

        if (saved.revision !== base)
            throw failure('ACCOUNT_MODEL_PROFILE_STALE')

        await assertEnrolledCustomerRunnerProfiles(
            profile.customHarnesses.filter(mapping => !saved.profile.customHarnesses.some(existing => isDeepStrictEqual(existing, mapping))),
        )

        const renamed = nameKey(saved.profile.name) !== nameKey(profile.name)
        const updatedAt = Date.now()
        const written = await this.write(
            [
                {
                    type: 'update',
                    tableName: this.tableName(),
                    key: {
                        userId,
                        recordKey: profileKey(profile.id),
                    },
                    updateExpression: 'SET #profile = :profile, #revision = :next, #updatedAt = :updatedAt',
                    conditionExpression: '#revision = :base',
                    expressionAttributeNames: {
                        '#profile': 'profile',
                        '#revision': 'revision',
                        '#updatedAt': 'updatedAt',
                    },
                    expressionAttributeValues: {
                        ':profile': profile,
                        ':next': base + 1,
                        ':updatedAt': updatedAt,
                        ':base': base,
                    },
                },
                ...(renamed
                    ? [
                        this.nameRelease(userId, saved.profile),
                        this.nameReservation(userId, profile),
                    ]
                    : []),
                this.changeCatalog(userId),
            ],
            'AccountModelProfiles.update',
        )

        if (!written) {
            const [latest] = await this.read(userId, [profileKey(profile.id)])

            if (!latest)
                throw failure('ACCOUNT_MODEL_PROFILE_NOT_FOUND')

            if ((latest as ProfileItem).revision !== base)
                throw failure('ACCOUNT_MODEL_PROFILE_STALE')

            throw failure('ACCOUNT_MODEL_PROFILE_NAME_TAKEN')
        }

        return {
            default: await this.currentDefault(userId),
            profile: {
                profile,
                revision: base + 1,
                createdAt: saved.createdAt,
                updatedAt,
            },
        }
    }

    // The default profile cannot be deleted; the owner chooses another default
    // first. Sessions that selected a deleted profile fall back to the default.
    async delete(
        userId: string,
        profileId: unknown,
        baseRevision: unknown,
    ): Promise<AccountModelProfileDefaultResult> {
        const id = parseAccountModelProfileId(profileId)
        const base = parseAccountModelProfileRevision(baseRevision)
        await this.initialize(userId)
        const classify = async (): Promise<never> => {
            const [pointer, latest] = await this.read(userId, [DEFAULT_KEY, profileKey(id)])

            if (!latest)
                throw failure('ACCOUNT_MODEL_PROFILE_NOT_FOUND')

            if ((pointer as DefaultItem | undefined)?.profileId === id)
                throw failure('ACCOUNT_MODEL_PROFILE_IS_DEFAULT')

            throw failure('ACCOUNT_MODEL_PROFILE_STALE')
        }
        const [pointer, current] = await this.read(userId, [DEFAULT_KEY, profileKey(id)])

        if (
            !current
            || (pointer as DefaultItem | undefined)?.profileId === id
            || (current as ProfileItem).revision !== base
        )
            return await classify()

        const deleted = await this.write(
            [
                this.changeCatalog(userId, id),
                {
                    type: 'delete',
                    tableName: this.tableName(),
                    key: {
                        userId,
                        recordKey: profileKey(id),
                    },
                    conditionExpression: '#revision = :base',
                    expressionAttributeNames: { '#revision': 'revision' },
                    expressionAttributeValues: { ':base': base },
                },
                this.nameRelease(userId, (current as ProfileItem).profile),
            ],
            'AccountModelProfiles.delete',
        )

        if (!deleted)
            return await classify()

        return { default: await this.currentDefault(userId) }
    }

    async setDefault(
        userId: string,
        profileId: unknown,
        baseRevision: unknown,
    ): Promise<AccountModelProfileDefaultResult> {
        const id = parseAccountModelProfileId(profileId)
        const base = parseAccountModelProfileRevision(baseRevision)
        await this.initialize(userId)
        const changed = await this.write(
            [
                {
                    type: 'check',
                    tableName: this.tableName(),
                    key: {
                        userId,
                        recordKey: profileKey(id),
                    },
                    conditionExpression: 'attribute_exists(#recordKey)',
                    expressionAttributeNames: recordKeyName,
                },
                {
                    type: 'update',
                    tableName: this.tableName(),
                    key: {
                        userId,
                        recordKey: DEFAULT_KEY,
                    },
                    updateExpression: 'SET #profileId = :profileId, #revision = :next, #updatedAt = :updatedAt',
                    conditionExpression: '#revision = :base',
                    expressionAttributeNames: {
                        '#profileId': 'profileId',
                        '#revision': 'revision',
                        '#updatedAt': 'updatedAt',
                    },
                    expressionAttributeValues: {
                        ':profileId': id,
                        ':next': base + 1,
                        ':updatedAt': Date.now(),
                        ':base': base,
                    },
                },
            ],
            'AccountModelProfiles.setDefault',
        )

        if (!changed) {
            const [record] = await this.read(userId, [profileKey(id)])

            throw failure(record ? 'ACCOUNT_MODEL_PROFILE_DEFAULT_STALE' : 'ACCOUNT_MODEL_PROFILE_NOT_FOUND')
        }

        return {
            default: {
                profileId: id,
                revision: base + 1,
            },
        }
    }

    // Orchestration writes keep the embedded profiles only until the account
    // has its own records, so an unrelated save never drops them early.
    async initialized(userId: string): Promise<boolean> {
        const [pointer] = await this.read(userId, [DEFAULT_KEY])

        return Boolean(pointer)
    }
}

export const accountModelProfiles = new AccountModelProfiles()

export const getConfiguredModelProfile = async (
    userId: string,
    overrideId?: string,
): Promise<AgentModelConfigurationProfile | undefined> => await accountModelProfiles.configured(userId, overrideId)

export const listModelProfiles = async (
    userId: string,
    request?: AccountModelProfileListRequest,
): Promise<AccountModelProfilesPage> => await accountModelProfiles.list(userId, request)

export const hasModelProfile = async (
    userId: string,
    profileId: string,
): Promise<boolean> => await accountModelProfiles.has(userId, profileId)
