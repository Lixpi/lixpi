import { Router } from 'express'
import {
    isCompositionEntryId,
    isCompositionPin,
    parseCompositionManifest,
    summarizeComposition,
    type CompositionPin,
} from '@lixpi/svg-shapes-library/compositions'
import { compositionRegistry } from '../capability-system/composition-adapter.ts'
import {
    type CompositionRegistry,
} from '../services/composition-registry.ts'

type PublicRegistry = Pick<CompositionRegistry, 'search' | 'listRevisions' | 'getRevision' | 'getFile'>

const publicManifest = async (
    registry: PublicRegistry,
    pin: CompositionPin,
) => {
    const { content } = await registry.getRevision(null, pin)

    return parseCompositionManifest({
        ...content.manifest as object,
        pin,
    })
}

export const readPublicComposition = async (
    registry: PublicRegistry,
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
            throw new Error('COMPOSITION_UNAVAILABLE')

        const page = await registry.search(
            null,
            {
                query: q as string | undefined,
                cursor: cursor as string | undefined,
                limit: 24,
            },
        )
        const results = await Promise.allSettled(
            page.items.map(
                async item => summarizeComposition(
                    await publicManifest(
                        registry,
                        {
                            entryId: item.entryId,
                            revision: item.latestRevision,
                        },
                    ),
                ),
            ),
        )

        return {
            entries: results.flatMap(result => result.status === 'fulfilled' ? [result.value] : []),
            cursor: page.cursor,
        }
    }

    const [publisher, name, version, ...rest] = path.slice(1).split('/')
    const entryId = `${publisher}/${name}`

    if (
        !publisher
        || !name
        || !isCompositionEntryId(entryId)
    )
        throw new Error('COMPOSITION_UNAVAILABLE')

    if (version === undefined) {
        const history = await registry.listRevisions(null, entryId)

        return {
            schemaVersion: 1,
            entryId,
            revisions: history.map(({ pin }) => ({ revision: pin.revision })).sort((a, b) => a.revision - b.revision),
        }
    }

    const pin = {
        entryId,
        revision: Number(version),
    }

    if (
        !isCompositionPin(pin)
        || version !== String(pin.revision)
    )
        throw new Error('COMPOSITION_UNAVAILABLE')

    const manifest = await publicManifest(registry, pin)

    if (!rest.length)
        return manifest

    const file = rest.slice(1).join('/')

    if (
        rest[0] !== 'files'
        || !manifest.artifacts?.some(item => item.path === file)
    )
        throw new Error('COMPOSITION_UNAVAILABLE')

    return await registry.getFile(
        null,
        pin,
        file,
    )
}

export const publicCompositionRoutes = Router()

publicCompositionRoutes.get('/{*path}', async (request, response) => {
    response.set({
        'Cache-Control': 'no-store',
        'Content-Security-Policy': "default-src 'none'; sandbox",
        'X-Content-Type-Options': 'nosniff',
    })

    try {
        const result = await readPublicComposition(
            compositionRegistry(),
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
})
