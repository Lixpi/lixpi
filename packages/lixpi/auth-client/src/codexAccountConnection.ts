export type CodexDeviceLogin = {
    requestId: string
    verificationUrl: string
    userCode: string
    expiresAt: number
}

export type CodexLoginState = 'pending' | 'signed-in' | 'expired' | 'failed' | 'missing' | 'unavailable'

export class CodexStorageFullError extends Error {
    constructor() {
        super('The Codex runner is out of disk space.')
    }
}

class CodexRequestError extends Error {
    constructor(
        message: string,
        readonly status?: number,
    ) {
        super(message)
    }
}

export class CodexAccountConnection {
    private readonly endpoint?: URL

    constructor(
        apiUrl: string | undefined,
        private readonly currentUser: () => string | undefined,
        private readonly getToken: () => Promise<string | false>,
    ) {
        if (
            !apiUrl
            || !URL.canParse(apiUrl)
        )
            return

        const api = new URL(apiUrl)

        if (
            api.protocol === 'https:'
            && api.href === `${api.origin}/`
        )
            this.endpoint = new URL('/api/browser-codex/sessions', api)
    }

    get available(): boolean {
        return Boolean(this.endpoint)
    }

    async account(signal: AbortSignal): Promise<{
        connected: boolean
        planType?: string
    }> {
        const account = await this.request(
            'GET',
            '',
            signal,
            'account',
        )

        if (
            account?.state !== 'signed-in'
            && account?.state !== 'signed-out'
        )
            throw new Error('Codex returned an unknown account status.')

        return {
            connected: account.state === 'signed-in',
            ...(typeof account.planType === 'string' && { planType: account.planType }),
        }
    }

    async start(signal: AbortSignal): Promise<CodexDeviceLogin> {
        const login = await this.request(
            'POST',
            '',
            signal,
        )

        if (
            !login
            || typeof login.requestId !== 'string'
            || !/^[A-Za-z0-9_-]{1,128}$/u.test(login.requestId)
            || login.verificationUrl !== 'https://auth.openai.com/codex/device'
            || typeof login.userCode !== 'string'
            || !/^[A-Za-z0-9-]{4,32}$/u.test(login.userCode)
            || typeof login.expiresAt !== 'number'
            || !Number.isSafeInteger(login.expiresAt)
            || login.expiresAt <= Date.now()
        )
            throw new Error('Codex returned an invalid sign-in request.')

        return {
            requestId: login.requestId,
            verificationUrl: login.verificationUrl,
            userCode: login.userCode,
            expiresAt: login.expiresAt,
        }
    }

    async status(
        requestId: string,
        signal: AbortSignal,
    ): Promise<CodexLoginState> {
        let response: Record<string, unknown> | undefined

        try {
            response = await this.request(
                'GET',
                requestId,
                signal,
            )
        } catch (error) {
            if (!(error instanceof CodexRequestError))
                throw error

            switch (error.status) {
                case 404:
                    return 'missing'
                case undefined:
                case 502:
                case 503:
                case 504:
                    return 'unavailable'
                default:
                    throw error
            }
        }

        switch (response?.state) {
            case 'pending':
            case 'signed-in':
            case 'expired':
            case 'failed':
                return response.state
            default:
                throw new Error('Codex returned an unknown sign-in status.')
        }
    }

    async cancel(
        requestId: string,
        signal: AbortSignal,
    ): Promise<void> {
        await this.request(
            'DELETE',
            requestId,
            signal,
        )
    }

    private async request(
        method: string,
        requestId: string,
        signal: AbortSignal,
        resource: 'sessions' | 'account' = 'sessions',
    ): Promise<Record<string, unknown> | undefined> {
        const user = this.currentUser()

        if (
            !this.endpoint
            || !user
            || (requestId && !/^[A-Za-z0-9_-]{1,128}$/u.test(requestId))
        )
            throw new Error('Sign in to Lixpi to connect Codex.')

        const token = await this.getToken()
        signal.throwIfAborted()

        if (
            !token
            || this.currentUser() !== user
        )
            throw new Error('Sign in to Lixpi again to connect Codex.')

        const url = new URL(`/api/browser-codex/${resource}`, this.endpoint)

        if (requestId)
            url.pathname += `/${requestId}`

        try {
            const response = await fetch(
                url,
                {
                    method,
                    signal,
                    credentials: 'omit',
                    cache: 'no-store',
                    redirect: 'error',
                    referrerPolicy: 'no-referrer',
                    headers: { Authorization: `Bearer ${token}` },
                },
            )

            if (response.status === 507)
                throw new CodexStorageFullError()

            if (!response.ok)
                throw new CodexRequestError(
                    response.status === 503 ? 'The Codex runner is unavailable.' : 'The Codex sign-in request failed.',
                    response.status,
                )

            const result = method === 'DELETE' ? undefined : await response.json()
            signal.throwIfAborted()

            if (this.currentUser() !== user)
                throw new Error('The Lixpi account changed during sign-in.')

            return result
                && typeof result === 'object'
                && !Array.isArray(result)
                ? result
                : undefined
        } catch (error) {
            signal.throwIfAborted()

            if (this.currentUser() !== user)
                throw new Error('The Lixpi account changed during sign-in.')

            if (error instanceof TypeError)
                throw new CodexRequestError('Could not reach the Codex runner.')

            throw error
        }
    }
}

export type CodexSettingsConnection = Pick<CodexAccountConnection, 'available' | 'account' | 'start' | 'status' | 'cancel'>
