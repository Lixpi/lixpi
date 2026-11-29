import { createHash } from 'node:crypto'
import {
    mkdtemp,
    rm,
} from 'node:fs/promises'
import {
    createServer,
    request as httpRequest,
    type IncomingMessage,
    type Server,
    type ServerResponse,
} from 'node:http'
import { type AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { type Duplex } from 'node:stream'
import { gzipSync } from 'node:zlib'
import express from 'express'
import { getAccountIdentityKey, type ClaudeAccountStatusRequest, type AgentRunnerTerminalControlRequest } from '@lixpi/constants'
import {
    afterEach,
    beforeEach,
    describe,
    expect,
    it,
    vi,
} from 'vitest'

vi.mock('../helpers/auth.ts', () => ({ jwtVerifier: { verify: vi.fn() } }))

import {
    browserClaudeAccountScope,
    browserClaudeLocalOrigin,
    createBrowserClaudeRoutes,
} from './browser-claude-routes.ts'
import {
    BROWSER_CLAUDE_MOUNT,
    RunnerBrowserClaudeTerminal,
    type BrowserClaudeLaunch,
    browserClaudeTerminalPath,
} from './browser-claude-transport.ts'

const API = 'https://localhost:3445'
const WORKSPACE = 'https://localhost:3443'
const PORTAL = 'https://localhost:3444'
const FOREIGN = 'https://localhost.example:3444'
const STAGE = 'Shelby-local'
const ISSUER = 'https://fixture.lixpi.ai/'
const SESSION_A = 'a'.repeat(64)
const SESSION_B = 'b'.repeat(64)
const customerId = (actor: string) => createHash('sha256').update(getAccountIdentityKey(ISSUER, actor), 'utf8').digest('hex')
const KEY = Buffer.alloc(16, 7).toString('base64')
const ACCEPT = createHash('sha1').update(`${KEY  }258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64')
const HTML = '<!doctype html><p>Fixture terminal</p><script>window.fixture = true</script>'

const close = async (server: Server): Promise<void> => await new Promise(resolve => {
    server.closeAllConnections()
    server.close(() => resolve())
})

const listen = async (server: Server, on: string | number): Promise<void> => await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(on, () => resolve())
})

describe('browser Claude terminal HTTP and WebSocket boundary', () => {
    const servers: Server[] = []
    const sockets = new Set<Duplex>()
    const requestLog: {
        path?: string
        headers: IncomingMessage['headers']
    }[] = []
    const launches: Extract<AgentRunnerTerminalControlRequest, { kind: 'terminal-start' }>[] = []
    const processIds = new Map<string, string>()
    const control = vi.fn<(subject: string, request: AgentRunnerTerminalControlRequest | ClaudeAccountStatusRequest) => Promise<unknown>>()
    const boundRunners = new Map<string, RunnerBrowserClaudeTerminal>()
    const closed: string[] = []
    let directory: string
    let httpPort: number
    let now: number
    let verify: ReturnType<typeof vi.fn>

    beforeEach(async () => {
        directory = await mkdtemp(join(tmpdir(), 'bc-'))
        requestLog.length = 0
        launches.length = 0
        closed.length = 0
        processIds.clear()
        boundRunners.clear()
        control.mockReset()

        const runnerFor = (actor: string) => {
            const owner = customerId(actor)
            const runnerId = `fixture-${actor}`

            return new RunnerBrowserClaudeTerminal({
                runnerId,
                directory: {
                    enrollment: id => id === runnerId ? {
                        runnerId,
                        customerId: owner,
                        publicKey: 'fixture',
                        location: 'customer',
                        profileIds: ['fixture'],
                        capabilities: ['direct-terminal'],
                    } : undefined,
                },
                requester: { request: control },
                socketDirectory: directory,
            })
        }
        const runners = new Map([
            [customerId('Alice'), runnerFor('Alice')],
            [customerId('Bob'), runnerFor('Bob')],
        ])
        now = Date.now()
        verify = vi.fn(async token => token === 'Alice'
            || token === 'Bob'
            ? { decoded: {
                iss: ISSUER,
                sub: token,
                exp: (now + 3600_000) / 1000,
            } }
            : { error: 'invalid fixture' })

        const routes = createBrowserClaudeRoutes({
            apiOrigin: API,
            settingsOrigin: PORTAL,
            origins: new Set([
                PORTAL,
                WORKSPACE,
            ]),
            stage: STAGE,
            terminal: {
                account: async target => runners.get(target.customerId)?.account(target),
                launch: async (input: BrowserClaudeLaunch, recordPendingStop) => {
                    const runner = runners.get(input.customerId)

                    if (!runner)
                        return { kind: 'unavailable' }

                    const result = await runner.launch(input, recordPendingStop)

                    if (result.kind === 'created')
                        boundRunners.set(result.id, runner)

                    return result
                },
                read: (id, path) => boundRunners.get(id)!.read(id, path),
                upgrade: (id, key, protocol) => boundRunners.get(id)!.upgrade(id, key, protocol),
                close: (id, recordPendingStop) => boundRunners.get(id)!.close(id, recordPendingStop),
            },
            now: () => now,
            verify: verify as never,
        })
        const app = express()
        app.use(BROWSER_CLAUDE_MOUNT, routes.router)
        const server = createServer(app)
        routes.attach(server)
        servers.push(server)
        await listen(server, 0)
        httpPort = (server.address() as AddressInfo).port
    })

    afterEach(async () => {
        for (const socket of sockets)
            socket.destroy()

        sockets.clear()

        for (const server of servers)
            await close(server)

        servers.length = 0
        await rm(directory, {
            recursive: true,
            force: true,
        })
    })

    const slot = async (name: string, handler: (request: IncomingMessage, response: ServerResponse) => void) => {
        const server = createServer(handler)
        await listen(server, join(directory, name))
        servers.push(server)

        return server
    }

    const healthy = (ids: string[] = []): void => {
        control.mockImplementation(async (_, request) => {
            const {
                requestId,
                customerId: owner,
                profileScope,
            } = request
            const echo = {
                ok: true,
                requestId,
                customerId: owner,
                profileScope,
            }

            if (request.kind === 'terminal-start') {
                const terminalId = ids.shift() ?? (owner === customerId('Alice') ? SESSION_A : SESSION_B)
                processIds.set(requestId, terminalId)
                launches.push(request)

                return {
                    ...echo,
                    terminalId,
                    state: 'ready',
                }
            }

            const terminalId = processIds.get(requestId)

            if (!terminalId)
                return {
                    ok: false,
                    code: 'unavailable',
                }

            if (request.kind === 'terminal-cancel') {
                closed.push(terminalId)

                return {
                    ...echo,
                    terminalId,
                    state: 'stopped',
                }
            }

            return {
                ...echo,
                terminalId,
                state: 'ready',
            }
        })
    }

    const session = async (id: string, declined = 0, authorize?: () => {
        status: number
        url: string
    }) => {
        const path = browserClaudeTerminalPath(id)
        const server = await slot(`session-${  id  }.sock`, (request, response) => {
            requestLog.push({
                path: request.url,
                headers: request.headers,
            })

            if (
                request.url === `${path  }authorize`
                && authorize
            ) {
                const {
                    status,
                    url,
                } = authorize()
                response.writeHead(status).end(status === 200 ? JSON.stringify({ url }) : undefined)

                return
            }

            if (request.url === path) {
                response.writeHead(200, {
                    'Content-Type': 'text/html',
                    'Content-Encoding': 'gzip',
                }).end(gzipSync(HTML))

                return
            }

            response.writeHead(request.url === `${path  }token` ? 200 : 404).end('{"token":""}')
        })
        server.on('upgrade', (request, socket, head) => {
            if (declined > 0) {
                declined--
                socket.end('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\nContent-Length: 0\r\n\r\n')

                return
            }

            requestLog.push({
                path: request.url,
                headers: request.headers,
            })
            sockets.add(socket)
            socket.once('close', () => sockets.delete(socket))
            socket.on('error', () => socket.destroy())
            socket.on('data', bytes => socket.write(bytes))
            socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Protocol: tty\r\nSec-WebSocket-Accept: ${
                 ACCEPT  }\r\n\r\n`)

            if (head.length)
                socket.write(head)
        })
    }

    const call = async (path: string, init: RequestInit = {}): Promise<Response> =>
        await fetch(`http://127.0.0.1:${  httpPort  }${path}`, init)

    const post = async (path: string, body: object, headers: Record<string, string> = {}): Promise<Response> =>
        await call(path, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                ...headers,
            },
            body: JSON.stringify(body),
        })

    const start = async (token = 'Alice', origin = PORTAL, mode: 'login' | 'session' = 'session'): Promise<URL> => {
        const response = await post(`${BROWSER_CLAUDE_MOUNT  }/sessions`, { mode }, {
            Origin: origin,
            Authorization: `Bearer ${  token}`,
        })
        expect(response.status).toBe(201)
        expect(response.headers.get('Access-Control-Allow-Origin')).toBe(origin)

        return new URL((await response.json()).url)
    }

    const exchange = async (url: URL, origin = API, fetchSite = 'same-origin'): Promise<Response> =>
        await post(`${url.pathname  }exchange`, { secret: url.hash.slice(1) }, {
            Origin: origin,
            'Sec-Fetch-Site': fetchSite,
        })

    const cookie = async (url: URL): Promise<string> => {
        const response = await exchange(url)
        expect(response.status).toBe(204)

        return response.headers.get('Set-Cookie')!.split(';')[0]
    }

    const webSocket = async (path: string, credential: string, origin = API, subprotocol: string | null = 'tty'): Promise<{
        status: number
        socket?: Duplex
    }> =>
        await new Promise((resolve, reject) => {
            const request = httpRequest({
                host: '127.0.0.1',
                port: httpPort,
                path,
                headers: {
                    Cookie: credential,
                    Origin: origin,
                    Connection: 'Upgrade',
                    Upgrade: 'websocket',
                    'Sec-WebSocket-Key': KEY,
                    'Sec-WebSocket-Version': '13',
                    ...(subprotocol ? { 'Sec-WebSocket-Protocol': subprotocol } : {}),
                },
            })
            request.on('error', reject)
            request.on('response', response => {
                response.resume()
                resolve({ status: response.statusCode ?? 0 })
            })
            request.on('upgrade', (response, socket) => {
                sockets.add(socket)
                socket.once('close', () => sockets.delete(socket))
                resolve({
                    status: response.statusCode ?? 0,
                    socket,
                })
            })
            request.end()
        })

    it('admits the two configured HTTPS origins and derives a stable scope from verified claims', async () => {
        const obsoleteScope = createHash('sha256').update(JSON.stringify(['desktop-claude', STAGE, getAccountIdentityKey(ISSUER, 'Alice')])).digest('hex')
        expect(browserClaudeLocalOrigin(`${API  }/path`)).toBe(API)
        expect(browserClaudeLocalOrigin(FOREIGN)).toBeUndefined()
        expect(browserClaudeLocalOrigin('http://localhost:3445')).toBeUndefined()
        expect(browserClaudeAccountScope(STAGE, ISSUER, 'Alice')).toBe(obsoleteScope)
        expect(browserClaudeAccountScope('other-stage', ISSUER, 'Alice')).not.toBe(obsoleteScope)
        healthy()
        const startPath = `${BROWSER_CLAUDE_MOUNT  }/sessions`
        expect((await post(startPath, { mode: 'session' }, {
            Origin: FOREIGN,
            Authorization: 'Bearer Alice',
        })).status).toBe(403)
        expect((await post(startPath, { mode: 'session' }, { Origin: PORTAL })).status).toBe(401)
        expect((await post(startPath, {
            mode: 'login',
            scope: 'other',
        }, {
            Origin: PORTAL,
            Authorization: 'Bearer Alice',
        })).status).toBe(400)
        expect(requestLog).toEqual([])

        const alice = await start('Alice', PORTAL, 'login')
        const bob = await start('Bob', WORKSPACE)
        expect(alice.origin).toBe(API)
        expect(alice.pathname).toBe(browserClaudeTerminalPath(SESSION_A))
        expect(alice.search).toBe('')
        expect(alice.hash).toMatch(/^#[a-f0-9]{64}$/u)
        expect(bob.pathname).toBe(browserClaudeTerminalPath(SESSION_B))
        expect(launches).toEqual([
            {
                kind: 'terminal-start',
                requestId: expect.stringMatching(/^[a-f0-9]{64}$/u),
                customerId: customerId('Alice'),
                profileScope: obsoleteScope,
                mode: 'login',
                launchExpiresAt: expect.any(Number),
            },
            {
                kind: 'terminal-start',
                requestId: expect.stringMatching(/^[a-f0-9]{64}$/u),
                customerId: customerId('Bob'),
                profileScope: browserClaudeAccountScope(STAGE, ISSUER, 'Bob'),
                mode: 'session',
                launchExpiresAt: expect.any(Number),
            },
        ])
        expect(launches[0].requestId).not.toBe(launches[1].requestId)
        expect(control.mock.calls.map(([subject]) => subject)).toEqual(
            ['Alice', 'Bob'].map(actor => `conversation.runner.${Buffer.from(`fixture-${actor}`).toString('hex')}.control`),
        )
        expect(requestLog).toEqual([])
        expect((await post(startPath, { mode: 'session' }, {
            Origin: WORKSPACE,
            Authorization: 'Bearer Alice',
        })).status).toBe(429)
    })

    it('holds the account reservation when the runner cannot prove an uncertain launch stopped', async () => {
        healthy()
        expect((await start()).pathname).toBe(browserClaudeTerminalPath(SESSION_A))

        control.mockResolvedValueOnce({
            ok: true,
            terminalId: SESSION_B,
            state: 'ready',
        })
        const route = `${BROWSER_CLAUDE_MOUNT}/sessions`
        const headers = {
            Origin: WORKSPACE,
            Authorization: 'Bearer Bob',
        }
        expect((await post(route, { mode: 'session' }, headers)).status).toBe(503)
        expect((await post(route, { mode: 'session' }, headers)).status).toBe(429)
        expect(control.mock.calls.map(([, request]) => request.kind)).toEqual([
            'terminal-start',
            'terminal-start',
            'terminal-cancel',
            'terminal-cancel',
        ])
        expect(launches).toHaveLength(1)
    })

    it('reopens the same unclaimed login and stops issuing links after redemption', async () => {
        healthy()
        const first = await start('Alice', PORTAL, 'login')
        const reopened = await post(`${BROWSER_CLAUDE_MOUNT}/sessions`, { mode: 'login' }, {
            Origin: PORTAL,
            Authorization: 'Bearer Alice',
        })
        expect(reopened.status).toBe(200)
        const handoff = await reopened.json()
        expect(handoff.attachBy).toBe(now + 5 * 60_000)
        expect(handoff.expiresAt).toBe(now + 30 * 60_000)
        const retry = new URL(handoff.url)
        expect(retry.href).toBe(first.href)
        expect(launches).toHaveLength(1)
        expect((await exchange(retry)).status).toBe(204)
        expect((await exchange(first)).status).toBe(403)
        expect((await post(`${BROWSER_CLAUDE_MOUNT}/sessions`, { mode: 'login' }, {
            Origin: PORTAL,
            Authorization: 'Bearer Alice',
        })).status).toBe(429)
    })

    it('releases an uncertain launch on retry only after the runner confirms the original cancellation', async () => {
        healthy()
        control.mockResolvedValueOnce({ ok: true }).mockResolvedValueOnce(undefined)
        const headers = {
            Origin: PORTAL,
            Authorization: 'Bearer Alice',
        }
        expect((await post(`${BROWSER_CLAUDE_MOUNT}/sessions`, { mode: 'login' }, headers)).status).toBe(503)
        const original = control.mock.calls[0]![1]
        control.mockResolvedValueOnce({
            ...original,
            ok: true,
            terminalId: SESSION_A,
            state: 'stopped',
        })
        await start('Alice', PORTAL, 'login')
        expect(control.mock.calls[1]![1]).toEqual(control.mock.calls[2]![1])
        expect(launches).toHaveLength(1)
    })

    it('returns only the verified Settings account state and distinguishes a wrong-scope reply from signed out', async () => {
        const path = `${BROWSER_CLAUDE_MOUNT}/account`
        const headers = {
            Origin: PORTAL,
            Authorization: 'Bearer Alice',
        }
        expect((await call(path, { headers: { Origin: WORKSPACE } })).status).toBe(403)
        expect((await call(path, { headers: { Origin: PORTAL } })).status).toBe(401)

        for (const state of ['signed-in', 'signed-out']) {
            control.mockImplementationOnce(async (_, request) => ({
                ...request,
                ok: true,
                state,
                email: 'fixture',
            }))
            const reply = await call(path, { headers })
            expect(reply.status).toBe(200)
            expect(await reply.json()).toEqual({ state })
        }

        control.mockImplementationOnce(async (_, request) => ({
            ...request,
            ok: true,
            state: 'signed-in',
            profileScope: 'foreign',
        }))
        expect((await call(path, { headers })).status).toBe(503)
        expect(launches).toHaveLength(0)
    })

    it('polls only from Settings as the verified login owner before attaching ttyd', async () => {
        healthy()
        let result = {
            status: 202,
            url: '',
        }
        await session(SESSION_A, 0, () => result)
        await session(SESSION_B)
        const login = await start('Alice', PORTAL, 'login')
        const ordinary = await start('Bob', WORKSPACE)
        const path = `${BROWSER_CLAUDE_MOUNT  }/sessions/${  SESSION_A  }/authorize`
        const ordinaryPath = `${BROWSER_CLAUDE_MOUNT  }/sessions/${  SESSION_B  }/authorize`
        const headers = {
            Authorization: 'Bearer Alice',
            Origin: PORTAL,
        }
        const preflight = await call(path, {
            method: 'OPTIONS',
            headers: { Origin: PORTAL },
        })
        expect(preflight.status).toBe(204)
        expect(preflight.headers.get('Access-Control-Allow-Methods')).toBe('GET, OPTIONS')
        expect((await call(path, { headers: {
            ...headers,
            Origin: WORKSPACE,
        } })).status).toBe(403)
        expect((await call(path, { headers: { Origin: PORTAL } })).status).toBe(401)
        expect((await call(path, { headers: {
            ...headers,
            Authorization: 'Bearer Bob',
        } })).status).toBe(404)
        expect((await call(ordinaryPath, { headers: {
            ...headers,
            Authorization: 'Bearer Bob',
        } })).status).toBe(404)
        expect((await call(`${path  }?source=query`, { headers })).status).toBe(404)
        expect(
            requestLog.filter(entry => entry.path?.endsWith('/authorize')),
        ).toEqual([])

        const pending = await call(path, { headers })
        expect(pending.status).toBe(202)
        expect(await pending.text()).toBe('')
        expect(pending.headers.get('Cache-Control')).toBe('no-store')

        const valid = 'https://claude.com/cai/oauth/authorize?state=fixture%2fstate&redirect_uri=https%3A%2F%2Fplatform.claude.com%2Foauth%2Fcode%2Fcallback&code_challenge=unchanged'
        result = {
            status: 200,
            url: valid,
        }
        const authorized = await call(path, { headers })
        expect(authorized.status).toBe(200)
        expect(authorized.headers.get('Cache-Control')).toBe('no-store')
        expect(authorized.headers.get('Access-Control-Allow-Origin')).toBe(PORTAL)
        expect(authorized.headers.get('Referrer-Policy')).toBe('no-referrer')
        expect(await authorized.json()).toEqual({ url: valid })
        const forwarded = requestLog.filter(entry => entry.path?.endsWith('/authorize'))
        expect(forwarded).toHaveLength(2)
        expect(forwarded.every(entry => entry.path === `${login.pathname  }authorize` && !entry.headers.authorization && !entry.headers.cookie)).toBe(true)
        expect(ordinary.pathname).not.toBe(login.pathname)

        for (const unsupported of [
            valid.replace('https://claude.com/', 'https://claude.com.example/'),
            valid.replace('https://claude.com/', 'https://claude.com:444/'),
            valid.replace('https://claude.com/', 'https://claude.com@somewhere.example/'),
            valid.replace('/cai/oauth/authorize', '/web/oauth/authorize'),
            valid.replace('platform.claude.com', 'localhost%3A4444'),
            `${valid  }&redirect_uri=https%3A%2F%2Fplatform.claude.com%2Foauth%2Fcode%2Fcallback`,
            `${valid  }#token`,
        ]) {
            result = {
                status: 200,
                url: unsupported,
            }
            const rejected = await call(path, { headers })
            expect(rejected.status).toBe(502)
            expect(await rejected.text()).toBe('')
        }
    })

    it('leaves login discovery open for five minutes without extending an unattached normal session', async () => {
        healthy()
        await session(SESSION_A, 0, () => ({
            status: 202,
            url: '',
        }))
        await session(SESSION_B)
        const login = await start('Alice', PORTAL, 'login')
        const normal = await start('Bob', WORKSPACE)
        const path = `${BROWSER_CLAUDE_MOUNT  }/sessions/${  SESSION_A  }/authorize`
        const headers = {
            Origin: PORTAL,
            Authorization: 'Bearer Alice',
        }
        now += 240_000
        expect((await call(path, { headers })).status).toBe(202)
        expect((await call(normal.pathname)).status).toBe(404)
        now += 60_001
        expect((await call(path, { headers })).status).toBe(404)
        expect((await call(login.pathname)).status).toBe(404)
    })

    it('exchanges an unlogged URL fragment once and scopes all terminal reads to one cookie', async () => {
        healthy()
        await session(SESSION_A)
        await session(SESSION_B)
        const alice = await start()
        const bob = await start('Bob', WORKSPACE)
        const bootstrap = await call(alice.pathname, { headers: { 'Sec-Fetch-Site': 'same-site' } })
        expect(bootstrap.status).toBe(200)
        const html = await bootstrap.text()
        expect(html).toContain('history.replaceState')
        expect(html).not.toContain(alice.hash.slice(1))
        expect(bootstrap.headers.get('Content-Security-Policy')).toContain("'sha256-")
        expect((await exchange(alice, PORTAL, 'same-site')).status).toBe(403)
        expect((await exchange(alice, API, 'same-site')).status).toBe(403)
        const malformed = await call(`${alice.pathname  }exchange`, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                Origin: API,
            },
            body: `{"secret":"${  alice.hash.slice(1)}`,
        })
        expect(malformed.status).toBe(400)
        expect(await malformed.text()).toBe('')
        const redeemed = await exchange(alice)
        const setCookie = redeemed.headers.get('Set-Cookie')!
        const credential = setCookie.split(';')[0]
        expect(redeemed.status).toBe(204)
        expect(setCookie).toContain('HttpOnly; Secure; SameSite=Strict')
        expect(setCookie).toContain(`Path=${  alice.pathname}`)
        expect(setCookie).not.toContain(alice.hash.slice(1))
        expect((await exchange(alice)).status).toBe(403)
        expect((await call(`${alice.pathname  }token`, { headers: {
            Cookie: credential,
            Origin: PORTAL,
        } })).status).toBe(403)
        expect((await call(`${bob.pathname  }token`, { headers: { Cookie: credential } })).status).toBe(403)
        expect((await call(`${alice.pathname  }token?secret=${  alice.hash.slice(1)}`, { headers: { Cookie: credential } })).status).toBe(404)
        expect((await call(alice.pathname, { headers: { Cookie: `${credential  }; ${  credential}` } })).status).toBe(403)

        const terminal = await call(alice.pathname, { headers: {
            Cookie: credential,
            'Sec-Fetch-Site': 'same-origin',
        } })
        expect(await terminal.text()).toBe(HTML)
        const csp = terminal.headers.get('Content-Security-Policy')!
        expect(csp).toContain("frame-ancestors 'none'")
        expect(csp).toContain("'sha256-")
        expect(csp).toContain('wss://localhost:3445')
        expect((await call(`${alice.pathname  }token`, { headers: { Cookie: credential } })).status).toBe(200)
        const upstream = requestLog.filter(entry => entry.path?.startsWith(alice.pathname))
        expect(upstream).toHaveLength(2)
        expect(upstream.every(entry => !entry.headers.cookie && !entry.headers.authorization)).toBe(true)
        expect(JSON.stringify(requestLog)).not.toContain(alice.hash.slice(1))
        expect(JSON.stringify(requestLog)).not.toContain(credential)
    })

    it('keeps a terminal alive after a missing subprotocol and a rejected private handshake', async () => {
        healthy()
        await session(SESSION_A, 1)
        const url = await start()
        const credential = await cookie(url)
        const path = `${url.pathname  }ws`
        expect((await webSocket(path, credential, API, null)).status).toBe(400)
        expect((await webSocket(path, credential)).status).toBe(503)
        expect(closed).toEqual([])
        expect((await call(`${url.pathname  }token`, { headers: { Cookie: credential } })).status).toBe(200)
        expect((await webSocket(path, credential)).status).toBe(101)
    })

    it('allows a new request after an authenticated no-start or busy reply', async () => {
        healthy()
        const route = `${BROWSER_CLAUDE_MOUNT}/sessions`
        const headers = {
            Origin: WORKSPACE,
            Authorization: 'Bearer Bob',
        }
        control.mockResolvedValueOnce({
            ok: false,
            code: 'unavailable',
        })
        control.mockResolvedValueOnce({
            ok: false,
            code: 'busy',
        })
        expect((await post(route, { mode: 'session' }, headers)).status).toBe(503)
        expect((await post(route, { mode: 'session' }, headers)).status).toBe(429)
        expect((await start('Bob')).pathname).toBe(browserClaudeTerminalPath(SESSION_B))
        expect(control.mock.calls.map(([, request]) => request.kind)).toEqual([
            'terminal-start',
            'terminal-start',
            'terminal-start',
        ])
    })

    it('relays only the authorized terminal upgrade and disposes it when the browser disconnects', async () => {
        healthy()
        await session(SESSION_A)
        const alice = await start()
        const credential = await cookie(alice)
        const path = `${alice.pathname  }ws`
        expect((await webSocket(path, credential, WORKSPACE)).status).toBe(403)
        expect((await webSocket(path, '', API)).status).toBe(403)
        expect((await webSocket(`${path  }?token=external`, credential)).status).toBe(403)

        const attached = await webSocket(path, credential)
        expect(attached.status).toBe(101)
        const socket = attached.socket!
        const echoed = new Promise(resolve => socket.once('data', resolve))
        const frame = Buffer.from([0x82, 0x81, 0x01, 0x02, 0x03, 0x04, 0x41])
        socket.write(frame)
        expect(await echoed).toEqual(frame)
        expect((await webSocket(path, credential)).status).toBe(409)
        const upstream = requestLog.find(entry => entry.path === path)!
        expect(upstream.headers['sec-websocket-protocol']).toBe('tty')
        expect(upstream.headers.cookie).toBeUndefined()

        socket.destroy()
        await vi.waitFor(() => expect(closed).toContain(SESSION_A))
        expect((await webSocket(path, credential)).status).toBe(403)
    })

    it('keeps two same-account terminal tabs isolated and closes only the detached session', async () => {
        await session(SESSION_A)
        await session(SESSION_B)
        healthy([SESSION_A, SESSION_B])
        const left = await start('Alice', WORKSPACE)
        const right = await start('Alice', PORTAL)
        expect(left.pathname).toBe(browserClaudeTerminalPath(SESSION_A))
        expect(right.pathname).toBe(browserClaudeTerminalPath(SESSION_B))
        const leftCredential = await cookie(left)
        const rightCredential = await cookie(right)
        expect(leftCredential.split('=')[1]).not.toBe(rightCredential.split('=')[1])
        const wrongCredential = `${rightCredential.split('=')[0]  }=${  leftCredential.split('=')[1]}`
        expect((await call(`${right.pathname  }token`, { headers: { Cookie: wrongCredential } })).status).toBe(403)
        const a = await webSocket(`${left.pathname  }ws`, leftCredential)
        const b = await webSocket(`${right.pathname  }ws`, rightCredential)
        expect([a.status, b.status]).toEqual([101, 101])

        a.socket!.destroy()
        await vi.waitFor(() => expect(closed).toEqual([SESSION_A]))
        expect((await webSocket(`${left.pathname  }ws`, leftCredential)).status).toBe(403)
        expect((await call(`${right.pathname  }token`, { headers: { Cookie: rightCredential } })).status).toBe(200)
        const echo = new Promise(resolve => b.socket!.once('data', resolve))
        const frame = Buffer.from([0x82, 0x80, 0x01, 0x02, 0x03, 0x04])
        b.socket!.write(frame)
        expect(await echo).toEqual(frame)
        expect((await post(`${BROWSER_CLAUDE_MOUNT  }/sessions`, { mode: 'login' }, {
            Origin: PORTAL,
            Authorization: 'Bearer Alice',
        })).status).toBe(429)
        expect(closed).toEqual([SESSION_A])
    })

    it('rejects redeemed credentials and unused links after their authenticated lease expires', async () => {
        healthy()
        await session(SESSION_A)
        await session(SESSION_B)
        const alice = await start()
        const bob = await start('Bob')
        const credential = await cookie(alice)
        now += 30 * 60_000 + 1
        expect((await exchange(bob)).status).toBe(403)
        expect((await call(alice.pathname, { headers: { Cookie: credential } })).status).toBe(404)
        expect((await webSocket(`${alice.pathname  }ws`, credential)).status).toBe(403)
    })
})
