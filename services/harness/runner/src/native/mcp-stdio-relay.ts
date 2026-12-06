import { createConnection } from 'node:net'
import { fileURLToPath } from 'node:url'

const connection = createConnection(
    fileURLToPath(
        new URL('./relay.sock', import.meta.url),
    ),
)

connection.once('connect', () => {
    process.stdin.pipe(connection)
    connection.pipe(process.stdout)
})

connection.once('error', () => {
    process.stderr.write('The Lixpi MCP session relay is unavailable.\n')
    process.exitCode = 1
    process.stdin.destroy()
})

connection.once('close', () => process.stdin.destroy())
process.stdin.once('error', () => connection.destroy())
process.stdout.once('error', () => connection.destroy())
