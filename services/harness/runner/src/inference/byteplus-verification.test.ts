import {
    describe,
    expect,
    it,
    vi,
} from 'vitest'
import { BytePlusVerificationAdapter } from './byteplus-verification.ts'

const environment = {
    ARK_API_KEY: 'test-runner-key',
    BYTEPLUS_IDENTITY_VERIFICATION_SESSION_URL: 'https://provider.example/start',
    BYTEPLUS_IDENTITY_VERIFICATION_EXCHANGE_URL: 'https://provider.example/exchange',
    BYTEPLUS_PROJECT_NAME: 'runner-project',
}
const callbackUrl = 'https://api.example/api/provider-verification/byteplus/callback?state=encoded.signature'

describe('BytePlusVerificationAdapter', () => {
    it('sends only the signed callback or the result token to the configured runner endpoints', async () => {
        const request = vi.fn<typeof fetch>()
            .mockResolvedValueOnce(Response.json({
                h5_link: 'https://verification.example/session',
                byted_token: 'provider-token',
                expires_at: 1_800_000_000,
            }))
            .mockResolvedValueOnce(Response.json({
                subject_handle: 'asset-handle',
                expires_at: 1_900_000_000,
                unrelated: 'provider response data',
            }))
        const adapter = new BytePlusVerificationAdapter(environment, request)
        const { signal } = new AbortController()

        expect(adapter.configured).toBe(true)
        await expect(adapter.start({ callbackUrl }, signal)).resolves.toEqual({
            status: 'completed',
            verificationUrl: 'https://verification.example/session',
            providerSessionToken: 'provider-token',
            expiresAt: 1_800_000_000,
        })
        await expect(adapter.exchange({ resultToken: 'provider-token' }, signal)).resolves.toEqual({
            status: 'completed',
            subjectHandle: 'asset-handle',
            expiresAt: 1_900_000_000,
        })
        const headers = {
            authorization: 'Bearer test-runner-key',
            'content-type': 'application/json',
        }
        expect(request).toHaveBeenNthCalledWith(1, environment.BYTEPLUS_IDENTITY_VERIFICATION_SESSION_URL, {
            method: 'POST',
            headers,
            body: JSON.stringify({
                callback_url: callbackUrl,
                project_name: 'runner-project',
            }),
            redirect: 'error',
            signal,
        })
        expect(request).toHaveBeenNthCalledWith(2, environment.BYTEPLUS_IDENTITY_VERIFICATION_EXCHANGE_URL, {
            method: 'POST',
            headers,
            body: JSON.stringify({
                byted_token: 'provider-token',
                project_name: 'runner-project',
            }),
            redirect: 'error',
            signal,
        })
    })

    it('rejects malformed authority inputs and aborted work before reaching the provider', async () => {
        const request = vi.fn<typeof fetch>()
        const adapter = new BytePlusVerificationAdapter(environment, request)
        const cancellation = new AbortController()

        await expect(adapter.start({ callbackUrl: 'https://api.example/other?state=encoded.signature' }, cancellation.signal))
            .resolves.toEqual({ status: 'invalid-input' })
        await expect(adapter.exchange({ resultToken: 'x'.repeat(4097) }, cancellation.signal))
            .resolves.toEqual({ status: 'invalid-input' })
        cancellation.abort(new Error('cancelled'))
        await expect(adapter.start({ callbackUrl }, cancellation.signal)).rejects.toThrow('cancelled')
        expect(request).not.toHaveBeenCalled()
    })

    it('preserves configured protocol errors while dropping provider messages', async () => {
        const request = vi.fn<typeof fetch>().mockResolvedValue(Response.json({
            error: {
                code: 'InvalidParameter',
                message: 'provider response details',
            },
        }, { status: 400 }))
        const adapter = new BytePlusVerificationAdapter(environment, request)

        await expect(adapter.exchange({ resultToken: 'token' }, new AbortController().signal))
            .resolves.toEqual({
                status: 'failed',
                detail: 'InvalidParameter',
            })
    })
})
