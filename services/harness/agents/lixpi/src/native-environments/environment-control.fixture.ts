import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import {
    readFileSync,
    statSync,
    writeFileSync,
} from 'node:fs'
import { join } from 'node:path'
import { request } from 'node:http'
import { createConnection } from 'node:net'
import { hostname } from 'node:os'
import { createInterface } from 'node:readline'
import { setTimeout as delay } from 'node:timers/promises'

type Workload = {
    id: string
    state: string
    workspace: string
    host: string
    uid: number
    gid: number
    port?: number
    token?: string
}

const control = '/run/lixpi-native-environments/codex.sock'
assert.equal(statSync(control).mode & 0o777, 0o600)

const send = async <Result>(message: object): Promise<Result> => {
    const socket = createConnection(control)
    socket.setTimeout(
        5_000,
        () => socket.destroy(
            new Error('Control request timed out'),
        ),
    )
    const output = createInterface({ input: socket })

    try {
        socket.write(`${JSON.stringify(message)}\n`)

        for await (const line of output) {
            const reply = JSON.parse(line) as {
                ok: boolean
                value: Result
            }
            assert.equal(reply.ok, true)

            return reply.value
        }

        throw new Error('Control request did not return')
    } finally {
        socket.destroy()
    }
}

const connectionStatus = async (
    port: number,
    token?: string,
): Promise<number | undefined> =>
    new Promise((resolve, reject) => {
        const headers = {
            Connection: 'Upgrade',
            Upgrade: 'websocket',
            'Sec-WebSocket-Version': '13',
            'Sec-WebSocket-Key': 'dGhlIHNhbXBsZSBub25jZQ==',
            Authorization: token ? `Bearer ${token}` : '',
        }
        const call = request({
            port,
            host: '127.0.0.1',
            headers,
        })
        call.once('error', reject)
        call.once('response', response => {
            response.resume()
            resolve(response.statusCode)
        })
        call.once('upgrade', (response, socket) => {
            socket.destroy()
            resolve(response.statusCode)
        })
        call.end()
    })

const create = (index: number) =>
    send<Workload>({
        kind: 'create',
        name: `fixture-${index}`,
        labels: { fixture: 'native-environment' },
        uid: 10_001,
        expiresAt: Date.now() + 60_000,
    })
const command = (
    kind: string,
    workload: Workload,
) =>
    send<null>({
        kind,
        target: workload.id,
    })
const inspect = (workload: Workload) =>
    send<Workload | null>({
        kind: 'inspect',
        target: workload.id,
    })

assert.deepEqual(await send({ kind: 'status' }), { host: hostname() })
const capacity = Number(process.env.LIXPI_NATIVE_ENVIRONMENT_CAPACITY ?? '4')
const reservations = await Promise.all(
    Array.from({ length: capacity }, (_, index) => create(index)),
)
assert.equal(new Set(
    reservations.map(workload => workload.uid),
).size, reservations.length)
assert.equal(new Set(
    reservations.map(workload => workload.workspace),
).size, reservations.length)
const staleRelayGid = Number(process.env.LIXPI_TEST_STALE_RELAY_GID)

if (staleRelayGid)
    assert.ok(
        reservations.every(workload => workload.gid !== staleRelayGid),
    )

try {
    await assert.rejects(
        create(capacity),
    )
    const [first, second] = reservations
    assert.ok(first && second)
    assert.equal(first.uid, first.gid)
    assert.equal(second.uid, second.gid)
    assert.equal((await create(0)).id, first.id)
    await Promise.all([command('start', first), command('start', second)])
    const [left, right] = await Promise.all([inspect(first), inspect(second)])
    assert.ok(left?.port && left.token && right?.port && right.token)
    assert.notEqual(left.port, right.port)
    assert.notEqual(left.token, right.token)
    assert.equal(await connectionStatus(left.port, left.token), 101)
    assert.equal(await connectionStatus(right.port, right.token), 101)
    assert.notEqual(await connectionStatus(left.port, right.token), 101)
    assert.notEqual(await connectionStatus(left.port), 101)

    await command('pause', first)
    assert.equal((await inspect(first))?.state, 'paused')
    assert.equal(await connectionStatus(right.port, right.token), 101)
    await command('start', first)
    assert.equal(await connectionStatus(left.port, left.token), 101)

    // Spawn a process in a different Unix session with the executor's reserved UID.
    const detached = spawn(
        '/bin/sleep',
        ['60'],
        {
            uid: first.uid,
            gid: first.gid,
            detached: true,
            stdio: 'ignore',
        },
    )
    await once(detached, 'spawn')
    const detachedExit = once(detached, 'exit')

    const retained = join(first.workspace, 'preserved-workspace.txt')
    writeFileSync(retained, 'same scratch workspace')
    await command('quiesce', first)
    assert.deepEqual(await detachedExit, [null, 'SIGKILL'])
    const quiesced = await inspect(first)
    assert.equal(quiesced?.id, first.id)
    assert.equal(quiesced?.workspace, first.workspace)
    assert.equal(quiesced?.state, 'created')
    assert.equal(
        readFileSync(retained, 'utf8'),
        'same scratch workspace',
    )
    await assert.rejects(
        connectionStatus(left.port, left.token),
    )
    assert.equal(await connectionStatus(right.port, right.token), 101)

    await command('start', first)
    const restarted = await inspect(first)
    assert.ok(restarted?.port && restarted.token)
    assert.notEqual(restarted.token, left.token)
    assert.equal(await connectionStatus(restarted.port, restarted.token), 101)
    assert.equal(
        readFileSync(retained, 'utf8'),
        'same scratch workspace',
    )

    await send({
        kind: 'renew',
        target: first.id,
        expiresAt: Date.now() + 250,
    })

    for (
        let attempt = 0;
        attempt < 40
        && (await inspect(first));
        attempt++
    )
        await delay(50)

    assert.equal(await inspect(first), null)
    await assert.rejects(
        connectionStatus(left.port, left.token),
    )
    assert.equal(await connectionStatus(right.port, right.token), 101)
    await command('remove', second)
    await command('remove', second)
    await assert.rejects(
        connectionStatus(right.port, right.token),
    )
} finally {
    await Promise.all(
        reservations.map(workload => command('remove', workload)),
    )
}

assert.deepEqual(await send({ kind: 'list' }), [])
process.stdout.write('Native environment isolation, scoped quiescence, workspace retention, and lease cleanup passed.\n')
