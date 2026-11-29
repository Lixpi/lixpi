import { approvalUrl } from './claude-approval-url.ts'
import {
    spawn,
    type ChildProcess,
} from 'node:child_process'
import {
    chmodSync,
    lchownSync,
    lstatSync,
    mkdirSync,
    readFileSync,
    readdirSync,
    unlinkSync,
    type Stats,
} from 'node:fs'
import {
    createServer,
    request,
    type IncomingMessage,
    type RequestListener,
    type Server,
    type ServerResponse,
} from 'node:http'
import {
    connect,
    Socket,
} from 'node:net'
import { join } from 'node:path'
import {
    type Duplex,
} from 'node:stream'
import { setTimeout as delay } from 'node:timers/promises'
import {
    homeDirectory,
    opaqueId,
    workDirectory,
} from './account-profile-storage.ts'
import { terminalOutput } from './terminal-websocket-filter.ts'

type SessionMode = 'login' | 'session'

type SessionState = {
    closing: boolean
    mode: SessionMode
    approvalUrl?: string
}

const controlRoot = '/run/lixpi-claude'
const backendSocket = '/tmp/lixpi-ttyd.sock'
const backendHeaders = {
    host: 'localhost',
    origin: 'http://localhost',
}
const terminalPage = readFileSync('/opt/agent-sandbox/ttyd.html')
const socketName = /^session-[a-f0-9]{64}\.sock$/

const errorCode = (error: unknown): string | undefined => error instanceof Error
    && 'code' in error
    && typeof error.code === 'string'
    ? error.code
    : undefined

const messageApprovalUrl = (message: unknown): unknown => typeof message === 'object'
    && message !== null
    && 'approvalUrl' in message
    ? message.approvalUrl
    : undefined

const timeout = (
    name: string,
    fallback: number,
): number => {
    const value = Number(process.env[name] ?? fallback)

    if (
        !Number.isSafeInteger(value)
        || value < 1_000
        || value > 86_400_000
    )
        throw new Error('Invalid browser terminal timeout')

    return value
}

const idleMs = timeout('BROWSER_TERMINAL_IDLE_MS', 120_000)
const deadlineMs = timeout('BROWSER_TERMINAL_DEADLINE_MS', 1_800_000)
const id = process.env.LIXPI_RUNNER_TERMINAL_ID
const uid = Number(process.env.LIXPI_RUNNER_TERMINAL_UID)
const mode = process.env.LIXPI_RUNNER_TERMINAL_MODE

if (
    !id
    || !opaqueId.test(id)
    || !Number.isSafeInteger(uid)
    || uid < 100_000
    || uid > 2_147_483_647
    || (mode !== 'login' && mode !== 'session')
)
    throw new Error('Invalid direct terminal configuration')

let sessionPath: string | undefined
let stopping = false

process.umask(0o077)
mkdirSync(
    controlRoot,
    {
        recursive: true,
        mode: 0o700,
    },
)
const control = lstatSync(controlRoot)

if (
    !control.isDirectory()
    || control.uid !== 0
    || control.gid !== 0
)
    throw new Error('Invalid browser terminal control directory')

chmodSync(controlRoot, 0o700)

const removeSocket = (
    path: string,
    previous?: Stats,
): void => {
    try {
        const present = lstatSync(path)

        if (
            present.isSocket()
            && present.uid === 0
            && (!previous || (present.ino === previous.ino && present.dev === previous.dev))
        )
            unlinkSync(path)
    } catch (error) {
        if (errorCode(error) !== 'ENOENT')
            throw error
    }
}

const removeStaleSocket = (name: string): Promise<void> | undefined => {
    const path = join(controlRoot, name)
    let previous: Stats

    try {
        previous = lstatSync(path)
    } catch (error) {
        if (errorCode(error) === 'ENOENT')
            return undefined

        throw error
    }

    if (
        !previous.isSocket()
        || previous.uid !== 0
    )
        return undefined

    const existing = previous

    return new Promise<void>((resolve, reject) => {
        const probe = connect(path)
        probe.once('connect', () => probe.destroy())
        probe.setTimeout(200, () => probe.destroy())
        probe.once('close', () => resolve())
        probe.once('error', error => {
            if (errorCode(error) === 'ECONNREFUSED') {
                try {
                    removeSocket(path, existing)
                } catch (failure) {
                    reject(failure)
                }
            }
        })
    })
}

const shutdown = (code = 0): void => {
    if (stopping)
        return

    stopping = true

    try {
        if (sessionPath)
            removeSocket(sessionPath)
    } finally {
        // The container supervisor exits as well and the kernel clears the entire PID namespace.
        process.exit(code)
    }
}

const decline = (
    req: IncomingMessage,
    res: ServerResponse,
    status: number,
): void => {
    req.resume()
    res.writeHead(
        status,
        {
            connection: 'close',
            'cache-control': 'no-store',
        },
    ).end()
}

const httpServer = (listener: RequestListener): Server => {
    const server = createServer(
        {
            requestTimeout: 5_000,
            headersTimeout: 5_000,
            maxHeaderSize: 8_192,
        },
        listener,
    )
    server.setTimeout(10_000)

    return server
}

const listen = async (
    server: Server,
    path: string,
): Promise<void> => {
    await new Promise<void>((resolve, reject) => {
        server.once('error', reject)
        server.listen(path, () => {
            server.off('error', reject)
            resolve()
        })
    })
    chmodSync(path, 0o600)
    server.on('error', () => shutdown(1))
}

const serveTerminal = (
    res: ServerResponse,
    contentType: string,
    content: string | Buffer,
): void => {
    res.writeHead(
        200,
        {
            'content-type': contentType,
            'content-length': Buffer.byteLength(content),
            'cache-control': 'no-store',
            'referrer-policy': 'no-referrer',
            'x-content-type-options': 'nosniff',
        },
    ).end(content)
}

const rejectUpgrade = (
    socket: Duplex,
    status: number,
    reason: string,
): void => void socket.end(`HTTP/1.1 ${status} ${reason}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`)

const stopWorkload = (child: ChildProcess): Promise<boolean> => {
    if (
        child.exitCode !== null
        || child.signalCode !== null
    )
        return Promise.resolve(child.exitCode === 0)

    return new Promise<boolean>(resolve => {
        const done = (success: boolean): void => {
            clearTimeout(timer)
            child.off('exit', exited)
            resolve(success)
        }
        const exited = (code: number | null): void => void done(code === 0)
        const timer = setTimeout(() => done(false), 2_500)
        child.once('exit', exited)
        child.send('retire', error => {
            if (error)
                done(false)
        })
    })
}

const sessionServer = (
    id: string,
    child: ChildProcess,
    state: SessionState,
): Server => {
    const base = `/api/browser-claude/t/${id}`
    const html = `${base}/`
    const token = `${base}/token`
    const websocket = `${base}/ws`
    let activeClient: Socket | undefined
    let idle: NodeJS.Timeout | undefined

    const closeSession = async (res?: ServerResponse): Promise<void> => {
        state.closing = true
        clearTimeout(idle)
        clearTimeout(deadline)
        activeClient?.destroy()
        const stopped = await stopWorkload(child)

        if (res) {
            res.writeHead(stopped ? 204 : 503, { connection: 'close' }).end(() => shutdown(stopped ? 0 : 1))
            // Still tear down if the requesting client disconnected during worker shutdown.
            res.once('close', () => shutdown(stopped ? 0 : 1))

            if (res.destroyed)
                shutdown(stopped ? 0 : 1)
        } else
            shutdown(stopped ? 0 : 1)
    }

    const disconnected = (): void => {
        clearTimeout(idle)

        if (!state.closing)
            idle = setTimeout(() => void closeSession(), idleMs)
    }

    const server = httpServer((req, res) => {
        if (state.closing)
            decline(
                req,
                res,
                409,
            )
        else if (
            req.method === 'DELETE'
            && req.url === `/sessions/${id}`
        )
            void closeSession(res)
        else if (
            state.mode === 'login'
            && req.method === 'GET'
            && req.url === `${base}/authorize`
        ) {
            res.setHeader('Cache-Control', 'no-store')

            if (state.approvalUrl)
                serveTerminal(
                    res,
                    'application/json; charset=utf-8',
                    JSON.stringify({ url: state.approvalUrl }),
                )
            else
                res.writeHead(202).end()
        } else if (
            req.method === 'GET'
            && req.url === html
        ) {
            // The workload can write to its own private Unix socket. Serve the pinned package's
            // immutable frontend so a sandbox process cannot make the API origin serve its HTML.
            serveTerminal(
                res,
                'text/html; charset=utf-8',
                terminalPage,
            )
        } else if (
            req.method === 'GET'
            && req.url === token
        )
            serveTerminal(
                res,
                'application/json; charset=utf-8',
                '{"token":""}',
            )
        else
            decline(
                req,
                res,
                404,
            )
    })

    server.on('upgrade', (
        req,
        socket,
        head,
    ) => {
        // The HTTP server always supplies a net.Socket for upgrades.
        if (!(socket instanceof Socket)) {
            socket.destroy()

            return
        }

        const key = req.headers['sec-websocket-key']

        if (
            req.method !== 'GET'
            || req.url !== websocket
        ) {
            rejectUpgrade(
                socket,
                404,
                'Not Found',
            )

            return
        }

        if (
            req.headers.upgrade?.toLowerCase() !== 'websocket'
            || req.headers['sec-websocket-protocol'] !== 'tty'
            || req.headers['sec-websocket-version'] !== '13'
            || key === undefined
            || !/^[A-Za-z0-9+/]{22}==$/.test(key)
            || head.length > 65_536
        ) {
            rejectUpgrade(
                socket,
                400,
                'Bad Request',
            )

            return
        }

        if (
            activeClient
            || state.closing
        ) {
            rejectUpgrade(
                socket,
                409,
                'Conflict',
            )

            return
        }

        activeClient = socket
        socket.setTimeout(0)
        socket.pause()
        const upstream = request({
            socketPath: backendSocket,
            path: websocket,
            headers: {
                ...backendHeaders,
                connection: 'Upgrade',
                upgrade: 'websocket',
                'sec-websocket-key': key,
                'sec-websocket-protocol': 'tty',
                'sec-websocket-version': '13',
            },
            agent: false,
        })
        socket.once('close', () => {
            activeClient = undefined
            upstream.destroy()
            disconnected()
        })
        socket.once('error', () => socket.destroy())
        upstream.setTimeout(5_000, () => upstream.destroy())
        upstream.once(
            'error',
            () => rejectUpgrade(
                socket,
                503,
                'Service Unavailable',
            ),
        )
        upstream.once('response', response => {
            response.destroy()
            rejectUpgrade(
                socket,
                503,
                'Service Unavailable',
            )
        })
        upstream.once('upgrade', (
            response,
            tty,
            earlyData,
        ) => {
            const accept = response.headers['sec-websocket-accept']

            if (
                response.statusCode !== 101
                || response.headers['sec-websocket-protocol'] !== 'tty'
                || accept === undefined
                || !/^[A-Za-z0-9+/]{27}=$/.test(accept)
            ) {
                tty.destroy()
                rejectUpgrade(
                    socket,
                    503,
                    'Service Unavailable',
                )

                return
            }

            clearTimeout(idle)
            tty.setTimeout(0)
            tty.once('error', () => tty.destroy())
            tty.once('close', () => socket.destroy())
            socket.once('close', () => tty.destroy())
            socket.write(
                `HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Accept: ${accept}\r\nSec-WebSocket-Protocol: tty\r\n\r\n`,
            )
            const output = terminalOutput()
            output.once('error', () => {
                tty.destroy()
                socket.destroy()
            })
            output.pipe(socket)

            if (earlyData.length > 0)
                output.write(earlyData)

            if (head.length > 0)
                tty.write(head)

            tty.pipe(output)
            socket.pipe(tty)
            socket.resume()
        })
        upstream.end()
    })

    const deadline = setTimeout(() => void closeSession(), deadlineMs)

    if (state.mode === 'login')
        idle = setTimeout(
            () => void closeSession(),
            Math.max(idleMs, 300_000),
        )
    else
        disconnected()

    return server
}

const waitForBackend = async (
    child: ChildProcess,
    id: string,
): Promise<void> => {
    const expires = Date.now() + 5_000

    while (
        child.exitCode === null
        && child.signalCode === null
        && Date.now() < expires
    ) {
        const ready = await new Promise<boolean>(resolve => {
            const upstream = request(
                {
                    socketPath: backendSocket,
                    path: `/api/browser-claude/t/${id}/token`,
                    headers: backendHeaders,
                    agent: false,
                },
                response => {
                    response.resume()
                    resolve(response.statusCode === 200)
                },
            )
            upstream.setTimeout(200, () => upstream.destroy())
            upstream.once('error', () => resolve(false))
            upstream.end()
        })

        if (ready)
            return

        await delay(50)
    }

    throw new Error('Terminal did not start')
}

const startSession = async (
    uid: number,
    mode: SessionMode,
    id: string,
): Promise<void> => {
    for (const directory of [homeDirectory, workDirectory]) {
        chmodSync(directory, 0o700)
        lchownSync(
            directory,
            uid,
            uid,
        )
    }

    const child = spawn(
        process.execPath,
        ['/opt/agent-sandbox/src/claude-terminal-process.ts', String(uid), id, mode],
        {
            env: {},
            stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
        },
    )
    let published = false
    const state: SessionState = {
        closing: false,
        mode,
    }

    if (mode === 'login') {
        child.on('message', message => {
            const url = approvalUrl(
                messageApprovalUrl(message),
            )

            if (
                url
                && !state.approvalUrl
            )
                state.approvalUrl = url
        })
    }

    child.once('error', () => {
        if (
            published
            && !state.closing
        )
            shutdown(1)
    })
    child.once('exit', code => {
        if (
            published
            && !state.closing
        )
            shutdown(code ?? 1)
    })
    await waitForBackend(child, id)
    const path = join(controlRoot, `session-${id}.sock`)
    await listen(
        sessionServer(
            id,
            child,
            state,
        ),
        path,
    )
    sessionPath = path

    if (
        child.exitCode !== null
        || child.signalCode !== null
    )
        throw new Error('Terminal stopped during startup')

    published = true
}

process.once('SIGTERM', () => shutdown())
process.once('SIGINT', () => shutdown())
await Promise.all(
    readdirSync(controlRoot).filter(name => socketName.test(name)).map(name => removeStaleSocket(name)),
)

try {
    await startSession(
        uid,
        mode,
        id,
    )
} catch {
    shutdown(1)
}
