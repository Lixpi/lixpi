import assert from 'node:assert/strict'
import {
    spawn,
    spawnSync,
} from 'node:child_process'
import { once } from 'node:events'
import {
    existsSync,
    mkdirSync,
    readFileSync,
    statSync,
    writeFileSync,
} from 'node:fs'
import { createConnection } from 'node:net'
import { hostname } from 'node:os'
import {
    basename,
    join,
} from 'node:path'
import { createInterface } from 'node:readline'

const control = '/run/lixpi-native-environments/claude-code.sock'
assert.equal(statSync(control).mode & 0o777, 0o600)

const profileModule = '/opt/agent-sandbox/src/account-profile-storage.ts'
const {
    allocateProfile,
    prepareProfileRoot,
} = (await import(profileModule)) as typeof import('./account-profile-storage.ts')
const profiles = '/var/lib/lixpi-shared-claude-profiles'
prepareProfileRoot(profiles)
const {
    uid,
    path,
} = allocateProfile(profiles, 'cafebabe01234567cafebabe01234567cafebabe01234567cafebabe01234567')
const account = {
    uid,
    profile: basename(path),
}

const exchange = async (
    message: object,
    attachment = false,
): Promise<unknown[]> => {
    const socket = createConnection(control)
    const output = createInterface({ input: socket })
    const replies: unknown[] = []
    socket.setTimeout(
        10_000,
        () => socket.destroy(
            new Error('Claude control request timed out'),
        ),
    )
    socket.write(`${JSON.stringify(message)}\n`)

    try {
        for await (const line of output) {
            const frame = JSON.parse(line)
            replies.push(frame)

            if (
                attachment
                && frame.ok === true
            )
                socket.write('{"type":"end"}\n')
        }

        return replies
    } finally {
        socket.destroy()
    }
}

const create = async (name: string) => {
    const [reply] = (await exchange({
        kind: 'create',
        name,
        labels: { fixture: 'claude-environment' },
        expiresAt: Date.now() + 30_000,
        ...account,
    })) as [
        {
            ok: boolean
            value: {
                id: string
                uid: number
                gid: number
                workspace: string
            }
        },
    ]
    assert.equal(reply.ok, true)

    return reply.value
}

assert.deepEqual(
    await exchange({ kind: 'status' }),
    [{
        ok: true,
        value: { host: hostname() },
    }],
)
const left = await create('claude-fixture-left')
const right = await create('claude-fixture-right')
assert.equal(left.uid, account.uid)
assert.equal(right.uid, account.uid)
assert.notEqual(left.workspace, right.workspace)
assert.notEqual(left.gid, right.gid)
assert.notEqual(left.uid, left.gid)
const staleRelayGid = Number(process.env.LIXPI_TEST_STALE_RELAY_GID)

if (staleRelayGid) {
    assert.notEqual(left.gid, staleRelayGid)
    assert.notEqual(right.gid, staleRelayGid)
}

assert.equal(statSync(left.workspace).gid, left.gid)
assert.equal(statSync(right.workspace).gid, right.gid)

const runAs = '/opt/lixpi/src/native-environments/run-as.ts'
const exerciseGroup = (
    identity: typeof left,
    directory: string,
) => spawnSync(
    process.execPath,
    [
        runAs,
        String(identity.uid),
        String(identity.gid),
        process.execPath,
        '-e',
        'process.chdir(process.argv[1]); process.stdout.write(JSON.stringify(process.getgroups()))',
        directory,
    ],
    { encoding: 'utf8' },
)
const own = exerciseGroup(left, left.workspace)
assert.equal(own.status, 0)
assert.deepEqual(
    JSON.parse(own.stdout),
    [left.gid],
)
assert.equal(exerciseGroup(right, left.workspace).status, 1)

const remove = async (id: string) =>
    void assert.deepEqual(
        await exchange({
            kind: 'remove',
            target: id,
        }),
        [{
            ok: true,
            value: null,
        }],
    )

try {
    await Promise.all(
        [left, right].map(async workload => {
            assert.deepEqual(
                await exchange({
                    kind: 'start',
                    target: workload.id,
                }),
                [{
                    ok: true,
                    value: null,
                }],
            )
            const [ack, ...frames] = await exchange(
                {
                    kind: 'attach',
                    target: workload.id,
                    args: ['auth', 'status'],
                },
                true,
            ) as [{ ok: boolean }, ...{
                type: string
                data?: string
                code?: number
            }[]]
            assert.equal(ack.ok, true)
            assert.deepEqual(
                frames.at(-1),
                {
                    type: 'exit',
                    code: 1,
                },
            )
            const stdout = frames.filter(frame => frame.type === 'stdout').map(frame => Buffer.from(frame.data ?? '', 'base64'))
            const auth = JSON.parse(
                Buffer.concat(stdout).toString('utf8'),
            )
            assert.equal(auth.loggedIn, false)
            assert.equal(auth.authMethod, 'none')
        }),
    )

    const transcript = (workspace: string): string => {
        const project = workspace.replace(/[^a-zA-Z0-9]/gu, '-')
        const directory = join('/home/claude/.claude/projects', project)
        mkdirSync(directory, { mode: 0o700 })
        writeFileSync(
            join(directory, 'offline.jsonl'),
            '{}\n',
        )

        return directory
    }
    const leftTranscript = transcript(left.workspace)
    const rightTranscript = transcript(right.workspace)
    const retained = join(left.workspace, 'workspace.txt')
    writeFileSync(retained, 'same chat workspace')
    const spawnDetached = (workload: typeof left) =>
        spawn(
            '/bin/sleep',
            ['60'],
            {
                uid: workload.uid,
                gid: workload.gid,
                detached: true,
                stdio: 'ignore',
            },
        )
    const leftProcess = spawnDetached(left)
    const rightProcess = spawnDetached(right)
    await Promise.all([once(leftProcess, 'spawn'), once(rightProcess, 'spawn')])
    const leftExit = once(leftProcess, 'exit')
    const rightExit = once(rightProcess, 'exit')
    assert.deepEqual(
        await exchange({
            kind: 'quiesce',
            target: left.id,
        }),
        [{
            ok: true,
            value: null,
        }],
    )
    assert.deepEqual(await leftExit, [null, 'SIGKILL'])
    assert.ok(rightProcess.pid && process.kill(rightProcess.pid, 0))
    assert.equal(
        readFileSync(retained, 'utf8'),
        'same chat workspace',
    )
    assert.ok(
        existsSync(leftTranscript),
    )
    assert.ok(
        existsSync(rightTranscript),
    )
    assert.deepEqual(
        await exchange({
            kind: 'start',
            target: left.id,
        }),
        [{
            ok: true,
            value: null,
        }],
    )
    await remove(left.id)
    assert.equal(
        existsSync(leftTranscript),
        false,
    )
    assert.equal(
        existsSync(rightTranscript),
        true,
    )
    await remove(right.id)
    assert.deepEqual(await rightExit, [null, 'SIGKILL'])
    assert.equal(
        existsSync(rightTranscript),
        false,
    )
} finally {
    for (const workload of [left, right])
        await remove(workload.id)
}

process.stdout.write('Claude account isolation, exact group quiescence, transcript retention, and cleanup passed.\n')
