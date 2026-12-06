// Run in a disposable, network-isolated account container sharing loopback
// with the official exec-server in a second, credential-free container.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { writeFile } from 'node:fs/promises'
import { createInterface } from 'node:readline'

const child = spawn(
    process.execPath,
    ['/opt/agent-sandbox/src/codex-account-app.ts', 'participant'],
    { stdio: ['pipe', 'pipe', 'inherit'] },
)
const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]()
let id = 0
const request = async (
    method:string,
    params:Record<string, unknown>,
) => {
    const key = ++id
    child.stdin.write(`${JSON.stringify({
        id: key,
        method,
        params,
    })}\n`)

    for (;;) {
        const row = await lines.next()

        if (row.done)
            throw new Error('Account app-server exited.')

        const message = JSON.parse(row.value)

        if (message.id === key)
            return message
    }
}
const timeout = setTimeout(() => {
    child.kill()
    process.exit(1)
}, 30000)
let socket: WebSocket | undefined

try {
    assert.ok((await request(
        'initialize',
        {
            clientInfo:{
                name:'lixpi_test',
                version:'1',
            },
            capabilities:{experimentalApi:true},
        },
    )).result)
    child.stdin.write('{"method":"initialized"}\n')
    assert.equal((await request('account/read', { refreshToken: false })).result.account, null)
    const remote = await request('environment/info', { environmentId: 'workspace' })
    assert.equal(
        remote.result?.cwd,
        'file:///workspace',
        JSON.stringify(remote.error),
    )
    assert.ok((await request('environment/info', { environmentId: 'local' })).error)
    const thread = await request(
        'thread/start',
        {
            cwd:'/workspace',
            environments:[{
                environmentId:'workspace',
                cwd:'/workspace',
            }],
        },
    )
    assert.ok(
        thread.result?.thread?.id,
        JSON.stringify(thread.error),
    )
    // Use inert content only. Read probes must execute in the workspace.
    await writeFile(
        '/var/lib/lixpi-codex-account/auth.json',
        'synthetic credential fixture',
        { mode: 0o600 },
    )
    const shell = await request(
        'thread/shellCommand',
        {
            threadId:thread.result.thread.id,
            command:'test ! -r /var/lib/lixpi-codex-account/auth.json && test ! -r /home/agent/.codex/auth.json && touch /workspace/isolation-proof',
            timeoutMs:5000,
        },
    )
    assert.match(shell.error?.message, /local environment is not configured/u)
    socket = new WebSocket('ws://127.0.0.1:38461')
    await new Promise<void>((resolve, reject) => {
        socket!.onopen = () => resolve()
        socket!.onerror = reject
    })
    const receive = Promise.withResolvers<void>()
    socket.onmessage = event => {
        try {
            const message = JSON.parse(
                event.data.toString(),
            )
            assert.ok(
                !message.error,
                JSON.stringify(message.error),
            )

            if (message.id === 1) {
                assert.equal(message.result.environmentInfo.cwd, 'file:///workspace')
                socket!.send(
                    JSON.stringify({
                        method:'initialized',
                        params:{},
                    }),
                )
                socket!.send(
                    JSON.stringify({
                        id:2,
                        method:'process/start',
                        params:{
                            processId:'scope',
                            argv:['/bin/sh','-ec','test -w /workspace && test ! -r /var/lib/lixpi-codex-account/auth.json && test ! -r /home/agent/.codex/auth.json'],
                            cwd:'file:///workspace',
                            env:{PATH:'/bin:/usr/bin'},
                            tty:false,
                            pipeStdin:false,
                        },
                    }),
                )
            }

            if (message.method === 'process/exited') {
                assert.equal(message.params.exitCode, 0)
                receive.resolve()
            }
        } catch (error) {
            receive.reject(error)
        }
    }
    socket.send(
        JSON.stringify({
            id:1,
            method:'initialize',
            params:{clientName:'lixpi_scope_test'},
        }),
    )
    await receive.promise
    process.stdout.write('Verified signed-out account, isolated thread, unavailable local environment, and credential-free native workspace shell.\n')
} finally {
    clearTimeout(timeout)
    socket?.close()
    child.stdin.end()
    child.kill()
}
