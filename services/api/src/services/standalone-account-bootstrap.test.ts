import {
    afterEach,
    describe,
    expect,
    it,
    vi,
} from 'vitest'
import {
    getAccountIdentityKey,
    getDynamoDbTableStageName,
} from '@lixpi/constants'
import {
    type default as DynamoDBService,
} from '@lixpi/dynamodb-service'
import {
    ACCOUNT_SETUP_CONFLICT,
    StandaloneAccountBootstrap,
} from './standalone-account-bootstrap.ts'
import { RunnerAccountIdentity } from './runner-account-identity.ts'
import { AccountRequestContext } from './account-request-context.ts'

const issuer = 'https://identity.example/'
const configuration = {
    ORG_NAME: 'acme',
    STAGE: 'test',
}
const claims = {
    iss: issuer,
    sub: 'auth0|human',
    exp: Math.floor(Date.now() / 1000) + 120,
}
const users = getDynamoDbTableStageName('USERS', configuration.ORG_NAME, configuration.STAGE)
const organizations = getDynamoDbTableStageName('ORGANIZATIONS', configuration.ORG_NAME, configuration.STAGE)
const memberships = getDynamoDbTableStageName('ORGANIZATIONS_ACCESS_LIST', configuration.ORG_NAME, configuration.STAGE)
type Row = Record<string, unknown>

const fixture = () => {
    const rows = new Map<string, Row>()
    const key = (table: string, record: Row): string => {
        const keys = table === users ? ['userId'] : table === organizations ? ['organizationId'] : ['userId', 'organizationId']

        return JSON.stringify([table, ...keys.map(name => record[name])])
    }
    const row = (table: string, record: Row): Row | undefined => rows.get(key(table, record))
    const save = (table: string, item: Row): void => void rows.set(key(table, item), structuredClone(item))
    const transactRead = vi.fn<DynamoDBService['transactRead']>(async ({ items }) => items.map(item => row(item.tableName, item.key)))
    let commits = 0
    const write = async ({ operations }: Parameters<DynamoDBService['transactWrite']>[0]) => {
        const inserts = operations.flatMap(operation => operation.type === 'put' ? [operation] : [])

        if (inserts.length !== operations.length)
            throw new Error('Expected only guarded inserts')

        for (const operation of inserts) {
            expect(operation.conditionExpression).toBe('attribute_not_exists(#partitionKey)')

            if (row(operation.tableName, operation.item))
                throw { name: 'ConditionalCheckFailedException' }
        }

        for (const operation of inserts)
            save(operation.tableName, operation.item)

        commits++

        return { $metadata: {} }
    }
    const transactWrite = vi.fn<DynamoDBService['transactWrite']>(write)
    const store = {
        transactRead,
        transactWrite,
    }

    return {
        bootstrap: new StandaloneAccountBootstrap(store, configuration, issuer),
        store,
        rows,
        row,
        save,
        write,
        commits: () => commits,
    }
}

const useStandaloneStore = (store: ReturnType<typeof fixture>['store']): void => {
    vi.stubEnv('ACCOUNT_ADMISSION_ENABLED', 'false')
    vi.stubEnv('MOCK_AUTH0', 'false')
    vi.stubEnv('AUTH0_DOMAIN', issuer)
    vi.stubEnv('ORG_NAME', configuration.ORG_NAME)
    vi.stubEnv('STAGE', configuration.STAGE)
    vi.stubGlobal('dynamoDBService', store)
}

afterEach(() => {
    vi.unstubAllEnvs()
    vi.unstubAllGlobals()
})

describe('standalone account bootstrap', () => {
    it('sets up the verified subject and its only owner membership in one transaction', async () => {
        const f = fixture()

        await f.bootstrap.ensureVerifiedAccount({
            ...claims,
            userId: 'forged-user',
            organizationId: 'foreign-org',
            name: 'Alex',
            email: 'unverified@example.test',
            picture: 'http://example.test/alex.png',
        })

        const user = f.row(users, { userId: claims.sub })
        const [organizationId] = user?.organizations as string[]
        expect(organizationId).not.toBe('foreign-org')
        expect(user).toMatchObject({
            standaloneAccount: {
                issuer,
                organizationId,
            },
            name: 'Alex',
            email: '',
            avatar: '',
            recentTags: [],
        })
        expect(f.row(organizations, { organizationId })).toMatchObject({
            name: 'Personal',
            accessList: { [claims.sub]: 'owner' },
        })
        expect(f.row(memberships, {
            userId: claims.sub,
            organizationId,
        })).toMatchObject({ accessLevel: 'owner' })
        expect(f.store.transactRead).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ items: [
            {
                tableName: users,
                key: { userId: claims.sub },
            },
            {
                tableName: organizations,
                key: { organizationId },
            },
            {
                tableName: memberships,
                key: {
                    userId: claims.sub,
                    organizationId,
                },
            },
        ] }))
        expect(f.store.transactWrite).toHaveBeenCalledOnce()
        expect(f.rows.size).toBe(3)
    })

    it('converges on one account on concurrent first sign-ins and preserves the existing profile on later requests', async () => {
        const f = fixture()
        await Promise.all([
            f.bootstrap.ensureVerifiedAccount({
                ...claims,
                email: 'verified@example.test',
                email_verified: true,
            }),
            f.bootstrap.ensureVerifiedAccount(claims),
        ])

        const before = structuredClone(f.rows)
        expect(f.commits()).toBe(1)
        expect(f.store.transactWrite).toHaveBeenCalledTimes(2)
        expect(f.row(users, { userId: claims.sub })).toMatchObject({ email: 'verified@example.test' })

        await f.bootstrap.ensureVerifiedAccount({
            ...claims,
            name: 'Different signed profile',
        })

        expect(f.rows).toEqual(before)
        expect(f.store.transactWrite).toHaveBeenCalledTimes(2)
    })

    it('recovers runner identity from a stored standalone subject and its original issuer', async () => {
        const f = fixture()
        await f.bootstrap.ensureVerifiedAccount(claims)
        useStandaloneStore(f.store)

        await expect(RunnerAccountIdentity.forStoredSubject(claims.sub)).resolves.toEqual(RunnerAccountIdentity.fromClaims(claims))
        await expect(RunnerAccountIdentity.forStoredSubject('foreign-user')).resolves.toBeUndefined()
        vi.stubEnv('AUTH0_DOMAIN', 'https://new-identity.example/')
        await expect(RunnerAccountIdentity.forStoredSubject(claims.sub)).resolves.toBeUndefined()
        expect(f.commits()).toBe(1)
    })

    it('resumes queued work only as the issuer-bound stored actor, never as hosted metadata or the caller', async () => {
        const f = fixture()
        await f.bootstrap.ensureVerifiedAccount(claims)
        f.save(users, {
            userId: 'auth0|hosted',
            organizations: ['hosted-org'],
        })
        useStandaloneStore(f.store)
        const hostedIssuer = 'https://hosted.example/'
        const staleHostedAccount = {
            identityKey: getAccountIdentityKey(
                hostedIssuer,
                claims.sub,
            ),
            issuer: hostedIssuer,
            subject: claims.sub,
            epoch: 3,
            personalOrganizationId: 'hosted-org',
            tokenExpiresAt: Date.now() + 60_000,
        }
        const caller = RunnerAccountIdentity.fromClaims({
            iss: issuer,
            sub: 'auth0|caller',
        })
        const resume = async (storedSubject: string) =>
            await RunnerAccountIdentity.run(
                caller,
                () => AccountRequestContext.resumeWork(
                    staleHostedAccount,
                    async () => RunnerAccountIdentity.current(),
                    storedSubject,
                ),
            )

        await expect(resume(claims.sub)).resolves.toEqual(RunnerAccountIdentity.fromClaims(claims))
        await expect(resume('auth0|hosted')).resolves.toBeUndefined()
        await expect(resume('auth0|unknown')).resolves.toBeUndefined()
        expect(f.commits()).toBe(1)
        expect(f.rows.size).toBe(4)
    })

    it('fails closed instead of running queued work while the account store is unavailable', async () => {
        const f = fixture()
        await f.bootstrap.ensureVerifiedAccount(claims)
        useStandaloneStore(f.store)
        f.store.transactRead.mockRejectedValueOnce(new Error('Account store unavailable'))
        const operation = vi.fn(async () => RunnerAccountIdentity.current())

        await expect(
            AccountRequestContext.resumeWork(
                undefined,
                operation,
                claims.sub,
            ),
        ).rejects.toThrow('Account store unavailable')
        expect(operation).not.toHaveBeenCalled()
        await expect(
            AccountRequestContext.resumeWork(
                undefined,
                operation,
                claims.sub,
            ),
        ).resolves.toEqual(RunnerAccountIdentity.fromClaims(claims))
    })

    it('recognizes a committed account when the write acknowledgement is lost', async () => {
        const f = fixture()
        f.store.transactWrite.mockImplementationOnce(async request => {
            await f.write(request)

            throw new Error('Lost acknowledgement')
        })

        await expect(f.bootstrap.ensureVerifiedAccount(claims)).resolves.toBeUndefined()
        expect(f.rows.size).toBe(3)
        expect(f.commits()).toBe(1)
    })

    it('preserves legacy accounts that have no issuer binding', async () => {
        const f = fixture()
        f.save(users, {
            userId: claims.sub,
            organizations: ['legacy-org'],
        })

        await expect(f.bootstrap.ensureVerifiedAccount(claims)).rejects.toThrow(ACCOUNT_SETUP_CONFLICT)
        expect(f.row(users, { userId: claims.sub })).toEqual({
            userId: claims.sub,
            organizations: ['legacy-org'],
        })
        expect(f.store.transactWrite).not.toHaveBeenCalled()
    })

    it('preserves accounts created under another issuer even when the subject matches', async () => {
        const f = fixture()
        await f.bootstrap.ensureVerifiedAccount(claims)
        const alternateIssuer = 'https://other-identity.example/'
        const alternate = new StandaloneAccountBootstrap(f.store, configuration, alternateIssuer)

        await expect(alternate.ensureVerifiedAccount({
            ...claims,
            iss: alternateIssuer,
        })).rejects.toThrow(ACCOUNT_SETUP_CONFLICT)
        expect(f.commits()).toBe(1)
        expect(f.rows.size).toBe(3)
    })

    it('preserves partial rows without restoring an owner grant', async () => {
        const f = fixture()
        await f.bootstrap.ensureVerifiedAccount(claims)

        const [organizationId] = f.row(users, { userId: claims.sub })?.organizations as string[]
        f.save(memberships, {
            userId: claims.sub,
            organizationId,
            accessLevel: 'viewer',
        })

        await expect(f.bootstrap.ensureVerifiedAccount(claims)).rejects.toThrow(ACCOUNT_SETUP_CONFLICT)
        expect(f.row(memberships, {
            userId: claims.sub,
            organizationId,
        })?.accessLevel).toBe('viewer')
        expect(f.commits()).toBe(1)
    })

    it.each([
        { exp: 0 },
        { exp: undefined },
        { iss: 'https://other.example/' },
        { sub: 'machine@clients' },
        { gty: 'client-credentials' },
    ])('rejects access tokens without current human identity claims (%o)', async overrides => {
        const f = fixture()

        await expect(f.bootstrap.ensureVerifiedAccount({
            ...claims,
            ...overrides,
        })).rejects.toThrow('ACCOUNT_ADMISSION_DENIED')
        expect(f.store.transactRead).not.toHaveBeenCalled()
        expect(f.store.transactWrite).not.toHaveBeenCalled()
    })
})
