import { spawn } from 'node:child_process'
import { writeFileSync } from 'node:fs'
import { request } from 'node:http'
import { setTimeout as delay } from 'node:timers/promises'

const socketPath = '/tmp/lixpi-ttyd-build.sock'
const ttyd = spawn(
    '/usr/bin/ttyd',
    [
        '--interface',
        socketPath,
        '--debug',
        '0',
        '/bin/false',
    ],
    { stdio: 'ignore' },
)
const deadline = Date.now() + 5_000

// Reads the Node system error code from a thrown value without assuming its shape.
const errorCode = (error: unknown): unknown => typeof error === 'object'
    && error !== null
    && 'code' in error
    ? error.code
    : undefined

const fetchPage = (): Promise<Buffer> =>
    new Promise<Buffer>((resolve, reject) => {
        const upstream = request(
            {
                socketPath,
                path: '/',
                agent: false,
            },
            async response => {
                try {
                    if (
                        response.statusCode !== 200
                        || !response.headers['content-type']?.startsWith('text/html')
                        || response.headers['content-encoding']
                    )
                        throw new Error('Unexpected ttyd index response')

                    const chunks: Buffer[] = []
                    let size = 0

                    for await (const chunk of response) {
                        if (!Buffer.isBuffer(chunk))
                            throw new Error('Unexpected ttyd index response')

                        size += chunk.length

                        if (size > 2_097_152)
                            throw new Error('Unexpected ttyd index size')

                        chunks.push(chunk)
                    }

                    if (size === 0)
                        throw new Error('Empty ttyd index')

                    resolve(
                        Buffer.concat(chunks),
                    )
                } catch (error) {
                    reject(error)
                }
            },
        )
        upstream.setTimeout(200, () => upstream.destroy())
        upstream.on('error', reject)
        upstream.end()
    })

try {
    while (true) {
        try {
            const html = await fetchPage()
            writeFileSync(
                '/opt/agent-sandbox/ttyd.html',
                html,
                {
                    flag: 'wx',
                    mode: 0o444,
                },
            )

            break
        } catch (error) {
            const code = errorCode(error)

            if (
                (code !== 'ENOENT' && code !== 'ECONNREFUSED')
                || Date.now() >= deadline
            )
                throw error

            await delay(25)
        }
    }
} finally {
    ttyd.kill()
}
