import { afterEach, describe, expect, it, vi } from 'vitest'
import {
    CodexAccountConnection,
    CodexStorageFullError,
} from './codexAccountConnection.ts'

const login = () => ({
    requestId: 'request-1',
    verificationUrl: 'https://auth.openai.com/codex/device',
    userCode: 'ABCD-1234',
    expiresAt: Date.now() + 60000,
})
const signal = () => new AbortController().signal
const connection = () => new CodexAccountConnection('https://localhost:8443', () => 'user-a', async () => 'lixpi-token')

afterEach(() => vi.unstubAllGlobals())

describe('Codex account connection', () => {
    it('starts and polls the account-scoped device login without browser credentials', async () => {
        const issued = login()
        const fetcher = vi.fn().mockResolvedValueOnce(Response.json(issued)).mockResolvedValueOnce(Response.json({ state: 'signed-in' }))
        vi.stubGlobal('fetch', fetcher)
        const client = connection()
        expect(await client.start(signal())).toEqual(issued)
        expect(await client.status(issued.requestId, signal())).toBe('signed-in')
        const [url, options] = fetcher.mock.calls[0]
        expect(String(url)).toBe('https://localhost:8443/api/browser-codex/sessions')
        expect(options).toMatchObject({
            method: 'POST',
            credentials: 'omit',
            redirect: 'error',
            headers: { Authorization: 'Bearer lixpi-token' },
        })
    })

    it('discards a device response containing an unexpected verification link', async () => {
        vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json({
            ...login(),
            verificationUrl: 'https://example.org/',
        })))
        await expect(connection().start(signal())).rejects.toThrow('invalid sign-in request')
    })

    it.each([502, 503, 504])('reports a sign-in poll returning %s as temporarily unavailable', async (status) => {
        vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(null, { status })))

        await expect(connection().status('request-1', signal())).resolves.toBe('unavailable')
    })

    it('distinguishes a network interruption from a missing session and a denied poll', async () => {
        vi.stubGlobal('fetch', vi.fn()
            .mockRejectedValueOnce(new TypeError('Failed to fetch'))
            .mockResolvedValueOnce(new Response(null, { status: 404 }))
            .mockResolvedValueOnce(new Response(null, { status: 401 })))
        const client = connection()

        await expect(client.status('request-1', signal())).resolves.toBe('unavailable')
        await expect(client.status('request-1', signal())).resolves.toBe('missing')
        await expect(client.status('request-1', signal())).rejects.toThrow('The Codex sign-in request failed.')
    })

    it('preserves the storage-full error on both start and poll', async () => {
        vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(null, { status: 507 })))
        const client = connection()

        await expect(client.start(signal())).rejects.toBeInstanceOf(CodexStorageFullError)
        await expect(client.status('request-1', signal())).rejects.toBeInstanceOf(CodexStorageFullError)
    })

    it('stops before sending the bearer if the Lixpi account changes', async () => {
        let user = 'user-a'
        const fetcher = vi.fn()
        vi.stubGlobal('fetch', fetcher)
        const client = new CodexAccountConnection('https://localhost:8443', () => user, async () => {
            user = 'user-b'

            return 'lixpi-token'
        })
        await expect(client.start(signal())).rejects.toThrow('Sign in to Lixpi')
        expect(fetcher).not.toHaveBeenCalled()
    })
})
