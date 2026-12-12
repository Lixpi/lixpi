import { readFileSync } from 'node:fs'

import {
    afterEach,
    beforeEach,
    describe,
    expect,
    it,
    vi,
} from 'vitest'

import {
    ProviderUsageClient,
    providerUsageOptionsFromEnv,
    type ProviderUsageOptions,
    type ProviderUsageTransport,
} from './provider-usage-client.ts'
import {
    PROVIDER_USAGE_CONTRACT_VERSION,
    type ProviderRequestAuthorizationRequest,
    type ProviderRequestAuthorizationResult,
    type ProviderUsageRecordRequest,
    type ProviderUsageRecordResult,
    type ProviderRequestCompletionRequest,
    type ProviderRequestCompletionResult,
} from './provider-usage-contract.ts'

type ProviderUsageContractFixture = {
    version: number
    authorizationRequest: ProviderRequestAuthorizationRequest
    authorizationResult: ProviderRequestAuthorizationResult
    usageRecordRequest: ProviderUsageRecordRequest
    usageRecordResult: ProviderUsageRecordResult
    completionRequest: ProviderRequestCompletionRequest
    completionResult: ProviderRequestCompletionResult
}

const providerUsageContractFixture = JSON.parse(readFileSync(
    new URL('./provider-usage-contract.fixture.json', import.meta.url),
    'utf8',
)) as ProviderUsageContractFixture

const stubTransport = (request: ProviderUsageTransport['request'] = vi.fn()): ProviderUsageTransport => ({ request })

const options = (overrides: Partial<ProviderUsageOptions> = {}): ProviderUsageOptions => ({
    enabled: true,
    requestTimeoutMs: 3000,
    denyRequestWhenAuthorizationUnavailable: true,
    ...overrides,
})

const authorizationRequest: ProviderRequestAuthorizationRequest = {
    orgId: 'org_1',
    userId: 'usr_1',
    workflowId: 'wf_1',
    model: 'OpenAI:gpt-5',
    modality: 'tokens',
    estimatedUnits: 0,
}

const usageRecord: ProviderUsageRecordRequest = {
    providerRequestId: 'req_1',
    authorizationId: 'auth_1',
    orgId: 'org_1',
    userId: 'usr_1',
    workflowId: 'wf_1',
    workflowSeq: 1,
    model: 'OpenAI:gpt-5',
    modality: 'tokens',
    measuringUnit: 'tokens',
    usage: {
        promptTokens: 100,
        completionTokens: 50,
    },
    occurredAt: '2026-01-01T00:00:00.000Z',
}

const fixtureAuthorizationRequest: ProviderRequestAuthorizationRequest = {
    orgId: 'org_1',
    userId: 'usr_1',
    workspaceId: 'workspace_1',
    workflowId: 'workflow_1',
    model: 'OpenAI:gpt-5',
    modality: 'tokens',
    estimatedUnits: 1200,
}

const fixtureAuthorizationResult: ProviderRequestAuthorizationResult = {
    authorized: true,
    authorizationId: 'authorization_1',
}

const fixtureUsageRecordRequest: ProviderUsageRecordRequest = {
    providerRequestId: 'provider_request_1',
    authorizationId: 'authorization_1',
    orgId: 'org_1',
    userId: 'usr_1',
    workspaceId: 'workspace_1',
    workflowId: 'workflow_1',
    workflowSeq: 1,
    model: 'OpenAI:gpt-5',
    modality: 'tokens',
    measuringUnit: 'tokens',
    usage: {
        promptTokens: 800,
        completionTokens: 400,
        cachedTokens: 100,
        reasoningTokens: 50,
    },
    occurredAt: '2026-01-01T00:00:00Z',
}

const fixtureUsageRecordResult: ProviderUsageRecordResult = { recorded: true }
const fixtureCompletionRequest: ProviderRequestCompletionRequest = {
    authorizationId: 'authorization_1',
    orgId: 'org_1',
    userId: 'usr_1',
    workflowId: 'workflow_1',
    providerRequestIds: ['provider_request_1'],
}
const fixtureCompletionResult: ProviderRequestCompletionResult = { completed: true }

let consoleWarnSpy: ReturnType<typeof vi.spyOn> | null = null

beforeEach(() => void (consoleWarnSpy = vi.spyOn(
    console,
    'warn',
).mockImplementation(() => undefined)))

afterEach(() => {
    consoleWarnSpy?.mockRestore()
    consoleWarnSpy = null
})

describe('provider usage environment policy', () => {
    beforeEach(() => {
        vi.stubEnv('ENVIRONMENT', 'production')
        vi.stubEnv('METRICS_ENABLED', 'true')
        vi.stubEnv('METRICS_FAIL_OPEN', undefined)
        vi.stubEnv('METRICS_REQUEST_TIMEOUT_MS', undefined)
    })

    afterEach(() => void vi.unstubAllEnvs())

    it('enables hosted metering with a finite default timeout and fail-closed authorization', async () => {
        const configured = providerUsageOptionsFromEnv()
        expect(configured).toEqual({
            enabled: true,
            requestTimeoutMs: 3000,
            denyRequestWhenAuthorizationUnavailable: true,
        })
        const request = vi.fn().mockRejectedValue(new Error('unavailable'))
        await expect(new ProviderUsageClient(stubTransport(request), configured).authorizeRequest(authorizationRequest)).resolves.toEqual({
            authorized: false,
            reason: 'authorization_unavailable',
        })
    })

    it.each([undefined, 'false'])('disables usage reporting in a nonlocal environment when not opted in (%s)', enabled => {
        vi.stubEnv('METRICS_ENABLED', enabled)

        expect(providerUsageOptionsFromEnv().enabled).toBe(false)
    })

    it.each(['local', 'production'])('rejects enabled fail-open usage reporting in %s', environment => {
        vi.stubEnv('ENVIRONMENT', environment)

        vi.stubEnv('METRICS_FAIL_OPEN', 'true')
        expect(providerUsageOptionsFromEnv).toThrow('requires fail-closed authorization')
    })

    it.each(['', 'TRUE', 'flase'])('rejects malformed usage reporting flags (%s)', value => {
        vi.stubEnv('METRICS_ENABLED', value)
        expect(providerUsageOptionsFromEnv).toThrow('METRICS_ENABLED must be true or false')
        vi.stubEnv('METRICS_ENABLED', 'true')
        vi.stubEnv('METRICS_FAIL_OPEN', value)
        expect(providerUsageOptionsFromEnv).toThrow('METRICS_FAIL_OPEN must be true or false')
    })

    it.each(['', '0', '-1', '1.5', 'invalid', 'Infinity', '2147483648'])('rejects an invalid request timeout (%s)', timeout => {
        vi.stubEnv('METRICS_REQUEST_TIMEOUT_MS', timeout)
        expect(providerUsageOptionsFromEnv).toThrow('METRICS_REQUEST_TIMEOUT_MS')
    })

    it('accepts a configured positive integer timeout', () => {
        vi.stubEnv('METRICS_REQUEST_TIMEOUT_MS', '4500')
        expect(providerUsageOptionsFromEnv().requestTimeoutMs).toBe(4500)
    })
})

describe('provider usage contract fixture', () => {
    it('matches the TypeScript request and result bytes', () => {
        expect(providerUsageContractFixture.version).toBe(PROVIDER_USAGE_CONTRACT_VERSION)
        expect(JSON.stringify(providerUsageContractFixture.authorizationRequest)).toBe(JSON.stringify(fixtureAuthorizationRequest))
        expect(JSON.stringify(providerUsageContractFixture.authorizationResult)).toBe(JSON.stringify(fixtureAuthorizationResult))
        expect(JSON.stringify(providerUsageContractFixture.usageRecordRequest)).toBe(JSON.stringify(fixtureUsageRecordRequest))
        expect(JSON.stringify(providerUsageContractFixture.usageRecordResult)).toBe(JSON.stringify(fixtureUsageRecordResult))
        expect(JSON.stringify(providerUsageContractFixture.completionRequest)).toBe(JSON.stringify(fixtureCompletionRequest))
        expect(JSON.stringify(providerUsageContractFixture.completionResult)).toBe(JSON.stringify(fixtureCompletionResult))
    })
})

describe('ProviderUsageClient.authorizeRequest', () => {
    it('authorizes locally without a request when integration is disabled', async () => {
        const request = vi.fn()
        const response = await new ProviderUsageClient(
            stubTransport(request),
            options({ enabled: false }),
        ).authorizeRequest(authorizationRequest)

        expect(response).toEqual({ authorized: true })
        expect(request).not.toHaveBeenCalled()
    })

    it('uses the neutral authorization subject and reduced response', async () => {
        const request = vi.fn().mockResolvedValue({
            authorized: true,
            authorizationId: 'auth_1',
            internalPolicy: 'synthetic-private-policy',
            internalContext: { private: true },
        })
        const response = await new ProviderUsageClient(
            stubTransport(request),
            options(),
        ).authorizeRequest(authorizationRequest)

        expect(request).toHaveBeenCalledWith(
            'metrics.provider.request.authorize',
            authorizationRequest,
            3000,
        )
        expect(response).toEqual({
            authorized: true,
            authorizationId: 'auth_1',
        })
        expect('internalContext' in response).toBe(false)
        expect('internalPolicy' in response).toBe(false)
    })

    it.each(['request_denied', 'invalid_request', 'authorization_unavailable'] as const)('preserves the public responder reason %s', async reason => {
        const request = vi.fn().mockResolvedValue({
            authorized: false,
            reason,
            privateDetail: 'not public',
        })
        const response = await new ProviderUsageClient(stubTransport(request), options()).authorizeRequest(authorizationRequest)

        expect(response).toEqual({
            authorized: false,
            reason,
        })
    })

    it('reduces unknown private denial reasons to request_denied', async () => {
        const request = vi.fn().mockResolvedValue({
            authorized: false,
            reason: 'private-policy-detail',
        })
        const response = await new ProviderUsageClient(stubTransport(request), options()).authorizeRequest(authorizationRequest)

        expect(response).toEqual({
            authorized: false,
            reason: 'request_denied',
        })
    })

    it('fails closed with a neutral reason when authorization is unavailable', async () => {
        const request = vi.fn().mockRejectedValue(new Error('timeout'))
        const response = await new ProviderUsageClient(
            stubTransport(request),
            options(),
        ).authorizeRequest(authorizationRequest)

        expect(response).toEqual({
            authorized: false,
            reason: 'authorization_unavailable',
        })
    })

    it('rejects fail-open options when a caller constructs an enabled client directly', () => {
        expect(() => new ProviderUsageClient(
            stubTransport(),
            options({ denyRequestWhenAuthorizationUnavailable: false }),
        )).toThrow('requires fail-closed authorization')
    })

    it.each([undefined, '', ' ', 1])('denies positive replies that lack a usable authorization ID (%s)', async authorizationId => {
        const request = vi.fn().mockResolvedValue({
            authorized: true,
            authorizationId,
        })
        const response = await new ProviderUsageClient(stubTransport(request), options()).authorizeRequest(authorizationRequest)

        expect(response).toEqual({
            authorized: false,
            reason: 'authorization_unavailable',
        })
    })
})

describe('durable usage delivery', () => {
    it('persists usage before the first delivery attempt and surfaces persistence failure', async () => {
        const request = vi.fn().mockResolvedValue({ recorded: true })
        const enqueueUsage = vi.fn().mockRejectedValueOnce(new Error('disk unavailable')).mockResolvedValue(undefined)
        const client = new ProviderUsageClient(stubTransport(request), options(), {
            enqueueUsage,
            enqueueCompletion: vi.fn(),
        })
        await expect(client.recordUsage(usageRecord)).rejects.toThrow('disk unavailable')
        expect(request).not.toHaveBeenCalled()
        await expect(client.recordUsage(usageRecord)).resolves.toEqual({ recorded: true })
        expect(enqueueUsage.mock.invocationCallOrder[1]).toBeLessThan(request.mock.invocationCallOrder[0])
    })

    it('keeps measured usage queued when the responder is unavailable', async () => {
        const request = vi.fn().mockRejectedValue(new Error('nats down'))
        const enqueueUsage = vi.fn().mockResolvedValue(undefined)
        const client = new ProviderUsageClient(stubTransport(request), options(), {
            enqueueUsage,
            enqueueCompletion: vi.fn(),
        })

        await expect(client.recordUsage(usageRecord)).resolves.toBeUndefined()
        expect(enqueueUsage).toHaveBeenCalledWith(usageRecord)
    })

    it('keeps completion queued when usage has not reached the responder yet', async () => {
        const completion = {
            authorizationId: 'auth_1',
            orgId: 'org_1',
            userId: 'usr_1',
            workflowId: 'wf_1',
            providerRequestIds: ['req_1'],
        }
        const enqueueCompletion = vi.fn().mockResolvedValue(undefined)
        const client = new ProviderUsageClient(stubTransport(vi.fn().mockResolvedValue({ completed: false })), options(), {
            enqueueUsage: vi.fn(),
            enqueueCompletion,
        })
        await client.completeRequest(completion)
        expect(enqueueCompletion).toHaveBeenCalledWith(completion)
    })
})

describe('ProviderUsageClient.recordUsage', () => {
    it('does not send a record when integration is disabled', async () => {
        const request = vi.fn()
        const response = await new ProviderUsageClient(
            stubTransport(request),
            options({ enabled: false }),
        ).recordUsage(usageRecord)

        expect(response).toBeUndefined()
        expect(request).not.toHaveBeenCalled()
    })

    it('uses the neutral recording subject and accepts only an acknowledgement', async () => {
        const request = vi.fn().mockResolvedValue({
            recorded: true,
            transferId: 'private-transfer',
        })
        const response = await new ProviderUsageClient(
            stubTransport(request),
            options(),
        ).recordUsage(usageRecord)

        expect(request).toHaveBeenCalledWith(
            'metrics.provider.usage.record',
            usageRecord,
            3000,
        )
        expect(response).toEqual({ recorded: true })
        expect('transferId' in response!).toBe(false)
    })

    it('surfaces a delivery failure when no outbox recorded the measurement', async () => {
        const request = vi.fn().mockRejectedValue(new Error('nats down'))
        const client = new ProviderUsageClient(
            stubTransport(request),
            options(),
        )

        await expect(client.recordUsage(usageRecord)).rejects.toThrow('nats down')
    })
})
