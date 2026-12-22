import { ShapeRegistryClient } from '@lixpi/svg-shapes-library'
import { PublicCompositionClient } from '@lixpi/svg-shapes-library/public-composition-client'
import {
    compositionPinKey,
    type CompositionPin,
} from '@lixpi/svg-shapes-library/compositions'
import {
    type CompositionGraph,
} from '@lixpi/svg-shapes-library/composition-graph'
import {
    type CompositionHost,
} from '@lixpi/canvas-components/nodes/composition'

export const serviceCardPin: CompositionPin = {
    entryId: 'lixpi/service-card',
    revision: 1,
}

export const documentationShapeClient = (): ShapeRegistryClient => {
    const runtime = window as Window & { LIXPI_SHAPES_BASE_URL?: string }

    return new ShapeRegistryClient({
        baseUrl: new URL(runtime.LIXPI_SHAPES_BASE_URL ?? '/shape-library/', window.location.href),
    })
}

export const documentationPublicCompositionClient = (): PublicCompositionClient => {
    const runtime = window as Window & { LIXPI_COMPOSITIONS_BASE_URL?: string }

    return new PublicCompositionClient({ baseUrl: new URL(runtime.LIXPI_COMPOSITIONS_BASE_URL ?? '/api/public/compositions/', window.location.href) })
}

export const documentationCompositionHost = (
    client: ShapeRegistryClient,
    graph: () => CompositionGraph | undefined,
    artwork?: ReadonlyMap<string, string>,
): CompositionHost => ({
    resolveComposition: pin => graph()?.manifests.get(
        compositionPinKey(pin),
    ),
    resolveArtwork: (shapeId, pin) => {
        if (client instanceof PublicCompositionClient)
            return artwork?.get(`${compositionPinKey(pin)}:${shapeId}`)

        return new URL(`assets/${shapeId}.svg`, client.baseUrl).href
    },
    resolveArtworkUrl: url => {
        if (client instanceof PublicCompositionClient)
            return undefined

        const resolved = new URL(url, client.baseUrl)
        const assets = new URL('assets/', client.baseUrl)

        return resolved.origin === assets.origin
            && resolved.pathname.startsWith(assets.pathname)
            && resolved.pathname.endsWith('.svg')
            && !resolved.search
            ? resolved.href
            : undefined
    },
    interfaces: {
        scope: {
            principalId: 'public-documentation',
            viewId: crypto.randomUUID(),
        },
        fixture: true,
        load: async (
            {
                manifest,
                interface: entry,
            },
            signal,
        ) => new TextDecoder().decode(await client.compositionArtifact(
            manifest,
            entry.entry,
            signal,
        )),
    },
})
