import { setTimeout as delay } from 'node:timers/promises'
import { v5 as uuidv5 } from 'uuid'
import {
    getAccountIdentityKey,
    getDynamoDbTableStageName,
} from '@lixpi/constants'
import {
    isTransactionConditionalCheckFailure,
    type default as DynamoDBService,
    type TransactOperation,
    type TransactReadItem,
} from '@lixpi/dynamodb-service'

export const ACCOUNT_SETUP_CONFLICT = 'ACCOUNT_SETUP_CONFLICT'

type Row = Record<string, unknown>
type AccountStore = Pick<DynamoDBService, 'transactRead' | 'transactWrite'>
type AccountKeys = {
    userId: string
    organizationId: string
}
type Identity = AccountKeys & {
    expiresAt: number
    claims: Row
}

const personalOrganizationId = (identityKey: string): string => uuidv5(`standalone-account:${identityKey}`, uuidv5.URL)

const lookup = (
    tableName: string,
    key: Row,
): TransactReadItem => ({
    tableName,
    key,
})

const insert = (
    target: TransactReadItem,
    item: Row,
): TransactOperation => ({
    type: 'put',
    tableName: target.tableName,
    item: {
        ...item,
        ...target.key,
    },
    conditionExpression: 'attribute_not_exists(#partitionKey)',
    expressionAttributeNames: { '#partitionKey': Object.keys(target.key)[0]! },
})

const textClaim = (
    value: unknown,
    maxLength: number,
): string => {
    if (
        typeof value !== 'string'
        || !value.isWellFormed()
    )
        return ''

    const text = value.trim()

    return text.length <= maxLength ? text : ''
}

const avatarClaim = (value: unknown): string => {
    try {
        const url = new URL(
            textClaim(value, 2048),
        )

        return url.protocol === 'https:'
            && !url.username
            && !url.password
            ? url.href
            : ''
    } catch {
        return ''
    }
}

const isWriteConflict = (error: unknown): boolean => {
    const failure = error as {
        name?: string
        CancellationReasons?: Array<{ Code?: string }>
    }

    return isTransactionConditionalCheckFailure(error)
        || failure?.name === 'TransactionConflictException'
        || (
            failure?.name === 'TransactionCanceledException'
            && Boolean(failure.CancellationReasons?.some(reason => reason.Code === 'TransactionConflict'))
        )
}

// Standalone registration only writes the deployment's ordinary account tables.
// Hosted admission receipts and the LocalAuth0 fixture have their own writers.
export class StandaloneAccountBootstrap {
    constructor(
        private readonly store: AccountStore,
        private readonly configuration: Record<string, string | undefined>,
        private readonly issuer: string,
    ) {}

    async hasExistingAccount(userId: string): Promise<boolean> {
        const account = {
            userId,
            organizationId: personalOrganizationId(
                getAccountIdentityKey(this.issuer, userId),
            ),
        }
        const rows = await this.store.transactRead({
            items: this.targets(account),
            abortSignal: AbortSignal.timeout(3000),
        })

        return this.hasAccount(account, rows)
    }

    async ensureVerifiedAccount(decoded: unknown): Promise<void> {
        const identity = this.readIdentity(decoded)
        const {
            userId,
            organizationId,
            claims,
        } = identity
        const targets = this.targets(identity)
        const signal = AbortSignal.timeout(
            Math.max(
                1,
                Math.min(3000, identity.expiresAt - Date.now()),
            ),
        )
        const readAccount = async (): Promise<boolean> => {
            const rows = await this.store.transactRead({
                items: [...targets],
                abortSignal: signal,
            })
            signal.throwIfAborted()

            return this.hasAccount(identity, rows)
        }

        if (await readAccount())
            return

        const [user, personalOrganization, membership] = targets
        const now = Date.now()
        const email = textClaim(claims.email, 320)
        const givenName = textClaim(claims.given_name, 160)
        const familyName = textClaim(claims.family_name, 160)
        const timestamps = {
            createdAt: now,
            updatedAt: now,
        }
        const operations = [
            insert(
                user,
                {
                    standaloneAccount: {
                        issuer: this.issuer,
                        organizationId,
                    },
                    email: claims.email_verified === true
                        && /^[^\s<>@]+@[^\s<>@]+\.[^\s<>@]+$/.test(email)
                        ? email
                        : '',
                    name: textClaim(claims.name, 320) || [givenName, familyName].filter(Boolean).join(' '),
                    givenName,
                    familyName,
                    avatar: avatarClaim(claims.picture),
                    recentTags: [],
                    organizations: [organizationId],
                    ...timestamps,
                },
            ),
            insert(
                personalOrganization,
                {
                    name: 'Personal',
                    tags: {},
                    accessList: { [userId]: 'owner' },
                    ...timestamps,
                },
            ),
            insert(
                membership,
                {
                    accessLevel: 'owner',
                    ...timestamps,
                },
            ),
        ]

        for (let attempt = 0; attempt < 3; attempt++) {
            try {
                await this.store.transactWrite({
                    operations,
                    abortSignal: signal,
                    logConditionalCheckFailures: false,
                    origin: 'StandaloneAccountBootstrap.ensureVerifiedAccount',
                })
                signal.throwIfAborted()

                return
            } catch (error) {
                if (await readAccount())
                    return

                if (!isWriteConflict(error))
                    throw error

                await delay(
                    25 * (attempt + 1),
                    undefined,
                    { signal },
                )
            }
        }

        throw new Error('ACCOUNT_ADMISSION_UNAVAILABLE')
    }

    private targets({
        userId,
        organizationId,
    }: AccountKeys): [TransactReadItem, TransactReadItem, TransactReadItem] {
        const organization = this.configuration.ORG_NAME
        const stage = this.configuration.STAGE

        if (
            !organization
            || !stage
        )
            throw new Error('ACCOUNT_ADMISSION_UNAVAILABLE')

        return [
            lookup(
                getDynamoDbTableStageName(
                    'USERS',
                    organization,
                    stage,
                ),
                { userId },
            ),
            lookup(
                getDynamoDbTableStageName(
                    'ORGANIZATIONS',
                    organization,
                    stage,
                ),
                { organizationId },
            ),
            lookup(
                getDynamoDbTableStageName(
                    'ORGANIZATIONS_ACCESS_LIST',
                    organization,
                    stage,
                ),
                {
                    userId,
                    organizationId,
                },
            ),
        ]
    }

    private readIdentity(decoded: unknown): Identity {
        const token = decoded as Row | undefined
        const userId = token?.sub
        const exp = token?.exp

        if (
            !token
            || token.iss !== this.issuer
            || !this.issuer.startsWith('https://')
            || typeof userId !== 'string'
            || !userId.trim()
            || userId.endsWith('@clients')
            || token.gty === 'client-credentials'
            || typeof exp !== 'number'
            || !Number.isSafeInteger(exp * 1000)
            || exp * 1000 <= Date.now()
        )
            throw new Error('ACCOUNT_ADMISSION_DENIED')

        let identityKey: string

        try {
            identityKey = getAccountIdentityKey(this.issuer, userId)
        } catch {
            throw new Error('ACCOUNT_ADMISSION_DENIED')
        }

        return {
            userId,
            organizationId: personalOrganizationId(identityKey),
            expiresAt: exp * 1000,
            claims: token,
        }
    }

    private hasAccount(
        {
            userId,
            organizationId,
        }: AccountKeys,
        rows: Array<Row | undefined>,
    ): boolean {
        const [user, organization, membership] = rows

        if (
            !user
            && !organization
            && !membership
        )
            return false

        const binding = user?.standaloneAccount as Row | undefined
        const access = organization?.accessList as Row | undefined

        if (
            user?.userId !== userId
            || user.accountReconciliationOperation !== undefined
            || binding?.issuer !== this.issuer
            || binding.organizationId !== organizationId
            || !Array.isArray(user.organizations)
            || !user.organizations.includes(organizationId)
            || organization?.organizationId !== organizationId
            || organization.accountReconciliationOperation !== undefined
            || access?.[userId] !== 'owner'
            || membership?.userId !== userId
            || membership.organizationId !== organizationId
            || membership.accountReconciliationOperation !== undefined
            || membership.accessLevel !== 'owner'
        )
            throw new Error(ACCOUNT_SETUP_CONFLICT)

        return true
    }
}
