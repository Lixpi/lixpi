import {
    type ProviderVerificationFailure,
    type RunnerInferenceResult,
} from '@lixpi/agent-runtime/wire'

const CALLBACK_PATH = '/api/provider-verification/byteplus/callback'
const MAX_RESULT_TOKEN_LENGTH = 4096

type BytePlusVerificationReply = {
    h5_link?: unknown
    byted_token?: unknown
    subject_handle?: unknown
    expires_at?: unknown
    error?: { code?: unknown }
}

type ProviderReply = {
    status: 'received'
    body: BytePlusVerificationReply
    response: Response
}

const responseExpiry = (value: unknown): { expiresAt?: number } => typeof value === 'number'
    && Number.isFinite(value)
    && value > 0
    ? { expiresAt: value }
    : {}

const hasHttpProtocol = (url: URL): boolean => ['http:', 'https:'].includes(url.protocol)

const validCallbackUrl = (value: string): boolean => {
    const url = URL.parse(value)
    const state = url?.searchParams.get('state')

    return Boolean(
        url
        && hasHttpProtocol(url)
        && !url.username
        && !url.password
        && !url.hash
        && url.pathname === CALLBACK_PATH
        && url.searchParams.size === 1
        && state
        && state.length <= 8192
        && /^[\w-]+\.[\w-]+$/u.test(state),
    )
}

export class BytePlusVerificationAdapter {
    private readonly sessionUrl: string | undefined
    private readonly exchangeUrl: string | undefined
    private readonly apiKey: string | undefined
    private readonly projectName: string

    constructor(
        environment: NodeJS.ProcessEnv,
        private readonly request: typeof fetch = fetch,
    ) {
        this.sessionUrl = environment.BYTEPLUS_IDENTITY_VERIFICATION_SESSION_URL ?? environment.BYTEPLUS_IDENTITY_VERIFICATION_URL
        this.exchangeUrl = environment.BYTEPLUS_IDENTITY_VERIFICATION_EXCHANGE_URL
        this.apiKey = environment.ARK_API_KEY
        this.projectName = environment.BYTEPLUS_PROJECT_NAME ?? 'default'
    }

    get configured(): boolean {
        return Boolean(this.sessionUrl && this.exchangeUrl && this.apiKey)
    }

    async start(
        input: { callbackUrl: string },
        signal: AbortSignal,
    ): Promise<Extract<RunnerInferenceResult, { operation: 'provider-verification-start' }>['value']> {
        if (!validCallbackUrl(input.callbackUrl))
            return { status: 'invalid-input' }

        const reply = await this.post(
            this.sessionUrl,
            { callback_url: input.callbackUrl },
            signal,
        )

        if (reply.status !== 'received')
            return reply

        const {
            body,
            response,
        } = reply
        const verificationUrl = typeof body.h5_link === 'string' && body.h5_link
        const parsedUrl = verificationUrl ? URL.parse(verificationUrl) : null

        if (
            !response.ok
            || !verificationUrl
            || !parsedUrl
            || !hasHttpProtocol(parsedUrl)
            || typeof body.byted_token !== 'string'
            || !body.byted_token
            || body.byted_token.length > MAX_RESULT_TOKEN_LENGTH
        )
            return this.responseFailure(body, response)

        return {
            status: 'completed',
            verificationUrl,
            providerSessionToken: body.byted_token,
            ...responseExpiry(body.expires_at),
        }
    }

    async exchange(
        input: { resultToken: string },
        signal: AbortSignal,
    ): Promise<Extract<RunnerInferenceResult, { operation: 'provider-verification-exchange' }>['value']> {
        if (
            !input.resultToken
            || input.resultToken.length > MAX_RESULT_TOKEN_LENGTH
        )
            return { status: 'invalid-input' }

        const reply = await this.post(
            this.exchangeUrl,
            { byted_token: input.resultToken },
            signal,
        )

        if (reply.status !== 'received')
            return reply

        const {
            body,
            response,
        } = reply

        if (
            !response.ok
            || typeof body.subject_handle !== 'string'
            || !body.subject_handle
        )
            return this.responseFailure(body, response)

        return {
            status: 'completed',
            subjectHandle: body.subject_handle,
            ...responseExpiry(body.expires_at),
        }
    }

    private async post(
        endpoint: string | undefined,
        input: Record<string, string>,
        signal: AbortSignal,
    ): Promise<ProviderReply | ProviderVerificationFailure> {
        signal.throwIfAborted()

        if (
            !endpoint
            || !this.apiKey
        )
            return { status: 'not-configured' }

        let response: Response

        try {
            response = await this.request(
                endpoint,
                {
                    method: 'POST',
                    headers: {
                        authorization: `Bearer ${this.apiKey}`,
                        'content-type': 'application/json',
                    },
                    body: JSON.stringify({
                        ...input,
                        project_name: this.projectName,
                    }),
                    redirect: 'error',
                    signal,
                },
            )
        } catch {
            signal.throwIfAborted()

            return { status: 'unavailable' }
        }

        let body: unknown

        try {
            body = await response.json()
        } catch {
            signal.throwIfAborted()

            return this.responseFailure({}, response)
        }

        signal.throwIfAborted()

        return {
            status: 'received',
            body: body
                && typeof body === 'object'
                ? body as BytePlusVerificationReply
                : {},
            response,
        }
    }

    private responseFailure(
        body: BytePlusVerificationReply,
        response: Response,
    ): ProviderVerificationFailure {
        const code = body.error?.code
        const detail = typeof code === 'string'
            && /^[\w.-]{1,100}$/u.test(code)
            ? code
            : `HTTP_${response.status}`

        return {
            status: 'failed',
            detail,
        }
    }
}
