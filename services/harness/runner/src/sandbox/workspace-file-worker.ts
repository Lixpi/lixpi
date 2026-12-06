import { createInterface } from 'node:readline'
import {
    deserialize,
    serialize,
} from 'node:v8'
import {
    WorkspaceFileIO,
    type FileCommand,
} from './workspace-file-io.ts'

const [identity, user] = process.argv.slice(2)
const [uid, gid] = user.split(':').map(Number)

if (
    !uid
    || !gid
    || process.getuid?.() !== uid
    || process.getgid?.() !== gid
    || process.getgroups?.().some(group => group !== gid)
)
    throw new Error('Workspace filesystem worker identity mismatch.')

const files = new WorkspaceFileIO('/grant', identity)
const commands = createInterface({ input: process.stdin })

for await (const line of commands) {
    let reply: {
        value?: unknown
        error?: string
    }

    try {
        const command = deserialize(
            Buffer.from(line, 'base64'),
        ) as FileCommand
        reply = { value: files.execute(command) }
    } catch (error) {
        reply = { error: (error as NodeJS.ErrnoException).code ?? 'EIO' }
    }

    process.stdout.write(`${serialize(reply).toString('base64')}\n`)
}
