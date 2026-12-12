import { NATS_SUBJECTS } from '@lixpi/constants'
import { warn } from '@lixpi/debug-tools'

import {
    type ProviderRequestAuthorizationRequest,
    type ProviderRequestAuthorizationResult,
    type ProviderUsageRecordRequest,
    type ProviderUsageRecordResult,
    type ProviderRequestCompletionRequest,
    type ProviderRequestCompletionResult,
} from './provider-usage-contract.ts'

// Both subjects and JSON shapes must change with the paired responder repository.
const PROVIDER_USAGE_SUBJECTS = NATS_SUBJECTS.METRICS_SUBJECTS

export type ProviderUsageTransport = {
    request<Req = unknown, Res = unknown>(
        subject: string,
        data: Req,
        timeoutMs: number,
    ): Promise<Res>
}

export type ProviderUsageOptions = {
    enabled: boolean
    requestTimeoutMs: number
    denyRequestWhenAuthorizationUnavailable: boolean
}

export type ProviderUsageOutbox = {
    enqueueUsage(request: ProviderUsageRecordRequest): Promise<void>
    enqueueCompletion(request: ProviderRequestCompletionRequest): Promise<void>
}

const readFlag = (name: 'METRICS_ENABLED' | 'METRICS_FAIL_OPEN'): boolean => {
    const value = process.env[name]

    if (
        value === undefined
        || value === 'false'
    )
        return false

    if (value === 'true')
        return true

    throw new Error(`${name} must be true or false`)
}

const requireFailClosed = (
    enabled: boolean,
    denyWhenUnavailable: boolean,
): void => {
    if (
        enabled
        && denyWhenUnavailable !== true
    )
        throw new Error('Enabled provider usage reporting requires fail-closed authorization')
}

export const providerUsageOptionsFromEnv = (): ProviderUsageOptions => {
    const enabled = readFlag('METRICS_ENABLED')
    requireFailClosed(enabled, !readFlag('METRICS_FAIL_OPEN'))
    const requestTimeoutMs = Number(process.env.METRICS_REQUEST_TIMEOUT_MS ?? 3000)

    if (
        !Number.isSafeInteger(requestTimeoutMs)
        || requestTimeoutMs <= 0
        || requestTimeoutMs > 2147483647
    )
        throw new Error('METRICS_REQUEST_TIMEOUT_MS must be a positive integer within the timer range')

    return {
        enabled,
        requestTimeoutMs,
        denyRequestWhenAuthorizationUnavailable: true,
    }
}

const authorizationResult = (value: unknown): ProviderRequestAuthorizationResult => {
    if (
        !value
        || typeof value !== 'object'
    )
        throw new Error('Invalid authorization result')

    const result = value as Record<string, unknown>

    if (typeof result.authorized !== 'boolean')
        throw new Error('Invalid authorization decision')

    if (result.authorized) {
        if (
            typeof result.authorizationId !== 'string'
            || result.authorizationId.trim().length === 0
        )
            throw new Error('Missing authorization ID')

        return {
            authorized: true,
            authorizationId: result.authorizationId,
        }
    }

    const reason = result.reason === 'invalid_request'
        || result.reason === 'authorization_unavailable'
        ? result.reason
        : 'request_denied'

    return {
        authorized: false,
        reason,
    }
}

export class ProviderUsageClient {
    constructor(
        private readonly transport: ProviderUsageTransport,
        private readonly options: ProviderUsageOptions,
        private readonly outbox?: ProviderUsageOutbox,
    ) {
        requireFailClosed(options.enabled, options.denyRequestWhenAuthorizationUnavailable)
    }

    get enabled(): boolean {
        return this.options.enabled
    }

    async authorizeRequest(request: ProviderRequestAuthorizationRequest): Promise<ProviderRequestAuthorizationResult> {
        if (!this.options.enabled)
            return { authorized: true }

        try {
            const result = await this.transport.request<ProviderRequestAuthorizationRequest, unknown>(
                PROVIDER_USAGE_SUBJECTS.PROVIDER_REQUEST_AUTHORIZE,
                request,
                this.options.requestTimeoutMs,
            )

            return authorizationResult(result)
        } catch (error) {
            warn(
                '[ProviderUsage] request authorization unavailable',
                {
                    errorType: error instanceof Error ? error.name : 'UnknownError',
                },
            )

            return {
                authorized: false,
                reason: 'authorization_unavailable',
            }
        }
    }

    // Persist before delivery. Failure to persist must surface to the caller;
    // metrics delivery can retry without discarding the measured usage.
    async recordUsage(request: ProviderUsageRecordRequest): Promise<ProviderUsageRecordResult | undefined> {
        if (!this.options.enabled)
            return undefined

        await this.outbox?.enqueueUsage(request)

        try {
            const result = await this.transport.request<ProviderUsageRecordRequest, ProviderUsageRecordResult>(
                PROVIDER_USAGE_SUBJECTS.PROVIDER_USAGE_RECORD,
                request,
                this.options.requestTimeoutMs,
            )

            if (result?.recorded !== true)
                throw new Error('Usage was not acknowledged')

            return { recorded: true }
        } catch (error) {
            if (!this.outbox)
                throw error

            warn(`[ProviderUsage] usage recording queued (providerRequestId=${request.providerRequestId})`)

            return undefined
        }
    }

    async completeRequest(request: ProviderRequestCompletionRequest): Promise<void> {
        if (!this.options.enabled)
            return

        await this.outbox?.enqueueCompletion(request)

        try {
            const result = await this.transport.request<ProviderRequestCompletionRequest, ProviderRequestCompletionResult>(
                PROVIDER_USAGE_SUBJECTS.PROVIDER_REQUEST_COMPLETE,
                request,
                this.options.requestTimeoutMs,
            )

            if (!result?.completed)
                throw new Error('Reservation completion pending')
        } catch (error) {
            if (!this.outbox)
                throw error

            warn(`[ProviderUsage] request completion queued (authorizationId=${request.authorizationId})`)
        }
    }
}
