import { createHash } from 'node:crypto'
import {
    type CanvasAgentSession,
    type CompositionAccess,
    type CompositionPolicyPort,
    type CompositionStore,
    type CompositionRuntimeAccess,
    type CompositionRuntimeFactory,
} from '@lixpi/capability-system/backend'
import { ShapeRegistryClient } from '@lixpi/svg-shapes-library'
import {
    isCompositionEntryId,
    isCompositionPin,
    parseCompositionManifest,
    type CompositionManifest,
    type CompositionPin,
} from '@lixpi/svg-shapes-library/compositions'
import Workspace from '../models/workspace.ts'
import {
    CompositionError,
    type CompositionAudience,
    type CompositionJson,
    type CompositionRuntimeConflict,
    type CompositionScope,
    type CompositionSelection,
} from '../models/composition-contracts.ts'
import {
    compositionKeys,
    CompositionRepository,
    type CompositionReferenceRecord,
} from '../models/composition-repository.ts'
import { createCompositionRegistry } from '../services/composition-registry.ts'
import { installBundledCompositions } from '../services/composition-install.ts'
import { canEditWorkspace } from '../services/workspace-navigation/access.ts'
import { AgentExecutionScope } from '../llm/agent/agent-execution-scope.ts'
import { AgentToolInvocation } from '../llm/agent/agent-tool-invocation.ts'
import { mergeConversationTransactionOperations } from '../llm/agent/conversation-transaction-operations.ts'
import { nativeApprovalOperationId } from '../llm/agent/conversation-approvals.ts'
import { workspaceAgentConfiguration } from '../llm/agent/workspace-agent-configuration-adapters.ts'
import { CanvasToolScope } from './canvas-tool-scope.ts'
import { compositionImages } from '../services/composition-oci.ts'
import { runtimePorts } from '../services/composition-runtime-host.ts'
import { CompositionRuntimeStorage } from '../services/composition-runtime-storage.ts'

let runtimeFactory: CompositionRuntimeFactory | undefined

export const installCompositionRuntime = (factory: CompositionRuntimeFactory | undefined): void => void (runtimeFactory = factory)

export const startCompositionMaintenance = (onFailure: (reason: string) => void): (() => void) => {
    const interval = Number(process.env.COMPOSITION_MAINTENANCE_INTERVAL_MS)

    if (
        !Number.isSafeInteger(interval)
        || interval < 1000
        || interval > 2147483647
    )
        return () => {}

    let stopped = false
    const catalogOrganization = process.env.COMPOSITION_CATALOG_ORGANIZATION_ID
    let installing = false
    let installed = false
    let timer: ReturnType<typeof setTimeout> | undefined
    const installCatalog = async () => {
        if (
            !catalogOrganization
            || installed
            || installing
        )
            return

        installing = true

        try {
            await installBundledCompositions(
                publicRegistry(),
                catalogOrganization,
            )
            installed = true
        } catch {
            onFailure('Bundled composition installation failed. Check the trusted catalog and stored revisions.')
        } finally {
            installing = false
        }
    }
    const run = async () => {
        try {
            void installCatalog()

            await compositionRegistry()
                .resumePendingCleanup()
                .catch(() => onFailure('Composition storage cleanup is pending.'))

            if (
                !runtimeFactory
                || !process.env.COMPOSITION_RUNTIME_HOST
            )
                return

            const storage = new CompositionRuntimeStorage()
            const payers = new Set<string>()

            for await (const record of storage.listForMaintenance()) {
                if (stopped)
                    return

                const {
                    tenantId,
                    workspaceId,
                    runtimeId,
                    requestedBy,
                    payment,
                } = record
                const scope = {
                    userId: requestedBy.principalId,
                    organizationId: tenantId,
                    workspaceId,
                }

                try {
                    const ports = runtimePorts(
                        scope,
                        requestedBy.kind,
                        userPolicy(scope, runtimeId),
                        storage,
                    )
                    const { workloads } = runtimeFactory(ports)

                    if (
                        !record.resourcesReleased
                        || record.dataDestruction
                        || (record.payment && record.retainedMountIds.length)
                    )
                        await workloads.reconcile(
                            {
                                tenantId,
                                workspaceId,
                            },
                            runtimeId,
                        )

                    if (!payment)
                        continue

                    const payer = {
                        tenantId,
                        payerId: payment.payerId,
                    }
                    const key = JSON.stringify(payer)

                    if (!payers.has(key)) {
                        await workloads.enforceBalance(payer)
                        payers.add(key)
                    }
                } catch {
                    onFailure('A composition workload needs reconciliation.')
                }
            }
        } catch {
            onFailure('Composition maintenance could not read the runtime inventory.')
        } finally {
            if (!stopped)
                timer = setTimeout(run, interval)
        }
    }

    void run()

    return () => {
        stopped = true
        clearTimeout(timer)
    }
}

const workspaceAccess = async ({
    userId,
    workspaceId,
}: {
    userId: string
    workspaceId: string
}) => {
    const workspace = await Workspace.getWorkspace({
        userId,
        workspaceId,
    })

    if (
        'error' in workspace
        || workspace.deletingAt
    )
        return null

    return {
        organizationId: workspace.organizationId,
        canEdit: canEditWorkspace(workspace.accessLevel),
    }
}

// Runtime records and their closure references share the same transaction.
// Even stopped or offline instances keep their references until destruction.
export const compositionRegistry = () =>
    createCompositionRegistry({
        access: { resolve: workspaceAccess },
        images: compositionImages,
        runtime: {
            findDependents: async pins => {
                const repository = new CompositionRepository(dynamoDBService)
                const affected = new Map<string, CompositionRuntimeConflict>()

                for (const pin of pins) {
                    const references = await repository.queryAll<CompositionReferenceRecord>(
                        compositionKeys.references(pin),
                        '',
                    )

                    for (const item of references) {
                        if (
                            item.kind !== 'deployment'
                            && item.kind !== 'job'
                        )
                            continue

                        affected.set(
                            JSON.stringify([item.kind, item.workspaceId, item.id]),
                            {
                                kind: item.kind,
                                workspaceId: item.workspaceId,
                                id: item.id,
                                pin: item.boundPin,
                            },
                        )
                    }
                }

                return {
                    status: 'known',
                    dependents: [...affected.values()],
                }
            },
        },
    })

const bundled = (id: string) => id.startsWith('lixpi/') || id.startsWith('examples/')
const externalBundle = (id: string) => bundled(id) && !process.env.COMPOSITION_CATALOG_ORGANIZATION_ID
const publicRegistry = () =>
    new ShapeRegistryClient({
        baseUrl: process.env.COMPOSITION_CATALOG_URL ?? 'http://lixpi-svg-shapes:3004/',
    })
const resolve = async (
    scope: CompositionScope,
    pin: CompositionPin,
): Promise<CompositionManifest> => {
    if (!isCompositionPin(pin))
        throw new CompositionError('COMPOSITION_INVALID_INPUT')

    if (externalBundle(pin.entryId))
        return await publicRegistry().composition(pin, { signal: AbortSignal.timeout(5000) })

    const { content } = await compositionRegistry().getRevision(scope, pin)

    return parseCompositionManifest({
        ...content.manifest as object,
        pin,
    })
}

export const compositionReader = async (scope: CompositionScope): Promise<NonNullable<CanvasAgentSession['compositions']>> => ({
    resolve: pin => resolve(scope, pin),
    authorizeDeployment: async (pin, runtimeId) => {
        if (!runtimeFactory)
            throw new Error('COMPOSITION_RUNTIME_UNAVAILABLE')

        const runtime = runtimeFactory(
            runtimePorts(
                scope,
                'user',
                userPolicy(scope, runtimeId),
            ),
        )
        const { workload } = await runtime.workloads.read(
            {
                tenantId: scope.organizationId,
                workspaceId: scope.workspaceId,
                principalId: scope.userId,
                kind: 'user',
            },
            runtimeId,
        )

        if (
            workload.pin.entryId !== pin.entryId
            || workload.pin.revision !== pin.revision
        )
            throw new Error('COMPOSITION_DEPLOYMENT_MISMATCH')
    },
    list: async () => {
        const published = await compositionRegistry().search(scope)
        const catalog = process.env.COMPOSITION_CATALOG_ORGANIZATION_ID ? undefined : await publicRegistry().searchCompositions(
            {},
            AbortSignal.timeout(3000),
        ).catch(() => undefined)
        const pins = [
            ...published.items.map(
                item => ({
                    entryId: item.entryId,
                    revision: item.latestRevision,
                }),
            ),
            ...catalog?.entries.filter(item => bundled(item.pin.entryId)).map(item => item.pin) ?? [],
        ]
        const results = await Promise.allSettled(
            pins.map(pin => resolve(scope, pin)),
        )

        return results.flatMap(result => result.status === 'fulfilled' ? [result.value] : [])
    },
})

export const compositionReferences = async (
    scope: CompositionScope,
    changes: {
        id: string
        previous?: CompositionPin
        next?: CompositionPin
        deploymentId?: string
    }[],
) => {
    const operations = await compositionRegistry().prepareWorkspaceNodeReferences(
        scope,
        changes.map(
            ({
                id,
                previous,
                next,
            }) => ({
                id,
                previous: previous
                    && !externalBundle(previous.entryId)
                    ? previous
                    : undefined,
                next: next
                    && !externalBundle(next.entryId)
                    ? next
                    : undefined,
            }),
        ).filter(change => change.previous || change.next),
    )
    const deployments = new Map<string, CompositionPin>()

    for (const {
        deploymentId,
        next,
    } of changes) {
        if (
            !deploymentId
            || !next
        )
            continue

        const seen = deployments.get(deploymentId)

        if (
            seen
            && (seen.entryId !== next.entryId || seen.revision !== next.revision)
        )
            throw new Error('COMPOSITION_DEPLOYMENT_MISMATCH')

        deployments.set(deploymentId, next)
    }

    if (deployments.size) {
        const storage = new CompositionRuntimeStorage()

        for (const [id, pin] of deployments)
            operations.push(await storage.bindingFence(
                {
                    tenantId: scope.organizationId,
                    workspaceId: scope.workspaceId,
                },
                id,
                pin,
            ))
    }

    return operations
}

type WorkspaceRequest = {
    command?: string
    input?: Record<string, unknown>
    user: { userId: string }
    workspaceId: string
    pin: CompositionPin
    path?: string
    action: string
    entryId: string
    query?: string
    cursor?: string
    requestId: string
    digest: string
    selection: CompositionSelection
    audience: CompositionAudience
    expectedVersion: number
    force: boolean
}

const requestScope = async (request: WorkspaceRequest) => {
    const { userId } = request.user
    const { workspaceId } = request
    const access = await workspaceAccess({
        userId,
        workspaceId,
    })

    if (!access)
        throw new CompositionError('COMPOSITION_FORBIDDEN')

    return {
        workspaceId,
        userId,
        organizationId: access.organizationId,
    }
}

export const resolveWorkspaceComposition = async (request: WorkspaceRequest) => {
    try {
        const scope = await requestScope(request)
        const manifest = await resolve(scope, request.pin)

        if (request.path === undefined)
            return { manifest }

        if (!manifest.artifacts?.some(file => file.path === request.path))
            throw new CompositionError('COMPOSITION_NOT_FOUND')

        const bytes = externalBundle(request.pin.entryId)
            ? await publicRegistry().compositionArtifact(
                manifest,
                request.path,
                AbortSignal.timeout(5000),
            )
            : await compositionRegistry().getFile(
                scope,
                request.pin,
                request.path,
            )

        return { base64: Buffer.from(bytes).toString('base64') }
    } catch {
        return { error: 'COMPOSITION_UNAVAILABLE' }
    }
}

const userPolicy = (
    scope: CompositionScope,
    attempt: string,
): CompositionPolicyPort => ({
    workspaceId: scope.workspaceId,
    requester: scope.userId,
    signal: AbortSignal.timeout(60000),
    attempt,
    originalIntent: '',
    policy: async () => ({
        workspaceId: scope.workspaceId,
        mode: 'ask',
        revision: 0,
    }),
    authorize: async () => { throw new Error('AGENT_CONTEXT_REQUIRED') },
    confirm: async () => undefined,
})

const runtimeRequest = async (
    scope: CompositionScope,
    request: WorkspaceRequest,
) => {
    const {
        command,
        input,
    } = request

    if (
        !runtimeFactory
        || !command
        || !input
        || typeof input.requestId !== 'string'
        || !/^[a-zA-Z0-9_.:-]{1,128}$/.test(input.requestId)
    )
        throw new CompositionError('COMPOSITION_INVALID_INPUT')

    const storage = new CompositionRuntimeStorage()
    const ports = runtimePorts(
        scope,
        'user',
        userPolicy(scope, input.requestId),
        storage,
    )
    const runtime = runtimeFactory(ports)

    if (command === 'destroy_workload') {
        const runtimeId = String(input.runtimeId)
        const { workload } = await runtime.workloads.read(ports.principal, runtimeId)
        const grant = await ports.authorization.authorize({
            principal: ports.principal,
            action: 'workload.destroy-data',
            resource: {
                runtimeId,
                version: workload.version,
                destroyInstance: true,
            },
        })

        if (
            !grant
            || grant.expiresAt <= Date.now()
            || input.confirmedRuntimeId !== runtimeId
            || input.expectedVersion !== workload.version
        )
            throw new CompositionError('COMPOSITION_FORBIDDEN')

        return { destroyed: await storage.destroyWorkload(
            ports.principal,
            runtimeId,
            workload.version,
        ) }
    }

    return await runtime.execute(command, input)
}

export const manageCompositions = async (request: WorkspaceRequest) => {
    try {
        const scope = await requestScope(request)
        const registry = compositionRegistry()
        const {
            action,
            entryId,
            digest,
            requestId,
            audience,
            selection,
            expectedVersion,
        } = request

        if (action === 'runtime')
            return { data: await runtimeRequest(scope, request) }

        if (action === 'search') {
            const page = await registry.search(
                scope,
                {
                    query: request.query,
                    cursor: request.cursor,
                },
            )
            const catalog = request.cursor
                || process.env.COMPOSITION_CATALOG_ORGANIZATION_ID
                ? undefined
                : await publicRegistry().searchCompositions(
                    { text: request.query },
                    AbortSignal.timeout(3000),
                ).catch(() => undefined)
            const stored = new Set(
                page.items.map(item => item.entryId),
            )
            const examples = catalog?.entries.filter(item => bundled(item.pin.entryId) && !stored.has(item.pin.entryId)) ?? []

            return { data: {
                ...page,
                items: [
                    ...page.items.map(
                        item => ({
                            ...item,
                            bundled: bundled(item.entryId),
                        }),
                    ),
                    ...examples.map(
                        item => ({
                            entryId: item.pin.entryId,
                            latestRevision: item.pin.revision,
                            summary: {
                                name: item.name,
                                description: item.description,
                            },
                            bundled: true,
                        }),
                    ),
                ],
            } }
        }

        if (
            !isCompositionEntryId(entryId)
            || bundled(entryId)
        )
            throw new CompositionError('COMPOSITION_INVALID_INPUT')

        if (action === 'audienceImpact')
            return { data: await registry.audienceImpact(
                scope,
                entryId,
                audience,
            ) }

        if (
            action === 'pruneImpact'
            || action === 'prune'
        ) {
            if (
                !selection
                || !['entry', 'revisions'].includes(selection.kind)
                || (selection.kind === 'revisions' && (!Array.isArray(selection.revisions) || !selection.revisions.every(
                    n => Number.isSafeInteger(n) && n > 0,
                )))
            )
                throw new CompositionError('COMPOSITION_INVALID_INPUT')

            if (action === 'pruneImpact')
                return { data: await registry.pruneImpact(
                    scope,
                    entryId,
                    selection,
                ) }
        }

        if (
            typeof digest !== 'string'
            || !/^[a-f0-9]{64}$/.test(digest)
            || typeof requestId !== 'string'
        )
            throw new CompositionError('COMPOSITION_INVALID_INPUT')

        if (action === 'visibility')
            return { data: await registry.changeAudience(
                scope,
                {
                    entryId,
                    audience,
                    requestId,
                    expectedVersion,
                    expectedImpactDigest: digest,
                },
            ) }

        if (
            action === 'prune'
            && typeof request.force === 'boolean'
        )
            return { data: await registry.prune(
                scope,
                {
                    entryId,
                    selection,
                    digest,
                    requestId,
                    force: request.force,
                },
            ) }

        throw new CompositionError('COMPOSITION_INVALID_INPUT')
    } catch (error) {
        return { error: error instanceof CompositionError ? error.code : 'COMPOSITION_UNAVAILABLE' }
    }
}

const nativeConfirm: CompositionPolicyPort['confirm'] = async proposal => {
    const {
        owner,
        approvals,
        continuationEpoch,
    } = AgentExecutionScope.current()
    const { run } = await owner.read()

    if (
        !run
        || !approvals
        || run.continuationEpoch !== continuationEpoch
    )
        return undefined

    const { change } = proposal
    const audience = change.audience?.kind
    const summary = [change.action, change.entryId, audience, change.impact?.force ? 'Force deletion' : ''].filter(Boolean).join(' · ')
    const operationDetails = {
        kind: 'composition-change' as const,
        summary,
        proposal: JSON.stringify(
            proposal,
            null,
            2,
        ),
    }
    const toolInvocationId = AgentToolInvocation.current()
    const registration = await approvals.registerNative({
        owner,
        requesterUserId: owner.job.userId,
        expectedContinuation: continuationEpoch,
        toolInvocationId,
        operationDetails,
        operationId: nativeApprovalOperationId(
            owner,
            run,
            toolInvocationId,
            operationDetails,
        ),
        kind: operationDetails.kind,
        preview: summary,
    })

    if (!registration)
        return undefined

    return {
        proposalId: proposal.id,
        decision: await approvals.waitForNativeDecision(registration, owner.abort.signal) ? 'approve' : 'deny',
        expiresAt: registration.expiresAt,
    }
}

export const compositionAccess: CompositionAccess = async context => {
    const execution = CanvasToolScope.current()
    const { owner } = execution
    const {
        userId,
        organizationId,
        workspaceId,
        conversationAssetId,
    } = owner.job

    if (
        context.origin !== 'model'
        || context.userId !== userId
        || context.organizationId !== organizationId
        || context.workspaceId !== workspaceId
        || context.conversationAssetId !== conversationAssetId
    )
        throw new Error('AGENT_CANVAS_SCOPE_DENIED')

    const scope = {
        userId,
        organizationId,
        workspaceId,
    }
    const current = async () => {
        owner.abort.signal.throwIfAborted()
        await execution.assertContextCurrent?.()

        return await owner.fences(execution.continuationEpoch)
    }

    await current()
    const requestId = createHash('sha256').update(
        JSON.stringify([
            workspaceId, conversationAssetId, context.runId, AgentToolInvocation.current(),
        ]),
    ).digest('hex')
    const policy = () => workspaceAgentConfiguration().compositionPolicy(workspaceId, userId)
    const registry = compositionRegistry()
    const store: CompositionStore = {
        policy: {
            workspaceId,
            requester: owner.ownerId,
            attempt: requestId,
            originalIntent: execution.compositionIntent ?? '',
            signal: owner.abort.signal,
            policy: async () => {
                const {
                    mode,
                    revision,
                } = await policy()

                return {
                    workspaceId,
                    mode,
                    revision,
                }
            },
            authorize: async () => {
                await current()
                const access = await workspaceAccess(scope)

                if (
                    !access?.canEdit
                    || access.organizationId !== scope.organizationId
                )
                    throw new CompositionError('COMPOSITION_FORBIDDEN')
            },
            confirm: execution.confirmComposition ?? nativeConfirm,
            review: execution.reviewComposition,
        },
        search: async (query, cursor) => {
            const page = await registry.search(
                scope,
                {
                    query,
                    cursor,
                },
            )
            const catalog = cursor
                || process.env.COMPOSITION_CATALOG_ORGANIZATION_ID
                ? undefined
                : await publicRegistry().searchCompositions(
                    { text: query },
                    AbortSignal.timeout(3000),
                ).catch(() => undefined)

            return {
                ...page,
                bundled: catalog?.entries.filter(item => bundled(item.pin.entryId)) ?? [],
            }
        },
        resolve: pin => resolve(scope, pin),
        history: entryId => externalBundle(entryId)
            ? publicRegistry().compositionHistory(
                entryId,
                AbortSignal.timeout(5000),
            )
            : registry.listRevisions(scope, entryId),
        entry: entryId => registry.getEntry(scope, entryId),
        draft: async (entryId, draftId) => {
            const {
                version,
                baseRevision,
                content,
            } = await registry.getDraft(
                scope,
                entryId,
                draftId,
            )

            return {
                entryId,
                draftId,
                version,
                baseRevision,
                manifest: parseCompositionManifest(content.manifest),
            }
        },
        save: async ({
            entryId,
            draftId,
            version,
            baseRevision,
            manifest,
        }) => {
            await current()
            const {
                name,
                description,
                tags,
                requires,
                dependencies,
            } = manifest
            const result = await registry.saveDraft(
                scope,
                {
                    entryId,
                    draftId,
                    expectedVersion: version,
                    baseRevision,
                    requestId,
                    content: {
                        summary: {
                            name,
                            description,
                            tags: tags ?? [],
                        },
                        contracts: {
                            manifest: String(manifest.schemaVersion),
                            sdk: String(requires.sdk ?? 1),
                            primitives: requires.primitives,
                            capabilities: requires.capabilities,
                        },
                        dependencies,
                        manifest: manifest as unknown as CompositionJson,
                        preview: {
                            name,
                            description,
                        },
                    },
                },
            )

            return {
                entryId,
                draftId,
                version: result.version,
                baseRevision: result.baseRevision,
            }
        },
        audienceImpact: (id, audience) => registry.audienceImpact(
            scope,
            id,
            audience,
        ),
        pruneImpact: (id, selection) => registry.pruneImpact(
            scope,
            id,
            selection,
        ),
        commit: async (change, proposal) => {
            const snapshot = await policy()

            if (
                snapshot.revision !== proposal.policy.revision
                || snapshot.mode !== proposal.policy.mode
            )
                throw new Error('COMPOSITION_PROPOSAL_CHANGED')

            const policyOperations = mergeConversationTransactionOperations([...snapshot.fences, ...await current()])

            if (change.kind === 'publish') {
                const {
                    draft,
                    expectedEntryVersion,
                    files,
                } = change.publication
                const images = draft.manifest.workloads?.flatMap(
                    ({ source }) => source.kind === 'image'
                        ? [{
                            repository: source.repository,
                            digest: source.digest,
                        }]
                        : [],
                )

                return await registry.publish(
                    scope,
                    {
                        entryId: draft.entryId,
                        draftId: draft.draftId,
                        expectedVersion: draft.version,
                        expectedEntryVersion,
                        requestId,
                        files,
                        images,
                        policyOperations,
                    },
                )
            }

            if (change.kind === 'visibility')
                return await registry.changeAudience(
                    scope,
                    {
                        entryId: change.entryId,
                        audience: change.audience,
                        expectedImpactDigest: change.digest,
                        expectedVersion: change.expectedVersion,
                        requestId,
                        policyOperations,
                    },
                )

            return await registry.prune(
                scope,
                {
                    entryId: change.entryId,
                    selection: change.selection,
                    force: change.force,
                    digest: change.digest,
                    requestId,
                    policyOperations,
                },
            )
        },
    }

    return store
}

export const compositionRuntimeAccess: CompositionRuntimeAccess = async context => {
    const { policy } = await compositionAccess(context)
    const {
        userId,
        organizationId,
        workspaceId,
    } = CanvasToolScope.current().owner.job

    return runtimePorts(
        {
            userId,
            organizationId,
            workspaceId,
        },
        'agent',
        policy,
    )
}
