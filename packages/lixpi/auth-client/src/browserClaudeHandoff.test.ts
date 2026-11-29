import { afterEach, describe, expect, it, vi } from 'vitest'
import { BrowserClaudeHandoff, type BrowserAgentTerminal } from './browserClaudeHandoff.ts'
import { DesktopClaudeHandoff } from './index.ts'

const workspace = 'https://localhost:3443'
const portal = 'https://localhost:3444'
const api = 'https://localhost:3445'
const endpoint = `${api}/api/browser-claude/sessions`
const account = `${api}/api/browser-claude/account`
const sessionId = 'a'.repeat(64)
const authorize = `${endpoint}/${sessionId}/authorize`
const terminalPath = `/api/browser-claude/t/${sessionId}/#${'b'.repeat(64)}`
const vendorEndpoint = 'https://claude.com/cai/oauth/authorize'
const callback = encodeURIComponent('https://platform.claude.com/oauth/code/callback')
const approvalUrl = `${vendorEndpoint}?state=synthetic-state&redirect_uri=${callback}`
const approved = (url = approvalUrl) => Response.json({ url })
const terminalUrl = `${api}${terminalPath}`
const created = (url = terminalUrl) => Response.json({ url }, { status: 201 })

const fixture = (
    source = portal,
    apiUrl = api,
    mode?: 'session',
) => {
    let userId = 'signed-in-user'
    const initialOpener = {}
    const createPopup = () => {
        const window = {
            opener: initialOpener as object | null,
            closed: false,
            location: {
                href: 'about:blank',
                replace: vi.fn(),
            },
            close: vi.fn(() => void (window.closed = true)),
        }

        return window
    }
    const popup = createPopup()
    const terminalPopup = createPopup()
    let popupCount = 0
    const openPopup = vi.fn((): typeof popup | null => popupCount++ === 0 ? popup : terminalPopup)
    const events = new EventTarget()
    const view = {
        location: { href: source },
        addEventListener: events.addEventListener.bind(events),
        removeEventListener: events.removeEventListener.bind(events),
        open: openPopup,
    }
    const document = { defaultView: view } as unknown as Document
    const getToken = vi.fn(async (): Promise<string | false> => 'synthetic-bearer')
    const createSession = vi.fn(async (url: URL, _request: RequestInit) => url.href === authorize ? approved() : created())
    vi.stubGlobal('fetch', createSession)

    return {
        handoff: new BrowserClaudeHandoff(apiUrl, document, () => userId, getToken, mode),
        legacyHandoff: new DesktopClaudeHandoff(apiUrl, document, () => userId, getToken),
        createSession,
        openPopup,
        popup,
        terminalPopup,
        getToken,
        changeUser: () => void (userId = 'other-user'),
        navigate: () => void (view.location.href = `${source}/other-page`),
        hidePage: () => events.dispatchEvent(new Event('pagehide')),
    }
}

afterEach(() => {
    vi.unstubAllGlobals()
    vi.useRealTimers()
})

describe('browser Claude Code handoff', () => {
    it('reads the authenticated Claude account without opening a popup or starting sign-in', async () => {
        const {
            handoff,
            createSession,
            openPopup,
        } = fixture()
        createSession.mockResolvedValueOnce(Response.json({ state: 'signed-in' }))
        const signal = new AbortController().signal

        await expect(handoff.account(signal)).resolves.toBe('signed-in')
        expect(createSession).toHaveBeenCalledExactlyOnceWith(new URL(account), expect.objectContaining({
            method: 'GET',
            headers: { Authorization: 'Bearer synthetic-bearer' },
            credentials: 'omit',
            cache: 'no-store',
            redirect: 'error',
            signal,
        }))
        expect(openPopup).not.toHaveBeenCalled()
    })

    it('rejects an unavailable Claude account and discards a response for a previous Lixpi user', async () => {
        const {
            changeUser,
            handoff,
            createSession,
        } = fixture()
        const signal = new AbortController().signal
        createSession.mockResolvedValueOnce(new Response(null, { status: 503 }))
        await expect(handoff.account(signal)).rejects.toThrow('unavailable')

        createSession.mockImplementationOnce(async () => {
            changeUser()

            return Response.json({ state: 'signed-in' })
        })
        await expect(handoff.account(signal)).rejects.toThrow('login-required')
    })

    it.each([[portal, 'login', undefined], [workspace, 'session', 'session']] as const)(
        'reserves an opener-free tab immediately from %s and asks the local API to start %s',
        async (source, requestMode, mode) => {
            const {
                handoff,
                popup,
                openPopup,
                createSession,
            } = fixture(source, api, mode)
            expect(handoff.available).toBe(true)
            const opening = handoff.open(new AbortController().signal)

            expect(openPopup).toHaveBeenCalledExactlyOnceWith('about:blank', '_blank')
            expect(popup.opener).toBeNull()
            expect(createSession).not.toHaveBeenCalled()
            await opening
            expect(createSession).toHaveBeenNthCalledWith(1, new URL(endpoint), expect.objectContaining({
                method: 'POST',
                headers: {
                    Authorization: 'Bearer synthetic-bearer',
                    'Content-Type': 'application/json',
                },
                credentials: 'omit',
                redirect: 'error',
                referrerPolicy: 'no-referrer',
                body: JSON.stringify({ mode: requestMode }),
            }))
            expect(createSession).toHaveBeenCalledTimes(mode === 'session' ? 1 : 2)
            const target = mode === 'session' ? terminalUrl : approvalUrl
            expect(popup.location.replace).toHaveBeenCalledExactlyOnceWith(target)
            expect(popup.close).not.toHaveBeenCalled()
        },
    )

    it('preserves the published billing portal constructor and defaults to login', async () => {
        const {
            legacyHandoff,
            createSession,
        } = fixture()
        await legacyHandoff.open(new AbortController().signal)
        expect(createSession).toHaveBeenCalledWith(new URL(endpoint), expect.objectContaining({
            body: JSON.stringify({ mode: 'login' }),
        }))
    })

    it.each([
        [workspace, 'https://api.invalid'],
        ['https://remote.invalid', api],
        [workspace, workspace],
        [portal, 'http://localhost:3445'],
        [portal, `${api}/embedded`],
    ] as const)('requires distinct local HTTPS app and API origins', async (source, configuredApi) => {
        const {
            handoff,
            openPopup,
            createSession,
            getToken,
        } = fixture(source, configuredApi)
        expect(handoff.available).toBe(false)
        await expect(handoff.open(new AbortController().signal)).rejects.toThrow('unavailable')
        expect(openPopup).not.toHaveBeenCalled()
        expect(createSession).not.toHaveBeenCalled()
        expect(getToken).not.toHaveBeenCalled()
    })

    it('reports a popup blocker without requesting a session', async () => {
        const {
            handoff,
            openPopup,
            createSession,
            getToken,
        } = fixture()
        openPopup.mockReturnValueOnce(null)
        await expect(handoff.open(new AbortController().signal)).rejects.toThrow('popup-blocked')
        expect(createSession).not.toHaveBeenCalled()
        expect(getToken).not.toHaveBeenCalled()
    })

    it('allows one launch in flight and aborts the reserved popup immediately', async () => {
        const {
            handoff,
            createSession,
            openPopup,
            popup,
            getToken,
        } = fixture()
        const token = Promise.withResolvers<string>()
        getToken.mockReturnValueOnce(token.promise)
        const cancellation = new AbortController()
        const opening = handoff.open(cancellation.signal)
        await expect(handoff.open(new AbortController().signal)).rejects.toThrow('unavailable')
        cancellation.abort()
        expect(popup.close).toHaveBeenCalledOnce()
        token.resolve('synthetic-bearer')
        await expect(opening).rejects.toHaveProperty('name', 'AbortError')
        expect(openPopup).toHaveBeenCalledOnce()
        expect(createSession).not.toHaveBeenCalled()
    })

    it.each(['changeUser', 'navigate', 'hidePage'] as const)('closes the reserved tab after %s during authorization', async action => {
        const test = fixture()
        const {
            handoff,
            popup,
            createSession,
        } = test
        createSession.mockImplementationOnce(async () => {
            test[action]()

            return created()
        })
        await expect(handoff.open(new AbortController().signal)).rejects.toThrow()
        expect(popup.location.replace).not.toHaveBeenCalled()
        expect(popup.close).toHaveBeenCalled()
    })

    it('does not navigate a reserved tab the user has taken over', async () => {
        const {
            handoff,
            popup,
            createSession,
        } = fixture()
        createSession.mockImplementationOnce(async () => {
            popup.location.href = 'https://elsewhere.invalid/'

            return created()
        })
        await expect(handoff.open(new AbortController().signal)).rejects.toThrow()
        expect(popup.location.replace).not.toHaveBeenCalled()
        expect(popup.close).not.toHaveBeenCalled()
    })

    it.each([
        `https://localhost:3444${terminalPath}`,
        `https://somewhere.invalid${terminalPath}`,
        `${api}/different${terminalPath}`,
        `${api}${terminalPath.replace('/#', '/?extra=true#')}`,
        `${api}${terminalPath.replace(/a{64}/u, 'wrong')}`,
        `${terminalUrl}\n`,
        `https://user:pass@localhost:3445${terminalPath}`,
    ])('rejects a malformed or wrong-origin terminal URL', async url => {
        const {
            handoff,
            popup,
            createSession,
        } = fixture()
        createSession.mockResolvedValueOnce(created(url))
        await expect(handoff.open(new AbortController().signal)).rejects.toThrow('failed')
        expect(popup.location.replace).not.toHaveBeenCalled()
        expect(popup.close).toHaveBeenCalled()
    })

    it('polls an approved login with the original bearer and leaves the ticket for an explicit fallback', async () => {
        const {
            handoff,
            popup,
            terminalPopup,
            createSession,
            openPopup,
        } = fixture()
        const onTerminal = vi.fn<(terminal: BrowserAgentTerminal | undefined) => void>()
        createSession.mockImplementationOnce(async () => created())
        createSession.mockResolvedValueOnce(new Response(null, { status: 202 }))
        await handoff.open(new AbortController().signal, { onTerminal })

        expect(createSession).toHaveBeenCalledTimes(3)

        for (const index of [2, 3]) {
            expect(createSession).toHaveBeenNthCalledWith(index, new URL(authorize), expect.objectContaining({
                method: 'GET',
                headers: { Authorization: 'Bearer synthetic-bearer' },
                credentials: 'omit',
                redirect: 'error',
            }))
        }

        expect(popup.location.replace).toHaveBeenCalledExactlyOnceWith(approvalUrl)
        expect(openPopup).toHaveBeenCalledOnce()
        const terminal = onTerminal.mock.calls[0]?.[0]
        expect(terminal).toMatchObject({
            open: expect.any(Function),
            expiresAt: expect.any(Number),
        })
        terminal!.open()
        expect(openPopup).toHaveBeenCalledTimes(2)
        expect(terminalPopup.opener).toBeNull()
        expect(terminalPopup.location.replace).toHaveBeenCalledExactlyOnceWith(terminalUrl)
        expect(terminal!.open).toThrow()
    })

    it('uses the API attach deadline independently from the opened terminal lease', async () => {
        const {
            handoff,
            openPopup,
            createSession,
        } = fixture()
        const onTerminal = vi.fn<(terminal: BrowserAgentTerminal | undefined) => void>()
        const attachBy = Date.now() + 60_000
        const expiresAt = attachBy + 60_000
        createSession.mockResolvedValueOnce(Response.json({
            url: terminalUrl,
            attachBy,
            expiresAt,
        }, { status: 201 }))
        await handoff.open(new AbortController().signal, { onTerminal })
        const terminal = onTerminal.mock.calls[0]?.[0]
        expect(terminal).toMatchObject({
            expiresAt: attachBy,
            leaseExpiresAt: expiresAt,
        })

        vi.useFakeTimers()
        vi.setSystemTime(attachBy)
        expect(terminal!.open).toThrow('login-expired')
        expect(openPopup).toHaveBeenCalledOnce()
    })

    it.each([
        'https://claude.com.invalid/cai/oauth/authorize',
        'https://claude.com/cai/oauth/wrong',
        'http://claude.com/cai/oauth/authorize',
        `https://someone@claude.com/cai/oauth/authorize?redirect_uri=${callback}`,
        `https://claude.com:444/cai/oauth/authorize?redirect_uri=${callback}`,
        `${approvalUrl}#fragment`,
        `${vendorEndpoint}?redirect_uri=https%3A%2F%2Felsewhere.invalid`,
        `${approvalUrl}&redirect_uri=${callback}`,
    ])('keeps manual fallback without navigating to an unverified OAuth redirect', async url => {
        const {
            handoff,
            popup,
            terminalPopup,
            createSession,
        } = fixture()
        const onTerminal = vi.fn<(terminal: BrowserAgentTerminal | undefined) => void>()
        createSession.mockResolvedValueOnce(created()).mockResolvedValueOnce(approved(url))
        await expect(handoff.open(new AbortController().signal, { onTerminal })).rejects.toThrow('manual-login')
        expect(popup.location.replace).not.toHaveBeenCalled()
        expect(popup.close).toHaveBeenCalledOnce()
        expect(onTerminal).toHaveBeenCalledOnce()
        onTerminal.mock.calls[0]![0]!.open()
        expect(terminalPopup.location.replace).toHaveBeenCalledExactlyOnceWith(terminalUrl)
    })

    it.each([502, 503])('offers terminal fallback when the provider URL relay returns %i', async status => {
        const {
            handoff,
            popup,
            createSession,
        } = fixture()
        const onTerminal = vi.fn<(terminal: BrowserAgentTerminal | undefined) => void>()
        createSession.mockResolvedValueOnce(created()).mockResolvedValueOnce(new Response(null, { status }))
        await expect(handoff.open(new AbortController().signal, { onTerminal })).rejects.toThrow('manual-login')
        expect(popup.close).toHaveBeenCalledOnce()
        expect(onTerminal).toHaveBeenCalledOnce()
    })

    it.each([401, 403, 404])('revokes the terminal callback when the authorization lookup returns %i', async status => {
        const {
            handoff,
            popup,
            createSession,
            openPopup,
        } = fixture()
        const onTerminal = vi.fn<(terminal: BrowserAgentTerminal | undefined) => void>()
        createSession.mockResolvedValueOnce(created()).mockResolvedValueOnce(new Response(null, { status }))
        await expect(handoff.open(new AbortController().signal, { onTerminal })).rejects.toThrow()
        expect(popup.close).toHaveBeenCalledOnce()
        expect(onTerminal).toHaveBeenLastCalledWith(undefined)
        expect(onTerminal.mock.calls[0]![0]!.open).toThrow()
        expect(openPopup).toHaveBeenCalledOnce()
    })

    it.each(['changeUser', 'navigate', 'hidePage'] as const)('closes and revokes the ticket after %s during native readiness', async action => {
        const test = fixture()
        const {
            handoff,
            popup,
            createSession,
            openPopup,
        } = test
        const onTerminal = vi.fn<(terminal: BrowserAgentTerminal | undefined) => void>()
        createSession.mockResolvedValueOnce(created()).mockImplementationOnce(async () => {
            test[action]()

            return approved()
        })
        await expect(handoff.open(new AbortController().signal, { onTerminal })).rejects.toThrow()
        expect(popup.location.replace).not.toHaveBeenCalled()
        expect(popup.close).toHaveBeenCalledOnce()
        expect(onTerminal).toHaveBeenLastCalledWith(undefined)
        expect(onTerminal.mock.calls[0]![0]!.open).toThrow()
        expect(openPopup).toHaveBeenCalledOnce()
    })

    it('honors a manual terminal click before the provider is ready', async () => {
        const {
            handoff,
            popup,
            terminalPopup,
            createSession,
        } = fixture()
        createSession.mockResolvedValueOnce(created()).mockResolvedValueOnce(new Response(null, { status: 202 }))
        const onTerminal = vi.fn<(terminal: BrowserAgentTerminal | undefined) => void>()
        const opening = handoff.open(new AbortController().signal, { onTerminal })
        await vi.waitFor(() => expect(createSession).toHaveBeenCalledTimes(2))
        onTerminal.mock.calls[0]![0]!.open()
        await expect(opening).rejects.toHaveProperty('name', 'AbortError')
        expect(terminalPopup.location.replace).toHaveBeenCalledExactlyOnceWith(terminalUrl)
        expect(popup.location.replace).not.toHaveBeenCalled()
        expect(popup.close).toHaveBeenCalledOnce()
    })

    it('refuses to open the retained fallback at its attachment deadline', async () => {
        vi.useFakeTimers({ toFake: ['Date'] })
        const {
            handoff,
            openPopup,
        } = fixture()
        const onTerminal = vi.fn<(terminal: BrowserAgentTerminal | undefined) => void>()
        await handoff.open(new AbortController().signal, { onTerminal })
        const terminal = onTerminal.mock.calls[0]![0]!
        vi.setSystemTime(terminal.expiresAt)
        expect(terminal.open).toThrow('login-expired')
        expect(openPopup).toHaveBeenCalledOnce()
    })

    it.each([
        [401, 'Sign in to Lixpi again'],
        [429, 'Claude Code is at capacity'],
        [503, 'Claude Code is currently unavailable'],
    ] as const)('reports an actionable status for HTTP %i', async (status, message) => {
        const {
            handoff,
            popup,
            createSession,
        } = fixture()
        createSession.mockResolvedValueOnce(Response.json({ error: 'private service details' }, { status }))

        await expect(async () => {
            try {
                await handoff.open(new AbortController().signal)
            } catch (error) {
                throw new Error(handoff.failureMessage(error))
            }
        }).rejects.toThrow(message)
        expect(popup.close).toHaveBeenCalled()
        expect(popup.location.replace).not.toHaveBeenCalled()
    })
})
