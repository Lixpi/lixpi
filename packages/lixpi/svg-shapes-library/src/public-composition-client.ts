import {
    ShapeRegistryClient,
    type CompositionSearch,
    type CompositionSearchResult,
} from './client.ts'
import {
    CompositionError,
    compositionLimits,
    compositionPinKey,
    isCompositionEntryId,
    isCompositionHistory,
    isCompositionSummary,
    isCompositionPin,
    parseCompositionManifest,
    type CompositionHistory,
    type CompositionManifest,
    type CompositionPin,
    type CompositionSummary,
} from './compositions.ts'

// The API attaches the caller's authorized source and audience to each result.
// These fields never come from a block's own manifest.
export type CatalogEntry = CompositionSummary & {
    catalog: {
        origin: 'lixpi' | 'agent'
        scope: 'public' | 'workspace' | 'selected' | 'organization'
        workspaceName?: string
        sharedWorkspaceName?: string
        organizationName?: string
        workspaceId?: string
        organizationId?: string
        canMakeGlobal?: boolean
    }
}

// Each artifact request rechecks the audience and exact revision on the server.
export class PublicCompositionClient extends ShapeRegistryClient {
    private readonly publicFetcher: typeof fetch

    constructor(options: {
        baseUrl: string | URL
        fetch?: typeof fetch
    }) {
        super(options)
        this.publicFetcher = options.fetch ?? globalThis.fetch.bind(globalThis)
    }

    private async publicRequest(
        path: string,
        signal?: AbortSignal,
    ): Promise<Response> {
        const response = await this.publicFetcher(
            new URL(path, this.baseUrl),
            {
                signal,
                cache: 'no-store',
                credentials: 'omit',
            },
        )

        if (!response.ok)
            throw new CompositionError('unavailable', 'Public composition unavailable')

        return response
    }

    override async searchCompositions(
        search: CompositionSearch = {},
        signal?: AbortSignal,
    ): Promise<CompositionSearchResult & { bundledUnavailable?: true }> {
        const query = new URLSearchParams()

        if (search.text)
            query.set('q', search.text)

        if (search.cursor)
            query.set('cursor', search.cursor)

        const response = await this.publicRequest(`?${query}`, signal)
        const page: unknown = await response.json()

        if (
            !page
            || typeof page !== 'object'
        )
            throw new CompositionError('invalid', 'Invalid public composition search response')

        const {
            entries,
            cursor,
        } = page as CompositionSearchResult

        if (
            !Array.isArray(entries)
            || entries.length > 64
            || !entries.every(isCompositionSummary)
            || (cursor !== undefined && typeof cursor !== 'string')
        )
            throw new CompositionError('invalid', 'Invalid public composition search response')

        return {
            entries: entries.filter(
                entry => (!search.lifecycle || entry.lifecycles.includes(search.lifecycle))
                    && (!search.operation || entry.operations.includes(search.operation))
                    && (!search.port || entry.ports.some(
                        port =>
                            (!search.port?.direction || port.direction === search.port.direction) && (!search.port?.dataType || port.dataType === search.port.dataType),
                    ))
                    && (search.tags ?? []).every(tag => entry.tags.includes(tag)),
            ),
            ...('bundledUnavailable' in page && page.bundledUnavailable === true && { bundledUnavailable: true as const }),
            ...(cursor ? { cursor } : {}),
        }
    }

    override async compositionHistory(
        entryId: string,
        signal?: AbortSignal,
    ): Promise<CompositionHistory> {
        if (!isCompositionEntryId(entryId))
            throw new CompositionError('invalid', 'Invalid composition identifier')

        const response = await this.publicRequest(entryId, signal)
        const history: unknown = await response.json()

        if (
            !isCompositionHistory(history)
            || history.entryId !== entryId
        )
            throw new CompositionError('invalid', 'Invalid public composition history')

        return history
    }

    override async composition(
        pin: CompositionPin,
        options: {
            signal?: AbortSignal
            sha256?: string
        } = {},
    ): Promise<CompositionManifest> {
        if (!isCompositionPin(pin))
            throw new CompositionError('invalid', 'Invalid composition pin')

        const response = await this.publicRequest(`${pin.entryId}/${pin.revision}`, options.signal)
        const bytes = await response.arrayBuffer()

        if (bytes.byteLength > compositionLimits.manifestBytes)
            throw new CompositionError(
                'limit',
                'Public composition manifest is too large',
                pin,
            )

        if (options.sha256)
            await this.verify(
                new Uint8Array(bytes),
                options.sha256,
            )

        const manifest = parseCompositionManifest(
            JSON.parse(
                new TextDecoder().decode(bytes),
            ),
        )

        if (compositionPinKey(manifest.pin) !== compositionPinKey(pin))
            throw new CompositionError(
                'integrity',
                'Public registry returned a different revision',
                pin,
            )

        return manifest
    }

    artifactUrl(
        manifest: CompositionManifest,
        path: string,
    ): string {
        if (
            !isCompositionPin(manifest.pin)
            || !manifest.artifacts?.some(artifact => artifact.path === path)
            || !/^(?:[a-zA-Z0-9][a-zA-Z0-9._-]*\/)*[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(path)
        )
            throw new CompositionError(
                'invalid',
                'Composition artifact is not declared',
                manifest.pin,
            )

        return new URL(`${manifest.pin.entryId}/${manifest.pin.revision}/files/${path}`, this.baseUrl).href
    }

    override async compositionArtifact(
        manifest: CompositionManifest,
        path: string,
        signal?: AbortSignal,
    ): Promise<Uint8Array> {
        const artifact = manifest.artifacts?.find(candidate => candidate.path === path)
        const response = await this.publicRequest(
            this.artifactUrl(manifest, path),
            signal,
        )
        const bytes = new Uint8Array(await response.arrayBuffer())

        if (
            !artifact
            || bytes.byteLength !== artifact.bytes
        )
            throw new CompositionError(
                'integrity',
                'Public composition artifact size mismatch',
                manifest.pin,
            )

        await this.verify(bytes, artifact.sha256)

        return bytes
    }

    private async verify(
        bytes: Uint8Array,
        expected: string,
    ): Promise<void> {
        const digest = new Uint8Array(await globalThis.crypto.subtle.digest('SHA-256', new Uint8Array(bytes).buffer))
        const actual = [...digest].map(byte => byte.toString(16).padStart(2, '0')).join('')

        if (actual !== expected)
            throw new CompositionError('integrity', 'Public composition content does not match its digest')
    }
}
