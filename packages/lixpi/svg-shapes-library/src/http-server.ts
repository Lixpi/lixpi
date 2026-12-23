import { createServer } from 'node:http'
import { createReadStream } from 'node:fs'
import { stat } from 'node:fs/promises'
import { join } from 'node:path'

export const createShapeAssetServer = (root: string) =>
    createServer(async (request, response) => {
        response.setHeader('Access-Control-Allow-Origin', '*')
        response.setHeader('X-Content-Type-Options', 'nosniff')
        response.setHeader('Content-Security-Policy', "sandbox; default-src 'none'; style-src 'unsafe-inline'")

        if (
            request.method !== 'GET'
            && request.method !== 'HEAD'
        ) {
            response.writeHead(405, { Allow: 'GET, HEAD' }).end()

            return
        }

        const path = (request.url ?? '/').split('?')[0].slice(1)
        const asset = /^assets\/(?:[a-z0-9][a-z0-9._-]*\/){3,}[a-z0-9][a-z0-9._-]*\.svg$/.test(path)
        const collectionPage = /^registry\/collections\/(?:[a-z0-9][a-z0-9._-]*\/){3,}page-[1-9][0-9]*\.json$/.test(path)
        const shapeRecord = /^registry\/shapes\/(?:[a-z0-9][a-z0-9._-]*\/){3,}[a-z0-9][a-z0-9._-]*\.json$/.test(path)
        const composition = /^compositions\/(?:index|pages\/page-[1-9][0-9]*|entries\/[a-z0-9][a-z0-9._-]*\/[a-z0-9][a-z0-9._-]*|revisions\/[a-z0-9][a-z0-9._-]*\/[a-z0-9][a-z0-9._-]*\/[1-9][0-9]*)\.json$/.test(path)
        const compositionArtifact = /^compositions\/artifacts\/[a-f0-9]{64}\.bundle$/.test(path)
        const chartIndex = path === 'compositions/charts/index.json'
        const chartRevision = /^compositions\/charts\/(?:templates\/|examples\/(?:[a-zA-Z0-9][a-zA-Z0-9_-]*\/)?)[a-zA-Z0-9][a-zA-Z0-9_-]*\/[1-9][0-9]*\.json$/.test(path)
        const compositionSource = /^compositions\/sources\/(?:[a-zA-Z0-9][a-zA-Z0-9._-]*\/)+[a-zA-Z0-9][a-zA-Z0-9._-]*\.(?:ts|txt|md)$/.test(path)

        if (
            path !== 'catalog.json'
            && !composition
            && !compositionArtifact
            && !compositionSource
            && !chartIndex
            && !chartRevision
            && !asset
            && !collectionPage
            && !shapeRecord
        ) {
            response.writeHead(404).end()

            return
        }

        try {
            const file = join(root, path)
            const info = await stat(file)

            if (!info.isFile()) {
                response.writeHead(404).end()

                return
            }

            const etag = `"${info.size}-${info.mtimeMs}"`
            response.setHeader('ETag', etag)
            // The publisher refuses to change a published chart revision.
            response.setHeader('Cache-Control', chartRevision ? 'public, max-age=31536000, immutable' : 'public, no-cache')

            if (request.headers['if-none-match'] === etag) {
                response.writeHead(304).end()

                return
            }

            response.setHeader(
                'Content-Type',
                compositionArtifact
                    ? 'application/octet-stream'
                    : compositionSource
                        ? 'text/plain; charset=utf-8'
                        : path.endsWith('.svg')
                            ? 'image/svg+xml'
                            : 'application/json; charset=utf-8',
            )
            response.setHeader('Content-Length', info.size)
            response.writeHead(200)

            if (request.method === 'HEAD') {
                response.end()

                return
            }

            const stream = createReadStream(file)
            stream.on('error', () => response.destroy())
            response.on('close', () => stream.destroy())
            stream.pipe(response)
        } catch (error) {
            response.writeHead((error as NodeJS.ErrnoException).code === 'ENOENT' ? 404 : 500).end()
        }
    })
