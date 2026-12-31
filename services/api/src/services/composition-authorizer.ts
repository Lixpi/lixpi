import {
    CompositionError,
    COMPOSITION_PERMISSIONS,
    type CompositionAccessPort,
    type CompositionAudience,
    type CompositionPermission,
    type CompositionPin,
    type CompositionReaderScope,
    type CompositionScope,
} from '../models/composition-contracts.ts'
import {
    compositionKeys,
    type CompositionHeadRecord,
    type CompositionPermissionRecord,
    type CompositionPublishedRecord,
    type CompositionRepository,
    type CompositionRevisionRecord,
} from '../models/composition-repository.ts'

export type ManagedComposition = {
    head: CompositionHeadRecord
    permissions: readonly CompositionPermission[]
}

export type ReadableRevision = {
    head: CompositionHeadRecord
    revision: CompositionPublishedRecord
}

type AudienceOwner = {
    organizationId: string
    workspaceId: string
    audience: CompositionAudience
}

// Three reads per pin must stay within one transactional read.
const PINS_PER_READ = 30

export const audienceWorkspaces = ({
    workspaceId,
    audience,
}: AudienceOwner): string[] => {
    if (audience.kind === 'selected')
        return audience.workspaceIds

    return audience.kind === 'workspace' ? [workspaceId] : []
}

// Whether everyone who can read `consumer` can also read `dependency`.
export const audienceCovers = (
    dependency: AudienceOwner,
    consumer: AudienceOwner,
): boolean => {
    if (dependency.audience.kind === 'public')
        return true

    if (dependency.audience.kind === 'organization')
        return consumer.audience.kind === 'organization' && dependency.organizationId === consumer.organizationId

    if (
        consumer.audience.kind === 'public'
        || consumer.audience.kind === 'organization'
    )
        return false

    const readers = audienceWorkspaces(dependency)

    return audienceWorkspaces(consumer).every(workspaceId => readers.includes(workspaceId))
}

// An absent entry and one the caller may not read give the same error, so a
// private ID cannot be probed.
export class CompositionAuthorizer {
    constructor(
        private readonly repository: CompositionRepository,
        private readonly access: CompositionAccessPort,
    ) {}

    async isOrganizationMember(scope: Pick<CompositionScope, 'organizationId' | 'userId'>): Promise<boolean> {
        return (await this.access.isOrganizationMember?.(scope.userId, scope.organizationId)) ?? false
    }

    async assertReaderScope(scope: CompositionReaderScope): Promise<void> {
        if (!scope)
            return

        if (scope.workspaceId !== undefined) {
            await this.assertScope(scope)

            return
        }

        if (!(await this.isOrganizationMember(scope)))
            throw new CompositionError('COMPOSITION_NOT_FOUND')
    }

    async assertScope(
        scope: CompositionScope,
        edit = false,
    ): Promise<void> {
        const access = await this.access.resolve({
            userId: scope.userId,
            workspaceId: scope.workspaceId,
        })

        if (
            !access
            || access.organizationId !== scope.organizationId
        )
            throw new CompositionError('COMPOSITION_NOT_FOUND')

        if (
            edit
            && !access.canEdit
        )
            throw new CompositionError('COMPOSITION_FORBIDDEN')
    }

    async canSeeWorkspace(
        scope: CompositionScope,
        workspaceId: string,
    ): Promise<boolean> {
        return (
            workspaceId === scope.workspaceId || await this.access.resolve({
                userId: scope.userId,
                workspaceId,
            }) !== null
        )
    }

    // Requires one of the permissions, from the workspace that owns the entry.
    async requirePermission(
        scope: CompositionScope,
        entryId: string,
        anyOf: readonly CompositionPermission[],
    ): Promise<ManagedComposition> {
        await this.assertScope(scope)
        const [head, grant] = (await this.repository.read([
            compositionKeys.head(entryId),
            compositionKeys.permission(entryId, scope.userId),
        ])) as [CompositionHeadRecord | undefined, CompositionPermissionRecord | undefined]

        if (
            !head
            || !(await this.canRead(
                scope,
                head,
                grant,
            ))
        )
            throw new CompositionError('COMPOSITION_NOT_FOUND')

        const permissions = this.permissions(
            scope,
            head,
            grant,
        )

        if (!anyOf.some(permission => permissions.includes(permission)))
            throw new CompositionError('COMPOSITION_FORBIDDEN')

        if (!anyOf.includes('review'))
            await this.assertScope(scope, true)

        return {
            head,
            permissions,
        }
    }

    async requireHead(
        scope: CompositionReaderScope,
        entryId: string,
    ): Promise<CompositionHeadRecord> {
        await this.assertReaderScope(scope)

        const [head, grant] = (await this.repository.read([
            compositionKeys.head(entryId),
            ...(scope?.workspaceId !== undefined ? [compositionKeys.permission(entryId, scope.userId)] : []),
        ])) as [CompositionHeadRecord | undefined, CompositionPermissionRecord | undefined]

        if (
            !head
            || !(await this.canRead(
                scope,
                head,
                grant,
            ))
        )
            throw new CompositionError('COMPOSITION_NOT_FOUND')

        return head
    }

    async requireRevision(
        scope: CompositionReaderScope,
        pin: CompositionPin,
    ): Promise<ReadableRevision> {
        const [readable] = await this.readRevisions(scope, [pin])

        if (!readable)
            throw new CompositionError('COMPOSITION_NOT_FOUND')

        return readable
    }

    // Keeps the order of `pins`. A pin the caller cannot use is undefined.
    async readRevisions(
        scope: CompositionReaderScope,
        pins: CompositionPin[],
    ): Promise<Array<ReadableRevision | undefined>> {
        await this.assertReaderScope(scope)

        const results: Array<ReadableRevision | undefined> = []
        let membership: Promise<boolean> | undefined
        const isOrganizationMember = (workspaceScope: CompositionScope): Promise<boolean> => {
            membership ??= this.isOrganizationMember(workspaceScope)

            return membership
        }

        for (let index = 0; index < pins.length; index += PINS_PER_READ) {
            const batch = pins.slice(index, index + PINS_PER_READ)
            const keys = new Map(
                batch.flatMap(
                    pin => [
                        compositionKeys.head(pin.entryId),
                        compositionKeys.revision(pin),
                        ...(scope?.workspaceId !== undefined ? [compositionKeys.permission(pin.entryId, scope.userId)] : []),
                    ],
                ).map(key => [`${key.pk}|${key.sk}`, key]),
            )
            const items = await this.repository.read([...keys.values()])
            const byKey = new Map(
                [...keys.keys()].map((key, position) => [key, items[position]]),
            )
            const find = <Item>(key: {
                pk: string
                sk: string
            }): Item | undefined => byKey.get(`${key.pk}|${key.sk}`) as Item | undefined

            for (const pin of batch) {
                const head = find<CompositionHeadRecord>(
                    compositionKeys.head(pin.entryId),
                )
                const revision = find<CompositionRevisionRecord>(
                    compositionKeys.revision(pin),
                )
                const grant = scope?.workspaceId !== undefined ? find<CompositionPermissionRecord>(
                    compositionKeys.permission(pin.entryId, scope.userId),
                ) : undefined

                results.push(
                    head
                        && revision?.status === 'published'
                        && await this.canRead(
                            scope,
                            head,
                            grant,
                            isOrganizationMember,
                        )
                        ? {
                            head,
                            revision,
                        }
                        : undefined,
                )
            }
        }

        return results
    }

    private async canRead(
        scope: CompositionReaderScope,
        head: CompositionHeadRecord,
        grant?: CompositionPermissionRecord,
        isOrganizationMember = (workspaceScope: CompositionScope) => this.isOrganizationMember(workspaceScope),
    ): Promise<boolean> {
        if (head.status !== 'active')
            return false

        if (head.audience.kind === 'public')
            return true

        if (!scope)
            return false

        if (head.audience.kind === 'organization')
            return scope.organizationId === head.organizationId && (scope.workspaceId === undefined || (await isOrganizationMember(scope)))

        if (scope.workspaceId === undefined)
            return false

        return audienceWorkspaces(head).includes(scope.workspaceId)
            || this.permissions(
                scope,
                head,
                grant,
            ).length > 0
    }

    private permissions(
        scope: CompositionScope,
        head: CompositionHeadRecord,
        grant?: CompositionPermissionRecord,
    ): readonly CompositionPermission[] {
        if (
            scope.workspaceId !== head.workspaceId
            || scope.organizationId !== head.organizationId
        )
            return []

        return scope.userId === head.ownerUserId ? COMPOSITION_PERMISSIONS : (grant?.permissions ?? [])
    }
}
