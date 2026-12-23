import { Router } from 'express'
import {
    ChartRegistryClient,
    ChartRegistryError,
    isChartExampleId,
    isChartRevision,
    isChartTemplateId,
} from '@lixpi/constants'
import { warn } from '@lixpi/debug-tools'

const REGISTRY_TIMEOUT_MS = 5000

type ChartRegistry = Pick<ChartRegistryClient, 'index' | 'template' | 'example'>

// The origin comes only from the deployment. A redirect could lead anywhere,
// so it counts as a failure.
const catalogRegistry = (): ChartRegistry =>
    new ChartRegistryClient({
        baseUrl: new URL(process.env.COMPOSITION_CATALOG_URL ?? 'http://lixpi-svg-shapes:3004/'),
        fetch: (input, init) => fetch(
            input,
            {
                ...init,
                redirect: 'error',
                signal: AbortSignal.timeout(REGISTRY_TIMEOUT_MS),
            },
        ),
    })

// Returns undefined for a path that names no index, template or example, so
// nothing else in the catalog can be requested.
export const readPublicChart = async (
    path: string,
    createRegistry: () => ChartRegistry = catalogRegistry,
) => {
    if (path === '/index.json')
        return await createRegistry().index()

    const match = /^\/(templates|examples)\/(.+)\/([1-9][0-9]*)\.json$/.exec(path)

    if (!match)
        return undefined

    const [, collection, id, version] = match
    const revision = Number(version)

    if (!isChartRevision(revision))
        return undefined

    if (collection === 'templates')
        return isChartTemplateId(id)
            ? await createRegistry().template(id, revision)
            : undefined

    return isChartExampleId(id)
        ? await createRegistry().example(id, revision)
        : undefined
}

export const publicChartRoutes = Router()

publicChartRoutes.get('/{*path}', async (request, response) => {
    response.set({
        'Cache-Control': 'no-store',
        'Content-Security-Policy': "default-src 'none'; sandbox",
        'X-Content-Type-Options': 'nosniff',
    })

    try {
        const result = await readPublicChart(request.path)

        if (!result) {
            response.status(404).json({ error: 'CHART_NOT_FOUND' })

            return
        }

        // A revision never changes, but this response holds only the fields
        // the running API knows. An hour lets a newer API's fields through.
        response
            .set('Cache-Control', request.path === '/index.json' ? 'public, no-cache' : 'public, max-age=3600')
            .json(result)
    } catch (error) {
        if (
            error instanceof ChartRegistryError
            && error.status === 404
        ) {
            response.status(404).json({ error: 'CHART_NOT_FOUND' })

            return
        }

        warn('Public chart registry request failed:', error instanceof Error ? error.message : 'Unknown error')
        response.status(503).json({ error: 'CHART_REGISTRY_UNAVAILABLE' })
    }
})
