// @vitest-environment happy-dom
import {
    afterEach,
    beforeEach,
    expect,
    it,
    vi,
} from 'vitest'
import { createAuthClient } from '@lixpi/auth-client'
import { DocumentationAuth } from './auth.ts'

const client = vi.hoisted(() => ({
    getTokenSilently: vi.fn(),
    init: vi.fn(),
    login: vi.fn(),
    logout: vi.fn(),
}))

vi.mock('@lixpi/auth-client', () => ({
    createAuthClient: vi.fn(() => client),
}))

const createToken = (lifetime: number): string => {
    const body = JSON.stringify({
        exp: (Date.now() + lifetime) / 1000,
        sub: 'account',
    })

    return `header.${btoa(body).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '')}.signature`
}

beforeEach(() => {
    vi.resetAllMocks()
    vi.stubEnv('VITE_AUTH0_DOMAIN', 'auth.example.test')
    vi.stubEnv('VITE_AUTH0_AUDIENCE', 'https://api.example.test')
    vi.stubEnv('VITE_AUTH0_CLIENT_ID', 'client')
    vi.stubEnv('VITE_MOCK_AUTH', 'false')
    client.getTokenSilently.mockResolvedValue(false)
})

afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllEnvs()
})

it('keeps documentation available with no configured identity provider', async () => {
    vi.stubEnv('VITE_AUTH0_CLIENT_ID', '')
    const auth = new DocumentationAuth()

    await auth.initialize()

    expect(createAuthClient).not.toHaveBeenCalled()
    expect(auth.isSignedIn()).toBe(false)
    await expect(auth.getToken()).rejects.toThrow('Sign in')
})

it('initializes the current origin and waits for explicit sign-in', async () => {
    const auth = new DocumentationAuth()
    const listener = vi.fn()
    auth.subscribe(listener)
    await auth.initialize()

    expect(createAuthClient).toHaveBeenCalledExactlyOnceWith({
        auth: expect.objectContaining({
            redirectUri: new URL('/', window.location.origin).href,
            logoutReturnTo: new URL('/', window.location.origin).href,
            requireExplicitLogin: true,
        }),
        features: { currentUser: false },
    })
    expect(client.init).toHaveBeenCalledBefore(client.getTokenSilently)
    expect(auth.isSignedIn()).toBe(false)
    expect(listener).not.toHaveBeenCalled()
    expect(client.login).not.toHaveBeenCalled()

    await auth.signIn()

    expect(client.login).toHaveBeenCalledOnce()
    expect(client.init).toHaveBeenCalledOnce()
})

it('keeps documentation available after a failed callback', async () => {
    const auth = new DocumentationAuth()
    client.init.mockRejectedValueOnce(new Error('callback rejected'))

    await auth.initialize()

    expect(auth.isSignedIn()).toBe(false)
    expect(client.getTokenSilently).not.toHaveBeenCalled()
    expect(client.login).not.toHaveBeenCalled()
})

it('notifies on expiration and stops returning the expired token', async () => {
    vi.useFakeTimers()
    const auth = new DocumentationAuth()
    const listener = vi.fn()
    const unsubscribe = auth.subscribe(listener)
    const token = createToken(1_000)
    client.getTokenSilently.mockResolvedValue(token)

    await auth.initialize()
    expect(auth.isSignedIn()).toBe(true)
    expect(listener).toHaveBeenCalledOnce()
    await expect(auth.getToken()).resolves.toBe(token)
    expect(listener).toHaveBeenCalledOnce()

    vi.advanceTimersByTime(1_000)

    expect(auth.isSignedIn()).toBe(false)
    expect(listener).toHaveBeenCalledTimes(2)
    await expect(auth.getToken()).rejects.toThrow('Sign in')
    expect(client.getTokenSilently).toHaveBeenCalledTimes(2)
    unsubscribe()
})

it('clears the session after failed token refresh without starting sign-in', async () => {
    const auth = new DocumentationAuth()
    client.getTokenSilently.mockResolvedValueOnce(createToken(60_000))
    await auth.initialize()

    const listener = vi.fn()
    auth.subscribe(listener)
    client.getTokenSilently.mockRejectedValueOnce(new Error('refresh failed'))

    await expect(auth.getToken()).rejects.toThrow('Sign in')
    expect(auth.isSignedIn()).toBe(false)
    expect(listener).toHaveBeenCalledOnce()
    expect(client.login).not.toHaveBeenCalled()
})

it('clears displayed identity before logout and discards pending tokens', async () => {
    const auth = new DocumentationAuth()
    client.getTokenSilently.mockResolvedValueOnce(createToken(60_000))
    await auth.initialize()

    const observed = vi.fn(() => auth.isSignedIn())
    auth.subscribe(observed)
    const lookup = Promise.withResolvers<string>()
    client.getTokenSilently.mockReturnValueOnce(lookup.promise)
    const result = auth.getToken()
    const rejected = expect(result).rejects.toThrow('Sign in')

    const signOut = auth.signOut()
    expect(observed).toHaveReturnedWith(false)
    expect(client.logout).not.toHaveBeenCalled()

    lookup.resolve(createToken(60_000))
    await rejected
    await signOut

    expect(auth.isSignedIn()).toBe(false)
    expect(observed).toHaveBeenCalledOnce()
    expect(client.logout).toHaveBeenCalledOnce()
})
