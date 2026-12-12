import { AsyncLocalStorage } from 'node:async_hooks'
import { getAccountIdentityKey } from '@lixpi/constants'
import {
    ACCOUNT_SETUP_CONFLICT,
    StandaloneAccountBootstrap,
} from './standalone-account-bootstrap.ts'

export type VerifiedRunnerAccount = {
    subject: string
    identityKey: string
}

// Runner enrollment identifies a verified account independently of hosted
// admission and its revocation scope.
export class RunnerAccountIdentity {
    private static readonly execution = new AsyncLocalStorage<VerifiedRunnerAccount | undefined>()

    static fromClaims(decoded: Record<string, unknown> | undefined): VerifiedRunnerAccount | undefined {
        if (
            typeof decoded?.iss !== 'string'
            || typeof decoded.sub !== 'string'
        )
            return undefined

        try {
            return {
                subject: decoded.sub,
                identityKey: getAccountIdentityKey(decoded.iss, decoded.sub),
            }
        } catch {
            return undefined
        }
    }

    static current(subject?: string): VerifiedRunnerAccount | undefined {
        const identity = this.execution.getStore()

        return subject === undefined
            || identity?.subject === subject
            ? identity
            : undefined
    }

    static run<T>(
        identity: VerifiedRunnerAccount | undefined,
        operation: () => T,
    ): T {
        return this.execution.run(identity ? {
            subject: identity.subject,
            identityKey: identity.identityKey,
        } : undefined, operation)
    }

    // This accepts an API-owned subject from a loaded durable work record.
    // Standalone real authentication binds the subject to its issuer in storage.
    static async forStoredSubject(subject: string): Promise<VerifiedRunnerAccount | undefined> {
        if (
            typeof subject !== 'string'
            || !subject
        )
            return undefined

        const current = this.current(subject)

        if (
            current
            || process.env.ACCOUNT_ADMISSION_ENABLED === 'true'
        )
            return current

        if (process.env.MOCK_AUTH0 === 'true') {
            if (
                process.env.ENVIRONMENT !== 'local'
                || !process.env.MOCK_AUTH0_DOMAIN
                || subject !== 'local|test-user-001'
            )
                return undefined

            return this.fromClaims({
                iss: `http://${process.env.MOCK_AUTH0_DOMAIN}/`,
                sub: subject,
            })
        }

        const authDomain = process.env.AUTH0_DOMAIN?.replace(/\/+$/, '')

        if (
            !authDomain?.startsWith('https://')
            || !globalThis.dynamoDBService
        )
            return undefined

        const issuer = `${authDomain}/`
        const identity = this.fromClaims({
            iss: issuer,
            sub: subject,
        })

        if (!identity)
            return undefined

        try {
            const account = new StandaloneAccountBootstrap(
                globalThis.dynamoDBService,
                process.env,
                issuer,
            )

            return (await account.hasExistingAccount(subject)) ? identity : undefined
        } catch (error) {
            if (
                error instanceof Error
                && error.message === ACCOUNT_SETUP_CONFLICT
            )
                return undefined

            throw error
        }
    }
}
