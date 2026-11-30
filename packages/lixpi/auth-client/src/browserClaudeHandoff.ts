type BrowserAgentMode = 'login' | 'session'

export type BrowserAgentTerminal = {
    readonly expiresAt: number
    readonly leaseExpiresAt?: number
    open: () => void
}

type BrowserAgentLaunchOptions = {
    onTerminal?: (terminal: BrowserAgentTerminal | undefined) => void
}

export type ClaudeAccountStatus = 'signed-in' | 'signed-out'

export type BrowserAgentConnection = {
    readonly available: boolean
    account?: (signal: AbortSignal) => Promise<ClaudeAccountStatus>
    open: (
        signal: AbortSignal,
        options?: BrowserAgentLaunchOptions,
    ) => Promise<void>
    failureMessage?: (error: unknown) => string
}

type LaunchFailure = 'popup-blocked' | 'login-required' | 'login-expired' | 'manual-login' | 'busy' | 'unavailable' | 'failed'

class BrowserAgentLaunchError extends Error {
    constructor(readonly reason: LaunchFailure) {
        super(reason)
    }
}

const loopbackHttps = (url: URL): boolean => url.protocol === 'https:' && url.hostname === 'localhost' && !url.username && !url.password

const terminalPath = /^\/api\/browser-claude\/t\/([0-9a-f]{64})\/#([0-9a-f]{64})$/u
const approvalEndpoint = 'https://claude.com/cai/oauth/authorize'
const approvalCallback = 'https://platform.claude.com/oauth/code/callback'
const approvalPollIntervalMs = 500
const approvalPollTimeoutMs = 30_000
const loginTerminalGraceMs = 5 * 60_000
const terminalDeadline = (value: unknown): number | undefined => typeof value === 'number'
    && Number.isSafeInteger(value)
    && value >= 0
    ? value
    : undefined

const parseUrl = (value: string | undefined): URL | undefined => {
    try {
        return new URL(value ?? '')
    } catch {
        return undefined
    }
}

const failureByStatus = (status: number): LaunchFailure => {
    if (status === 401)
        return 'login-required'

    if (
        status === 409
        || status === 429
    )
        return 'busy'

    return [403, 404, 503].includes(status) ? 'unavailable' : 'failed'
}

const failureMessages: Record<LaunchFailure, string> = {
    'popup-blocked': 'Allow pop-ups for this Lixpi page to open Claude Code.',
    'login-required': 'Sign in to Lixpi again to open Claude Code.',
    'login-expired': 'This Claude Code sign-in has expired. Select Connect Claude Code to try again.',
    'manual-login': 'Claude sign-in could not open automatically. Open the Claude Code terminal to continue.',
    busy: 'Claude Code is at capacity. Close an active session or try again shortly.',
    unavailable: 'Claude Code is currently unavailable. Try again later.',
    failed: 'Could not open Claude Code. Try again.',
}

const reservePopup = (view: Window): Window => {
    // Keep the blank tab's handle for navigation and remove its opener before I/O.
    const popup = view.open('about:blank', '_blank')

    if (!popup)
        throw new BrowserAgentLaunchError('popup-blocked')

    popup.opener = null

    if (popup.opener !== null) {
        popup.close()

        throw new BrowserAgentLaunchError('failed')
    }

    return popup
}

const isReservedPopup = (popup: Window): boolean => {
    try {
        return !popup.closed && popup.location.href === 'about:blank' && popup.opener === null
    } catch {
        // A cross-origin navigation means the user has taken over the tab.
        return false
    }
}

const nextPoll = (signal: AbortSignal): Promise<void> =>
    new Promise((resolve, reject) => {
        signal.throwIfAborted()
        const timer = setTimeout(() => {
            signal.removeEventListener('abort', abort)
            resolve()
        }, approvalPollIntervalMs)
        const abort = () => {
            clearTimeout(timer)
            reject(signal.reason)
        }
        signal.addEventListener(
            'abort',
            abort,
            { once: true },
        )
    })

const validatedApproval = (candidate: unknown): string => {
    const url = typeof candidate === 'string' ? parseUrl(candidate) : undefined

    if (
        !url
        || url.href !== candidate
        || `${url.origin}${url.pathname}` !== approvalEndpoint
        || url.username
        || url.password
        || url.hash
    )
        throw new BrowserAgentLaunchError('manual-login')

    const callbacks = url.searchParams.getAll('redirect_uri')

    if (
        callbacks.length !== 1
        || callbacks[0] !== approvalCallback
    )
        throw new BrowserAgentLaunchError('manual-login')

    return url.href
}

export class BrowserClaudeHandoff implements BrowserAgentConnection {
    private readonly endpoint: URL | undefined
    private opening?: AbortController

    constructor(
        apiUrl: string | undefined,
        private readonly document: Document,
        private readonly currentUser: () => string | undefined,
        private readonly getToken: () => Promise<string | false>,
        private readonly mode: BrowserAgentMode = 'login',
    ) {
        const api = parseUrl(apiUrl)

        if (
            api
            && loopbackHttps(api)
            && api.href === `${api.origin}/`
        )
            this.endpoint = new URL('/api/browser-claude/sessions', api)
    }

    get available(): boolean {
        const view = this.document.defaultView
        const page = parseUrl(view?.location.href)

        return Boolean(
            this.endpoint
            && page
            && loopbackHttps(page)
            && page.origin !== this.endpoint.origin,
        )
    }

    failureMessage = (error: unknown): string => failureMessages[error instanceof BrowserAgentLaunchError ? error.reason : 'failed']

    account = async (signal: AbortSignal): Promise<ClaudeAccountStatus> => {
        const endpoint = this.endpoint
        const userId = this.currentUser()

        if (
            !this.available
            || !endpoint
            || !userId
        )
            throw new BrowserAgentLaunchError('unavailable')

        signal.throwIfAborted()
        const token = await this.getToken()
        signal.throwIfAborted()

        if (
            !token
            || this.currentUser() !== userId
        )
            throw new BrowserAgentLaunchError('login-required')

        const response = await fetch(
            new URL('/api/browser-claude/account', endpoint),
            {
                method: 'GET',
                headers: { Authorization: `Bearer ${token}` },
                cache: 'no-store',
                credentials: 'omit',
                redirect: 'error',
                referrerPolicy: 'no-referrer',
                signal,
            },
        )
        signal.throwIfAborted()

        if (!response.ok)
            throw new BrowserAgentLaunchError(
                failureByStatus(response.status),
            )

        const account = (await response.json()) as { state?: unknown } | null
        signal.throwIfAborted()

        if (this.currentUser() !== userId)
            throw new BrowserAgentLaunchError('login-required')

        if (
            account?.state !== 'signed-in'
            && account?.state !== 'signed-out'
        )
            throw new BrowserAgentLaunchError('failed')

        return account.state
    }

    open = async (
        signal: AbortSignal,
        options?: BrowserAgentLaunchOptions,
    ): Promise<void> => {
        const userId = this.currentUser()
        const view = this.document.defaultView
        const endpoint = this.endpoint

        if (
            !this.available
            || !userId
            || !view
            || !endpoint
            || this.opening
        )
            throw new BrowserAgentLaunchError('unavailable')

        signal.throwIfAborted()
        const page = view.location.href
        const popup = reservePopup(view)
        const navigation = new AbortController()
        const launchSignal = AbortSignal.any([signal, navigation.signal])
        const onPageHide = () => navigation.abort()
        let fallbackUrl: string | undefined
        let offeredTerminal = false
        const release = () => {
            if (this.opening === navigation)
                this.opening = undefined
        }
        const discard = () => {
            release()

            if (isReservedPopup(popup))
                popup.close()
        }
        const assertAccount = () => {
            launchSignal.throwIfAborted()

            if (
                this.currentUser() !== userId
                || view.location.href !== page
            )
                throw new BrowserAgentLaunchError('failed')
        }
        const assertCurrent = () => {
            assertAccount()

            if (!isReservedPopup(popup))
                throw new BrowserAgentLaunchError(offeredTerminal ? 'manual-login' : 'failed')
        }
        this.opening = navigation

        try {
            view.addEventListener('pagehide', onPageHide)
            launchSignal.addEventListener(
                'abort',
                discard,
                { once: true },
            )
            assertCurrent()
            const token = await this.getToken()
            assertCurrent()

            if (!token)
                throw new BrowserAgentLaunchError('login-required')

            const requestInit: RequestInit = {
                headers: { Authorization: `Bearer ${token}` },
                cache: 'no-store',
                credentials: 'omit',
                redirect: 'error',
                referrerPolicy: 'no-referrer',
                signal: launchSignal,
            }
            const fallbackAttachBy = Date.now() + loginTerminalGraceMs
            const response = await fetch(
                endpoint,
                {
                    ...requestInit,
                    method: 'POST',
                    body: JSON.stringify({ mode: this.mode }),
                    headers: {
                        ...requestInit.headers,
                        'Content-Type': 'application/json',
                    },
                },
            )
            assertAccount()

            if (!response.ok)
                throw new BrowserAgentLaunchError(
                    failureByStatus(response.status),
                )

            const data = (await response.json()) as {
                url?: unknown
                attachBy?: unknown
                expiresAt?: unknown
            } | null
            assertAccount()
            const url = data?.url
            const path = typeof url === 'string'
                && url.startsWith(endpoint.origin)
                ? url.slice(endpoint.origin.length)
                : ''
            const matches = terminalPath.exec(path)

            if (
                !matches
                || matches[0] !== path
            )
                throw new BrowserAgentLaunchError('failed')

            const terminalUrl = `${endpoint.origin}${path}`

            if (this.mode === 'session') {
                assertCurrent()
                popup.location.replace(terminalUrl)

                return
            }

            fallbackUrl = terminalUrl
            offeredTerminal = true
            const leaseExpiresAt = terminalDeadline(data?.expiresAt)
            const expiresAt = Math.min(terminalDeadline(data?.attachBy) ?? fallbackAttachBy, leaseExpiresAt ?? Infinity)
            options?.onTerminal?.({
                expiresAt,
                ...(leaseExpiresAt !== undefined && { leaseExpiresAt }),
                open: () => {
                    assertAccount()

                    if (
                        !fallbackUrl
                        || Date.now() >= expiresAt
                    )
                        throw new BrowserAgentLaunchError('login-expired')

                    const terminal = reservePopup(view)

                    try {
                        terminal.location.replace(fallbackUrl)
                        fallbackUrl = undefined
                        navigation.abort()
                    } catch (error) {
                        terminal.close()

                        throw error
                    }
                },
            })

            const approvalUrl = await this.awaitApproval(
                new URL(`${endpoint.pathname}/${matches[1]}/authorize`, endpoint),
                requestInit,
                launchSignal,
                assertCurrent,
            )
            assertCurrent()
            popup.location.replace(approvalUrl)
        } catch (error) {
            if (
                offeredTerminal
                && !(error instanceof BrowserAgentLaunchError && error.reason === 'manual-login')
            ) {
                fallbackUrl = undefined
                options?.onTerminal?.(undefined)
            }

            discard()

            throw error
        } finally {
            launchSignal.removeEventListener('abort', discard)
            view.removeEventListener('pagehide', onPageHide)
            release()
        }
    }

    private async awaitApproval(
        endpoint: URL,
        requestInit: RequestInit,
        launchSignal: AbortSignal,
        assertCurrent: () => void,
    ): Promise<string> {
        const signal = AbortSignal.any([launchSignal, AbortSignal.timeout(approvalPollTimeoutMs)])

        try {
            while (!signal.aborted) {
                assertCurrent()
                const response = await fetch(
                    endpoint,
                    {
                        ...requestInit,
                        method: 'GET',
                        signal,
                    },
                )
                assertCurrent()

                if (response.status === 200) {
                    const data = (await response.json()) as { url?: unknown } | null
                    signal.throwIfAborted()

                    return validatedApproval(data?.url)
                }

                if (
                    response.status === 401
                    || response.status === 403
                )
                    throw new BrowserAgentLaunchError(
                        failureByStatus(response.status),
                    )

                if (response.status === 404)
                    throw new BrowserAgentLaunchError('login-expired')

                if (response.status !== 202)
                    break

                await nextPoll(signal)
            }
        } catch (error) {
            assertCurrent()

            if (error instanceof BrowserAgentLaunchError)
                throw error
        }

        throw new BrowserAgentLaunchError('manual-login')
    }
}
