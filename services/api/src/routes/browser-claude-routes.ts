import {
    createHash,
    createHmac,
    randomBytes,
    timingSafeEqual,
} from 'node:crypto'
import {
    type IncomingMessage,
    type Server,
} from 'node:http'
import {
    type Duplex,
} from 'node:stream'
import { gunzipSync } from 'node:zlib'
import {
    Router,
    json,
    type NextFunction,
    type Request,
    type Response,
} from 'express'
import { getAccountIdentityKey } from '@lixpi/constants'

import { authenticateRunnerSettingsAccount } from './runner-settings-account.ts'
import { jwtVerifier } from '../helpers/auth.ts'
import { getAgentRunnerClaudeProfileScope } from '../services/account-orchestration-options.ts'
import {
    BROWSER_CLAUDE_MOUNT,
    MAX_TERMINAL_BODY,
    browserClaudeId,
    browserClaudeTerminalPath,
    type BrowserClaudeMode,
    type BrowserClaudeTerminalPort,
} from './browser-claude-transport.ts'

const SESSION_TTL_MS = 30 * 60_000
const DISCOVERY_TTL_MS = 90_000
const LOGIN_DISCOVERY_TTL_MS = 5 * 60_000
const MAX_SLOTS = 128
const WEBSOCKET = /^\/api\/browser-claude\/t\/([a-f0-9]{64})\/ws$/u
const WEBSOCKET_MAGIC = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11'

const NATIVE_AUTHORIZE_URL = 'https://claude.com/cai/oauth/authorize'
const NATIVE_MANUAL_CALLBACK = 'https://platform.claude.com/oauth/code/callback'

const verifiedNativeAuthorizeUrl = (value: unknown): string | undefined => {
    if (
        typeof value !== 'string'
        || value.length > 3072
        || !value.startsWith(`${NATIVE_AUTHORIZE_URL}?`)
        || /[\u0000-\u0020\u007f#\\]/u.test(value)
    )
        return undefined

    try {
        const redirect = new URL(value).searchParams.getAll('redirect_uri')

        // Browser approval must return to the CLI's official manual-code page.
        // Keep Claude's original OAuth parameters, including ordering and escapes.
        return redirect.length === 1
            && redirect[0] === NATIVE_MANUAL_CALLBACK
            ? value
            : undefined
    } catch {
        return undefined
    }
}

const digest = (value: string): Buffer => createHash('sha256').update(value).digest()
const secret = (): string => randomBytes(32).toString('hex')
const sameSecret = (
    value: unknown,
    expected: Buffer | undefined,
): boolean => !!expected && browserClaudeId(value) && timingSafeEqual(
    digest(value),
    expected,
)

export const browserClaudeAccountScope = (
    stage: string,
    issuer: string,
    accountId: string,
): string => getAgentRunnerClaudeProfileScope(
    stage,
    getAccountIdentityKey(issuer, accountId),
)

export const browserClaudeLocalOrigin = (value: string | undefined): string | undefined => {
    if (!value)
        return undefined

    try {
        const url = new URL(value)

        return url.protocol === 'https:'
            && url.hostname === 'localhost'
            && !url.username
            && !url.password
            ? url.origin
            : undefined
    } catch {
        return undefined
    }
}

type BrowserClaudeActor = {
    scope: string
    customerId: string
    expiresAt: number
}

type BrowserClaudeReservation = {
    scope: string
    mode: BrowserClaudeMode
    uncertainUntil?: number
    retryStop?: () => Promise<boolean>
    stopping?: Promise<boolean>
}

type BrowserClaudeSession = {
    id: string
    reservation: BrowserClaudeReservation
    pending?: Buffer
    cookie?: Buffer
    expiresAt: number
    attachBy?: number
    timer: ReturnType<typeof setTimeout>
    socket?: Duplex
}
type Creation =
    | {
        kind: 'created'
        id: string
        fragment: string
        attachBy: number
        expiresAt: number
        resumed?: boolean
    }
    | { kind: 'busy' }
    | { kind: 'unavailable' }

class BrowserClaudeSessions {
    private readonly handoffKey = randomBytes(32)
    private readonly sessions = new Map<string, BrowserClaudeSession>()
    private readonly reservations = new Set<BrowserClaudeReservation>()

    constructor(
        private readonly terminal: BrowserClaudeTerminalPort,
        private readonly now: () => number,
    ) {}

    async create(
        actor: BrowserClaudeActor,
        mode: BrowserClaudeMode,
    ): Promise<Creation> {
        const {
            scope,
            customerId,
            expiresAt: actorExpiresAt,
        } = actor
        const now = this.now()

        for (const reservation of this.reservations) {
            if (
                reservation.uncertainUntil !== undefined
                && reservation.uncertainUntil <= now
            )
                this.reservations.delete(reservation)
            else if (
                reservation.scope === scope
                && reservation.uncertainUntil
                && reservation.retryStop
            ) {
                // Only repeat the original cancellation. A signed stop receipt releases its reservation.
                try {
                    reservation.stopping ??= reservation.retryStop()

                    if (await reservation.stopping)
                        this.reservations.delete(reservation)
                } catch {
                    // Keep ownership uncertain until the runner confirms this cancellation.
                } finally {
                    reservation.stopping = undefined
                }
            }
        }

        if (mode === 'login') {
            for (const session of this.sessions.values()) {
                if (
                    session.reservation.scope === scope
                    && session.reservation.mode === 'login'
                    && actorExpiresAt >= session.expiresAt
                    && session.pending
                    && session.attachBy !== undefined
                    && this.get(session.id)
                )
                    return {
                        kind: 'created',
                        id: session.id,
                        fragment: this.fragment(session.pending),
                        attachBy: session.attachBy,
                        expiresAt: session.expiresAt,
                        resumed: true,
                    }
            }
        }

        const accountBusy = [...this.reservations].some(
            reservation =>
                reservation.scope === scope
                && (reservation.uncertainUntil !== undefined || reservation.mode === 'login' || mode === 'login'),
        )

        if (
            accountBusy
            || this.reservations.size >= MAX_SLOTS
        )
            return { kind: 'busy' }

        const reservation: BrowserClaudeReservation = {
            scope,
            mode,
        }
        this.reservations.add(reservation)

        try {
            const placement = await this.terminal.launch(
                {
                    requestId: secret(),
                    customerId,
                    profileScope: scope,
                    mode,
                },
                retry => void (reservation.retryStop = retry),
            )

            if (
                placement.kind === 'busy'
                || placement.kind === 'unavailable'
            ) {
                this.reservations.delete(reservation)

                return placement
            }

            if (
                placement.kind === 'uncertain'
                || !browserClaudeId(placement.id)
                || this.sessions.has(placement.id)
            ) {
                reservation.uncertainUntil = this.now() + SESSION_TTL_MS

                return { kind: 'unavailable' }
            }

            const pending = randomBytes(32)
            const expiresAt = Math.min(now + SESSION_TTL_MS, actorExpiresAt)
            const discoveryMs = mode === 'login' ? LOGIN_DISCOVERY_TTL_MS : DISCOVERY_TTL_MS
            const attachBy = Math.min(expiresAt, this.now() + discoveryMs)
            const session = {
                id: placement.id,
                reservation,
                pending,
                expiresAt,
                attachBy,
                timer: this.expire(placement.id, attachBy - this.now()),
            }
            this.sessions.set(session.id, session)

            return {
                kind: 'created',
                id: session.id,
                fragment: this.fragment(pending),
                attachBy,
                expiresAt,
            }
        } catch {
            // A failed reply after a start request may hide a live container.
            reservation.uncertainUntil = this.now() + SESSION_TTL_MS

            return { kind: 'unavailable' }
        }
    }

    get(id: string): BrowserClaudeSession | undefined {
        const session = this.sessions.get(id)
        const now = this.now()

        return session
            && session.expiresAt > now
            && (session.attachBy === undefined || session.attachBy > now)
            ? session
            : undefined
    }

    exchange(
        session: BrowserClaudeSession,
        fragment: unknown,
    ): string | undefined {
        if (
            !session.pending
            || !sameSecret(
                fragment,
                digest(
                    this.fragment(session.pending),
                ),
            )
        )
            return undefined

        session.pending = undefined
        const credential = secret()
        session.cookie = digest(credential)

        return credential
    }

    attached(session: BrowserClaudeSession): void {
        session.attachBy = undefined
        clearTimeout(session.timer)
        session.timer = this.expire(session.id, session.expiresAt - this.now())
    }

    async dispose(id: string): Promise<void> {
        const session = this.sessions.get(id)

        if (!session)
            return

        this.sessions.delete(id)
        clearTimeout(session.timer)
        session.socket?.destroy()

        try {
            if (await this.terminal.close(id, retry => void (session.reservation.retryStop = retry))) {
                this.reservations.delete(session.reservation)

                return
            }
        } catch {
            // Leave the account reserved while the private controller expires.
        }

        session.reservation.uncertainUntil = Math.max(session.expiresAt, this.now() + DISCOVERY_TTL_MS)
    }

    close(): void {
        for (const id of this.sessions.keys())
            void this.dispose(id)
    }

    private fragment(nonce: Buffer): string {
        return createHmac('sha256', this.handoffKey).update(nonce).digest('hex')
    }

    private expire(
        id: string,
        delay: number,
    ): ReturnType<typeof setTimeout> {
        return setTimeout(
            () => void this.dispose(id),
            Math.max(0, delay),
        ).unref()
    }
}

const bootstrapScript = `
(async () => {
    const fragment = location.hash.slice(1)
    history.replaceState(null, '', location.pathname)
    const status = document.querySelector('#status')
    if (/^[0-9a-f]{64}$/.test(fragment)) {
        try {
            const exchange = await fetch('exchange', {
                method: 'POST',
                mode: 'same-origin',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ secret: fragment }),
            })
            if (exchange.ok) {
                location.replace(location.pathname)
                return
            }
        } catch {}
    }
    status.textContent = 'This terminal link is no longer active. Open a new terminal from Lixpi.'
})()
`
const bootstrap = `<!doctype html><html lang="en"><meta charset="utf-8"><title>Claude Code terminal</title><p id="status">Opening Claude Code...</p><script>${bootstrapScript}</script></html>`
const scriptHash = (contents: string): string => `'sha256-${digest(
    contents.replace(/\r\n?/gu, '\n'),
).toString('base64')}'`

const terminalSecurity = (response: Response): void => {
    response.setHeader('Cross-Origin-Resource-Policy', 'same-origin')
    response.setHeader('Cross-Origin-Opener-Policy', 'same-origin')
    response.setHeader('Referrer-Policy', 'no-referrer')
    response.setHeader('X-Content-Type-Options', 'nosniff')
}

const terminalCsp = (
    apiOrigin: string,
    scripts: string[],
): string =>
    [
        "default-src 'none'",
        `script-src 'self' ${  scripts.join(' ')}`,
        "style-src 'self' 'unsafe-inline'",
        "font-src 'self' data:",
        "img-src 'self' data:",
        "worker-src 'self' blob:",
        `connect-src 'self' ${  apiOrigin.replace(/^https:/u, 'wss:')}`,
        "base-uri 'none'",
        "frame-ancestors 'none'",
        "form-action 'none'",
    ].join('; ')

const scopedCookie = (id: string): string => `__Secure-lixpi-claude-${id}`
const cookieValue = (
    header: string | undefined,
    id: string,
): string | undefined => {
    const prefix = `${scopedCookie(id)}=`
    const matches = header
        ?.split(';').map(cookie => cookie.trim()).filter(cookie => cookie.startsWith(prefix))

    return matches?.length === 1 ? matches[0].slice(prefix.length) : undefined
}

const sameOriginRead = (
    headers: IncomingMessage['headers'],
    origin: string,
): boolean => (!headers.origin || headers.origin === origin)
    && (!headers['sec-fetch-site'] || headers['sec-fetch-site'] === 'same-origin' || headers['sec-fetch-site'] === 'none')

const sessionCookie = (
    headers: IncomingMessage['headers'],
    session: BrowserClaudeSession,
): boolean => sameSecret(
    cookieValue(headers.cookie, session.id),
    session.cookie,
)

const verifiedMode = (body: unknown): BrowserClaudeMode | undefined => {
    if (
        !body
        || typeof body !== 'object'
        || Array.isArray(body)
        || Object.keys(body).length !== 1
        || !('mode' in body)
    )
        return undefined

    return body.mode === 'login'
        || body.mode === 'session'
        ? body.mode
        : undefined
}

const terminalPath = (
    request: Request,
    suffix: '' | 'exchange' | 'token',
): string | undefined => {
    const id = request.params.id

    return browserClaudeId(id)
        && request.originalUrl === browserClaudeTerminalPath(id) + suffix
        ? id
        : undefined
}

const unauthorizedUpgrade = (
    socket: Duplex,
    status: 400 | 403 | 409 | 503,
): void => {
    const reason = {
        400: 'Bad Request',
        403: 'Forbidden',
        409: 'Conflict',
        503: 'Service Unavailable',
    }[status]
    socket.once('finish', () => socket.destroy())
    socket.end(`HTTP/1.1 ${status} ${reason}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`)
}

export const createBrowserClaudeRoutes = (options: {
    apiOrigin: string
    origins: ReadonlySet<string>
    settingsOrigin: string
    stage: string
    terminal: BrowserClaudeTerminalPort
    now?: () => number
    verify?: typeof jwtVerifier.verify
}): {
    router: Router
    attach: (server: Server) => void
} => {
    const {
        apiOrigin,
        origins,
        settingsOrigin,
        stage,
    } = options
    const terminal = options.terminal
    const now = options.now ?? Date.now
    const sessions = new BrowserClaudeSessions(terminal, now)
    const verify = options.verify ?? jwtVerifier.verify

    const authenticate = (request: Request) => authenticateRunnerSettingsAccount(
        request,
        stage,
        verify,
        now,
    )

    const router = Router({
        caseSensitive: true,
        strict: true,
    })

    const applyCors = (
        request: Request,
        response: Response,
        allowsOrigin: (origin: string) => boolean,
        method: 'GET' | 'POST',
    ): boolean => {
        const origin = request.get('Origin')
        response.vary('Origin')

        if (
            !origin
            || !allowsOrigin(origin)
        )
            return false

        response.setHeader('Access-Control-Allow-Origin', origin)
        response.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type')
        response.setHeader('Access-Control-Allow-Methods', `${method}, OPTIONS`)

        return true
    }

    router.use((
        _,
        response,
        next,
    ) => {
        response.setHeader('Cache-Control', 'no-store')
        next()
    })

    router.use(
        json({ limit: '1kb' }),
    )
    // Express's default parse error includes a fragment of the request body.
    router.use(
        (
            error: unknown,
            _request: Request,
            response: Response,
            _next: NextFunction,
        ) => void response.status((error as { status?: number }).status === 413 ? 413 : 400).end(),
    )

    const launchCors = (
        request: Request,
        response: Response,
    ): boolean => applyCors(
        request,
        response,
        origin => origins.has(origin),
        'POST',
    )

    router.options('/sessions', (request, response) => void response.status(launchCors(request, response) ? 204 : 403).end())

    router.post('/sessions', async (request, response) => {
        if (
            !launchCors(request, response)
            || request.originalUrl !== `${BROWSER_CLAUDE_MOUNT  }/sessions`
        ) {
            response.status(403).end()

            return
        }

        const actor = await authenticate(request)

        if (!actor) {
            response.status(401).end()

            return
        }

        const mode = verifiedMode(request.body)

        if (
            !request.is('application/json')
            || !mode
        ) {
            response.status(400).end()

            return
        }

        const placement = await sessions.create(actor, mode)

        if (placement.kind !== 'created') {
            response.status(placement.kind === 'busy' ? 429 : 503)
                .json({ code: placement.kind === 'busy' ? 'BROWSER_CLAUDE_BUSY' : 'BROWSER_CLAUDE_UNAVAILABLE' })

            return
        }

        if (
            response.destroyed
            || request.aborted
            || actor.expiresAt <= now()
        ) {
            if (!placement.resumed)
                await sessions.dispose(placement.id)

            if (!response.destroyed)
                response.status(401).end()

            return
        }

        response.status(placement.resumed ? 200 : 201).json({
            url: `${apiOrigin + browserClaudeTerminalPath(placement.id)  }#${  placement.fragment}`,
            attachBy: placement.attachBy,
            expiresAt: placement.expiresAt,
        })
    })

    const authorizePath = '/sessions/:id/authorize'
    const settingsCors = (
        request: Request,
        response: Response,
    ): boolean => applyCors(
        request,
        response,
        origin => origin === settingsOrigin,
        'GET',
    )

    router.options('/account', (request, response) => void response.status(settingsCors(request, response) ? 204 : 403).end())
    router.get('/account', async (request, response) => {
        if (
            !settingsCors(request, response)
            || request.method !== 'GET'
            || request.originalUrl !== `${BROWSER_CLAUDE_MOUNT}/account`
        ) {
            response.status(403).end()

            return
        }

        const actor = await authenticate(request)

        if (!actor) {
            response.status(401).end()

            return
        }

        const state = await terminal.account({
            requestId: secret(),
            customerId: actor.customerId,
            profileScope: actor.scope,
        })

        if (actor.expiresAt <= now())
            response.status(401).end()
        else if (
            state === 'signed-in'
            || state === 'signed-out'
        )
            response.status(200).json({ state })
        else
            response.status(503).end()
    })

    router.options(authorizePath, (request, response) => void response.status(settingsCors(request, response) ? 204 : 403).end())

    router.get(authorizePath, async (request, response) => {
        if (!settingsCors(request, response)) {
            response.status(403).end()

            return
        }

        response.setHeader('Referrer-Policy', 'no-referrer')
        response.setHeader('X-Content-Type-Options', 'nosniff')
        const id = request.params.id

        if (
            !browserClaudeId(id)
            || request.method !== 'GET'
            || request.originalUrl !== `${BROWSER_CLAUDE_MOUNT  }/sessions/${  id  }/authorize`
        ) {
            response.status(404).end()

            return
        }

        const actor = await authenticate(request)

        if (!actor) {
            response.status(401).end()

            return
        }

        const session = sessions.get(id)

        if (
            !session
            || session.reservation.mode !== 'login'
            || session.reservation.scope !== actor.scope
        ) {
            response.status(404).end()

            return
        }

        let upstream: Awaited<ReturnType<BrowserClaudeTerminalPort['read']>>

        try {
            upstream = await terminal.read(id, 'authorize')
        } catch {
            response.status(503).end()

            return
        }

        if (actor.expiresAt <= now()) {
            response.status(401).end()

            return
        }

        if (sessions.get(id) !== session) {
            response.status(404).end()

            return
        }

        if (upstream.status !== 200) {
            response.status(upstream.status === 202 ? 202 : 503).end()

            return
        }

        let url: string | undefined

        try {
            url = verifiedNativeAuthorizeUrl(JSON.parse(
                upstream.body.toString('utf8'),
            )?.url)
        } catch {
            // Malformed slot data is not safe to report or forward.
        }

        if (!url) {
            response.status(502).end()

            return
        }

        response.status(200).json({ url })
    })
    router.post('/t/:id/exchange', (request, response) => {
        terminalSecurity(response)
        const id = terminalPath(request, 'exchange')

        if (
            !id
            || request.get('Origin') !== apiOrigin
            || !sameOriginRead(request.headers, apiOrigin)
            || !request.is('application/json')
        ) {
            response.status(403).end()

            return
        }

        const session = sessions.get(id)
        const credential = session && sessions.exchange(session, request.body?.secret)

        if (
            !session
            || !credential
        ) {
            response.status(403).end()

            return
        }

        response.cookie(
            scopedCookie(id),
            credential,
            {
                httpOnly: true,
                secure: true,
                sameSite: 'strict',
                path: browserClaudeTerminalPath(id),
                maxAge: Math.max(0, session.expiresAt - now()),
            },
        )
        response.status(204).end()
    })

    const read = (suffix: '' | 'token') =>
    async (request: Request, response: Response): Promise<void> => {
        terminalSecurity(response)
        const id = terminalPath(request, suffix)
        const session = id
            && request.method === 'GET'
            ? sessions.get(id)
            : undefined

        if (!session) {
            response.status(404).end()

            return
        }

        if (
            !sameOriginRead(request.headers, apiOrigin)
            || !sessionCookie(request.headers, session)
        ) {
            if (
                suffix === ''
                && session.pending
                && !request.get('Origin')
            ) {
                response.setHeader(
                    'Content-Security-Policy',
                    terminalCsp(apiOrigin, [scriptHash(bootstrapScript)]),
                )
                response.type('html').send(bootstrap)

                return
            }

            response.status(403).end()

            return
        }

        try {
            const upstream = await terminal.read(session.id, suffix)

            if (upstream.status !== 200)
                throw new Error('Private terminal read was rejected')

            if (suffix === 'token') {
                response.type('application/json').send(upstream.body)

                return
            }

            const html = upstream.headers['content-encoding'] === 'gzip'
                ? gunzipSync(upstream.body, { maxOutputLength: MAX_TERMINAL_BODY }).toString('utf8')
                : upstream.body.toString('utf8')
            const scripts = [...html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/giu)].map(match => scriptHash(match[1]))
            response.setHeader(
                'Content-Security-Policy',
                terminalCsp(apiOrigin, scripts),
            )
            response.type('html').send(html)
        } catch {
            response.status(503).end()
        }
    }

    router.get(
        '/t/:id/',
        read(''),
    )
    router.get(
        '/t/:id/token',
        read('token'),
    )
    router.use((_, response) => void response.status(404).end())

    const upgrade = async (
        request: IncomingMessage,
        socket: Duplex,
        head: Buffer,
    ): Promise<void> => {
        const match = WEBSOCKET.exec(request.url ?? '')
        const session = match && sessions.get(match[1])
        const key = request.headers['sec-websocket-key']
        const protocol = request.headers['sec-websocket-protocol']

        if (
            !session
            || request.headers.origin !== apiOrigin
            || !sameOriginRead(request.headers, apiOrigin)
            || !sessionCookie(request.headers, session)
        ) {
            unauthorizedUpgrade(socket, 403)

            return
        }

        if (
            request.method !== 'GET'
            || request.headers.upgrade?.toLowerCase() !== 'websocket'
            || request.headers['sec-websocket-version'] !== '13'
            || typeof key !== 'string'
            || !/^[a-zA-Z0-9+/]{22}==$/u.test(key)
            || protocol !== 'tty'
            || head.length > 65_536
        ) {
            unauthorizedUpgrade(socket, 400)

            return
        }

        if (session.socket) {
            unauthorizedUpgrade(socket, 409)

            return
        }

        session.socket = socket
        socket.once('end', () => socket.destroy())

        try {
            const upstream = await terminal.upgrade(
                session.id,
                key,
                protocol,
            )
            const accept = createHash('sha1')
                .update(key + WEBSOCKET_MAGIC)
                .digest('base64')
            const acceptedProtocol = upstream.headers['sec-websocket-protocol']

            if (
                socket.destroyed
                || upstream.socket.destroyed
                || sessions.get(session.id) !== session
                || upstream.headers['sec-websocket-accept'] !== accept
                || acceptedProtocol !== protocol
            ) {
                upstream.socket.destroy()

                throw new Error('Private terminal handshake did not match')
            }

            socket.once('close', () => void sessions.dispose(session.id))
            upstream.socket.once('close', () => socket.destroy())
            upstream.socket.once('end', () => upstream.socket.destroy())
            socket.once('close', () => upstream.socket.destroy())
            sessions.attached(session)
            socket.write(
                `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${  accept
                     }${protocol ? `\r\nSec-WebSocket-Protocol: ${  protocol}` : ''  }\r\n\r\n`,
            )

            if (head.length)
                upstream.socket.write(head)

            if (upstream.head.length)
                socket.write(upstream.head)

            socket.pipe(upstream.socket).pipe(socket)
        } catch {
            if (session.socket === socket)
                session.socket = undefined

            if (socket.destroyed)
                return

            unauthorizedUpgrade(socket, 503)
        }
    }

    return {
        router,
        attach: server => {
            server.on('close', () => sessions.close())
            server.on('upgrade', (
                request,
                socket,
                head,
            ) => {
                socket.on('error', () => socket.destroy())
                void upgrade(
                    request,
                    socket,
                    head,
                )
            })
        },
    }
}
