import {
    Router,
    type Request,
    type Response,
    type NextFunction,
} from 'express'
import {
    isCompositionEntryId,
    isCompositionPin,
} from '@lixpi/svg-shapes-library/compositions'
import { compositionRegistry } from '../capability-system/composition-adapter.ts'
import { jwtVerifier } from '../helpers/auth.ts'
import { AccountRequestContext } from '../services/account-request-context.ts'
import Organization from '../models/organization.ts'
import { CompositionError } from '../models/composition-contracts.ts'
import { workspaceAccessResolver } from '../services/workspace-tree.ts'
import { CompositionCatalog } from '../services/composition-catalog.ts'
import {
    type CompositionRegistry,
} from '../services/composition-registry.ts'

const unavailable = (): never => {
    throw new CompositionError('COMPOSITION_NOT_FOUND')
}

export const readCatalog = async (
    catalog: CompositionCatalog,
    path: string,
    query: Record<string, unknown>,
) => {
    if (
        path === '/'
        || path === ''
    ) {
        const {
            q,
            cursor,
        } = query

        if (
            (q !== undefined && (typeof q !== 'string' || q.length > 256))
            || (cursor !== undefined && (typeof cursor !== 'string' || cursor.length > 512))
        )
            return unavailable()

        return await catalog.search({
            query: q as string | undefined,
            cursor: cursor as string | undefined,
        })
    }

    const [publisher, name, version, ...rest] = path.slice(1).split('/')
    const entryId = `${publisher}/${name}`

    if (
        !publisher
        || !name
        || !isCompositionEntryId(entryId)
    )
        return unavailable()

    const scope = catalog.scope(query)

    if (version === undefined)
        return await catalog.history(scope, entryId)

    const pin = {
        entryId,
        revision: Number(version),
    }

    if (
        !isCompositionPin(pin)
        || version !== String(pin.revision)
    )
        return unavailable()

    if (!rest.length)
        return await catalog.manifest(scope, pin)

    if (
        rest[0] !== 'files'
        || rest.length < 2
    )
        return unavailable()

    return await catalog.file(
        scope,
        pin,
        rest.slice(1).join('/'),
    )
}

export const readPublicComposition = (
    registry: CompositionRegistry,
    path: string,
    query: Record<string, unknown>,
) => readCatalog(
    new CompositionCatalog(registry),
    path,
    query,
)

const authenticate = async (
    request: Request,
    response: Response,
    next: NextFunction,
) => {
    const token = request.headers.authorization?.match(/^Bearer ([^\s]+)$/i)?.[1]

    if (!token)
        return response.sendStatus(401)

    const {
        decoded,
        error,
    } = await jwtVerifier.verify(token)

    if (
        error
        || !decoded
        || typeof decoded.sub !== 'string'
        || !decoded.sub
    )
        return response.sendStatus(401)

    response.locals.userId = decoded.sub
    await AccountRequestContext.runHttp(
        decoded,
        request,
        response,
        next,
    )
}

const signedInCatalog = async (userId: string) => {
    const [workspaces, organizations] = await Promise.all([
        workspaceAccessResolver().listAccessibleWorkspaces(userId),
        Organization.getUserOrganizations({ userId }),
    ])

    return new CompositionCatalog(
        compositionRegistry(),
        {
            userId,
            workspaces: workspaces.filter(entry => !entry.workspace.deletingAt).map(entry => entry.workspace),
            organizations,
        },
    )
}

const headers = {
    'Cache-Control': 'private, no-store',
    'Content-Security-Policy': "default-src 'none'; sandbox",
    'X-Content-Type-Options': 'nosniff',
}

const read = async (
    request: Request,
    response: Response,
) => {
    response.set(headers)

    try {
        const catalog = response.locals.userId
            ? await signedInCatalog(response.locals.userId)
            : new CompositionCatalog(
                compositionRegistry(),
            )
        const result = await readCatalog(
            catalog,
            request.path,
            request.query,
        )

        if (result instanceof Uint8Array)
            response.set('Content-Disposition', 'attachment').type('application/octet-stream').end(
                Buffer.from(result),
            )
        else
            response.json(result)
    } catch {
        response.status(404).json({ error: 'COMPOSITION_UNAVAILABLE' })
    }
}

export const publicCompositionRoutes = Router()
publicCompositionRoutes.get('/{*path}', read)

export const authenticatedCompositionRoutes = Router()
authenticatedCompositionRoutes.use(authenticate)
authenticatedCompositionRoutes.get('/{*path}', read)
authenticatedCompositionRoutes.post('/:publisher/:name/global', async (request, response) => {
    response.set(headers)
    const entryId = `${request.params.publisher}/${request.params.name}`
    const {
        workspaceId,
        confirmation,
    } = request.body ?? {}

    if (
        !isCompositionEntryId(entryId)
        || typeof workspaceId !== 'string'
        || !workspaceId
        || (confirmation !== undefined && (
            !confirmation
            || typeof confirmation.digest !== 'string'
            || !Number.isSafeInteger(confirmation.entryVersion)
            || typeof confirmation.requestId !== 'string'
            || !/^[\da-f-]{36}$/i.test(confirmation.requestId)
        ))
    )
        return response.sendStatus(400)

    try {
        const catalog = await signedInCatalog(response.locals.userId)
        response.json(await catalog.makeGlobal(
            entryId,
            workspaceId,
            confirmation,
        ))
    } catch (error) {
        if (
            error instanceof CompositionError
            && ['COMPOSITION_IMPACT_CHANGED', 'COMPOSITION_STALE_VERSION', 'COMPOSITION_DEPENDENCY_AUDIENCE'].includes(error.code)
        )
            return response.status(409).json({ error: 'COMPOSITION_IMPACT_CHANGED' })

        response.status(404).json({ error: 'COMPOSITION_UNAVAILABLE' })
    }
})
