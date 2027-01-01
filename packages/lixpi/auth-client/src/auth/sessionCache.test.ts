import {
    afterEach,
    beforeEach,
    describe,
    expect,
    it,
    vi,
} from 'vitest'

import { createAuthClient } from '../authClient.ts'
import {
    type AuthSessionCache,
} from './types.ts'

const hostedDomain = 'tenant.us.auth0.com'
const localDomain = 'https://local-auth.lixpi.test'
const origin = window.location.origin
const config = {
    audience: 'https://api.lixpi.test',
    clientId: 'desktop-session-test',
    domain: hostedDomain,
    logoutReturnTo: origin,
    redirectUri: origin,
}

const createMemoryCache = () => {
    const entries = new Map<string, string>()
    const cache: AuthSessionCache = {
        get: async key => entries.get(key) ?? null,
        set: async (
            key,
            value,
        ) => void entries.set(key, value),
        remove: async key => void entries.delete(key),
        keys: async () => [...entries.keys()],
    }

    return {
        cache,
        entries,
    }
}

const makeToken = (claims: object): string => {
    const encode = (value: object): string => Buffer.from(JSON.stringify(value)).toString('base64url')
    const header = encode({ alg: 'RS256' })

    return `${header}.${encode(claims)}.synthetic-signature`
}

const makeHostedResponse = (
    accessToken: string,
    nonce?: string,
): Response => {
    const now = Math.floor(Date.now() / 1000)

    return Response.json({
        access_token: accessToken,
        expires_in: 3600,
        id_token: makeToken({
            iss: `https://${hostedDomain}/`,
            aud: config.clientId,
            sub: 'auth0|desktop-test',
            exp: now + 3600,
            iat: now,
            nonce,
        }),
        refresh_token: 'synthetic-refresh-token',
        token_type: 'Bearer',
    })
}

const makeLocalToken = (expiresIn: number): string => makeToken({
    sub: 'local|test-user-001',
    exp: Math.floor(Date.now() / 1000) + expiresIn,
})

const captureLocalRefreshFrame = () => {
    const append = vi.spyOn(document.body, 'appendChild').mockImplementation(node => node)

    return async (): Promise<HTMLIFrameElement> => {
        await vi.waitFor(() => expect(append).toHaveBeenCalledOnce())

        return append.mock.calls[0][0] as HTMLIFrameElement
    }
}

const finishLocalRefresh = (
    frame: HTMLIFrameElement,
    token: string,
): void => {
    Object.defineProperty(frame, 'contentWindow', {
        value: { location: new URL(`/#access_token=${token}`, origin) },
    })
    frame.dispatchEvent(new Event('load'))
}

const freshBrowserStorage = (): void => {
    localStorage.clear()
    sessionStorage.clear()
    document.cookie = `auth0.${config.clientId}.is.authenticated=; Max-Age=0; path=/`
    document.cookie = `_legacy_auth0.${config.clientId}.is.authenticated=; Max-Age=0; path=/`
}

beforeEach(() => {
    window.history.replaceState({}, '', '/')
    freshBrowserStorage()
    vi.spyOn(window.location, 'assign').mockImplementation(() => {})
    vi.spyOn(window.location, 'href', 'set').mockImplementation(() => {})
    vi.spyOn(window, 'fetch').mockRejectedValue(new Error('Unexpected network request'))
})

afterEach(() => {
    vi.restoreAllMocks()
    freshBrowserStorage()
    document.body.replaceChildren()
})

describe('persistent authentication cache', () => {
    it('restores hosted sign-in, renews through the SDK, and clears only its own scope at logout', async () => {
        const {
            cache,
            entries,
        } = createMemoryCache()
        const auth = {
            ...config,
            sessionCache: cache,
        }
        const freshClient = () => createAuthClient({ auth })

        const signingIn = freshClient()
        await signingIn.init()
        await signingIn.login()
        const authorize = new URL(vi.mocked(window.location.assign).mock.calls[0][0])
        expect(entries.size).toBe(0)
        const token = makeToken({
            sub: 'auth0|desktop-test',
            jti: 'initial',
        })
        vi.mocked(window.fetch).mockResolvedValueOnce(
            makeHostedResponse(token, authorize.searchParams.get('nonce')!),
        )
        const callback = new URLSearchParams({
            code: 'synthetic-code',
            state: authorize.searchParams.get('state')!,
        })
        window.history.replaceState({}, '', `/?${callback}`)
        await expect(freshClient().initializeSession()).resolves.toMatchObject({ accessToken: token })
        expect(window.location.search).toBe('')
        expect(localStorage.length).toBe(0)
        expect(entries.size).toBeGreaterThan(0)

        for (const value of entries.values()) {
            expect(typeof value).toBe('string')
            expect(value).not.toContain('synthetic-code')
        }

        freshBrowserStorage()
        vi.mocked(window.fetch).mockClear()
        const restarted = freshClient()
        const session = await restarted.initializeSession()
        expect(session).toMatchObject({
            userId: 'auth0|desktop-test',
            accessToken: token,
        })
        expect(window.fetch).not.toHaveBeenCalled()

        const renewed = makeToken({
            sub: 'auth0|desktop-test',
            jti: 'renewed',
        })
        vi.mocked(window.fetch).mockResolvedValueOnce(makeHostedResponse(renewed))
        await expect(session?.refreshToken()).resolves.toBe(renewed)
        expect(String(vi.mocked(window.fetch).mock.calls[0][1]?.body)).toContain('grant_type=refresh_token')
        freshBrowserStorage()
        await expect(freshClient().initializeSession()).resolves.toMatchObject({ accessToken: renewed })

        const unrelated = 'lixpi-auth:v1:["auth0","different.us.auth0.com","client","audience"]:other'
        await cache.set(unrelated, 'another-session')
        await restarted.logout()
        expect([...entries.keys()]).toEqual([unrelated])
        freshBrowserStorage()
        await expect(freshClient().initializeSession()).resolves.toBeNull()
        expect(window.fetch).toHaveBeenCalledOnce()
    })

    it('restores LocalAuth0 sign-in, persists a refreshed token, and clears it on logout', async () => {
        const {
            cache,
            entries,
        } = createMemoryCache()
        const auth = {
            ...config,
            sessionCache: cache,
            mock: {
                enabled: true,
                domain: localDomain,
            },
        }
        const freshClient = () => createAuthClient({ auth })
        const signingIn = freshClient()
        await signingIn.init()
        await signingIn.login()
        const navigate = vi.spyOn(window.location, 'href', 'set')
        const authorize = new URL(navigate.mock.calls[0][0])
        expect(entries.size).toBe(0)
        const token = makeLocalToken(3600)
        window.history.replaceState({}, '', `/#access_token=${token}&state=${authorize.searchParams.get('state')}`)
        await expect(freshClient().initializeSession()).resolves.toMatchObject({ accessToken: token })
        expect(window.location.hash).toBe('')
        expect(localStorage.length).toBe(0)
        expect([...entries.values()]).toEqual([token])

        freshBrowserStorage()
        const restarted = freshClient()
        const session = await restarted.initializeSession()
        expect(session).toMatchObject({
            userId: 'local|test-user-001',
            accessToken: token,
        })

        const renewed = makeLocalToken(7200)
        const readFrame = captureLocalRefreshFrame()
        const refresh = session?.refreshToken()
        finishLocalRefresh(
            await readFrame(),
            renewed,
        )
        await expect(refresh).resolves.toBe(renewed)
        expect([...entries.values()]).toEqual([renewed])

        freshBrowserStorage()
        await expect(freshClient().initializeSession()).resolves.toMatchObject({ accessToken: renewed })
        await restarted.logout()
        expect(entries.size).toBe(0)
        freshBrowserStorage()
        await expect(freshClient().initializeSession()).resolves.toBeNull()
        expect(window.fetch).not.toHaveBeenCalled()
    })

    it('does not restore a LocalAuth0 session when a pending refresh completes after local cleanup', async () => {
        const {
            cache,
            entries,
        } = createMemoryCache()
        const auth = {
            ...config,
            sessionCache: cache,
            mock: {
                enabled: true,
                domain: localDomain,
            },
        }
        const client = createAuthClient({ auth })
        const token = makeLocalToken(3600)
        window.history.replaceState({}, '', `/#access_token=${token}`)
        const session = await client.initializeSession()
        expect(session).toMatchObject({ accessToken: token })

        const readFrame = captureLocalRefreshFrame()
        const refresh = session?.refreshToken()
        const frame = await readFrame()
        await client.clearSession()
        finishLocalRefresh(
            frame,
            makeLocalToken(7200),
        )

        await expect(refresh).resolves.toBe(false)
        expect(entries.size).toBe(0)
        expect(client.authStore.getMeta('isAuthenticated')).toBe(false)
        await expect(createAuthClient({ auth }).initializeSession()).resolves.toBeNull()
    })
})
