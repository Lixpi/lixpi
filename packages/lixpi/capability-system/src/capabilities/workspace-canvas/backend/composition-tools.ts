import { createHash } from 'node:crypto'
import {
    isCompositionEntryId,
    isCompositionPin,
    parseCompositionManifest,
    summarizeComposition,
    type CompositionManifest,
    type CompositionPin,
} from '@lixpi/svg-shapes-library/compositions'
import {
    materializeComposition,
    resolveCompositionGraph,
} from '@lixpi/svg-shapes-library/composition-graph'
import {
    type CapabilityAgentRegistration,
} from '../../../backend/capability-agent-registry.ts'
import {
    type CapabilityActionAuthorizationContext,
} from '../../../backend/capability-action-registry.ts'
import { WORKSPACE_CANVAS_OPERATION } from './canvas-agent-tools.ts'
import {
    type CanvasAgentAccess,
} from './canvas-agent-ports.ts'
import { runtimeRevision } from './composition-runtime.ts'
import {
    compositionAudience,
    CompositionGate,
    type CompositionAudience,
    type CompositionPolicyPort,
    type CompositionProposal,
} from './composition-policy.ts'

type Selection = { kind: 'entry' } | {
    kind: 'revisions'
    revisions: number[]
}
type Draft = {
    entryId: string
    draftId: string
    version: number
    baseRevision: number
    manifest: CompositionManifest
}
type Publication = {
    draft: Draft
    expectedEntryVersion: number
    files: {
        path: string
        mimeType: string
        sha256: string
        bytes: Uint8Array
    }[]
}
type Change = {
    kind: 'publish'
    publication: Publication
} | {
    kind: 'visibility'
    entryId: string
    audience: CompositionAudience
    expectedVersion: number
    digest: string
} | {
    kind: 'prune'
    entryId: string
    selection: Selection
    digest: string
    force: boolean
}

export type CompositionStore = {
    search: (
        query?: string,
        cursor?: string,
    ) => Promise<unknown>
    resolve: (pin: CompositionPin) => Promise<CompositionManifest>
    history: (entryId: string) => Promise<unknown>
    entry: (entryId: string) => Promise<{
        version: number
        audience: CompositionAudience
        latestRevision: number
    }>
    draft: (
        entryId: string,
        draftId: string,
    ) => Promise<Draft>
    save: (draft: Draft) => Promise<unknown>
    audienceImpact: (
        entryId: string,
        audience: CompositionAudience,
    ) => Promise<{
        before: CompositionAudience
        revisions: { pin: CompositionPin }[]
        entryVersion: number
        digest: string
    }>
    pruneImpact: (
        entryId: string,
        selection: Selection,
    ) => Promise<{
        revisions: number[]
        hasReferences: boolean
        checkedAt: number
        digest: string
        runtime: {
            status: string
            conflicts: { id: string }[]
        }
    }>
    commit: (
        change: Change,
        proposal: CompositionProposal,
    ) => Promise<unknown>
    policy: CompositionPolicyPort
}

export type CompositionAccess = (context: CapabilityActionAuthorizationContext) => Promise<CompositionStore>

export const withCompositionUpgrades = (
    canvas: CanvasAgentAccess,
    access: CompositionAccess,
): CanvasAgentAccess =>
async context => {
    const session = await canvas(context)

    if (session.compositions)
        session.compositions.authorizeUpgrade = async upgrade => {
            const store = await access(context)

            // A model cannot turn an ordinary edit into an upgrade. When the
            // trusted user turn is ambiguous, require a specific human decision.
            const explicit = [upgrade.nodeId, upgrade.current.entryId].some(
                id => store.policy.originalIntent.trim() === `Upgrade ${id} to revision ${upgrade.candidate.revision}`,
            )
            const gate = new CompositionGate(store.policy)

            await gate.execute(
                async () => ({
                    action: 'upgrade',
                    entryId: upgrade.current.entryId,
                    revisions: [upgrade.current.revision, upgrade.candidate.revision],
                    details: {
                        ...upgrade,
                        explicit,
                        manifest: await store.resolve(upgrade.candidate),
                    },
                }),
                async proposal => {
                    if (!session.compositions?.setUpgradePolicyRevision)
                        throw new Error('COMPOSITION_POLICY_FENCE_UNAVAILABLE')

                    session.compositions.setUpgradePolicyRevision(proposal.policy.revision)
                },
            )
        }

    return session
}

const identifier = {
    type: 'string',
    minLength: 1,
    maxLength: 160,
}
const entryId = {
    ...identifier,
    pattern: '^[a-z0-9][a-z0-9._-]*/[a-z0-9][a-z0-9._-]*$',
}
const version = {
    type: 'integer',
    minimum: 0,
}
const revision = {
    type: 'integer',
    minimum: 1,
}
const digest = {
    type: 'string',
    pattern: '^[a-f0-9]{64}$',
}
const draftId = identifier
const audience = {
    type: 'object',
    properties: {
        kind: { enum: ['workspace', 'selected', 'public'] },
        workspaceIds: {
            type: 'array',
            items: identifier,
            maxItems: 40,
            uniqueItems: true,
        },
    },
    required: ['kind'],
    additionalProperties: false,
}
const selection = {
    type: 'object',
    properties: {
        kind: { enum: ['entry', 'revisions'] },
        revisions: {
            type: 'array',
            items: revision,
            minItems: 1,
            maxItems: 90,
            uniqueItems: true,
        },
    },
    additionalProperties: false,
    required: ['kind'],
}

const definitions = {
    search_compositions: ['inspect', 'Search accessible compositions. Continue with the returned cursor.', {
        query: { type: 'string' },
        cursor: { type: 'string' },
    }, []],
    get_composition: ['inspect', 'Read a pinned manifest or list published revisions when revision is absent.', {
        entryId,
        revision,
    }, ['entryId']],
    save_composition_draft: ['execute', 'Create or correct a private manifest. Use zero for a new draft and baseRevision zero for a new entry. The server assigns the publication revision.', {
        entryId,
        draftId,
        version,
        baseRevision: version,
        manifest: { type: 'object' },
    }, ['entryId', 'draftId', 'version', 'baseRevision', 'manifest']],
    test_composition: ['inspect', 'Resolve a draft and materialize every example with synthetic data. Runs no custom code or operations.', {
        entryId,
        draftId,
    }, ['entryId', 'draftId']],
    publish_composition: ['execute', 'Publish the tested draft for its current audience. Supply each pinned artifact as base64 keyed by path.', {
        entryId,
        draftId,
        version: revision,
        files: {
            type: 'object',
            additionalProperties: { type: 'string' },
        },
    }, ['entryId', 'draftId', 'version']],
    preview_composition_audience: ['inspect', 'Inspect the audience change across the entire retained history before sharing.', {
        entryId,
        audience,
    }, ['entryId', 'audience']],
    set_composition_audience: ['execute', 'Apply the exact previewed audience to the whole published history.', {
        entryId,
        audience,
        digest,
    }, ['entryId', 'audience', 'digest']],
    preview_composition_pruning: ['inspect', 'Check storage, affected references and deployments before deletion. Show conflicts to the user and wait.', {
        entryId,
        selection,
    }, ['entryId', 'selection']],
    prune_composition: ['execute', 'Delete only the reviewed selection. Force requires the user to explicitly accept broken references. A deployment always blocks deletion.', {
        entryId,
        selection,
        digest,
        force: { type: 'boolean' },
    }, ['entryId', 'selection', 'digest', 'force']],
} as const

type Action = keyof typeof definitions

const parseSelection = (input: unknown): Selection => {
    const value = input as Partial<Selection>

    if (
        value?.kind === 'entry'
        && Object.keys(value).length === 1
    )
        return { kind: 'entry' }

    if (
        value?.kind === 'revisions'
        && Array.isArray(value.revisions)
        && value.revisions.length > 0
        && value.revisions.length <= 90
        && value.revisions.every(item => Number.isSafeInteger(item) && item > 0)
        && new Set(value.revisions).size === value.revisions.length
    )
        return {
            kind: 'revisions',
            revisions: value.revisions,
        }

    throw new Error('INVALID_COMPOSITION_SELECTION')
}

const testDraft = async (
    store: CompositionStore,
    draft: Draft,
) => {
    const manifest = parseCompositionManifest(draft.manifest)
    const graph = await resolveCompositionGraph(
        manifest.pin,
        async pin => {
            if (pin.entryId !== manifest.pin.entryId)
                return await store.resolve(pin)

            if (pin.revision !== manifest.pin.revision)
                throw new Error('COMPOSITION_SELF_DEPENDENCY')

            return manifest
        },
        store.policy.signal,
    )

    if (!manifest.examples.length)
        throw new Error('COMPOSITION_EXAMPLE_REQUIRED')

    const examples = manifest.examples.map(example => {
        materializeComposition(
            graph,
            {
                pin: manifest.pin,
                configuration: example.configuration,
            },
            example.inputs,
        )

        return example.id
    })

    return {
        summary: summarizeComposition(manifest),
        version: draft.version,
        examples,
    }
}

const artifacts = (
    manifest: CompositionManifest,
    files: unknown,
): Publication['files'] => {
    const values = (files ?? {}) as Record<string, unknown>
    const declared = manifest.artifacts ?? []

    if (
        typeof values !== 'object'
        || Array.isArray(values)
        || Object.keys(values).length !== declared.length
    )
        throw new Error('COMPOSITION_ARTIFACT_MISMATCH')

    return declared.map(({
        path,
        mediaType,
        sha256,
        bytes,
    }) => {
        const encoded = values[path]

        if (
            typeof encoded !== 'string'
            || encoded.length !== Math.ceil(bytes / 3) * 4
        )
            throw new Error('COMPOSITION_ARTIFACT_MISMATCH')

        const body = Buffer.from(encoded, 'base64')

        if (
            body.byteLength !== bytes
            || body.toString('base64') !== encoded
            || createHash('sha256').update(body).digest('hex') !== sha256
        )
            throw new Error('COMPOSITION_ARTIFACT_MISMATCH')

        return {
            path,
            mimeType: mediaType,
            sha256,
            bytes: body,
        }
    })
}

export const runCompositionAction = async (
    store: CompositionStore,
    action: Action,
    input: Record<string, unknown>,
): Promise<unknown> => {
    store.policy.signal.throwIfAborted()

    if (action === 'search_compositions')
        return await store.search(input.query as string | undefined, input.cursor as string | undefined)

    const {
        entryId,
        draftId,
    } = input

    if (!isCompositionEntryId(entryId))
        throw new Error('INVALID_COMPOSITION_ENTRY')

    if (action === 'get_composition') {
        if (input.revision === undefined)
            return await store.history(entryId)

        const pin = {
            entryId,
            revision: input.revision,
        }

        if (!isCompositionPin(pin))
            throw new Error('INVALID_COMPOSITION_PIN')

        return await store.resolve(pin)
    }

    const gate = new CompositionGate(store.policy)

    if (
        action === 'preview_composition_audience'
        || action === 'set_composition_audience'
    ) {
        const audience = compositionAudience(input.audience)

        if (action === 'preview_composition_audience')
            return await store.audienceImpact(entryId, audience)

        return await gate.execute(
            async () => {
                const impact = await store.audienceImpact(entryId, audience)

                if (impact.digest !== input.digest)
                    throw new Error('COMPOSITION_IMPACT_CHANGED')

                return {
                    action: 'visibility',
                    entryId,
                    previousAudience: impact.before,
                    audience,
                    revisions: impact.revisions.map(item => item.pin.revision),
                    details: { ...impact },
                }
            },
            proposal => store.commit(
                {
                    kind: 'visibility',
                    entryId,
                    audience,
                    digest: input.digest as string,
                    expectedVersion: proposal.change.details.entryVersion as number,
                },
                proposal,
            ),
        )
    }

    if (
        action === 'preview_composition_pruning'
        || action === 'prune_composition'
    ) {
        const selection = parseSelection(input.selection)

        if (action === 'preview_composition_pruning')
            return await store.pruneImpact(entryId, selection)

        const force = input.force === true

        return await gate.execute(
            async () => {
                const {
                    checkedAt,
                    ...impact
                } = await store.pruneImpact(entryId, selection)

                if (impact.digest !== input.digest)
                    throw new Error('COMPOSITION_IMPACT_CHANGED')

                return {
                    action: 'prune',
                    entryId,
                    revisions: impact.revisions,
                    details: {
                        selection,
                        ...impact,
                    },
                    impact: {
                        blockingDeployments: impact.runtime.conflicts.map(item => item.id),
                        deploymentInventoryComplete: impact.runtime.status === 'clear',
                        ordinaryReferences: impact.hasReferences,
                        force,
                    },
                }
            },
            proposal => store.commit(
                {
                    kind: 'prune',
                    entryId,
                    selection,
                    digest: input.digest as string,
                    force,
                },
                proposal,
            ),
        )
    }

    if (
        typeof draftId !== 'string'
        || !/^[a-zA-Z0-9_.:-]{1,128}$/.test(draftId)
    )
        throw new Error('INVALID_COMPOSITION_DRAFT')

    if (action === 'save_composition_draft') {
        if (
            entryId.startsWith('lixpi/')
            || entryId.startsWith('examples/')
        )
            throw new Error('COMPOSITION_RESERVED_PUBLISHER')

        if (
            !Number.isSafeInteger(input.version)
            || !Number.isSafeInteger(input.baseRevision)
            || Number(input.version) < 0
            || Number(input.baseRevision) < 0
        )
            throw new Error('INVALID_COMPOSITION_VERSION')

        const manifest = parseCompositionManifest({
            ...input.manifest as object,
            pin: {
                entryId,
                revision: Number(input.baseRevision) + 1,
            },
        })

        return await store.save({
            entryId,
            draftId,
            manifest,
            version: Number(input.version),
            baseRevision: Number(input.baseRevision),
        })
    }

    if (action === 'test_composition')
        return await testDraft(store, await store.draft(entryId, draftId))

    if (action !== 'publish_composition')
        throw new Error('INVALID_COMPOSITION_ACTION')

    let publication: Publication

    return await gate.execute(
        async () => {
            const draft = await store.draft(entryId, draftId)
            const entry = await store.entry(entryId)

            if (
                draft.version !== input.version
                || draft.baseRevision !== entry.latestRevision
            )
                throw new Error('COMPOSITION_DRAFT_CHANGED')

            const tests = await testDraft(store, draft)
    
            publication = {
                draft,
                files: artifacts(draft.manifest, input.files),
                expectedEntryVersion: entry.version,
            }
            const runtime = publication.files.find(file => file.path === 'runtime.json')

            if (
                draft.manifest.workloads?.length
                && !runtime
            )
                throw new Error('COMPOSITION_RUNTIME_DESCRIPTOR_REQUIRED')

            if (runtime)
                runtimeRevision(draft.manifest, runtime.bytes)

            return {
                action: 'publish',
                entryId,
                audience: entry.audience,
                revisions: draft.baseRevision ? [draft.baseRevision] : [],
                details: {
                    draft,
                    tests,
                    artifacts: publication.files.map(
                        file => ({
                            path: file.path,
                            sha256: file.sha256,
                            ...(file.mimeType.startsWith('text/')
                                || /javascript|typescript|json/.test(file.mimeType)
                                ? { source: new TextDecoder().decode(file.bytes) }
                                : {}),
                        }),
                    ),
                    expectedEntryVersion: entry.version,
                    previous: draft.baseRevision ? await store.resolve({
                        entryId,
                        revision: draft.baseRevision,
                    }) : null,
                },
            }
        },
        proposal => store.commit(
            {
                kind: 'publish',
                publication,
            },
            proposal,
        ),
    )
}

export const createCompositionTools = (access: CompositionAccess): CapabilityAgentRegistration[] =>
    Object.entries(definitions).map(
        ([name, [intent, description, properties, required]]) => ({
            kind: 'tool',
            name,
            description,
            intent,
            externalSession: true,
            operationFamilies: intent === 'execute' ? [WORKSPACE_CANVAS_OPERATION] : [],
            schema: {
                type: 'object',
                properties,
                required,
                additionalProperties: false,
            },
            execute: async (input, context) => {
                const store = await access(context)

                return {
                    status: 'completed',
                    data: await runCompositionAction(
                        store,
                        name as Action,
                        input,
                    ),
                }
            },
        }),
    )
