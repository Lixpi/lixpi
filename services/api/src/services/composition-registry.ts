import {
    type TransactOperation,
} from '@lixpi/dynamodb-service'

import BlobModel, {
    buildBlobReferenceBatchOperations,
    buildBlobReferenceOperations,
} from '../models/blob.ts'
import {
    COMPOSITION_LIMITS,
    CompositionError,
    type CompositionAudience,
    type CompositionAudienceImpact,
    type CompositionConsumer,
    type CompositionContent,
    type CompositionDraft,
    type CompositionEntry,
    type CompositionImage,
    type CompositionImpactConsumer,
    type CompositionImpactUnknown,
    type CompositionListing,
    type CompositionPage,
    type CompositionPin,
    type CompositionPruneImpact,
    type CompositionPruneResult,
    type CompositionPublication,
    type CompositionReaderScope,
    type CompositionReferenceChange,
    type CompositionRegistryPorts,
    type CompositionRevision,
    type CompositionRevisionSummary,
    type CompositionRuntimeConflict,
    type CompositionScope,
    type CompositionSelection,
} from '../models/composition-contracts.ts'
import {
    canonicalJson,
    compositionKeys,
    CompositionRepository,
    pinKey,
    sha256,
    uniquePins,
    type CompositionConsumerRecord,
    type CompositionContentRecord,
    type CompositionDatabase,
    type CompositionDraftRecord,
    type CompositionFileRecord,
    type CompositionHeadRecord,
    type CompositionImageRecord,
    type CompositionPublishedRecord,
    type CompositionReferenceRecord,
    type CompositionRevisionRecord,
    type CompositionStageRecord,
} from '../models/composition-repository.ts'
import {
    audienceCovers,
    audienceWorkspaces,
    CompositionAuthorizer,
    type ReadableRevision,
} from './composition-authorizer.ts'
import { getContentAddressedBlob } from './blob-storage.ts'

type SearchInput = {
    query?: string
    cursor?: string
    limit?: number
}

type PolicyMutation = {
    requestId: string
    policyOperations?: TransactOperation[]
}

type PublishFile = {
    path: string
    mimeType: string
    bytes: Uint8Array
    sha256: string
}

type PublishInput = PolicyMutation & {
    entryId: string
    draftId: string
    expectedVersion: number
    expectedEntryVersion: number
    files?: PublishFile[]
    images?: Array<Pick<CompositionImage, 'repository' | 'digest'>>
}

const publicEntry = (head: CompositionHeadRecord): CompositionEntry => {
    const {
        pk,
        sk,
        status,
        allocatedRevision,
        permissionVersion,
        referenceVersion,
        deletedBy,
        deletedAt,
        ...entry
    } = head

    return entry
}

const listing = (head: CompositionHeadRecord): CompositionListing => ({
    entryId: head.entryId,
    publisherId: head.publisherId,
    latestRevision: head.latestRevision,
    summary: head.summary!,
    updatedAt: head.updatedAt,
})

const revisionSummary = (revision: CompositionPublishedRecord): CompositionRevisionSummary => ({
    pin: {
        entryId: revision.entryId,
        revision: revision.revision,
    },
    summary: revision.summary,
    contracts: revision.contracts,
    contentDigest: revision.contentDigest,
    baseRevision: revision.baseRevision,
    publishedAt: revision.publishedAt,
})

const assertEntryId = (entryId: string): string => {
    if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,79}\/[a-zA-Z0-9][a-zA-Z0-9._-]{0,79}$/.test(entryId))
        throw new CompositionError('COMPOSITION_INVALID_INPUT')

    return entryId.split('/')[0]!
}

export class CompositionRegistry {
    private readonly authorizer: CompositionAuthorizer

    constructor(
        private readonly repository: CompositionRepository,
        private readonly ports: CompositionRegistryPorts,
    ) {
        this.authorizer = new CompositionAuthorizer(repository, ports.access)
    }

    async search(
        scope: CompositionReaderScope,
        input: SearchInput & { workspaceOnly?: boolean } = {},
    ): Promise<CompositionPage<CompositionListing>> {
        await this.authorizer.assertReaderScope(scope)

        const workspaceOnly = input.workspaceOnly === true && scope?.workspaceId !== undefined
        const partitions = workspaceOnly ? [] : [compositionKeys.publicListing('').pk]

        if (scope?.workspaceId !== undefined)
            partitions.push(compositionKeys.workspaceListing(scope.workspaceId, '').pk)

        if (
            !workspaceOnly
            && scope
            && (scope.workspaceId === undefined || (await this.authorizer.isOrganizationMember(scope)))
        )
            partitions.push(compositionKeys.organizationListing(scope.organizationId, '').pk)

        return await this.searchListings(
            scope,
            partitions,
            input,
            workspaceOnly ? 'workspace' : undefined,
        )
    }

    async searchOrganization(
        userId: string,
        organizationId: string,
        input: SearchInput = {},
    ): Promise<CompositionPage<CompositionListing>> {
        const scope = {
            userId,
            organizationId,
        }
        await this.authorizer.assertReaderScope(scope)

        return await this.searchListings(
            scope,
            [compositionKeys.organizationListing(organizationId, '').pk],
            input,
            'organization',
        )
    }

    private async searchListings(
        scope: CompositionReaderScope,
        partitions: string[],
        input: SearchInput,
        only?: 'organization' | 'workspace',
    ): Promise<CompositionPage<CompositionListing>> {
        let cursor = input.cursor === undefined ? undefined : Buffer.from(input.cursor, 'base64url').toString('utf8')

        if (cursor !== undefined)
            assertEntryId(cursor)

        const query = input.query?.trim().toLowerCase() ?? ''
        const limit = Math.min(
            COMPOSITION_LIMITS.pageSize,
            Math.max(1, input.limit ?? COMPOSITION_LIMITS.pageSize),
        )
        const results: CompositionListing[] = []

        let more = false

        // Advance the sorted audience partitions together. The smallest
        // unfinished partition boundary prevents jumping over unseen entries
        // in any partition. Bound DB work even when a search matches none.
        for (let page = 0; page < 3; page++) {
            const segments = await Promise.all(
                partitions.map(
                    pk => this.repository.queryPage<CompositionListing>({
                        pk,
                        prefix: 'ENTRY#',
                        limit: COMPOSITION_LIMITS.pageSize,
                        ...(cursor !== undefined && { cursor: Buffer.from(`ENTRY#${cursor}`).toString('base64url') }),
                    }),
                ),
            )
            const nextBoundaries = segments.flatMap(
                segment => segment.cursor === undefined
                    ? []
                    : [Buffer.from(segment.cursor, 'base64url').toString('utf8').slice('ENTRY#'.length)],
            )
            const cutoff = nextBoundaries.sort()[0]
            const candidates = [...new Set(
                segments.flatMap(segment => segment.items.map(candidate => candidate.entryId)),
            )].sort().filter(entryId => cutoff === undefined || entryId <= cutoff)
            more = nextBoundaries.length > 0

            for (const entryId of candidates) {
                if (
                    cursor
                    && entryId <= cursor
                )
                    continue

                if (results.length >= limit) {
                    more = true

                    break
                }

                cursor = entryId

                try {
                    const head = await this.authorizer.requireHead(scope, entryId)

                    if (
                        only === 'organization'
                        && head.audience.kind !== 'organization'
                    )
                        continue

                    if (
                        only === 'workspace'
                        && !audienceWorkspaces(head).includes(scope?.workspaceId ?? '')
                    )
                        continue

                    if (
                        head.summary
                        && head.latestRevision > 0
                        && canonicalJson([head.entryId, head.summary]).toLowerCase().includes(query)
                    )
                        results.push(
                            listing(head),
                        )
                } catch (error) {
                    if (
                        !(error instanceof CompositionError)
                        || error.code !== 'COMPOSITION_NOT_FOUND'
                    )
                        throw error
                }
            }

            if (
                !more
                || results.length >= limit
            )
                break

            if (cutoff !== undefined)
                cursor = cutoff
        }

        return {
            items: results,
            ...(more && cursor && { cursor: Buffer.from(cursor).toString('base64url') }),
        }
    }

    async describeAccess(
        scope: CompositionReaderScope,
        entryId: string,
    ): Promise<{
        workspaceId: string
        organizationId: string
        kind: CompositionAudience['kind']
        canMakeGlobal: boolean
    }> {
        const head = await this.authorizer.requireHead(scope, entryId)
        let canMakeGlobal = false

        if (
            scope?.workspaceId !== undefined
            && scope.workspaceId === head.workspaceId
            && scope.organizationId === head.organizationId
            && (head.audience.kind === 'workspace' || head.audience.kind === 'selected')
            && (await this.authorizer.isOrganizationMember(scope))
        ) {
            try {
                const authorized = await this.authorizer.requirePermission(
                    scope,
                    entryId,
                    ['changeAudience'],
                )
                canMakeGlobal = authorized.head.version === head.version
            } catch (error) {
                if (
                    !(error instanceof CompositionError)
                    || error.code !== 'COMPOSITION_FORBIDDEN'
                )
                    throw error
            }
        }

        return {
            workspaceId: head.workspaceId,
            organizationId: head.organizationId,
            kind: head.audience.kind,
            canMakeGlobal,
        }
    }

    async getEntry(
        scope: CompositionScope,
        entryId: string,
    ): Promise<CompositionEntry> {
        const { head } = await this.authorizer.requirePermission(
            scope,
            entryId,
            ['review', 'write', 'publish', 'changeAudience', 'prune'],
        )

        return publicEntry(head)
    }

    async listRevisions(
        scope: CompositionReaderScope,
        entryId: string,
    ): Promise<CompositionRevisionSummary[]> {
        await this.authorizer.requireHead(scope, entryId)
        const revisions = await this.published(entryId)
        await this.authorizer.requireHead(scope, entryId)

        return revisions.reverse().map(revisionSummary)
    }

    async getRevision(
        scope: CompositionReaderScope,
        pin: CompositionPin,
    ): Promise<CompositionRevision> {
        const { revision } = await this.authorizer.requireRevision(scope, pin)
        const [content, files, images] = await Promise.all([
            this.repository.readOne<CompositionContentRecord>(
                compositionKeys.content(pin.entryId, revision.contentId),
            ),
            this.repository.queryEntry<CompositionFileRecord>(pin.entryId, `FILE#${revision.contentId}#`),
            this.repository.queryEntry<CompositionImageRecord>(pin.entryId, `IMAGE#${revision.contentId}#`),
        ])

        if (!content)
            throw new CompositionError('COMPOSITION_NOT_FOUND')

        await this.authorizer.requireRevision(scope, pin)

        return {
            ...revisionSummary(revision),
            content: JSON.parse(content.contentJson) as CompositionContent,
            dependencyClosure: revision.dependencyClosure,
            files: files.map(
                ({
                    path,
                    mimeType,
                    byteSize,
                    sha256,
                }) => ({
                    path,
                    mimeType,
                    byteSize,
                    sha256,
                }),
            ),
            images: images.map(
                ({
                    repository,
                    digest,
                    byteSize,
                    architectures,
                }) => ({
                    repository,
                    digest,
                    byteSize,
                    architectures,
                }),
            ),
            publishedBy: revision.publishedBy,
        }
    }

    async getFile(
        scope: CompositionReaderScope,
        pin: CompositionPin,
        path: string,
    ): Promise<Uint8Array> {
        const { revision } = await this.authorizer.requireRevision(scope, pin)
        const file = await this.repository.readOne<CompositionFileRecord>(
            compositionKeys.file(
                pin.entryId,
                revision.contentId,
                path,
            ),
        )

        if (
            !file
            || file.path !== path
        )
            throw new CompositionError('COMPOSITION_NOT_FOUND')

        const bytes = await this.ports.blobs.read({
            organizationId: file.organizationId,
            blobHash: file.sha256,
        })

        if (sha256(bytes) !== file.sha256)
            throw new CompositionError('COMPOSITION_FILE_HASH_MISMATCH')

        await this.authorizer.requireRevision(scope, pin)

        return bytes
    }

    async getDraft(
        scope: CompositionScope,
        entryId: string,
        draftId: string,
    ): Promise<CompositionDraft> {
        await this.authorizer.requirePermission(
            scope,
            entryId,
            ['review', 'write', 'publish'],
        )
        const draft = await this.loadDraft(entryId, draftId)

        return this.draftView(draft)
    }

    async saveDraft(
        scope: CompositionScope,
        input: {
            entryId: string
            draftId: string
            requestId: string
            content: CompositionContent
            expectedVersion?: number
            baseRevision?: number
        },
    ): Promise<CompositionDraft> {
        const publisherId = assertEntryId(input.entryId)

        if (!/^[a-zA-Z0-9_.:-]{1,128}$/.test(input.draftId))
            throw new CompositionError('COMPOSITION_INVALID_INPUT')

        await this.authorizer.assertScope(scope, true)
        this.validateContent(input.content)
        const key = compositionKeys.head(input.entryId)
        const existing = await this.repository.readOne<CompositionHeadRecord>(key)

        if (existing?.status === 'deleted')
            throw new CompositionError('COMPOSITION_ENTRY_ID_UNAVAILABLE')

        if (existing)
            await this.authorizer.requirePermission(
                scope,
                input.entryId,
                ['write'],
            )

        return await this.repository.commitOnce({
            entryId: input.entryId,
            requestId: input.requestId,
            input: {
                scope,
                entryId: input.entryId,
                draftId: input.draftId,
                requestId: input.requestId,
                content: input.content,
                expectedVersion: input.expectedVersion ?? 0,
                baseRevision: input.baseRevision ?? null,
            },
            origin: 'saveDraft',
            prepare: async () => {
                const now = Date.now()
                const head: CompositionHeadRecord = existing ?? {
                    ...key,
                    entryId: input.entryId,
                    publisherId,
                    organizationId: scope.organizationId,
                    workspaceId: scope.workspaceId,
                    ownerUserId: scope.userId,
                    audience: { kind: 'workspace' },
                    status: 'active',
                    version: 1,
                    permissionVersion: 1,
                    referenceVersion: 0,
                    allocatedRevision: 0,
                    latestRevision: 0,
                    summary: null,
                    createdAt: now,
                    updatedAt: now,
                }
                const draftKey = compositionKeys.draft(input.entryId, input.draftId)
                const previous = await this.repository.readOne<CompositionDraftRecord>(draftKey)

                if (
                    (previous?.version ?? 0) !== (input.expectedVersion ?? 0)
                    || previous?.status === 'discarded'
                )
                    throw new CompositionError('COMPOSITION_STALE_VERSION')

                const baseRevision = input.baseRevision
                    ?? previous?.baseRevision
                    ?? head.latestRevision

                if (baseRevision !== head.latestRevision)
                    throw new CompositionError('COMPOSITION_BASE_CHANGED')

                const draft: CompositionDraftRecord = {
                    ...draftKey,
                    status: 'open',
                    entryId: input.entryId,
                    draftId: input.draftId,
                    contentJson: canonicalJson(input.content),
                    version: (previous?.version ?? 0) + 1,
                    baseRevision,
                    createdBy: previous?.createdBy ?? scope.userId,
                    createdAt: previous?.createdAt ?? now,
                    updatedAt: now,
                }

                return {
                    operations: [
                        ...(existing ? [this.repository.fenceHead(existing)] : [
                            this.repository.claimPublisher(publisherId, scope.organizationId),
                            this.repository.create(head),
                        ]),
                        previous ? this.repository.replace(
                            draft,
                            {
                                version: previous.version,
                                status: 'open',
                            },
                        ) : this.repository.create(draft),
                    ],
                    result: this.draftView(draft),
                }
            },
        })
    }

    async publish(
        scope: CompositionScope,
        input: PublishInput,
    ): Promise<CompositionPublication> {
        const { head } = await this.authorizer.requirePermission(
            scope,
            input.entryId,
            ['publish'],
        )
        const files = input.files ?? []
        const images = input.images ?? []
        const { policyOperations = [] } = input

        return await this.repository.commitOnce({
            entryId: input.entryId,
            requestId: input.requestId,
            input: {
                scope,
                entryId: input.entryId,
                draftId: input.draftId,
                requestId: input.requestId,
                expectedVersion: input.expectedVersion,
                expectedEntryVersion: input.expectedEntryVersion,
                files: files.map(
                    ({
                        bytes,
                        ...file
                    }) => ({
                        ...file,
                        actualHash: sha256(bytes),
                    }),
                ),
                images,
            },
            origin: 'publish',
            prepare: async () => {
                if (head.version !== input.expectedEntryVersion)
                    throw new CompositionError('COMPOSITION_STALE_VERSION')

                const draft = await this.loadDraft(input.entryId, input.draftId)

                if (draft.version !== input.expectedVersion)
                    throw new CompositionError('COMPOSITION_STALE_VERSION')

                if (draft.baseRevision !== head.latestRevision)
                    throw new CompositionError('COMPOSITION_BASE_CHANGED')

                const content = JSON.parse(draft.contentJson) as CompositionContent
                this.validateContent(content)
                const dependencies = await this.dependencies(
                    scope,
                    content.dependencies,
                    head,
                )
                const pin = {
                    entryId: head.entryId,
                    revision: head.allocatedRevision + 1,
                }
                const contentId = sha256(
                    canonicalJson([input.entryId, input.requestId]),
                )
                const now = Date.now()
                const {
                    stage,
                    fileRecords,
                    verifiedImages,
                } = await this.stagePublication(
                    scope,
                    head,
                    draft,
                    pin,
                    contentId,
                    files,
                    images,
                )

                const contentDigest = sha256(
                    canonicalJson({
                        content,
                        files: fileRecords.map(
                            ({
                                path,
                                sha256,
                                byteSize,
                                mimeType,
                            }) => ({
                                path,
                                sha256,
                                byteSize,
                                mimeType,
                            }),
                        ),
                        images: verifiedImages,
                    }),
                )
                const published: CompositionPublishedRecord = {
                    ...compositionKeys.revision(pin),
                    status: 'published',
                    ...pin,
                    referenceVersion: 0,
                    contentId,
                    contentDigest,
                    summary: content.summary,
                    contracts: content.contracts,
                    dependencies: content.dependencies,
                    dependencyClosure: dependencies.map(
                        ({ revision }) => ({
                            entryId: revision.entryId,
                            revision: revision.revision,
                        }),
                    ),
                    baseRevision: draft.baseRevision,
                    publishedBy: scope.userId,
                    publishedAt: now,
                }
                const next = {
                    ...head,
                    latestRevision: pin.revision,
                    summary: content.summary,
                    updatedAt: now,
                }

                return {
                    operations: this.bounded([
                        ...policyOperations,
                        this.repository.updateHead(
                            head,
                            {
                                allocatedRevision: pin.revision,
                                latestRevision: pin.revision,
                                summary: content.summary,
                            },
                        ),
                        this.repository.check(
                            draft,
                            {
                                version: draft.version,
                                status: 'open',
                            },
                        ),
                        this.repository.create(published),
                        this.repository.create({
                            ...compositionKeys.content(head.entryId, contentId),
                            contentJson: draft.contentJson,
                        }),
                        this.repository.remove(
                            stage,
                            {
                                status: 'open',
                                fingerprint: stage.fingerprint,
                            },
                        ),
                        ...this.listingOperations(head, next),
                        ...this.dependencyFences(dependencies, head.entryId),
                        ...dependencies.flatMap(
                            ({ revision }) => [
                                this.repository.increment(
                                    revision,
                                    'referenceVersion',
                                    {
                                        status: 'published',
                                        referenceVersion: revision.referenceVersion,
                                    },
                                ),
                                this.repository.create({
                                    ...compositionKeys.compositionReference(revision, pin),
                                    kind: 'composition',
                                    boundPin: pin,
                                }),
                            ],
                        ),
                        this.repository.audit({
                            entryId: head.entryId,
                            action: 'publish',
                            userId: scope.userId,
                            workspaceId: scope.workspaceId,
                            details: {
                                pin,
                                contentDigest,
                            },
                        }),
                    ]),
                    result: {
                        pin,
                        contentDigest,
                        entryVersion: head.version + 1,
                    },
                }
            },
        })
    }

    private async stagePublication(
        scope: CompositionScope,
        head: CompositionHeadRecord,
        draft: CompositionDraftRecord,
        pin: CompositionPin,
        contentId: string,
        files: PublishFile[],
        images: Array<Pick<CompositionImage, 'repository' | 'digest'>>,
    ): Promise<{
        stage: CompositionStageRecord
        fileRecords: CompositionFileRecord[]
        verifiedImages: CompositionImage[]
    }> {
        const fileRecords: CompositionFileRecord[] = []

        for (const file of files) {
            if (
                !file.path
                || file.path.startsWith('/')
                || file.path.split('/').some(segment => !segment || segment === '.' || segment === '..')
                || file.path.includes('\\')
                || fileRecords.some(record => record.path === file.path)
            )
                throw new CompositionError('COMPOSITION_INVALID_INPUT')

            if (sha256(file.bytes) !== file.sha256)
                throw new CompositionError('COMPOSITION_FILE_HASH_MISMATCH')

            fileRecords.push({
                ...compositionKeys.file(
                    head.entryId,
                    contentId,
                    file.path,
                ),
                path: file.path,
                mimeType: file.mimeType,
                byteSize: file.bytes.byteLength,
                sha256: file.sha256,
                organizationId: head.organizationId,
                referenceKey: `composition:${contentId}:${sha256(file.path)}`,
            })
        }

        if (new Set(
            images.map(image => canonicalJson(image)),
        ).size !== images.length)
            throw new CompositionError('COMPOSITION_INVALID_INPUT')

        const fingerprint = sha256(
            canonicalJson([scope, draft.draftId, draft.version, head.version, draft.contentJson, fileRecords, images]),
        )
        const key = compositionKeys.stage(head.entryId, contentId)
        const candidate: CompositionStageRecord = {
            ...key,
            entryId: head.entryId,
            contentId,
            organizationId: head.organizationId,
            draftId: draft.draftId,
            draftVersion: draft.version,
            headVersion: head.version,
            fingerprint,
            status: 'open',
            updatedAt: Date.now(),
        }
        let stage = await this.repository.readOne<CompositionStageRecord>(key)

        if (!stage) {
            try {
                await this.repository.write(
                    [
                        this.repository.check(
                            head,
                            {
                                status: 'active',
                                version: head.version,
                            },
                        ),
                        this.repository.create(candidate),
                    ],
                    'stagePublication',
                )
                stage = candidate
            } catch (error) {
                stage = await this.repository.readOne<CompositionStageRecord>(key)

                if (!stage)
                    throw error
            }
        }

        if (stage.fingerprint !== fingerprint)
            throw new CompositionError('COMPOSITION_REQUEST_ID_CONFLICT')

        if (stage.status !== 'open')
            throw new CompositionError('COMPOSITION_STALE_VERSION')

        const renew = () =>
            this.repository.update(
                stage!,
                { updatedAt: Date.now() },
                {
                    status: 'open',
                    fingerprint,
                },
            )
        await this.repository.write([renew()], 'renewPublicationStage')

        for (const [index, fileRecord] of fileRecords.entries()) {
            const file = files[index]!
            const existing = await this.repository.readOne<CompositionFileRecord>(fileRecord)

            if (existing) {
                if (canonicalJson(existing) !== canonicalJson(fileRecord))
                    throw new CompositionError('COMPOSITION_REQUEST_ID_CONFLICT')

                const retained = await this.ports.blobs.read({
                    organizationId: head.organizationId,
                    blobHash: file.sha256,
                })

                if (sha256(retained) !== file.sha256)
                    throw new CompositionError('COMPOSITION_FILE_HASH_MISMATCH')

                continue
            }

            const blob = await this.ports.blobs.store({
                organizationId: head.organizationId,
                bytes: file.bytes,
                mimeType: file.mimeType,
            })

            if (
                blob.blobHash !== file.sha256
                || blob.byteSize !== fileRecord.byteSize
            )
                throw new CompositionError('COMPOSITION_FILE_HASH_MISMATCH')

            try {
                await this.repository.write(
                    [
                        renew(),
                        this.repository.check(
                            head,
                            {
                                status: 'active',
                                version: head.version,
                            },
                        ),
                        this.repository.create(fileRecord),
                        ...this.ports.blobs.attach(
                            blob,
                            {
                                blobKey: blob.blobKey,
                                blobHash: fileRecord.sha256,
                                organizationId: head.organizationId,
                                referenceKey: fileRecord.referenceKey,
                                ownerType: 'composition',
                                ownerId: pinKey(pin),
                                createdAt: Date.now(),
                            },
                        ),
                    ],
                    'stagePublicationFile',
                )
            } catch (error) {
                const concurrent = await this.repository.readOne<CompositionFileRecord>(fileRecord)

                if (
                    !concurrent
                    || canonicalJson(concurrent) !== canonicalJson(fileRecord)
                )
                    throw error
            }
        }

        const verifiedImages: CompositionImage[] = []

        for (const image of images) {
            if (!/^sha256:[a-f0-9]{64}$/.test(image.digest))
                throw new CompositionError('COMPOSITION_IMAGE_UNVERIFIED')

            const verified = await this.ports.images.verifyRetained({
                organizationId: head.organizationId,
                ...image,
            })

            if (
                !verified
                || verified.digest !== image.digest
                || verified.repository !== image.repository
            )
                throw new CompositionError('COMPOSITION_IMAGE_UNVERIFIED')

            const imageRecord = {
                ...compositionKeys.image(
                    head.entryId,
                    contentId,
                    image.repository,
                    image.digest,
                ),
                ...verified,
            }
            const existing = await this.repository.readOne<CompositionImageRecord>(imageRecord)

            if (!existing) {
                try {
                    await this.repository.write(
                        [
                            renew(),
                            this.repository.check(
                                head,
                                {
                                    status: 'active',
                                    version: head.version,
                                },
                            ),
                            this.repository.create(imageRecord),
                            this.repository.create({
                                ...compositionKeys.imageReference(
                                    head.entryId,
                                    contentId,
                                    image.repository,
                                    image.digest,
                                ),
                                ...pin,
                            }),
                        ],
                        'stagePublicationImage',
                    )
                } catch (error) {
                    const concurrent = await this.repository.readOne<CompositionImageRecord>(imageRecord)

                    if (
                        !concurrent
                        || canonicalJson(concurrent) !== canonicalJson(imageRecord)
                    )
                        throw error
                }
            } else if (canonicalJson(existing) !== canonicalJson(imageRecord))
                throw new CompositionError('COMPOSITION_IMAGE_UNVERIFIED')

            verifiedImages.push(verified)
        }

        return {
            stage,
            fileRecords,
            verifiedImages,
        }
    }

    private async published(entryId: string): Promise<CompositionPublishedRecord[]> {
        const revisions = await this.repository.queryEntry<CompositionRevisionRecord>(entryId, 'REVISION#')

        return revisions.filter((revision): revision is CompositionPublishedRecord => revision.status === 'published')
    }

    private validateContent(content: CompositionContent): void {
        if (
            !content.summary?.name
            || !Array.isArray(content.summary.tags)
            || !Array.isArray(content.dependencies)
            || !content.contracts?.manifest
            || !content.contracts?.sdk
        )
            throw new CompositionError('COMPOSITION_INVALID_INPUT')

        if (
            Buffer.byteLength(
                canonicalJson(content),
            ) > COMPOSITION_LIMITS.contentBytes
            || content.dependencies.length > COMPOSITION_LIMITS.dependencyClosure
        )
            throw new CompositionError('COMPOSITION_LIMIT_EXCEEDED')

        for (const pin of content.dependencies) {
            assertEntryId(pin.entryId)

            if (
                !Number.isSafeInteger(pin.revision)
                || pin.revision < 1
            )
                throw new CompositionError('COMPOSITION_INVALID_INPUT')
        }
    }

    private async loadDraft(
        entryId: string,
        draftId: string,
    ): Promise<CompositionDraftRecord> {
        const draft = await this.repository.readOne<CompositionDraftRecord>(
            compositionKeys.draft(entryId, draftId),
        )

        if (
            !draft
            || draft.status !== 'open'
        )
            throw new CompositionError('COMPOSITION_NOT_FOUND')

        return draft
    }

    private draftView(draft: CompositionDraftRecord): CompositionDraft {
        const {
            pk,
            sk,
            status,
            contentJson,
            ...result
        } = draft

        return {
            ...result,
            content: JSON.parse(contentJson) as CompositionContent,
        }
    }

    private async dependencies(
        scope: CompositionScope,
        pins: CompositionPin[],
        consumer: CompositionHeadRecord,
    ): Promise<ReadableRevision[]> {
        const direct = await this.authorizer.readRevisions(
            scope,
            uniquePins(pins),
        )

        if (direct.some(value => !value))
            throw new CompositionError('COMPOSITION_DEPENDENCY_UNAVAILABLE')

        const closure = uniquePins([...pins, ...direct.flatMap(value => value!.revision.dependencyClosure)])

        if (closure.length > COMPOSITION_LIMITS.dependencyClosure)
            throw new CompositionError('COMPOSITION_LIMIT_EXCEEDED')

        const dependencies = await this.authorizer.readRevisions(scope, closure)

        if (dependencies.some(value => !value))
            throw new CompositionError('COMPOSITION_DEPENDENCY_UNAVAILABLE')

        const readable = dependencies as ReadableRevision[]

        if (readable.some(({ head }) => head.entryId === consumer.entryId || !audienceCovers(head, consumer)))
            throw new CompositionError('COMPOSITION_DEPENDENCY_AUDIENCE')

        return readable
    }

    private dependencyFences(
        dependencies: ReadableRevision[],
        exclude?: string,
    ): TransactOperation[] {
        return [...new Map(
            dependencies.map(({ head }) => [head.entryId, head]),
        ).values()].filter(head => head.entryId !== exclude).map(head => this.repository.advanceReferences(head))
    }

    private listingOperations(
        before: CompositionHeadRecord,
        after: CompositionHeadRecord,
    ): TransactOperation[] {
        const keys = (head: CompositionHeadRecord) => {
            if (head.latestRevision === 0)
                return []

            if (head.audience.kind === 'public')
                return [compositionKeys.publicListing(head.entryId)]

            if (head.audience.kind === 'organization')
                return [compositionKeys.organizationListing(head.organizationId, head.entryId)]

            return audienceWorkspaces(head).map(workspaceId => compositionKeys.workspaceListing(workspaceId, head.entryId))
        }
        const nextKeys = keys(after)

        return [
            ...keys(before).filter(key => !nextKeys.some(next => next.pk === key.pk)).map(key => this.repository.remove(key)),
            ...nextKeys.map(
                key => this.repository.put({
                    ...key,
                    ...listing(after),
                }),
            ),
        ]
    }

    private bounded(operations: TransactOperation[]): TransactOperation[] {
        if (operations.length > 98)
            throw new CompositionError('COMPOSITION_LIMIT_EXCEEDED')

        return operations
    }

    private async readReferences(pin: CompositionPin): Promise<CompositionReferenceRecord[]> {
        return await this.repository.queryAll<CompositionReferenceRecord>(
            compositionKeys.references(pin),
            '',
        )
    }

    private async visibleConsumer(
        scope: CompositionScope,
        target: CompositionPin,
        reference: CompositionReferenceRecord,
    ): Promise<CompositionImpactConsumer | null> {
        if (reference.kind === 'composition') {
            try {
                await this.authorizer.requireRevision(scope, reference.boundPin)

                return {
                    kind: 'composition',
                    pin: reference.boundPin,
                    dependsOn: target,
                }
            } catch (error) {
                if (
                    !(error instanceof CompositionError)
                    || error.code !== 'COMPOSITION_NOT_FOUND'
                )
                    throw error

                return null
            }
        }

        if (!(await this.authorizer.canSeeWorkspace(scope, reference.workspaceId)))
            return null

        return {
            kind: reference.kind,
            workspaceId: reference.workspaceId,
            id: reference.id,
            pin: reference.boundPin,
        }
    }

    private async checkedAudience(
        scope: CompositionScope,
        head: CompositionHeadRecord,
        audience: CompositionAudience,
    ): Promise<CompositionAudience> {
        if (audience.kind === 'organization') {
            if (!(await this.authorizer.isOrganizationMember(scope)))
                throw new CompositionError('COMPOSITION_FORBIDDEN')

            return { kind: 'organization' }
        }

        if (
            audience.kind === 'workspace'
            || audience.kind === 'public'
        )
            return { kind: audience.kind }

        if (
            audience.kind !== 'selected'
            || !Array.isArray(audience.workspaceIds)
        )
            throw new CompositionError('COMPOSITION_INVALID_INPUT')

        const workspaceIds = [...new Set([
            head.workspaceId,
            ...audience.workspaceIds,
        ])].sort()

        if (workspaceIds.length > COMPOSITION_LIMITS.selectedWorkspaces)
            throw new CompositionError('COMPOSITION_LIMIT_EXCEEDED')

        for (const workspaceId of workspaceIds) {
            if (!(await this.authorizer.canSeeWorkspace(scope, workspaceId)))
                throw new CompositionError('COMPOSITION_FORBIDDEN')
        }

        return {
            kind: 'selected',
            workspaceIds,
        }
    }

    async audienceImpact(
        scope: CompositionScope,
        entryId: string,
        audience: CompositionAudience,
    ): Promise<CompositionAudienceImpact> {
        const { head } = await this.authorizer.requirePermission(
            scope,
            entryId,
            ['changeAudience'],
        )

        return (await this.audienceState(
            scope,
            head,
            audience,
        )).impact
    }

    private async audienceState(
        scope: CompositionScope,
        head: CompositionHeadRecord,
        requested: CompositionAudience,
    ) {
        const audience = await this.checkedAudience(
            scope,
            head,
            requested,
        )
        const after = {
            ...head,
            audience,
        }
        const revisions = await this.published(head.entryId)
        const blockedDependencies: CompositionAudienceImpact['blockedDependencies'] = []
        const losingAccess: CompositionImpactConsumer[] = []
        const dependencyHeads = new Map<string, CompositionHeadRecord>()
        let hasUndisclosedLosses = false

        for (const revision of revisions) {
            const pin = {
                entryId: revision.entryId,
                revision: revision.revision,
            }

            for (const dependency of revision.dependencyClosure) {
                const dependencyHead = await this.repository.readOne<CompositionHeadRecord>(
                    compositionKeys.head(dependency.entryId),
                )
                const dependencyRevision = await this.repository.readOne<CompositionRevisionRecord>(
                    compositionKeys.revision(dependency),
                )

                if (
                    !dependencyHead
                    || dependencyHead.status !== 'active'
                    || dependencyRevision?.status !== 'published'
                    || !audienceCovers(dependencyHead, after)
                )
                    blockedDependencies.push({
                        pin,
                        dependency,
                    })
                else
                    dependencyHeads.set(dependency.entryId, dependencyHead)
            }

            for (const reference of await this.readReferences(pin)) {
                const consumerHead = reference.kind === 'composition'
                    ? await this.repository.readOne<CompositionHeadRecord>(
                        compositionKeys.head(reference.boundPin.entryId),
                    )
                    : undefined

                if (consumerHead?.status === 'deleted')
                    continue

                const retains = reference.kind === 'composition'
                    ? consumerHead !== undefined && audienceCovers(after, consumerHead)
                    : audience.kind === 'organization'
                        ? reference.organizationId === head.organizationId
                        : audience.kind === 'public' || audienceWorkspaces(after).includes(reference.workspaceId)

                if (retains)
                    continue

                const visible = await this.visibleConsumer(
                    scope,
                    pin,
                    reference,
                )

                if (visible)
                    losingAccess.push(visible)
                else
                    hasUndisclosedLosses = true
            }
        }

        const beforeIds = audienceWorkspaces(head)
        const afterIds = audienceWorkspaces(after)
        const state = {
            entryId: head.entryId,
            entryVersion: head.version,
            before: head.audience,
            after: audience,
            addedWorkspaceIds: afterIds.filter(id => !beforeIds.includes(id)),
            removedWorkspaceIds: beforeIds.filter(id => !afterIds.includes(id)),
            revisions: revisions.map(revisionSummary),
            losingAccess,
            hasUndisclosedLosses,
            blockedDependencies,
        }

        return {
            impact: {
                ...state,
                digest: sha256(
                    canonicalJson([state, head.referenceVersion ?? 0, revisions.map(revision => revision.referenceVersion), [...dependencyHeads
                        .values()].map(dependency => dependency.version)]),
                ),
            },
            revisions,
            dependencyHeads,
        }
    }

    async changeAudience(
        scope: CompositionScope,
        input: PolicyMutation & {
            entryId: string
            audience: CompositionAudience
            expectedVersion: number
            expectedImpactDigest: string
        },
    ): Promise<CompositionEntry> {
        const { head } = await this.authorizer.requirePermission(
            scope,
            input.entryId,
            ['changeAudience'],
        )
        const {
            policyOperations = [],
            ...identity
        } = input

        return await this.repository.commitOnce({
            entryId: input.entryId,
            requestId: input.requestId,
            input: {
                scope,
                ...identity,
            },
            origin: 'changeAudience',
            conflictCode: 'COMPOSITION_IMPACT_CHANGED',
            prepare: async () => {
                const visibilityVersion = await this.repository.readVisibilityFence()
                const {
                    impact,
                } = await this.audienceState(
                    scope,
                    head,
                    input.audience,
                )

                if (
                    input.expectedVersion !== head.version
                    || input.expectedImpactDigest !== impact.digest
                )
                    throw new CompositionError('COMPOSITION_IMPACT_CHANGED')

                if (impact.blockedDependencies.length > 0)
                    throw new CompositionError('COMPOSITION_DEPENDENCY_AUDIENCE')

                const after = {
                    ...head,
                    audience: impact.after,
                    version: head.version + 1,
                    updatedAt: Date.now(),
                }

                return {
                    result: publicEntry(after),
                    operations: this.bounded([
                        ...policyOperations,
                        this.repository.updateHead(head, { audience: impact.after }),
                        this.repository.advanceVisibilityFence(visibilityVersion),
                        ...this.listingOperations(head, after),
                        this.repository.audit({
                            entryId: head.entryId,
                            action: 'audience',
                            userId: scope.userId,
                            workspaceId: scope.workspaceId,
                            details: {
                                before: head.audience,
                                after: impact.after,
                            },
                        }),
                    ]),
                }
            },
        })
    }

    async pruneImpact(
        scope: CompositionScope,
        entryId: string,
        selection: CompositionSelection,
    ): Promise<CompositionPruneImpact> {
        const { head } = await this.authorizer.requirePermission(
            scope,
            entryId,
            ['prune'],
        )

        return (await this.pruneState(
            scope,
            head,
            selection,
        )).impact
    }

    private async pruneState(
        scope: CompositionScope,
        head: CompositionHeadRecord,
        selection: CompositionSelection,
    ) {
        const retained = await this.published(head.entryId)
        const revisions = selection.kind === 'entry' ? retained : retained.filter(revision => selection.revisions.includes(revision.revision))

        if (
            selection.kind === 'revisions'
            && revisions.length !== new Set(selection.revisions).size
        )
            throw new CompositionError('COMPOSITION_NOT_FOUND')

        if (
            selection.kind === 'revisions'
            && revisions.length > COMPOSITION_LIMITS.pruneRevisions
        )
            throw new CompositionError('COMPOSITION_LIMIT_EXCEEDED')

        if (
            selection.kind === 'revisions'
            && !revisions.length
        )
            throw new CompositionError('COMPOSITION_INVALID_INPUT')

        const pins = revisions.map(
            revision => ({
                entryId: revision.entryId,
                revision: revision.revision,
            }),
        )
        const direct: CompositionImpactConsumer[] = []
        const indirect: CompositionImpactConsumer[] = []
        const images: CompositionImage[] = []
        const unknowns = new Set<CompositionImpactUnknown>(['externalCopies'])
        let logicalBytes = 0
        let reclaimableBytes: number | null = 0
        let hasReferences = false
        const imageKeys = new Set<string>()
        const trackedRuntimeConflicts: CompositionRuntimeConflict[] = []
        const counts = new Map<string, {
            count: number
            byteSize: number
        }>()

        for (const revision of revisions) {
            const pin = {
                entryId: revision.entryId,
                revision: revision.revision,
            }

            for (const reference of await this.readReferences(pin)) {
                if (
                    reference.kind === 'composition'
                    && pins.some(selected => pinKey(selected) === pinKey(reference.boundPin))
                )
                    continue

                if (
                    reference.kind === 'deployment'
                    || reference.kind === 'job'
                )
                    trackedRuntimeConflicts.push({
                        kind: reference.kind,
                        workspaceId: reference.workspaceId,
                        id: reference.id,
                        pin: reference.boundPin,
                    })

                hasReferences = true
                const consumer = await this.visibleConsumer(
                    scope,
                    pin,
                    reference,
                )

                if (!consumer) {
                    unknowns.add('undisclosedConsumers')

                    continue
                }

                let isDirect = pinKey(reference.boundPin) === pinKey(pin)

                if (reference.kind === 'composition') {
                    const bound = await this.repository.readOne<CompositionPublishedRecord>(
                        compositionKeys.revision(reference.boundPin),
                    )
                    isDirect = bound?.dependencies?.some(dep => pinKey(dep) === pinKey(pin)) ?? false
                }

                if (isDirect)
                    direct.push(consumer)
                else
                    indirect.push(consumer)
            }

            const files = await this.repository.queryEntry<CompositionFileRecord>(head.entryId, `FILE#${revision.contentId}#`)

            for (const file of files) {
                const group = counts.get(file.sha256) ?? {
                    count: 0,
                    byteSize: file.byteSize,
                }
                group.count++
                counts.set(file.sha256, group)
                logicalBytes += file.byteSize
            }

            for (const image of await this.repository.queryEntry<CompositionImageRecord>(head.entryId, `IMAGE#${revision.contentId}#`)) {
                const key = `${image.repository}@${image.digest}`
                logicalBytes += image.byteSize

                if (!imageKeys.has(key)) {
                    imageKeys.add(key)
                    images.push({
                        repository: image.repository,
                        digest: image.digest,
                        byteSize: image.byteSize,
                        architectures: image.architectures,
                    })
                }
            }
        }

        for (const [blobHash, group] of counts) {
            const count = await this.ports.blobs.referenceCount({
                organizationId: head.organizationId,
                blobHash,
            }).catch(() => null)

            if (
                count === null
                || count < group.count
            )
                reclaimableBytes = null
            else if (
                reclaimableBytes !== null
                && count === group.count
            )
                reclaimableBytes += group.byteSize
        }

        if (
            reclaimableBytes === null
            || images.length
        ) {
            unknowns.add('storage')
            reclaimableBytes = null
        }

        const runtime = await this.ports.runtime.findDependents(pins).catch(() => ({ status: 'unknown' as const }))
        const conflicts = [...new Map(
            [
                ...trackedRuntimeConflicts,
                ...(runtime.status === 'known' ? runtime.dependents : []),
            ].map(conflict => [canonicalJson(conflict), conflict]),
        ).values()]
        const visibleConflicts = []

        for (const conflict of conflicts) {
            if (await this.authorizer.canSeeWorkspace(scope, conflict.workspaceId))
                visibleConflicts.push(conflict)
            else
                unknowns.add('undisclosedConsumers')
        }

        if (runtime.status === 'unknown')
            unknowns.add('runtimeState')

        const state = {
            entryId: head.entryId,
            revisions: pins.map(pin => pin.revision),
            removesEntry: selection.kind === 'entry',
            logicalBytes,
            reclaimableBytes,
            images,
            direct,
            indirect,
            runtime: {
                status: conflicts.length
                    ? 'conflict' as const
                    : runtime.status === 'unknown'
                        ? 'unknown' as const
                        : 'clear' as const,
                conflicts: visibleConflicts,
            },
            unknowns: [...unknowns],
            hasReferences,
        }

        return {
            impact: {
                ...state,
                checkedAt: Date.now(),
                digest: sha256(
                    canonicalJson([state, head.version, head.referenceVersion ?? 0, revisions.map(revision => revision.referenceVersion), conflicts]),
                ),
            },
            revisions,
            retained,
        }
    }

    async prune(
        scope: CompositionScope,
        input: PolicyMutation & {
            entryId: string
            selection: CompositionSelection
            digest: string
            force: boolean
        },
    ): Promise<CompositionPruneResult> {
        await this.authorizer.assertScope(scope, true)
        const storedHead = await this.repository.readOne<CompositionHeadRecord>(
            compositionKeys.head(input.entryId),
        )
        // A whole-entry prune may have committed before the response was
        // delivered. The original owner may replay that exact receipt.
        const head = storedHead?.status === 'deleted'
            && storedHead.organizationId === scope.organizationId
            && storedHead.workspaceId === scope.workspaceId
            && storedHead.ownerUserId === scope.userId
            ? storedHead
            : (await this.authorizer.requirePermission(
                scope,
                input.entryId,
                [input.force ? 'forcePrune' : 'prune'],
            )).head
        const {
            policyOperations = [],
            ...identity
        } = input
        const result = await this.repository.commitOnce({
            entryId: input.entryId,
            requestId: input.requestId,
            input: {
                scope,
                ...identity,
            },
            origin: 'prune',
            conflictCode: 'COMPOSITION_IMPACT_CHANGED',
            prepare: async () => {
                if (head.status === 'deleted')
                    throw new CompositionError('COMPOSITION_NOT_FOUND')

                const visibilityVersion = await this.repository.readVisibilityFence()
                const {
                    impact,
                    revisions,
                    retained,
                } = await this.pruneState(
                    scope,
                    head,
                    input.selection,
                )

                if (impact.runtime.status === 'conflict')
                    throw new CompositionError('COMPOSITION_DEPLOYMENT_CONFLICT')

                if (impact.runtime.status === 'unknown')
                    throw new CompositionError('COMPOSITION_RUNTIME_STATE_UNKNOWN')

                if (impact.digest !== input.digest)
                    throw new CompositionError('COMPOSITION_IMPACT_CHANGED')

                if (
                    impact.hasReferences
                    && !input.force
                )
                    throw new CompositionError('COMPOSITION_REFERENCES_REMAIN')

                const newest = retained.filter(revision => !impact.revisions.includes(revision.revision)).at(-1)
                const next: CompositionHeadRecord = {
                    ...head,
                    latestRevision: newest?.revision ?? 0,
                    summary: newest?.summary ?? null,
                    status: impact.removesEntry ? 'deleted' : 'active',
                }

                return {
                    result: {
                        entryId: head.entryId,
                        revisions: impact.revisions,
                        removedEntry: impact.removesEntry,
                    },
                    operations: this.bounded([
                        ...policyOperations,
                        this.repository.updateHead(
                            head,
                            {
                                latestRevision: next.latestRevision,
                                summary: next.summary,
                                status: next.status,
                                ...(impact.removesEntry && {
                                    deletedBy: scope.userId,
                                    deletedAt: Date.now(),
                                }),
                            },
                        ),
                        this.repository.advanceVisibilityFence(visibilityVersion),
                        ...this.listingOperations(head, next),
                        ...(impact.removesEntry ? [] : revisions.map(
                            revision => this.repository.replace(
                                {
                                    pk: revision.pk,
                                    sk: revision.sk,
                                    status: 'pruned',
                                    entryId: revision.entryId,
                                    revision: revision.revision,
                                    referenceVersion: revision.referenceVersion,
                                    prunedBy: scope.userId,
                                    prunedAt: Date.now(),
                                    contentId: revision.contentId,
                                    dependencies: revision.dependencyClosure,
                                },
                                {
                                    status: 'published',
                                    referenceVersion: revision.referenceVersion,
                                },
                            ),
                        )),
                        this.repository.requestCleanup(head.entryId),
                        this.repository.audit({
                            entryId: head.entryId,
                            action: 'prune',
                            userId: scope.userId,
                            workspaceId: scope.workspaceId,
                            details: {
                                revisions: impact.revisions,
                                force: input.force,
                                removesEntry: impact.removesEntry,
                            },
                        }),
                    ]),
                }
            },
        })
        await this.cleanupPruned(input.entryId)

        return result
    }

    async cleanupPruned(entryId: string): Promise<void> {
        const cleanup = await this.repository.readOne<{
            pk: string
            sk: string
            token: string
        }>(
            compositionKeys.cleanup(entryId),
        )
        const head = await this.repository.readOne<CompositionHeadRecord>(
            compositionKeys.head(entryId),
        )
        const revisions = await this.repository.queryEntry<CompositionRevisionRecord>(entryId, 'REVISION#')

        for (let revision of revisions) {
            if (
                head?.status === 'deleted'
                && revision.status === 'published'
            ) {
                const tombstone = {
                    pk: revision.pk,
                    sk: revision.sk,
                    status: 'pruned' as const,
                    entryId: revision.entryId,
                    revision: revision.revision,
                    referenceVersion: revision.referenceVersion,
                    prunedBy: head.deletedBy ?? head.ownerUserId,
                    prunedAt: head.deletedAt ?? head.updatedAt,
                    contentId: revision.contentId,
                    dependencies: revision.dependencyClosure,
                }
                await this.repository.write(
                    [
                        this.repository.replace(
                            tombstone,
                            {
                                status: 'published',
                                referenceVersion: revision.referenceVersion,
                            },
                        ),
                    ],
                    'tombstoneDeletedEntryRevision',
                )
                revision = tombstone
            }

            if (
                revision.status !== 'pruned'
                || !revision.contentId
            )
                continue

            for (const file of await this.repository.queryEntry<CompositionFileRecord>(entryId, `FILE#${revision.contentId}#`)) {
                await this.ports.blobs.release({
                    organizationId: file.organizationId,
                    blobHash: file.sha256,
                    referenceKey: file.referenceKey,
                })
                await this.repository.write([this.repository.remove(file)], 'pruneFile')
            }

            for (const image of await this.repository.queryEntry<CompositionImageRecord>(entryId, `IMAGE#${revision.contentId}#`))
                await this.repository.write(
                    [
                        this.repository.remove(image),
                        this.repository.remove(
                            compositionKeys.imageReference(
                                entryId,
                                revision.contentId,
                                image.repository,
                                image.digest,
                            ),
                        ),
                    ],
                    'pruneImageReference',
                )

            for (const dependency of revision.dependencies ?? []) {
                const referenceKey = compositionKeys.compositionReference(dependency, revision)

                if (!(await this.repository.readOne<CompositionReferenceRecord>(referenceKey)))
                    continue

                const dependencyHead = await this.repository.readOne<CompositionHeadRecord>(
                    compositionKeys.head(dependency.entryId),
                )

                if (!dependencyHead)
                    throw new CompositionError('COMPOSITION_DEPENDENCY_UNAVAILABLE')

                await this.repository.write(
                    [
                        this.repository.advanceReferences(dependencyHead),
                        this.repository.remove(referenceKey, { kind: 'composition' }),
                    ],
                    'pruneDependencyReference',
                )
            }

            const {
                contentId,
                dependencies,
                ...tombstone
            } = revision
            await this.repository.write(
                [
                    this.repository.remove(
                        compositionKeys.content(entryId, contentId),
                    ),
                    this.repository.replace(
                        tombstone,
                        {
                            status: 'pruned',
                            referenceVersion: revision.referenceVersion,
                        },
                    ),
                ],
                'pruneContent',
            )
        }

        if (cleanup)
            await this.repository.write([this.repository.remove(cleanup, { token: cleanup.token })], 'finishCleanup')
    }

    async resumePendingCleanup(): Promise<void> {
        const pending = await this.repository.queryAll<{ entryId: string }>('CLEANUP', 'ENTRY#')

        for (const { entryId } of pending)
            await this.cleanupPruned(entryId)

        const stages = await this.repository.queryAll<CompositionStageRecord>('STAGING', 'ENTRY#')

        for (let stage of stages) {
            if (stage.cleanedAt !== undefined)
                continue

            if (stage.status === 'open') {
                const head = await this.repository.readOne<CompositionHeadRecord>(
                    compositionKeys.head(stage.entryId),
                )
                const draft = await this.repository.readOne<CompositionDraftRecord>(
                    compositionKeys.draft(stage.entryId, stage.draftId),
                )
                const isCurrent = head?.status === 'active'
                    && head.version === stage.headVersion
                    && draft?.status === 'open'
                    && draft.version === stage.draftVersion
                const idleFor = Date.now() - stage.updatedAt

                // An idle unpublished upload can be abandoned. Published
                // revisions have already consumed their staging records and
                // are never candidates for this reclamation.
                if (
                    isCurrent
                    && idleFor < 24 * 60 * 60 * 1000
                )
                    continue

                const abandoned: CompositionStageRecord = {
                    ...stage,
                    status: 'abandoned',
                }

                try {
                    await this.repository.write(
                        [
                            this.repository.replace(
                                abandoned,
                                {
                                    status: 'open',
                                    updatedAt: stage.updatedAt,
                                    fingerprint: stage.fingerprint,
                                },
                            ),
                        ],
                        'abandonPublicationStage',
                    )
                    stage = abandoned
                } catch (error) {
                    const current = await this.repository.readOne<CompositionStageRecord>(stage)

                    if (
                        !current
                        || current.status === 'open'
                    )
                        continue

                    if (current.status !== 'abandoned')
                        throw error

                    stage = current
                }
            }

            for (const file of await this.repository.queryEntry<CompositionFileRecord>(stage.entryId, `FILE#${stage.contentId}#`)) {
                await this.ports.blobs.release({
                    organizationId: file.organizationId,
                    blobHash: file.sha256,
                    referenceKey: file.referenceKey,
                })
                await this.repository.write([this.repository.remove(file)], 'cleanupAbandonedPublicationFile')
            }

            for (const image of await this.repository.queryEntry<CompositionImageRecord>(stage.entryId, `IMAGE#${stage.contentId}#`)) {
                await this.repository.write(
                    [
                        this.repository.remove(image),
                        this.repository.remove(
                            compositionKeys.imageReference(
                                stage.entryId,
                                stage.contentId,
                                image.repository,
                                image.digest,
                            ),
                        ),
                    ],
                    'cleanupAbandonedPublicationImage',
                )
            }

            await this.repository.write(
                [
                    this.repository.update(
                        stage,
                        { cleanedAt: Date.now() },
                        {
                            status: 'abandoned',
                            fingerprint: stage.fingerprint,
                        },
                    ),
                ],
                'finishAbandonedPublicationCleanup',
            )
        }
    }

    async bindReference(
        scope: CompositionScope,
        consumer: CompositionConsumer,
        pin: CompositionPin,
    ): Promise<CompositionReferenceChange> {
        await this.authorizer.assertScope(scope, true)
        const primary = await this.authorizer.requireRevision(scope, pin)
        const pins = uniquePins([pin, ...primary.revision.dependencyClosure])
        const records = await this.authorizer.readRevisions(scope, pins)

        if (records.some(record => !record))
            throw new CompositionError('COMPOSITION_DEPENDENCY_UNAVAILABLE')

        const readable = records as ReadableRevision[]
        const key = compositionKeys.consumer({
            ...consumer,
            workspaceId: scope.workspaceId,
            boundPin: pin,
        })

        if (await this.repository.readOne<CompositionConsumerRecord>(key))
            return {
                operations: [],
                changed: false,
            }

        return {
            operations: this.bounded([
                this.repository.create({
                    ...key,
                    pin,
                    referencedPins: pins,
                }),
                ...this.dependencyFences(readable),
                ...readable.flatMap(
                    ({ revision }) => [
                        this.repository.increment(
                            revision,
                            'referenceVersion',
                            {
                                status: 'published',
                                referenceVersion: revision.referenceVersion,
                            },
                        ),
                        this.repository.create({
                            ...compositionKeys.consumerReference({
                                ...consumer,
                                workspaceId: scope.workspaceId,
                                pin: revision,
                                boundPin: pin,
                            }),
                            kind: consumer.kind,
                            organizationId: scope.organizationId,
                            workspaceId: scope.workspaceId,
                            id: consumer.id,
                            boundPin: pin,
                        }),
                    ],
                ),
            ]),
            changed: true,
        }
    }

    async unbindReference(
        scope: CompositionScope,
        consumer: CompositionConsumer,
        pin: CompositionPin,
    ): Promise<CompositionReferenceChange> {
        await this.authorizer.assertScope(scope, true)
        const key = compositionKeys.consumer({
            ...consumer,
            workspaceId: scope.workspaceId,
            boundPin: pin,
        })
        const record = await this.repository.readOne<CompositionConsumerRecord>(key)

        if (!record)
            return {
                operations: [],
                changed: false,
            }

        const operations = [this.repository.remove(key, { pin })]
        const heads = new Map<string, CompositionHeadRecord>()

        for (const referencedPin of record.referencedPins) {
            if (!heads.has(referencedPin.entryId)) {
                const head = await this.repository.readOne<CompositionHeadRecord>(
                    compositionKeys.head(referencedPin.entryId),
                )

                if (!head)
                    throw new CompositionError('COMPOSITION_REFERENCE_CONFLICT')

                heads.set(referencedPin.entryId, head)
            }

            const revision = await this.repository.readOne<CompositionRevisionRecord>(
                compositionKeys.revision(referencedPin),
            )

            if (revision)
                operations.push(
                    this.repository.increment(
                        revision,
                        'referenceVersion',
                        {
                            status: revision.status,
                            referenceVersion: revision.referenceVersion,
                        },
                    ),
                )

            operations.push(
                this.repository.remove(
                    compositionKeys.consumerReference({
                        ...consumer,
                        workspaceId: scope.workspaceId,
                        pin: referencedPin,
                        boundPin: pin,
                    }),
                ),
            )
        }

        return {
            operations: this.bounded([...operations, ...[...heads.values()].map(head => this.repository.advanceReferences(head))]),
            changed: true,
        }
    }

    async prepareReferenceChanges(
        scope: CompositionScope,
        changes: Array<{
            consumer: CompositionConsumer
            previous?: CompositionPin
            next?: CompositionPin
        }>,
    ): Promise<CompositionReferenceChange> {
        const prepared: TransactOperation[] = []
        const consumers = new Set<string>()

        for (const {
            consumer,
            previous,
            next,
        } of changes) {
            const consumerKey = canonicalJson(consumer)

            if (consumers.has(consumerKey))
                throw new CompositionError('COMPOSITION_REFERENCE_CONFLICT')

            consumers.add(consumerKey)

            if (
                previous
                && next
                && pinKey(previous) === pinKey(next)
            )
                continue

            if (previous)
                prepared.push(...(await this.unbindReference(
                    scope,
                    consumer,
                    previous,
                )).operations)

            if (next)
                prepared.push(...(await this.bindReference(
                    scope,
                    consumer,
                    next,
                )).operations)
        }

        // Multiple consumers can touch the same revision or share the same
        // authorization head. A revision fence advances once per transaction.
        const unique = new Map<string, TransactOperation>()

        for (const operation of prepared) {
            if (
                operation.type === 'check'
                || operation.type === 'update'
            ) {
                const key = canonicalJson([operation.tableName, operation.key])
                const previous = unique.get(key)

                if (previous) {
                    if (canonicalJson(previous) !== canonicalJson(operation))
                        throw new CompositionError('COMPOSITION_STALE_VERSION')

                    continue
                }

                unique.set(key, operation)
            }
        }

        const operations = [...prepared.filter(operation => operation.type !== 'check' && operation.type !== 'update'), ...unique.values()]

        return {
            operations: this.bounded(operations),
            changed: operations.length > 0,
        }
    }

    async prepareWorkspaceNodeReferences(
        scope: CompositionScope,
        changes: Array<{
            id: string
            previous?: CompositionPin
            next?: CompositionPin
        }>,
    ): Promise<TransactOperation[]> {
        const { operations } = await this.prepareReferenceChanges(
            scope,
            changes.map(
                ({
                    id,
                    previous,
                    next,
                }) => ({
                    consumer: {
                        kind: 'workspaceNode',
                        id,
                    },
                    previous,
                    next,
                }),
            ),
        )

        return operations
    }
}

export const createCompositionRegistry = (
    ports: Pick<CompositionRegistryPorts, 'access'> & Partial<Omit<CompositionRegistryPorts, 'access'>>,
    database: CompositionDatabase = dynamoDBService,
): CompositionRegistry =>
    new CompositionRegistry(
        new CompositionRepository(database),
        {
            blobs: {
                store: BlobModel.store,
                attach: (blob, reference) => buildBlobReferenceOperations({
                    blob,
                    reference,
                }),
                attachBatch: additions => buildBlobReferenceBatchOperations({ additions }).operations,
                release: async request => {
                    await BlobModel.removeReference(request)
                    const reference = await BlobModel.getReference(`${request.organizationId}#${request.blobHash}`, request.referenceKey)

                    if (reference)
                        throw new Error('COMPOSITION_BLOB_REFERENCE_RETAINED')
                },
                read: getContentAddressedBlob,
                referenceCount: async request => (await BlobModel.get(request))?.referenceCount ?? null,
            },
            images: { verifyRetained: async () => null },
            runtime: { findDependents: async () => ({ status: 'unknown' }) },
            ...ports,
        },
    )
