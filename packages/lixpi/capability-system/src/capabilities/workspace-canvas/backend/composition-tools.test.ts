import { describe, expect, it, vi } from 'vitest'
import {
    runCompositionAction,
    type CompositionStore,
} from './composition-tools.ts'
import { type CompositionProposal } from './composition-policy.ts'
import { checkBoundViews } from './composition-runtime.ts'
import { parseCompositionManifest } from '@lixpi/svg-shapes-library/compositions'

const entryId = 'independent/inventory'
const manifest = {
    schemaVersion: 1,
    name: 'Inventory',
    description: 'Display an inventory count.',
    requires: {
        primitives: ['text'],
        capabilities: [],
    },
    configuration: { label: {
        type: 'string',
        required: true,
    } },
    ports: [],
    dependencies: [],
    layout: {
        type: 'text',
        role: 'title',
        value: {
            bind: 'configuration',
            name: 'label',
        },
    },
    examples: [{
        id: 'warehouse',
        name: 'Warehouse',
        configuration: { label: 'Warehouse A' },
    }],
}

const registry = () => {
    let saved: Awaited<ReturnType<CompositionStore['draft']>>
    const commit = vi.fn(async () => ({ pin: {
        entryId,
        revision: 1,
    } }))
    const confirm = vi.fn(async (proposal: CompositionProposal) => ({
        proposalId: proposal.id,
        decision: 'approve' as const,
        expiresAt: Date.now() + 30000,
    }))
    const store: CompositionStore = {
        policy: {
            workspaceId: 'workspace',
            requester: 'participant',
            attempt: 'invocation',
            originalIntent: 'Publish this inventory for the current workspace',
            signal: new AbortController().signal,
            authorize: vi.fn(),
            policy: async () => ({
                mode: 'ask',
                workspaceId: 'workspace',
                revision: 1,
            }),
            confirm,
        },
        resolve: vi.fn(),
        search: vi.fn(),
        history: vi.fn(),
        draft: async () => saved,
        save: async draft => {
            saved = {
                ...draft,
                version: draft.version + 1,
            }

            return saved
        },
        entry: async () => ({
            version: 1,
            audience: { kind: 'workspace' },
            latestRevision: 0,
        }),
        audienceImpact: vi.fn(),
        pruneImpact: vi.fn(),
        commit,
    }

    return {
        store,
        confirm,
        commit,
    }
}

describe('Composition authoring tools', () => {
    it('checks every bound view and invalidates rollout evidence when the canvas changes', async () => {
        const from = {
            entryId,
            revision: 1,
        }
        const to = {
            entryId,
            revision: 2,
        }
        const request = {
            runtimeId: 'service',
            scope: {
                tenantId: 'team',
                workspaceId: 'workspace',
            },
            from,
            to,
        }
        let revision = 10
        const second = { label: 'Inventory B' }
        const check = () => checkBoundViews({
            canvas: async () => ({
                revision,
                state: {
                    viewport: {
                        x: 0,
                        y: 0,
                        zoom: 1,
                    },
                    edges: [],
                    nodes: ['first', 'second', 'other'].map(nodeId => ({
                        nodeId,
                        type: 'composition' as const,
                        position: {
                            x: 0,
                            y: 0,
                        },
                        dimensions: {
                            width: 120,
                            height: 90,
                        },
                        composition: {
                            deploymentId: nodeId === 'other' ? 'unrelated' : request.runtimeId,
                            pin: from,
                            configuration: nodeId === 'first' ? { label: 'A' } : second,
                        },
                    })),
                },
            }),
            revision: async pin => ({
                manifest: parseCompositionManifest({
                    ...manifest,
                    pin,
                }),
                descriptor: new Uint8Array(),
            }),
        }, request)
        const first = await check()
        expect(first).toMatchObject({
            state: 'compatible',
            affectedNodeIds: ['first', 'second'],
            canvasRevision: 10,
        })
        revision++
        expect((await check()).evidenceDigest).not.toBe(first.evidenceDigest)
        Reflect.deleteProperty(second, 'label')
        expect((await check()).state).toBe('incompatible')
    })

    it('tests a draft and publishes a correction with an exact proposal for the current audience', async () => {
        const {
            store,
            confirm,
            commit,
        } = registry()
        const input = {
            entryId,
            draftId: 'draft',
            baseRevision: 0,
        }

        await runCompositionAction(store, 'save_composition_draft', {
            ...input,
            version: 0,
            manifest,
        })
        expect(await runCompositionAction(store, 'test_composition', input)).toMatchObject({
            version: 1,
            examples: ['warehouse'],
        })
        await runCompositionAction(store, 'save_composition_draft', {
            ...input,
            version: 1,
            manifest: {
                ...manifest,
                name: 'Inventory by warehouse',
            },
        })
        await expect(runCompositionAction(store, 'publish_composition', {
            ...input,
            version: 1,
        })).rejects.toThrow('COMPOSITION_DRAFT_CHANGED')
        expect(commit).not.toHaveBeenCalled()
        await runCompositionAction(store, 'publish_composition', {
            ...input,
            version: 2,
        })
        expect(confirm).toHaveBeenCalledOnce()
        expect(confirm.mock.calls[0]?.[0].change).toMatchObject({
            action: 'publish',
            audience: { kind: 'workspace' },
            details: { draft: {
                version: 2,
                manifest: { name: 'Inventory by warehouse' },
            } },
        })
        expect(commit).toHaveBeenCalledOnce()
    })

    it('rejects undeclared code, reserved publisher IDs and a stale impact digest', async () => {
        const {
            store,
            confirm,
            commit,
        } = registry()
        const input = {
            entryId,
            draftId: 'draft',
            baseRevision: 0,
            version: 0,
            manifest,
        }

        await expect(runCompositionAction(store, 'save_composition_draft', {
            ...input,
            entryId: 'lixpi/other',
        })).rejects.toThrow('COMPOSITION_RESERVED_PUBLISHER')
        await runCompositionAction(store, 'save_composition_draft', input)
        await expect(runCompositionAction(store, 'publish_composition', {
            ...input,
            version: 1,
            files: { 'code.js': 'AA==' },
        })).rejects.toThrow('COMPOSITION_ARTIFACT_MISMATCH')
        store.pruneImpact = async () => ({
            digest: 'new',
            hasReferences: false,
            revisions: [1],
            checkedAt: Date.now(),
            runtime: {
                status: 'clear',
                conflicts: [],
            },
        })
        await expect(runCompositionAction(store, 'prune_composition', {
            entryId,
            selection: { kind: 'entry' },
            digest: 'old',
            force: false,
        })).rejects.toThrow('COMPOSITION_IMPACT_CHANGED')
        expect(confirm).not.toHaveBeenCalled()
        expect(commit).not.toHaveBeenCalled()
    })
})
