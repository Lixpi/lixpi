import { createConnection } from 'node:net'

const path = process.argv[2]

if (!path)
    process.exit(1)

const socket = createConnection(path)
socket.once('connect', () => socket.destroy())
socket.once('error', () => void (process.exitCode = 1))
socket.setTimeout(
    1_000,
    () => socket.destroy(
        new Error('Native environment socket unavailable'),
    ),
)
