import { createConnection } from 'node:net'

const connection = createConnection('/run/lixpi-mcp/relay.sock')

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
