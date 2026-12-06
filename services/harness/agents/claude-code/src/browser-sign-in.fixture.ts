import assert from 'node:assert/strict'
import { approvalUrl } from './claude-approval-url.ts'
import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { readdirSync } from 'node:fs'
import { request } from 'node:http'
import {
    type Socket,
} from 'node:net'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

type HttpResult = {
    code: number | undefined
    bytes: Buffer
}

type UpgradeRefusal = {
    code: number | undefined
}

type UpgradedTerminal = {
    code: 101
    socket: Socket
    head: Buffer
}

type UpgradeResult = UpgradeRefusal | UpgradedTerminal

// Run from a disposable root client with only the test control volume mounted.
const root = '/run/lixpi-claude'
const id = process.argv[2]
assert.ok(typeof id === 'string' && /^[a-f0-9]{64}$/.test(id))
assert.ok(!readdirSync(root).some(name => name.startsWith('slot-')), 'The workload must expose only its session socket')

const http = (
    socketPath: string,
    path: string,
    method = 'GET',
): Promise<HttpResult> =>
    new Promise((resolve, reject) => {
        const req = request(
            {
                socketPath,
                path,
                method,
                agent: false,
            },
            async response => {
                const chunks: Buffer[] = []

                try {
                    for await (const chunk of response)
                        chunks.push(chunk)

                    resolve({
                        code: response.statusCode,
                        bytes: Buffer.concat(chunks),
                    })
                } catch (error) {
                    reject(error)
                }
            },
        )
        req.on('error', reject)
        req.setTimeout(
            5_500,
            () => req.destroy(
                new Error('HTTP proof timed out'),
            ),
        )
        req.end()
    })

const upgrade = (
    socketPath: string,
    path: string,
): Promise<UpgradeResult> =>
    new Promise((resolve, reject) => {
        const req = request({
            socketPath,
            path,
            headers: {
                connection: 'Upgrade',
                upgrade: 'websocket',
                'sec-websocket-key': randomBytes(16).toString('base64'),
                'sec-websocket-protocol': 'tty',
                'sec-websocket-version': '13',
            },
            agent: false,
        })
        req.on('error', reject)
        req.on(
            'upgrade',
            (
                _response,
                socket,
                head,
            ) => resolve({
                code: 101,
                socket,
                head,
            }),
        )
        req.on(
            'response',
            response => {
                response.resume()
                resolve({ code: response.statusCode })
            },
        )
        req.setTimeout(
            5_000,
            () => req.destroy(
                new Error('WebSocket proof timed out'),
            ),
        )
        req.end()
    })

const terminal = (result: UpgradeResult): UpgradedTerminal => {
    assert.equal(result.code, 101)
    assert.ok('socket' in result)

    return result
}

const readStringField = (
    bytes: Buffer,
    field: string,
): string => {
    const value: unknown = JSON.parse(
        bytes.toString(),
    )
    assert.ok(typeof value === 'object' && value !== null)
    const entry: unknown = Reflect.get(value, field)
    assert.ok(typeof entry === 'string')

    return entry
}

const clientMessage = (
    message: string | Buffer,
    opcode = 0x82,
): Buffer => {
    const payload = Buffer.from(message)
    assert.ok(payload.length <= 125)
    const mask = randomBytes(4)

    for (let index = 0; index < payload.length; index++)
        payload[index] = payload.readUInt8(index) ^ mask.readUInt8(index % 4)

    return Buffer.concat([
        Buffer.from([
            opcode,
            0x80 | payload.length,
        ]),
        mask,
        payload,
    ])
}

const awaitLogin = ({
    socket,
    head,
}: UpgradedTerminal): Promise<void> =>
    new Promise((resolve, reject) => {
        let buffered: Buffer = Buffer.alloc(0)
        let output = ''
        const timeout = setTimeout(
            () => reject(
                Error('No native login prompt received through ttyd'),
            ),
            8_000,
        )
        const finish = (error?: Error): void => {
            clearTimeout(timeout)

            if (error)
                reject(error)
            else
                resolve()
        }
        const consume = (chunk: Buffer): void => {
            buffered = Buffer.concat([
                buffered,
                chunk,
            ])

            while (buffered.length >= 2) {
                const opcode = buffered.readUInt8(0) & 0x0f
                let size = buffered.readUInt8(1) & 0x7f
                let header = 2

                if (size === 126) {
                    if (buffered.length < 4)
                        return

                    size = buffered.readUInt16BE(2)
                    header = 4
                } else if (size === 127) {
                    if (buffered.length < 10)
                        return

                    size = Number(
                        buffered.readBigUInt64BE(2),
                    )
                    header = 10
                }

                if (buffered.length < header + size)
                    return

                const payload = buffered.subarray(header, header + size)
                buffered = buffered.subarray(header + size)

                if (opcode === 0x09)
                    socket.write(
                        clientMessage(payload, 0x8a),
                    )

                if (
                    opcode === 0x02
                    || opcode === 0x00
                ) {
                    output += payload.toString('utf8')

                    if (/paste[^a-z]{0,8}code|code here if prompted/i.test(output))
                        finish()

                    if (output.length > 512_000)
                        finish(
                            Error('Unexpected terminal output size'),
                        )
                }
            }
        }

        socket.setTimeout(0)
        socket.on('error', finish)
        socket.on(
            'close',
            () => finish(
                Error('Terminal closed before the native prompt'),
            ),
        )
        socket.on('data', consume)

        if (head.length)
            consume(head)

        socket.write(
            clientMessage(
                JSON.stringify({
                    AuthToken: '',
                    columns: 100,
                    rows: 30,
                }),
            ),
        )
    })

const socketPath = join(root, `session-${id}.sock`)
const base = `/api/browser-claude/t/${id}`
let authorizationReady = false

for (let attempt = 0; attempt < 80; attempt++) {
    const response = await http(socketPath, `${base}/authorize`)

    if (response.code === 202) {
        await delay(100)

        continue
    }

    assert.equal(response.code, 200)
    assert.ok(
        approvalUrl(
            readStringField(response.bytes, 'url'),
        ),
        'Expected the native manual authorization URL',
    )
    authorizationReady = true

    break
}

assert.ok(authorizationReady, 'Browser approval URL was unavailable before terminal attachment')
const page = await http(socketPath, `${base}/`)
assert.equal(page.code, 200)
assert.ok(
    page.bytes.includes('<html'),
)
const issued = await http(socketPath, `${base}/token`)
assert.deepEqual(
    JSON.parse(
        issued.bytes.toString(),
    ),
    { token: '' },
)
assert.equal((await http(socketPath, `${base}/?arg=invalid`)).code, 404)
assert.equal((await http(socketPath, `${base}/other`)).code, 404)

assert.equal((await http(
    socketPath,
    '/sessions',
    'POST',
)).code, 404)

assert.equal((await upgrade(socketPath, `${base}/ws?arg=invalid`)).code, 404)

const first = terminal(await upgrade(socketPath, `${base}/ws`))

try {
    await awaitLogin(first)
    assert.equal((await upgrade(socketPath, `${base}/ws`)).code, 409)
} finally {
    first.socket.destroy()
}

await delay(300)
const second = terminal(await upgrade(socketPath, `${base}/ws`))
const lifecycle = process.argv[3] ?? 'close'

try {
    await awaitLogin(second)

    if (lifecycle === 'deadline') {
        await once(
            second.socket,
            'close',
            { signal: AbortSignal.timeout(6_000) },
        )
        process.stdout.write('Deadline retired the workload while the terminal was connected.\n')
    }
} finally {
    second.socket.destroy()
}

if (lifecycle === 'close') {
    assert.equal(
        (await http(
            socketPath,
            `/sessions/${id}`,
            'DELETE',
        )).code,
        204,
    )
}

process.stdout.write('Pinned ttyd page, URL rejection, one-client limit, native login over WebSocket and reconnect passed.\n')
