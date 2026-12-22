import {
    type ShapeRegistryClient,
} from '@lixpi/svg-shapes-library'
import {
    compositionPinKey,
    type CompositionManifest,
    type CompositionPin,
} from '@lixpi/svg-shapes-library/compositions'
import {
    CompositionError,
    type CompositionContent,
    type CompositionJson,
    type CompositionScope,
} from '../models/composition-contracts.ts'
import {
    canonicalJson,
    compositionKeys,
    CompositionRepository,
    sha256,
    type CompositionHeadRecord,
} from '../models/composition-repository.ts'
import {
    createCompositionRegistry,
    type CompositionRegistry,
} from './composition-registry.ts'
import { compositionImages } from './composition-oci.ts'

type CatalogClient = Pick<ShapeRegistryClient, 'compositionIndex' | 'compositionPage' | 'compositionHistory' | 'composition' | 'compositionArtifact'>
type InstallerRegistry = Pick<CompositionRegistry, 'getEntry' | 'getRevision' | 'getFile' | 'saveDraft' | 'publish' | 'audienceImpact' | 'changeAudience'>

const bundledPublisher = (entryId: string): boolean => /^(lixpi|examples)\/[a-zA-Z0-9][a-zA-Z0-9._-]{0,79}$/.test(entryId)
const notFound = (error: unknown): boolean => error instanceof CompositionError && error.code === 'COMPOSITION_NOT_FOUND'

export const compositionInstallationScope = (organizationId: string): CompositionScope => {
    if (
        !organizationId
        || organizationId.length > 128
        || /\s/.test(organizationId)
    )
        throw new CompositionError('COMPOSITION_INVALID_INPUT')

    return {
        organizationId,
        workspaceId: `system-composition-catalog:${organizationId}`,
        userId: `system-composition-installer:${organizationId}`,
    }
}

export class BundledCompositionInstaller {
    private readonly visited = new Set<string>()
    private readonly visiting = new Set<string>()
    private readonly histories = new Map<string, Map<number, string>>()

    constructor(
        private readonly client: CatalogClient,
        private readonly registry: InstallerRegistry,
        private readonly scope: CompositionScope,
        private readonly readHead: (entryId: string) => Promise<CompositionHeadRecord | undefined>,
    ) {}

    async install(): Promise<number> {
        const index = await this.client.compositionIndex()

        for (let pageIndex = 0; pageIndex < index.pages.length; pageIndex++) {
            const page = await this.client.compositionPage(index, pageIndex)

            for (const { pin } of page.entries) {
                if (bundledPublisher(pin.entryId))
                    await this.installPin(pin)
            }
        }

        return this.visited.size
    }

    private async history(entryId: string): Promise<Map<number, string>> {
        const cached = this.histories.get(entryId)

        if (cached)
            return cached

        const history = await this.client.compositionHistory(entryId)
        const revisions = new Map<number, string>()

        for (const {
            revision,
            sha256,
        } of history.revisions) {
            if (
                !Number.isSafeInteger(revision)
                || revision < 1
                || revisions.has(revision)
                || !sha256
                || !/^[a-f0-9]{64}$/.test(sha256)
            )
                throw new CompositionError('COMPOSITION_INVALID_INPUT')

            revisions.set(revision, sha256)
        }

        this.histories.set(entryId, revisions)

        return revisions
    }

    private async installPin(pin: CompositionPin): Promise<void> {
        if (!bundledPublisher(pin.entryId))
            throw new CompositionError('COMPOSITION_FORBIDDEN')

        const key = compositionPinKey(pin)

        if (this.visited.has(key))
            return

        if (this.visiting.has(key))
            throw new CompositionError('COMPOSITION_DEPENDENCY_UNAVAILABLE')

        this.visiting.add(key)

        try {
            const history = await this.history(pin.entryId)
            const catalogSha256 = history.get(pin.revision)

            if (!catalogSha256)
                throw new CompositionError('COMPOSITION_NOT_FOUND')

            // Allocation is monotonic. An import cannot manufacture a gap,
            // renumber a revision or recreate a deleted one.
            if (pin.revision > 1)
                await this.installPin({
                    entryId: pin.entryId,
                    revision: pin.revision - 1,
                })

            const manifest = await this.client.composition(pin, { sha256: catalogSha256 })

            for (const dependency of manifest.dependencies)
                await this.installPin(dependency)

            await this.persist(manifest, catalogSha256)
            this.visited.add(key)
        } finally {
            this.visiting.delete(key)
        }
    }

    private async persist(
        manifest: CompositionManifest,
        catalogSha256: string,
    ): Promise<void> {
        const {
            pin,
            requires,
        } = manifest
        let entry = await this.registry.getEntry(this.scope, pin.entryId).catch(error => {
            if (notFound(error))
                return undefined

            throw error
        })

        if (
            entry
            && (entry.organizationId !== this.scope.organizationId || entry.workspaceId !== this.scope.workspaceId || entry.ownerUserId !== this.scope.userId)
        )
            throw new CompositionError('COMPOSITION_FORBIDDEN')

        const content: CompositionContent = {
            summary: {
                name: manifest.name,
                description: manifest.description,
                tags: manifest.tags ?? [],
            },
            contracts: {
                manifest: String(manifest.schemaVersion),
                sdk: String(requires.sdk ?? 1),
                primitives: requires.primitives,
                capabilities: requires.capabilities,
            },
            manifest: manifest as unknown as CompositionJson,
            preview: {
                name: manifest.name,
                description: manifest.description,
                catalogSha256,
            },
            dependencies: manifest.dependencies,
        }
        const files = []
        const images = [...new Map(
            (manifest.workloads ?? []).flatMap(
                ({ source }) => source.kind === 'image' ? [[canonicalJson([source.repository, source.digest]), {
                    repository: source.repository,
                    digest: source.digest,
                }] as const] : [],
            ),
        ).values()]

        for (const artifact of manifest.artifacts ?? []) {
            const bytes = await this.client.compositionArtifact(manifest, artifact.path)

            if (
                sha256(bytes) !== artifact.sha256
                || bytes.byteLength !== artifact.bytes
            )
                throw new CompositionError('COMPOSITION_FILE_HASH_MISMATCH')

            files.push({
                path: artifact.path,
                mimeType: artifact.mediaType,
                sha256: artifact.sha256,
                bytes,
            })
        }

        const saved = await this.registry.getRevision(this.scope, pin).catch(error => {
            if (notFound(error))
                return undefined

            throw error
        })

        if (saved) {
            if (
                !entry
                || canonicalJson(saved.content) !== canonicalJson(content)
                || saved.files.length !== files.length
            )
                throw new CompositionError('COMPOSITION_REQUEST_ID_CONFLICT')

            for (const file of files) {
                const stored = saved.files.find(candidate => candidate.path === file.path)

                if (
                    !stored
                    || stored.sha256 !== file.sha256
                    || stored.byteSize !== file.bytes.byteLength
                    || stored.mimeType !== file.mimeType
                )
                    throw new CompositionError('COMPOSITION_FILE_HASH_MISMATCH')

                if (sha256(await this.registry.getFile(
                    this.scope,
                    pin,
                    file.path,
                )) !== file.sha256)
                    throw new CompositionError('COMPOSITION_FILE_HASH_MISMATCH')
            }

            if (saved.images.length !== images.length)
                throw new CompositionError('COMPOSITION_IMAGE_UNVERIFIED')

            for (const image of images) {
                if (
                    !saved.images.some(stored => stored.repository === image.repository && stored.digest === image.digest)
                    || !(await compositionImages.verifyRetained({
                        organizationId: this.scope.organizationId,
                        ...image,
                    }))
                )
                    throw new CompositionError('COMPOSITION_IMAGE_UNVERIFIED')
            }
        } else {
            const before = await this.readHead(pin.entryId)

            if (
                before?.status === 'deleted'
                || (before?.allocatedRevision ?? 0) !== pin.revision - 1
                || (entry?.latestRevision ?? 0) !== pin.revision - 1
            )
                throw new CompositionError('COMPOSITION_BASE_CHANGED')

            const identity = sha256(
                canonicalJson([pin, catalogSha256]),
            )
            const draft = await this.registry.saveDraft(
                this.scope,
                {
                    entryId: pin.entryId,
                    draftId: `bundled-${pin.revision}`,
                    requestId: `bundled-draft-${identity}`,
                    content,
                    expectedVersion: 0,
                    baseRevision: pin.revision - 1,
                },
            )
            entry = await this.registry.getEntry(this.scope, pin.entryId)
            const checked = await this.readHead(pin.entryId)

            if (
                !checked
                || checked.status !== 'active'
                || checked.allocatedRevision !== pin.revision - 1
                || checked.version !== entry.version
            )
                throw new CompositionError('COMPOSITION_BASE_CHANGED')

            const published = await this.registry.publish(
                this.scope,
                {
                    entryId: pin.entryId,
                    draftId: draft.draftId,
                    requestId: `bundled-publish-${identity}`,
                    expectedVersion: draft.version,
                    expectedEntryVersion: entry.version,
                    files,
                    images,
                },
            )

            if (compositionPinKey(published.pin) !== compositionPinKey(pin))
                throw new CompositionError('COMPOSITION_BASE_CHANGED')

            entry = await this.registry.getEntry(this.scope, pin.entryId)
        }

        if (entry.audience.kind !== 'public') {
            const impact = await this.registry.audienceImpact(
                this.scope,
                pin.entryId,
                { kind: 'public' },
            )
            await this.registry.changeAudience(
                this.scope,
                {
                    entryId: pin.entryId,
                    audience: { kind: 'public' },
                    requestId: `bundled-public-${sha256(
                        canonicalJson([pin.entryId, impact.digest]),
                    )}`,
                    expectedVersion: impact.entryVersion,
                    expectedImpactDigest: impact.digest,
                },
            )
        }
    }
}

// The composition root calls this only for its trusted deployment catalog.
// No ordinary user request can obtain this access port or synthetic identity.
export const installBundledCompositions = async (
    client: ShapeRegistryClient,
    organizationId: string,
): Promise<number> => {
    const scope = compositionInstallationScope(organizationId)
    const repository = new CompositionRepository(dynamoDBService)
    const registry = createCompositionRegistry({
        access: {
            resolve: async ({
                userId,
                workspaceId,
            }) =>
                userId === scope.userId
                    && workspaceId === scope.workspaceId
                    ? {
                        organizationId,
                        canEdit: true,
                    }
                    : null,
        },
        images: compositionImages,
    })

    return await new BundledCompositionInstaller(
        client,
        registry,
        scope,
        entryId => repository.readOne<CompositionHeadRecord>(
            compositionKeys.head(entryId),
        ),
    ).install()
}
