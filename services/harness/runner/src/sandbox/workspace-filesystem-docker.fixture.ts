import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { strict as assert } from 'node:assert'
import {
    stat,
    writeFile,
} from 'node:fs/promises'
import {
    createConnection,
    createServer,
} from 'node:net'
import { WorkspaceFilesystem } from './workspace-filesystem.ts'

const directory = '/state/proof'
const control = `${directory}/proof.sock`

if (process.argv[2] === 'handoff') {
    const client = createConnection(control)
    const replies = []

    for await (const chunk of client)
        replies.push(chunk)

    assert.equal(
        Buffer.concat(replies).toString(),
        'ok',
    )
} else {
    const source = '/grant'
    const worker = fileURLToPath(
        new URL('./workspace-file-worker.ts', import.meta.url),
    )
    const filesystem = new WorkspaceFilesystem(
        directory,
        process.env.ENGINE_PROOF_DIRECTORY!,
        (grant, user) =>
            spawn(
                process.execPath,
                ['--experimental-transform-types', worker, grant.identity, user],
                { stdio: ['pipe','pipe','pipe'] },
            ),
    )
    await filesystem.initialize()
    const root = await stat(source, { bigint: true })
    const grants = [{
        hostPath: source,
        containerPath: '/workspace/resources/code',
        access: 'read-write' as const,
    }]
    const target = (id: string) => ({
        customerId: 'proof',
        organizationId: 'proof',
        workspaceId: 'proof',
        conversationId: 'proof',
        sessionGeneration: 1,
        participantId: id,
        instanceId: id,
    })
    const a = target('a')
    const b = target('b')

    for (const t of [a, b]) {
        const socket = await filesystem.mount(
            t,
            grants,
            [`${root.dev}:${root.ino}`],
            '1001:1001',
            Date.now() + 600000,
        )
        process.stdout.write(`${t.instanceId} ${socket}\n`)
    }

    await writeFile(`${source}/edit`, 'initial')
    const file = {
        resourceId:'code',
        path:'edit',
    }
    assert.equal((await filesystem.control(
        a,
        {
            ...file,
            action:'acquire',
            requestId:'a-edit',
        },
    ))[0].state, 'held')
    assert.equal((await filesystem.control(
        b,
        {
            ...file,
            action:'acquire',
            requestId:'b-edit',
        },
    ))[0].state, 'waiting')
    createServer(async socket => {
        try {
            const released = await filesystem.control(
                a,
                {
                    ...file,
                    action:'release',
                    requestId:'a-edit',
                },
            )
            assert.equal(released[0].state, 'released')
            const acquired = (await filesystem.control(b, { action:'list' })).find(row => row.requestId === 'b-edit')
            assert.equal(acquired?.state, 'held')
            assert.equal(acquired.acquiredAt, released[0].releasedAt)
            socket.end('ok')
        } catch { socket.end('failed') }
    }).listen(control)
}
