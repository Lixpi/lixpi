import {
    ShapeRegistryClient,
    type CompositionSearchResult,
} from '@lixpi/svg-shapes-library'
import {
    parseCompositionManifest,
    summarizeComposition,
    type CompositionPin,
} from '@lixpi/svg-shapes-library/compositions'
import {
    type CatalogEntry,
} from '@lixpi/svg-shapes-library/public-composition-client'
import {
    CompositionError,
    type CompositionReaderScope,
    type CompositionListing,
    type CompositionPage,
    type CompositionScope,
} from '../models/composition-contracts.ts'
import {
    type CompositionRegistry,
} from './composition-registry.ts'

export const bundled = (id: string) => id.startsWith('lixpi/') || id.startsWith('examples/')
export const externalBundle = (id: string) => bundled(id) && !process.env.COMPOSITION_CATALOG_ORGANIZATION_ID
export const publicRegistry = () =>
    new ShapeRegistryClient({
        baseUrl: process.env.COMPOSITION_CATALOG_URL ?? 'http://lixpi-svg-shapes:3004/',
    })

type SearchInput = {
    query?: string
    cursor?: string
    limit?: number
}

type CompositionPageResult = {
    entries: CatalogEntry[]
    bundledUnavailable?: true
    cursor?: string
}

type Registry = Pick<CompositionRegistry, 'search' | 'searchOrganization' | 'describeAccess' | 'getRevision' | 'getFile' | 'listRevisions' | 'audienceImpact' | 'changeAudience'>
type Workspace = {
    workspaceId: string
    organizationId: string
    name: string
}
type Organization = {
    organizationId: string
    name: string
}

export type CatalogReader = {
    userId: string
    workspaces: Workspace[]
    organizations: Organization[]
}

// Bundled and stored results have independent cursors. Finish the bundled pages
// before continuing the database cursor, including when a search page is empty.
export const searchCompositionCatalog = async (
    registry: Pick<Registry, 'search'>,
    scope: CompositionReaderScope,
    input: SearchInput,
    library = process.env.COMPOSITION_CATALOG_ORGANIZATION_ID ? undefined : publicRegistry(),
): Promise<CompositionPage<CompositionListing> & {
    bundled: CompositionSearchResult['entries']
    bundledUnavailable?: true
}> => {
    const limit = input.limit ?? 24
    const fromStore = input.cursor?.startsWith('store:')
    const fromBundle = input.cursor?.startsWith('bundle:')
    const page = library
        && (!input.cursor || fromBundle)
        ? await library.searchCompositions(
            {
                text: input.query,
                limit,
                cursor: input.cursor?.slice(7),
            },
            AbortSignal.timeout(5000),
        ).catch(() => null)
        : undefined
    const entries = page?.entries.filter(item => bundled(item.pin.entryId)) ?? []

    if (
        page?.cursor
        || entries.length === limit
    )
        return {
            items: [],
            bundled: entries,
            cursor: page?.cursor ? `bundle:${page.cursor}` : 'store:',
        }

    const stored = await registry.search(
        scope,
        {
            query: input.query,
            cursor: fromStore
                ? input.cursor?.slice(6) || undefined
                : fromBundle
                    ? undefined
                    : input.cursor,
            limit: limit - entries.length,
        },
    )

    return {
        items: stored.items.filter(item => !library || !bundled(item.entryId)),
        bundled: entries,
        ...(page === null && { bundledUnavailable: true as const }),
        ...(stored.cursor ? { cursor: `store:${stored.cursor}` } : {}),
    }
}

export class CompositionCatalog {
    private readonly workspaces = new Map<string, Workspace>()
    private readonly organizations = new Map<string, Organization>()

    constructor(
        private readonly registry: Registry,
        private readonly reader?: CatalogReader,
        private readonly library = process.env.COMPOSITION_CATALOG_ORGANIZATION_ID ? undefined : publicRegistry(),
    ) {
        for (const workspace of reader?.workspaces ?? [])
            if (workspace.workspaceId)
                this.workspaces.set(workspace.workspaceId, workspace)

        for (const organization of reader?.organizations ?? [])
            this.organizations.set(organization.organizationId, organization)
    }

    private workspace(id: string): CompositionScope {
        const workspace = this.workspaces.get(id)

        if (
            !workspace
            || !this.reader
        )
            throw new CompositionError('COMPOSITION_NOT_FOUND')

        return {
            userId: this.reader.userId,
            organizationId: workspace.organizationId,
            workspaceId: id,
        }
    }

    scope(query: Record<string, unknown>): CompositionReaderScope {
        const {
            workspaceId,
            organizationId,
        } = query

        if (
            workspaceId === undefined
            && organizationId === undefined
        )
            return null

        if (
            typeof workspaceId === 'string'
            && organizationId === undefined
        )
            return this.workspace(workspaceId)

        if (
            workspaceId === undefined
            && typeof organizationId === 'string'
            && this.reader
            && this.organizations.has(organizationId)
        )
            return {
                userId: this.reader.userId,
                organizationId,
            }

        throw new CompositionError('COMPOSITION_NOT_FOUND')
    }

    private async entry(
        scope: CompositionReaderScope,
        item: CompositionListing,
    ): Promise<CatalogEntry | undefined> {
        const pin = {
            entryId: item.entryId,
            revision: item.latestRevision,
        }
        const manifest = await this.manifest(scope, pin)
        const summary = summarizeComposition(manifest)

        if (bundled(item.entryId))
            return {
                ...summary,
                catalog: {
                    origin: 'lixpi',
                    scope: 'public',
                },
            }

        const access = await this.registry.describeAccess(scope, item.entryId)
        const owner = this.workspaces.get(access.workspaceId)
        const organization = this.organizations.get(access.organizationId)

        // The selected audience always includes the owning workspace. Prefer its
        // listing so a secondary workspace cannot hide the owner's controls.
        if (
            access.kind === 'selected'
            && owner
            && scope?.workspaceId !== owner.workspaceId
        )
            return undefined

        return {
            ...summary,
            catalog: {
                origin: 'agent',
                scope: access.kind,
                ...(owner && { workspaceName: owner.name }),
                ...(!owner && scope?.workspaceId && { sharedWorkspaceName: this.workspaces.get(scope.workspaceId)?.name }),
                ...(organization && { organizationName: organization.name }),
                ...(scope?.workspaceId
                    ? { workspaceId: scope.workspaceId }
                    : scope
                        ? { organizationId: scope.organizationId }
                        : {}),
                canMakeGlobal: Boolean(access.canMakeGlobal && organization && owner && scope?.workspaceId === access.workspaceId),
            },
        }
    }

    async search(input: SearchInput): Promise<CompositionPageResult> {
        const sources: CompositionReaderScope[] = [null]

        if (this.reader) {
            for (const organizationId of [...this.organizations.keys()].sort())
                sources.push({
                    organizationId,
                    userId: this.reader.userId,
                })

            for (const id of [...this.workspaces.keys()].sort())
                sources.push(
                    this.workspace(id),
                )
        }

        const match = input.cursor === undefined ? undefined : /^(\d{1,8}):(.*)$/.exec(input.cursor)

        if (match === null)
            throw new CompositionError('COMPOSITION_INVALID_INPUT')

        let index = Number(match?.[1] ?? 0)
        let cursor = match?.[2] || undefined
        const entries: CatalogEntry[] = []
        let bundledUnavailable = false
        const limit = 24

        if (index >= sources.length)
            throw new CompositionError('COMPOSITION_INVALID_INPUT')

        // Bound the work per request even when a user has many empty workspaces.
        for (
            let checked = 0;
            checked < 8
            && index < sources.length
            && entries.length < limit;
            checked++
        ) {
            const scope = sources[index] ?? null
            const options = {
                query: input.query,
                cursor,
                limit: limit - entries.length,
            }
            const page = !scope
                ? await searchCompositionCatalog(
                    this.registry,
                    null,
                    options,
                    this.library,
                )
                : scope.workspaceId
                    ? await this.registry.search(
                        scope,
                        {
                            ...options,
                            workspaceOnly: true,
                        },
                    )
                    : await this.registry.searchOrganization(
                        scope.userId,
                        scope.organizationId,
                        options,
                    )

            if (
                'bundledUnavailable' in page
                && page.bundledUnavailable
            )
                bundledUnavailable = true

            if ('bundled' in page) for (const summary of page.bundled as CompositionSearchResult['entries'])
                entries.push({
                    ...summary,
                    catalog: {
                        origin: 'lixpi',
                        scope: 'public',
                    },
                })

            const found = await Promise.all(
                page.items.map(async item => {
                    try {
                        return await this.entry(scope, item)
                    } catch (error) {
                        if (
                            error instanceof CompositionError
                            && error.code === 'COMPOSITION_NOT_FOUND'
                        )
                            return undefined

                        throw error
                    }
                }),
            )

            for (const entry of found)
                if (entry)
                    entries.push(entry)

            cursor = page.cursor

            if (!cursor)
                index++
        }

        return {
            entries,
            ...(bundledUnavailable && { bundledUnavailable: true as const }),
            ...(index < sources.length && { cursor: `${index}:${cursor ?? ''}` }),
        }
    }

    async manifest(
        scope: CompositionReaderScope,
        pin: CompositionPin,
    ) {
        if (
            this.library
            && bundled(pin.entryId)
        )
            return await this.library.composition(pin, { signal: AbortSignal.timeout(5000) })

        const { content } = await this.registry.getRevision(scope, pin)

        return parseCompositionManifest({
            ...content.manifest as object,
            pin,
        })
    }

    async history(
        scope: CompositionReaderScope,
        entryId: string,
    ) {
        if (
            this.library
            && bundled(entryId)
        )
            return await this.library.compositionHistory(
                entryId,
                AbortSignal.timeout(5000),
            )

        const history = await this.registry.listRevisions(scope, entryId)

        return {
            schemaVersion: 1,
            entryId,
            revisions: history.map(({ pin }) => ({ revision: pin.revision })).sort((a, b) => a.revision - b.revision),
        }
    }

    async file(
        scope: CompositionReaderScope,
        pin: CompositionPin,
        path: string,
    ) {
        const manifest = await this.manifest(scope, pin)

        if (!manifest.artifacts?.some(item => item.path === path))
            throw new CompositionError('COMPOSITION_NOT_FOUND')

        if (
            this.library
            && bundled(pin.entryId)
        )
            return await this.library.compositionArtifact(
                manifest,
                path,
                AbortSignal.timeout(5000),
            )

        return await this.registry.getFile(
            scope,
            pin,
            path,
        )
    }

    async makeGlobal(
        entryId: string,
        workspaceId: string,
        confirmation?: {
            digest: string
            entryVersion: number
            requestId: string
        },
    ) {
        const scope = this.workspace(workspaceId)
        const organization = this.organizations.get(scope.organizationId)

        if (
            !organization
            || bundled(entryId)
        )
            throw new CompositionError('COMPOSITION_FORBIDDEN')

        const access = await this.registry.describeAccess(scope, entryId)

        if (
            !access.canMakeGlobal
            || access.workspaceId !== workspaceId
            || access.organizationId !== scope.organizationId
            || access.kind === 'public'
            || access.kind === 'organization'
        )
            throw new CompositionError('COMPOSITION_FORBIDDEN')

        const audience = { kind: 'organization' } as const
        const impact = await this.registry.audienceImpact(
            scope,
            entryId,
            audience,
        )
        const blocked = Boolean(impact.blockedDependencies.length || impact.losingAccess.length || impact.hasUndisclosedLosses)

        if (!confirmation)
            return {
                digest: impact.digest,
                entryVersion: impact.entryVersion,
                revisions: impact.revisions.length,
                organizationName: organization.name,
                blocked,
            }

        if (
            blocked
            || confirmation.digest !== impact.digest
            || confirmation.entryVersion !== impact.entryVersion
        )
            throw new CompositionError('COMPOSITION_IMPACT_CHANGED')

        await this.registry.changeAudience(
            scope,
            {
                entryId,
                audience,
                expectedVersion: confirmation.entryVersion,
                expectedImpactDigest: confirmation.digest,
                requestId: confirmation.requestId,
            },
        )

        return { scope: 'organization' }
    }
}
