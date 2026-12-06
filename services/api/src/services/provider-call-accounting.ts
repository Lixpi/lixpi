import { AsyncLocalStorage } from 'node:async_hooks'
import { randomUUID } from 'node:crypto'
import {
    type ProviderUsageClient,
    type MeasuredUsage,
} from '@lixpi/usage-reporter'
import { AccountRequestContext } from './account-request-context.ts'

export type ProviderUsageIdentity = {
    organizationId: string
    userId: string
    workspaceId?: string
}

export type ProviderCallOutcome = 'succeeded' | 'failed' | 'not-submitted'

export type ScopedProviderCall = {
    callId: string
    observe: (
        usage: MeasuredUsage,
        providerRequestId?: string,
    ) => void
    finish: (
        outcome: ProviderCallOutcome,
        status?: number,
    ) => Promise<void>
}

const definiteRejections = new Set([
    400,
    401,
    403,
    404,
    413,
    422,
    429,
])

// Infrastructure scope shared by chat, detached capabilities and auxiliary calls.
// Identity comes from the authorized caller, never from model-generated input.
export class ProviderCallAccounting {
    private static readonly identities = new AsyncLocalStorage<ProviderUsageIdentity>()
    private static client?: ProviderUsageClient
    private usage?: MeasuredUsage
    private providerRequestId: string
    private usageRecorded = false
    private readonly occurredAt = new Date().toISOString()

    private constructor(
        private readonly workflowId: string,
        private readonly model: string,
        private readonly identity: ProviderUsageIdentity | undefined,
        private readonly authorizationId: string | undefined,
    ) {
        this.providerRequestId = `auxiliary:${workflowId}`
    }

    static configure(client?: ProviderUsageClient): void {
        this.client = client
    }

    static async inScope<T>(
        identity: ProviderUsageIdentity,
        operation: () => Promise<T>,
    ): Promise<T> {
        return await this.identities.run(identity, operation)
    }

    static async run<T>(
        model: string,
        estimatedUnits: number,
        operation: (accounting: Pick<ScopedProviderCall, 'observe'>) => Promise<T>,
        identity = this.identities.getStore(),
    ): Promise<T> {
        const accounting = await this.begin(
            model,
            estimatedUnits,
            identity,
        )
        let outcome: ProviderCallOutcome = 'not-submitted'
        let status: number | undefined

        try {
            AccountRequestContext.assertActive()
            outcome = 'failed'
            const result = await operation(accounting)
            outcome = 'succeeded'

            return result
        } catch (error) {
            status = (error as { status?: number })?.status

            throw error
        } finally {
            await accounting.finish(outcome, status)
        }
    }

    static currentIdentity(): ProviderUsageIdentity | undefined {
        return this.identities.getStore()
    }

    static async begin(
        model: string,
        estimatedUnits: number,
        identity = this.currentIdentity(),
    ): Promise<ScopedProviderCall> {
        const client = this.client
        const workflowId = randomUUID()
        let authorizationId: string | undefined
        let accounting: ProviderCallAccounting | undefined
        let terminal = false
        const settle = AccountRequestContext.prepareCleanup(async () => await accounting?.settle(terminal))

        if (client?.enabled) {
            if (
                !identity?.organizationId
                || !identity.userId
            )
                throw new Error('ProviderUsage: auxiliary call has no usage identity')

            const authorization = await client.authorizeRequest({
                orgId: identity.organizationId,
                userId: identity.userId,
                workspaceId: identity.workspaceId,
                workflowId,
                model,
                modality: 'tokens',
                estimatedUnits,
            })

            if (
                !authorization.authorized
                || !authorization.authorizationId
            )
                throw new Error('ProviderUsage: auxiliary call was not authorized')

            authorizationId = authorization.authorizationId
        }

        accounting = new ProviderCallAccounting(
            workflowId,
            model,
            identity,
            authorizationId,
        )

        const authorizedCall = accounting

        return {
            callId: workflowId,
            observe: (usage, requestId) => authorizedCall.observe(usage, requestId),
            finish: async (outcome, status) => {
                const rejected = outcome === 'not-submitted'
                    || (!authorizedCall.usage && status !== undefined && definiteRejections.has(status))

                if (rejected)
                    authorizedCall.observe({
                        promptTokens: 0,
                        completionTokens: 0,
                    })

                terminal = rejected || outcome === 'succeeded'
                await settle()
            },
        }
    }

    observe(
        usage: MeasuredUsage,
        providerRequestId?: string,
    ): void {
        this.usage = {
            ...this.usage,
            ...usage,
        }

        if (providerRequestId)
            this.providerRequestId = providerRequestId
    }

    private async settle(terminal: boolean): Promise<void> {
        const client = ProviderCallAccounting.client

        if (
            !client?.enabled
            || !this.identity
            || !this.authorizationId
            || !this.usage
        )
            return

        if (!this.usageRecorded) {
            await client.recordUsage({
                providerRequestId: this.providerRequestId,
                authorizationId: this.authorizationId,
                orgId: this.identity.organizationId,
                userId: this.identity.userId,
                workspaceId: this.identity.workspaceId,
                workflowId: this.workflowId,
                workflowSeq: 1,
                model: this.model,
                modality: 'tokens',
                measuringUnit: 'tokens',
                usage: this.usage,
                occurredAt: this.occurredAt,
            })
            this.usageRecorded = true
        }

        if (!terminal)
            return

        await client.completeRequest({
            authorizationId: this.authorizationId,
            orgId: this.identity.organizationId,
            userId: this.identity.userId,
            workflowId: this.workflowId,
            providerRequestIds: [this.providerRequestId],
        })
    }
}
