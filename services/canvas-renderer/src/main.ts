import {
    lstat,
    unlink,
} from 'node:fs/promises'
import { createConnection } from 'node:net'
import { dirname } from 'node:path'
import {
    err,
    info,
} from '@lixpi/debug-tools'

import { ChromiumCanvasRenderDriver } from './chromium-driver.ts'
import { CanvasRenderServer } from './server.ts'

const cleanStaleSocket = async (socketPath: string): Promise<void> => {
    let stats

    try {
        stats = await lstat(socketPath)
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT')
            return

        throw error
    }

    if (
        !stats.isSocket()
        || stats.uid !== process.getuid?.()
    )
        throw new Error('Canvas renderer socket path is occupied')

    await new Promise<void>((resolve, reject) => {
        const connection = createConnection(socketPath)
        connection.once(
            'error',
            (error: NodeJS.ErrnoException) => {
                if (
                    error.code === 'ECONNREFUSED'
                    || error.code === 'ENOENT'
                )
                    resolve()
                else
                    reject(error)
            },
        )
        connection.once(
            'connect',
            () => {
                connection.destroy()
                reject(
                    new Error('Canvas renderer socket already has a listener'),
                )
            },
        )
    })
    await unlink(socketPath)
}

const start = async (): Promise<void> => {
    const socketPath = process.env.CANVAS_RENDERER_SOCKET_PATH

    if (!socketPath)
        throw new Error('CANVAS_RENDERER_SOCKET_PATH is required')

    const directory = await lstat(
        dirname(socketPath),
    )

    if (
        !directory.isDirectory()
        || directory.uid !== process.getuid?.()
        || (directory.mode & 0o077) !== 0
    )
        throw new Error('Canvas renderer socket directory must be private and owned by the renderer user')

    process.umask(0o077)
    await cleanStaleSocket(socketPath)

    const driver = new ChromiumCanvasRenderDriver()
    const { http } = new CanvasRenderServer(driver)

    try {
        await driver.prepare()
        await new Promise<void>((resolve, reject) => {
            http.once('error', reject)
            http.listen(socketPath, resolve)
        })
    } catch (error) {
        await driver.close()

        throw error
    }

    info('Canvas renderer listening on its private socket')

    const stop = () => {
        http.close()
        http.closeAllConnections()
        void driver.close()
    }
    process.once('SIGTERM', stop)
    process.once('SIGINT', stop)
}

try {
    await start()
} catch (error) {
    err('Canvas renderer could not start', error)
    process.exitCode = 1
}
