import { createConnection } from 'node:net'
import { createInterface } from 'node:readline'

const [path, target, ...args] = process.argv.slice(2)
const socket = createConnection(path)
const lines = createInterface({ input: socket })
let attached = false
let exited = false

const send = (message: object): boolean => socket.write(`${JSON.stringify(message)}\n`)

const close = (): void => {
    process.stdin.destroy()
    lines.close()
    socket.destroy()
}

socket.once(
    'connect',
    () => send({
        kind: 'attach',
        target,
        args,
    }),
)
socket.on('error', () => {
    process.exitCode = 1
    close()
})
socket.once('close', () => {
    if (!exited)
        process.exitCode = 1

    close()
})

lines.on('line', line => {
    try {
        const message = JSON.parse(line)

        if (!attached) {
            if (message.ok !== true)
                throw new Error('The native environment refused the process.')

            attached = true
            process.stdin.on('data', (data: Buffer) => {
                if (!send({
                    type: 'stdin',
                    data: data.toString('base64'),
                }))
                    process.stdin.pause()
            })
            process.stdin.once('end', () => send({ type: 'end' }))
            socket.on('drain', () => process.stdin.resume())
        } else if (
            message.type === 'stdout'
            && typeof message.data === 'string'
        ) {
            if (!process.stdout.write(
                Buffer.from(message.data, 'base64'),
            )) {
                lines.pause()
                process.stdout.once('drain', () => lines.resume())
            }
        } else if (message.type === 'exit') {
            exited = true
            process.exitCode = message.code ?? 1
            close()
        } else
            throw new Error('The native environment sent an invalid process frame.')
    } catch {
        process.exitCode = 1
        close()
    }
})
