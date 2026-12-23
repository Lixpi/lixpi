import {
    afterEach,
    describe,
    expect,
    it,
    vi,
} from 'vitest'
import {
    CANVAS_NODE_TYPES,
    parseChartSpec,
    type CanvasCollaborationPresence,
    type CanvasCollaborationSnapshot,
    type CanvasState,
    type ChartExampleDefinition,
    type ChartTemplateDefinition,
    type ShapeCanvasNode,
    type CompositionCanvasNode,
} from '@lixpi/constants'
import {
    chartCatalog,
    chartExamples,
} from '@lixpi/constants/chart-catalog'
import { chartExampleDetails } from '@lixpi/constants/chart-example-details'
import {
    type CompositionManifest,
} from '@lixpi/svg-shapes-library/compositions'
import {
    DOCUMENT_TYPE,
    HeadlessProseMirrorEngine,
    createCoreDocumentKindRegistry,
} from '@lixpi/prosemirror'
import { validateJsonSchemaValue } from '../../../shared/capability-json-schema.ts'
import { CapabilityModuleCatalog } from '../../../backend/capability-module.ts'
import { createWorkspaceCanvasModule } from './index.ts'
import {
    CanvasAgentOperations,
    validateCanvasCompositionChanges,
} from './canvas-agent-operations.ts'
import { createCanvasAgentTools } from './canvas-agent-tools.ts'
import {
    createChartCatalogTool,
    searchChartCatalog,
    type ChartRegistrySource,
} from './chart-agent-catalog.ts'
import {
    createCanvasDocumentContent,
    prepareCanvasDocumentStep,
    validateDocumentChartSources,
} from './canvas-agent-documents.ts'
import {
    type CanvasAgentSession,
} from './canvas-agent-ports.ts'

vi.mock('@lixpi/debug-tools', async importOriginal => ({
    ...await importOriginal<typeof import('@lixpi/debug-tools')>(),
    warn: vi.fn(),
}))

const fixture = () => {
    const signal = new AbortController().signal
    const state: CanvasState = {
        viewport: {
            x: 200,
            y: 100,
            zoom: 2,
        },
        nodes: [{
            type: 'document',
            nodeId: 'a',
            assetId: 'asset-a',
            position: {
                x: 100,
                y: 200,
            },
            dimensions: {
                width: 400,
                height: 350,
            },
        }, {
            type: 'document',
            nodeId: 'b',
            assetId: 'asset-b',
            parentId: 'a',
            position: {
                x: 40,
                y: 10,
            },
            dimensions: {
                width: 20,
                height: 60,
            },
        }],
        edges: [{
            edgeId: 'edge-a',
            sourceNodeId: 'a',
            targetNodeId: 'b',
        }],
    }
    const snapshot: CanvasCollaborationSnapshot = {
        workspaceId: 'workspace',
        actorId: 'agent',
        canvasRevision: 12,
        revision: 18,
        canvasState: state,
        actors: [{
            actorId: 'agent',
            kind: 'agent',
            name: 'Agent',
            camera: {
                x: 5,
                y: 10,
                zoom: 0.5,
            },
        }],
        ownership: [],
        queue: [],
    }
    const session: CanvasAgentSession = {
        requestId: 'tool-call',
        preparePublicMedia: vi.fn(),
        signal,
        inspect: vi.fn(async () => snapshot),
        updatePresence: vi.fn(async (presence: CanvasCollaborationPresence) => ({
            ...snapshot,
            actors: snapshot.actors.map(actor => ({
                ...actor,
                ...presence,
            })),
        })),
        follow: vi.fn(async followingActorId => ({
            ...snapshot,
            actors: snapshot.actors.map(actor => ({
                ...actor,
                followingActorId,
            })),
        })),
        acquire: vi.fn(async target => ({
            target,
            actorId: 'agent',
            leaseId: `lease-${target}`,
        })),
        release: vi.fn(async () => {}),
        commit: vi.fn(async () => ({
            ...snapshot,
            canvasRevision: 13,
        })),
        createDocument: vi.fn(async () => {}),
        prepareManagedRemoval: vi.fn(async () => undefined),
        attachAsset: vi.fn(async () => {}),
        detachAsset: vi.fn(async () => {}),
        replaceAsset: vi.fn(async () => {}),
        readAsset: vi.fn(async assetId => ({
            assetId,
            title: assetId,
            revision: 1,
            documents: {},
        })),
        renameAsset: vi.fn(),
        readDocument: vi.fn(),
        editDocument: vi.fn(),
    }

    return {
        operations: new CanvasAgentOperations(session),
        session,
        snapshot,
    }
}

describe('canvas agent operations', () => {
    it('reads a passage from an unselected connected document and rejects a changed version', async () => {
        const {
            operations,
            session,
        } = fixture()
        const document = {
            doc: createCanvasDocumentContent('First\nSecond\nThird'),
            version: 7,
        }
        vi.mocked(session.readDocument).mockResolvedValue(document)

        const passage = await operations.readDocument('b', 'content', {
            start: 1,
            count: 1,
        })

        expect(session.readDocument).toHaveBeenCalledWith('asset-b', 'content')
        expect(passage).toEqual({
            version: 7,
            start: 1,
            blocks: [{
                type: 'paragraph',
                content: [{
                    type: 'text',
                    text: 'Second',
                }],
            }],
            totalBlocks: 3,
            nextStart: 2,
        })
        await expect(operations.readDocument('b', 'content', {
            start: 2,
            count: 1,
            expectedVersion: 6,
        })).rejects.toThrow('CANVAS_DOCUMENT_VERSION_CONFLICT')
        await expect(operations.readDocument('b', 'content')).resolves.toEqual(document)
    })

    it('reports one viewer per person with their active device while retaining independent actors', async () => {
        const {
            operations,
            snapshot,
        } = fixture()
        snapshot.actors.push(
            {
                actorId: 'tab-earlier',
                kind: 'human',
                name: 'Person',
                viewerId: 'viewer-person',
                lastActiveAt: 4,
            },
            {
                actorId: 'tab-active',
                kind: 'human',
                name: 'Person',
                viewerId: 'viewer-person',
                lastActiveAt: 7,
            },
            {
                actorId: 'tab-other',
                kind: 'human',
                name: 'Other',
                viewerId: 'viewer-other',
            },
        )

        await expect(operations.inspect()).resolves.toMatchObject({
            viewers: [
                {
                    viewerId: 'viewer-person',
                    actorId: 'tab-active',
                    name: 'Person',
                },
                {
                    viewerId: 'viewer-other',
                    actorId: 'tab-other',
                    name: 'Other',
                },
            ],
            actors: snapshot.actors,
        })
    })

    it('moves the independent actor camera to the world position of a nested node', async () => {
        const {
            operations,
            session,
        } = fixture()

        await operations.navigate({
            focusNodeId: 'b',
            zoom: 4,
        })

        expect(session.updatePresence).toHaveBeenCalledExactlyOnceWith({
            camera: {
                x: 150,
                y: 240,
                zoom: 4,
            },
        })
        expect(session.commit).not.toHaveBeenCalled()
    })

    it('places imported media through the same membership transaction as existing Assets', async () => {
        const {
            operations,
            session,
        } = fixture()
        vi.mocked(session.preparePublicMedia).mockResolvedValue({ asset: {
            assetId: 'imported',
            documents: {},
            media: {
                kind: 'video',
                aspectRatio: 2,
            },
        } })
        const position = {
            x: 30,
            y: 700,
        }
        await operations.importMedia('https://media.example/clip.mp4', { position })

        expect(session.attachAsset).toHaveBeenCalledWith(expect.objectContaining({
            node: expect.objectContaining({
                type: 'video',
                assetId: 'imported',
                position,
            }),
        }))
        expect(session.createDocument).not.toHaveBeenCalled()
    })

    it('rejects an overlapping remote import before the staged asset can persist', async () => {
        const {
            operations,
            session,
        } = fixture()
        const create = vi.fn()
        vi.mocked(session.preparePublicMedia).mockResolvedValue({
            asset: {
                assetId: 'fresh-video',
                documents: {},
                media: { kind: 'video' },
            },
            create,
        })

        await expect(operations.importMedia('https://media.example/clip.mp4', {
            position: {
                x: 100,
                y: 200,
            },
        })).rejects.toThrow('CANVAS_LAYOUT_CONFLICT')
        expect(create).not.toHaveBeenCalled()
        expect(session.attachAsset).not.toHaveBeenCalled()
        expect(session.commit).not.toHaveBeenCalled()

        await operations.importMedia('https://media.example/clip.mp4', { position: {
            x: 600,
            y: 700,
        } })
        expect(create).toHaveBeenCalledOnce()
        expect(session.attachAsset).not.toHaveBeenCalled()
    })

    it('opens an edge menu using a connection identity', async () => {
        const {
            operations,
            session,
        } = fixture()
        const menu = {
            kind: 'edge',
            edgeId: 'edge-a',
        }

        await operations.presence({ menu })

        expect(session.updatePresence).toHaveBeenCalledExactlyOnceWith({ menu })
    })

    it('preserves a reparented node’s world position while committing with its lease', async () => {
        const {
            operations,
            session,
            snapshot,
        } = fixture()
        snapshot.canvasState!.nodes[1]!.position.x = 440

        await operations.editGeometry([{
            nodeId: 'b',
            parentId: null,
        }])

        expect(session.commit).toHaveBeenCalledExactlyOnceWith(
            12,
            { nodes: [expect.objectContaining({
                nodeId: 'b',
                position: {
                    x: 540,
                    y: 210,
                },
            })] },
            [{
                target: 'node:b',
                actorId: 'agent',
                leaseId: 'lease-node:b',
            }],
        )
        expect(session.release).toHaveBeenCalledOnce()
        expect(session.updatePresence).toHaveBeenLastCalledWith({ geometry: [] })
    })

    it('releases acquired targets when human ownership invalidates the commit', async () => {
        const {
            operations,
            session,
        } = fixture()
        vi.mocked(session.commit).mockRejectedValueOnce(new Error('CANVAS_LEASE_LOST'))

        await expect(operations.editGeometry([
            {
                nodeId: 'b',
                offset: {
                    x: 15,
                    y: 5,
                },
            },
            {
                nodeId: 'a',
                dimensions: {
                    width: 450,
                    height: 350,
                },
            },
        ])).rejects.toThrow('CANVAS_LEASE_LOST')

        expect(vi.mocked(session.acquire).mock.calls).toEqual([['node:a'], ['node:b']])
        expect(session.release).toHaveBeenCalledTimes(2)
    })

    it('plans generated-output deletion before the asset removal path', async () => {
        const {
            operations,
            session,
        } = fixture()
        const execute = vi.fn(async () => true)
        vi.mocked(session.prepareManagedRemoval).mockResolvedValue({
            targets: ['node:generated'],
            execute,
        })

        await operations.remove('a')

        expect(session.acquire).toHaveBeenCalledWith('node:generated')
        expect(execute).toHaveBeenCalledOnce()
        expect(session.detachAsset).not.toHaveBeenCalled()
    })

    it('tells the model to keep requested content in the reply unless a canvas result is needed', () => {
        const { session } = fixture()
        const description = createCanvasAgentTools(async () => session).find(tool => tool.name === 'create_canvas_node')?.description ?? ''

        for (const guidance of [
            'when the person asks for a canvas result or the active workflow needs a shared placement',
            'deliver requested content in the conversation reply',
        ])
            expect(description.includes(guidance), `create_canvas_node description should contain: ${guidance}`).toBe(true)
    })

    it('uses tool schemas that reject mismatched placement and document branches', () => {
        const { session } = fixture()
        const tools = createCanvasAgentTools(async () => session)
        const place = tools.find(tool => tool.name === 'create_canvas_node')
        const edit = tools.find(tool => tool.name === 'edit_canvas_document')

        expect(validateJsonSchemaValue(place?.schema, {
            kind: 'document',
            title: 'Story',
        }).valid).toBe(true)
        expect(validateJsonSchemaValue(place?.schema, {
            kind: 'asset',
            assetId: 'asset-a',
            title: 'Story',
        }).valid).toBe(false)
        expect(validateJsonSchemaValue(edit?.schema, {
            nodeId: 'a',
            role: 'content',
            expectedVersion: 2,
            edit: {
                from: 1,
                to: 1,
                text: 'Start',
            },
        }).valid).toBe(true)
    })
})

// =============================================================================
// CONNECTION REVISIONS
// =============================================================================

describe('canvas agent connection revisions', () => {
    const connection = {
        action: 'connect',
        sourceNodeId: 'a',
        targetNodeId: 'b',
    } as const

    it('commits six independent connections that all start with the same canvas revision', async () => {
        const {
            session,
            snapshot,
        } = fixture()
        const initial = snapshot.canvasState!
        const targets = Array.from({ length: 6 }, (_, index) => `target-${index + 1}`)
        let latest = {
            ...snapshot,
            canvasState: {
                ...initial,
                nodes: [...initial.nodes, ...targets.map(nodeId => ({
                    ...initial.nodes[0]!,
                    nodeId,
                }))],
            },
        }
        const ready = Promise.withResolvers<void>()
        let initialAttempts = 0
        const inspect = vi.fn(async () => latest)
        const commit = vi.fn<CanvasAgentSession['commit']>(async (revision, changes, leases) => {
            if (initialAttempts < targets.length) {
                initialAttempts++

                if (initialAttempts === targets.length)
                    ready.resolve()

                await ready.promise
            }

            if (revision !== latest.canvasRevision)
                throw new Error('STALE_CANVAS_STATE')

            const edges = changes.edges!
            expect(leases).toEqual([expect.objectContaining({ target: `edge:${edges[0]!.edgeId}` })])
            latest = {
                ...latest,
                canvasRevision: latest.canvasRevision + 1,
                canvasState: {
                    ...latest.canvasState,
                    edges: [...latest.canvasState.edges, ...edges],
                },
            }

            return latest
        })

        const results = await Promise.all(targets.map(targetNodeId => new CanvasAgentOperations({
            ...session,
            requestId: targetNodeId,
            inspect,
            commit,
        }).editConnection({
            ...connection,
            targetNodeId,
        })))

        const persisted = latest.canvasState.edges
        expect(persisted.slice(0, initial.edges.length)).toEqual(initial.edges)
        expect(persisted.slice(initial.edges.length).map(edge => edge.targetNodeId).sort()).toEqual(targets)
        expect(new Set(persisted.map(edge => edge.edgeId)).size).toBe(persisted.length)
        expect(results).toEqual(expect.arrayContaining(targets.map(
            targetNodeId => expect.objectContaining({ edge: expect.objectContaining({ targetNodeId }) }),
        )))
        expect(commit.mock.calls.slice(0, targets.length).map(([revision]) => revision)).toEqual(targets.map(() => snapshot.canvasRevision))
        expect(commit.mock.calls.length).toBeGreaterThanOrEqual(targets.length * 2 - 1)
        expect(session.acquire).toHaveBeenCalledTimes(targets.length)
        expect(session.release).toHaveBeenCalledTimes(targets.length)

        for (const edge of persisted.slice(initial.edges.length)) {
            const lease = expect.objectContaining({ target: `edge:${edge.edgeId}` })
            const attempts = commit.mock.calls.filter(([, changes]) => changes.edges?.[0]?.targetNodeId === edge.targetNodeId)

            for (const [, changes, leases] of attempts) {
                expect(changes.edges?.[0]?.edgeId).toBe(edge.edgeId)
                expect(leases).toEqual([lease])
            }

            expect(session.release).toHaveBeenCalledWith(lease)
        }
    })

    it('saves no connector appearance even when the tool schema is bypassed', async () => {
        const {
            operations,
            session,
            snapshot,
        } = fixture()
        const appearance = {
            marker: 'none',
            markerSize: 4,
            strokeWidth: 8,
            style: { markerSize: 4 },
        }
        await operations.editConnection({
            ...connection,
            ...appearance,
        })
        await operations.editConnection({
            action: 'update',
            edgeId: snapshot.canvasState!.edges[0]!.edgeId,
            pathType: 'orthogonal',
            ...appearance,
        })
        const saved = vi.mocked(session.commit).mock.calls.map(([, changes]) => changes.edges![0]!)
        expect(saved).toHaveLength(2)

        for (const edge of saved)
            expect(Object.keys(edge).filter(key => Object.hasOwn(appearance, key))).toEqual([])
    })

    it('revalidates the endpoints against the new graph after a stale commit', async () => {
        const {
            operations,
            session,
            snapshot,
        } = fixture()
        vi.mocked(session.inspect).mockResolvedValueOnce(snapshot).mockResolvedValueOnce({
            ...snapshot,
            canvasRevision: snapshot.canvasRevision + 1,
            canvasState: {
                ...snapshot.canvasState!,
                nodes: snapshot.canvasState!.nodes.filter(node => node.nodeId !== 'b'),
                edges: [],
            },
        })
        vi.mocked(session.commit).mockRejectedValueOnce(new Error('STALE_CANVAS_STATE'))

        await expect(operations.editConnection(connection)).rejects.toThrow('CANVAS_NODE_NOT_FOUND')
        expect(session.inspect).toHaveBeenCalledTimes(2)
        expect(session.commit).toHaveBeenCalledOnce()
        expect(session.release).toHaveBeenCalledOnce()
    })

    it('stops after eight stale commit attempts and releases the original lease', async () => {
        const {
            operations,
            session,
        } = fixture()
        const stale = new Error('STALE_CANVAS_STATE')
        vi.mocked(session.commit).mockRejectedValue(stale)

        await expect(operations.editConnection(connection)).rejects.toBe(stale)
        expect(session.inspect).toHaveBeenCalledTimes(8)
        expect(session.commit).toHaveBeenCalledTimes(8)
        expect(session.acquire).toHaveBeenCalledOnce()
        expect(session.release).toHaveBeenCalledOnce()
    })

    it.each([
        'CANVAS_LEASE_LOST',
        'WORKSPACE_ACCESS_DENIED',
    ])('propagates %s without retrying', async code => {
        const {
            operations,
            session,
        } = fixture()
        const error = new Error(code)
        vi.mocked(session.commit).mockRejectedValueOnce(error)

        await expect(operations.editConnection(connection)).rejects.toBe(error)
        expect(session.inspect).toHaveBeenCalledOnce()
        expect(session.commit).toHaveBeenCalledOnce()
        expect(session.release).toHaveBeenCalledOnce()
    })

    it('releases the edge when the session is cancelled before a retry', async () => {
        const { session } = fixture()
        const controller = new AbortController()
        session.signal = controller.signal
        const cancellation = new Error('Cancelled')
        vi.mocked(session.commit).mockImplementationOnce(async () => {
            controller.abort(cancellation)

            throw new Error('STALE_CANVAS_STATE')
        })

        await expect(new CanvasAgentOperations(session).editConnection(connection)).rejects.toBe(cancellation)
        expect(session.inspect).toHaveBeenCalledOnce()
        expect(session.commit).toHaveBeenCalledOnce()
        expect(session.release).toHaveBeenCalledOnce()
    })
})

// =============================================================================
// SHAPE NODES AND THE NODE TYPE CATALOG
// =============================================================================

describe('canvas agent shape nodes', () => {
    const shapeTool = (name: string) => {
        const { session } = fixture()

        return createCanvasAgentTools(async () => session).find(tool => tool.name === name)
    }

    it('creates a configured shape node through one graph commit without a document Asset', async () => {
        const {
            operations,
            session,
        } = fixture()
        const position = {
            x: -200,
            y: 60,
        }

        const result = await operations.place(
            { position },
            { shape: {
                shape: 'ellipse',
                style: {
                    fill: '#336699',
                    border: null,
                },
                text: 'Label',
            } },
        )

        const node = {
            nodeId: expect.stringMatching(/^node-/),
            type: 'shape',
            shape: 'ellipse',
            style: {
                fill: '#336699',
                border: null,
            },
            text: 'Label',
            position,
            dimensions: {
                width: 160,
                height: 160,
            },
        }
        expect(session.commit).toHaveBeenCalledExactlyOnceWith(
            12,
            { nodes: [node] },
            [expect.objectContaining({ target: expect.stringMatching(/^node:node-/) })],
        )
        expect(session.createDocument).not.toHaveBeenCalled()
        expect(session.attachAsset).not.toHaveBeenCalled()
        expect(result).toMatchObject({
            node,
            revision: 13,
        })
        expect(result).not.toHaveProperty('assetId')
    })

    it('rechecks explicit shape placement against the latest graph after a concurrent create', async () => {
        const {
            operations,
            session,
            snapshot,
        } = fixture()
        const requested = {
            x: 300,
            y: 240,
        }
        const resolved = {
            x: 384,
            y: 240,
        }
        const output = {
            nodeId: 'output',
            type: 'shape' as const,
            shape: 'rectangle' as const,
            style: {},
            position: {
                x: 0,
                y: 240,
            },
            dimensions: {
                width: 320,
                height: 70,
            },
        }
        const latest = {
            ...snapshot,
            canvasRevision: 13,
            canvasState: {
                ...snapshot.canvasState!,
                nodes: [output],
            },
        }
        vi.mocked(session.inspect).mockResolvedValueOnce({
            ...snapshot,
            canvasState: {
                ...snapshot.canvasState!,
                nodes: [],
                edges: [],
            },
        })
            .mockResolvedValueOnce(latest)
        vi.mocked(session.commit).mockRejectedValueOnce(new Error('STALE_CANVAS_STATE'))

        await expect(operations.place(
            {
                position: requested,
                dimensions: {
                    width: 240,
                    height: 70,
                },
            },
            { shape: {
                shape: 'rectangle',
                style: {},
                text: 'Add to Storage',
            } },
        )).rejects.toMatchObject({
            message: 'CANVAS_LAYOUT_CONFLICT',
            feedback: {
                revision: 13,
                suggestions: [expect.objectContaining({ position: resolved })],
            },
        })

        const commits = vi.mocked(session.commit).mock.calls
        expect(commits.map(([revision, changes]) => [revision, changes.nodes?.[0]?.position])).toEqual([
            [12, requested],
        ])
        expect(session.acquire).toHaveBeenCalledOnce()
        expect(session.release).toHaveBeenCalledOnce()
    })

    it('rejects an overlapping position even when a legacy request sets avoidOverlap false', async () => {
        const {
            operations,
            session,
        } = fixture()
        const position = {
            x: 100,
            y: 200,
        }

        await expect(operations.place(
            {
                position,
                avoidOverlap: false,
            },
            { shape: {
                shape: 'rectangle',
                style: {},
            } },
        )).rejects.toThrow('CANVAS_LAYOUT_CONFLICT')
        expect(session.commit).not.toHaveBeenCalled()
    })

    it('rejects shape configuration that the canvas cannot store', async () => {
        const { operations } = fixture()

        await expect(operations.place({}, { shape: {
            shape: 'rectangle',
            style: { fill: 'url(https://example.invalid/a.png)' },
        } })).rejects.toThrow('INVALID_CANVAS_SHAPE')
    })

    it('duplicates a shape by copying its configuration', async () => {
        const {
            operations,
            session,
            snapshot,
        } = fixture()
        snapshot.canvasState!.nodes.push({
            nodeId: 'shape-a',
            type: 'shape',
            shape: 'rectangle',
            style: { radius: 4 },
            text: 'Copy me',
            position: {
                x: 0,
                y: 0,
            },
            dimensions: {
                width: 90,
                height: 30,
            },
        })

        await operations.place(
            {
                position: {
                    x: 200,
                    y: 0,
                },
            },
            { sourceNodeId: 'shape-a' },
        )

        expect(vi.mocked(session.commit).mock.calls[0]![1]).toEqual({ nodes: [expect.objectContaining({
            type: 'shape',
            shape: 'rectangle',
            style: { radius: 4 },
            text: 'Copy me',
            dimensions: {
                width: 90,
                height: 30,
            },
        })] })
        expect(session.readAsset).not.toHaveBeenCalled()
    })

    it('configures a shape, merging style fields and removing cleared parts', async () => {
        const {
            operations,
            session,
            snapshot,
        } = fixture()
        snapshot.canvasState!.nodes.push({
            nodeId: 'shape-a',
            type: 'shape',
            shape: 'rectangle',
            style: {
                fill: '#ffffff',
                radius: 4,
            },
            text: 'Old',
            textColor: '#000000',
            position: {
                x: 0,
                y: 0,
            },
            dimensions: {
                width: 90,
                height: 30,
            },
        })

        await operations.configure('shape-a', {
            shape: 'ellipse',
            style: {
                fill: null,
                shadow: {
                    offsetX: 0,
                    offsetY: 2,
                    blur: 6,
                    spread: 0,
                    color: '#00000040',
                },
            },
            text: null,
        })

        expect(session.commit).toHaveBeenCalledExactlyOnceWith(
            12,
            { nodes: [{
                nodeId: 'shape-a',
                type: 'shape',
                shape: 'ellipse',
                style: {
                    fill: null,
                    radius: 4,
                    shadow: {
                        offsetX: 0,
                        offsetY: 2,
                        blur: 6,
                        spread: 0,
                        color: '#00000040',
                    },
                },
                textColor: '#000000',
                position: {
                    x: 0,
                    y: 0,
                },
                dimensions: {
                    width: 90,
                    height: 30,
                },
            }] },
            [expect.objectContaining({ target: 'node:shape-a' })],
        )
    })

    it('returns the current shape when a configuration retry reuses its commit receipt', async () => {
        const {
            operations,
            session,
            snapshot,
        } = fixture()
        const shape = {
            nodeId: 'shape-a',
            type: 'shape' as const,
            shape: 'rectangle' as const,
            style: { fill: '#123456' },
            text: 'Current text',
            position: {
                x: 0,
                y: 0,
            },
            dimensions: {
                width: 90,
                height: 30,
            },
        }
        snapshot.canvasState!.nodes.push(shape)
        vi.mocked(session.commit).mockResolvedValueOnce(snapshot)

        await expect(operations.configure('shape-a', { text: 'Original edit' })).resolves.toMatchObject({
            nodeId: 'shape-a',
            node: shape,
            revision: snapshot.canvasRevision,
        })
    })

    it('reports that an Asset node has no configuration', async () => {
        const {
            operations,
            session,
        } = fixture()

        await expect(operations.configure('a', { text: 'Label' })).rejects.toThrow('CANVAS_NODE_NOT_CONFIGURABLE')
        expect(session.commit).not.toHaveBeenCalled()
    })

    it('accepts shape creation and configuration through the tool schemas', () => {
        const create = shapeTool('create_canvas_node')
        const configure = shapeTool('configure_canvas_node')

        expect(validateJsonSchemaValue(create?.schema, {
            kind: 'shape',
            shape: 'rectangle',
            style: {
                fill: null,
                radius: 12,
                border: {
                    width: 2,
                    style: 'dashed',
                    color: '#123456',
                },
            },
            text: 'Label',
        }).valid).toBe(true)
        expect(validateJsonSchemaValue(create?.schema, {
            kind: 'shape',
            shape: 'circle',
        }).valid).toBe(false)
        expect(validateJsonSchemaValue(create?.schema, {
            kind: 'shape',
            shape: 'rectangle',
            style: { fill: 'red' },
        }).valid).toBe(false)
        expect(validateJsonSchemaValue(configure?.schema, {
            nodeId: 'shape-a',
            style: { shadow: null },
            text: null,
        }).valid).toBe(true)
    })

    it('names the kinds that accept a field and the field a kind rejects', () => {
        const schema = shapeTool('create_canvas_node')!.schema as {
            properties: Record<string, {
                description?: string
                enum?: string[]
            }>
        }
        const position = {
            x: 0,
            y: 0,
        }

        expect(schema.properties.kind!.enum).toEqual(['document', 'shape', 'asset', 'duplicate', 'chart', 'composition'])
        expect(schema.properties.title!.description).toBe('Only for kind document.')
        expect(schema.properties.text!.description).toMatch(/^Only for kind shape\./)
        expect(schema.properties.textColor!.description).toContain('top level alongside text and style')
        expect(schema.properties.position!.description).toBeUndefined()

        for (const valid of [
            {
                kind: 'document',
                title: 'Story',
                content: 'Text',
            },
            {
                kind: 'shape',
                shape: 'rectangle',
                text: 'Label',
                style: { fill: '#4A90E2' },
                textColor: '#FFFFFF',
            },
            {
                kind: 'asset',
                assetId: 'asset-a',
            },
            {
                kind: 'duplicate',
                sourceNodeId: 'a',
            },
        ])
            expect(validateJsonSchemaValue(schema, {
                ...valid,
                position,
            })).toEqual({ valid: true })

        for (const [value, issue] of [
            [{
                kind: 'shape',
                shape: 'rectangle',
                title: 'Label',
            }, '$.title: additional property is not allowed'],
            [{
                kind: 'asset',
                assetId: 'asset-a',
                title: 'Label',
            }, '$.title: additional property is not allowed'],
            [{
                kind: 'duplicate',
                sourceNodeId: 'a',
                title: 'Label',
            }, '$.title: additional property is not allowed'],
            [{ kind: 'document' }, '$.title: required property is missing'],
            [{
                kind: 'shape',
                shape: 'rectangle',
                style: { border: 'none' },
            }, '$.style.border: expected object or null, received string'],
            [{
                kind: 'shape',
                shape: 'rectangle',
                style: {
                    fill: '#2563eb',
                    textColor: '#ffffff',
                },
            }, '$.style.textColor: additional property is not allowed'],
            [{ title: 'Story' }, '$.kind: required property is missing'],
            [{ kind: 'circle' }, '$.kind: value is not in enum'],
        ] as const) {
            const result = validateJsonSchemaValue(schema, value)

            expect(result.valid ? [] : result.errors).toContainEqual(expect.stringContaining(issue))
        }
    })

    it('lists every stored node type with how it is placed and configured', async () => {
        const list = shapeTool('list_canvas_node_types')
        const result = await list!.execute({}, {} as never) as {
            status: string
            data: { nodeTypes: Array<{
                type: string
                assetBacked: boolean
                creation: Array<{
                    tool: string
                    kind?: string
                }>
                configuration?: {
                    tool: string
                    schema: object
                }
            }> }
        }
        const byType = new Map(
            result.data.nodeTypes.map(entry => [entry.type, entry]),
        )

        expect(result.status).toBe('completed')
        expect([...byType.keys()]).toEqual([...CANVAS_NODE_TYPES])
        expect(byType.get('shape')).toMatchObject({
            assetBacked: false,
            creation: expect.arrayContaining([{
                tool: 'create_canvas_node',
                kind: 'shape',
            }]),
            configuration: { tool: 'configure_canvas_node' },
        })
        expect(byType.get('document')?.creation).toContainEqual({
            tool: 'create_canvas_node',
            kind: 'document',
        })
        expect(byType.get('branchLine')?.creation).toEqual([])
        expect(validateJsonSchemaValue(byType.get('shape')!.configuration!.schema, {
            style: { shadow: null },
            textColor: null,
        }).valid).toBe(true)
    })
})

describe('composition canvas references', () => {
    const manifest: CompositionManifest = {
        schemaVersion: 1,
        pin: {
            entryId: 'fixture/service',
            revision: 1,
        },
        name: 'Service',
        description: 'Service fixture',
        requires: {
            primitives: ['text'],
            capabilities: [],
        },
        configuration: { label: {
            type: 'string',
            required: true,
        } },
        ports: [
            {
                id: 'emit',
                direction: 'output',
                dataType: 'example/dataset',
            },
            {
                id: 'receive',
                direction: 'input',
                dataType: 'example/dataset',
            },
            {
                id: 'other',
                direction: 'input',
                dataType: 'example/compute',
            },
        ],
        dependencies: [],
        layout: {
            type: 'text',
            role: 'title',
            value: {
                bind: 'configuration',
                name: 'label',
            },
        },
        examples: [],
    }
    const node = (id: string, x: number): CompositionCanvasNode => ({
        nodeId: id,
        type: 'composition',
        composition: {
            pin: manifest.pin,
            configuration: { label: id },
            deploymentId: 'deployment',
        },
        position: {
            x,
            y: 0,
        },
        dimensions: {
            width: 100,
            height: 100,
        },
    })
    const empty = {
        viewport: {
            x: 0,
            y: 0,
            zoom: 1,
        },
        nodes: [],
        edges: [],
    }

    it('discovers and places a second registry entry through the ordinary agent placement tool', async () => {
        const {
            session,
            operations,
            snapshot,
        } = fixture()
        const custom = {
            ...manifest,
            pin: {
                entryId: 'fixture/second',
                revision: 2,
            },
        }
        const authorizeDeployment = vi.fn(async () => {})
        session.compositions = {
            list: async () => [manifest, custom],
            resolve: async pin => pin.entryId === custom.pin.entryId ? custom : manifest,
            authorizeDeployment,
        }
        const initial = {
            ...snapshot,
            canvasState: empty,
        }
        vi.mocked(session.inspect).mockResolvedValue(initial)
        expect(await operations.listNodeTypes()).toMatchObject({ compositions: [manifest, custom] })
        expect(await operations.getComposition(custom.pin)).toEqual(custom)

        const result = await operations.place({ position: {
            x: 0,
            y: 0,
        } }, {
            composition: {
                pin: custom.pin,
                configuration: { label: 'one' },
                deploymentId: 'existing',
            },
        }) as { node: CompositionCanvasNode }

        expect(result.node.composition).toEqual({
            pin: custom.pin,
            configuration: { label: 'one' },
            deploymentId: 'existing',
        })
        expect(session.createDocument).not.toHaveBeenCalled()
        expect(session.attachAsset).not.toHaveBeenCalled()

        session.requestId = 'duplicate-composition'
        vi.mocked(session.inspect).mockResolvedValue({
            ...snapshot,
            canvasState: {
                ...empty,
                nodes: [result.node],
            },
        })
        const duplicate = await operations.place({ position: {
            x: 500,
            y: 0,
        } }, { sourceNodeId: result.node.nodeId }) as { node: CompositionCanvasNode }

        expect(duplicate.node.nodeId).not.toBe(result.node.nodeId)
        expect(duplicate.node.composition).toEqual(result.node.composition)
    })

    it('places an authorized exact pin, preserves separate configuration and checks logical connections', async () => {
        const authorizeDeployment = vi.fn(async () => {})
        const access = {
            list: async () => [manifest],
            resolve: async () => manifest,
            authorizeDeployment,
        }
        const graph: CanvasState = {
            ...empty,
            nodes: [node('a', 0), node('b', 200)],
            edges: [{
                edgeId: 'edge',
                sourceNodeId: 'a',
                targetNodeId: 'b',
                sourcePortId: 'emit',
                targetPortId: 'receive',
            }],
        }

        await expect(validateCanvasCompositionChanges(empty, graph, access)).resolves.toBeUndefined()
        expect(authorizeDeployment).toHaveBeenCalledTimes(2)
        await expect(validateCanvasCompositionChanges(empty, {
            ...graph,
            edges: [{
                ...graph.edges[0]!,
                targetPortId: 'other',
            }],
        }, access)).rejects.toThrow('CANVAS_COMPOSITION_PORT_INCOMPATIBLE')
        await expect(validateCanvasCompositionChanges(empty, {
            ...graph,
            edges: [...graph.edges, {
                ...graph.edges[0]!,
                edgeId: 'duplicate',
            }],
        }, access)).rejects.toThrow('CANVAS_COMPOSITION_PORT_INCOMPATIBLE')
        await expect(validateCanvasCompositionChanges(empty, graph, {
            ...access,
            authorizeDeployment: undefined,
        })).rejects.toThrow('CANVAS_COMPOSITION_DEPLOYMENT_UNAVAILABLE')

        const persisted = JSON.stringify(graph)
        const reload = JSON.parse(persisted) as CanvasState
        const unavailable = {
            ...access,
            resolve: vi.fn(async () => { throw new Error('Unavailable') }),
        }
        await expect(validateCanvasCompositionChanges(graph, reload, unavailable)).resolves.toBeUndefined()
        expect(unavailable.resolve).not.toHaveBeenCalled()
        expect(reload).toEqual(graph)
    })

    it('requires server review and a policy fence before an agent can upgrade a pinned visual placement', async () => {
        const {
            session,
            operations,
            snapshot,
        } = fixture()
        const candidate = {
            ...manifest,
            pin: {
                ...manifest.pin,
                revision: 2,
            },
        }
        const previous = node('a', 0)
        previous.composition.deploymentId = undefined
        vi.mocked(session.inspect).mockResolvedValue({
            ...snapshot,
            canvasState: {
                ...empty,
                nodes: [previous],
            },
        })
        const authorizeUpgrade = vi.fn(async () => {})
        session.compositions = {
            list: async () => [candidate],
            resolve: async pin => pin.revision === 1 ? manifest : candidate,
            authorizeUpgrade,
        }

        await expect(operations.configure(previous.nodeId, { pin: candidate.pin })).rejects.toThrow('CANVAS_COMPOSITION_UPGRADE_REVIEW_REQUIRED')
        expect(session.commit).not.toHaveBeenCalled()

        session.compositions.setUpgradePolicyRevision = vi.fn()
        await operations.configure(previous.nodeId, { pin: candidate.pin })
        expect(authorizeUpgrade).toHaveBeenCalledWith(expect.objectContaining({
            current: manifest.pin,
            candidate: candidate.pin,
            nodeId: previous.nodeId,
        }))
        expect(session.commit).toHaveBeenCalledOnce()
    })

    it('repairs an unavailable revision only through an explicit authorized replacement with bindings retained', async () => {
        const {
            session,
            operations,
            snapshot,
        } = fixture()
        const old = node('a', 0)
        old.composition.deploymentId = undefined
        old.composition.pin = {
            entryId: 'fixture/missing',
            revision: 1,
        }
        const receiver = node('b', 300)
        receiver.composition.deploymentId = undefined
        const graph: CanvasState = {
            ...empty,
            nodes: [old, receiver],
            edges: [{
                edgeId: 'edge',
                sourceNodeId: 'a',
                targetNodeId: 'b',
                sourcePortId: 'emit',
                targetPortId: 'receive',
            }],
        }
        const repaired: CanvasState = {
            ...graph,
            nodes: [{
                ...old,
                composition: {
                    pin: manifest.pin,
                    configuration: { label: 'replacement' },
                },
            }, receiver],
        }
        const authorizeUpgrade = vi.fn(async () => {})
        session.compositions = {
            list: async () => [manifest],
            resolve: async pin => {
                if (pin.entryId !== manifest.pin.entryId)
                    throw new Error('Unavailable')

                return manifest
            },
            authorizeUpgrade,
            setUpgradePolicyRevision: vi.fn(),
        }

        await expect(validateCanvasCompositionChanges(graph, repaired, session.compositions)).rejects.toThrow('Unavailable')
        await expect(validateCanvasCompositionChanges(graph, repaired, session.compositions, ['a'])).resolves.toBeUndefined()
        await expect(validateCanvasCompositionChanges(graph, {
            ...repaired,
            edges: [],
        }, session.compositions, ['a'])).rejects.toThrow('INVALID_CANVAS_COMPOSITION_REPAIR')
        vi.mocked(session.inspect).mockResolvedValue({
            ...snapshot,
            canvasState: graph,
        })

        await operations.configure('a', {
            repair: true,
            pin: manifest.pin,
            configuration: { label: 'replacement' },
        })
        expect(authorizeUpgrade).toHaveBeenCalledWith(expect.objectContaining({
            repair: true,
            candidate: manifest.pin,
        }))
        expect(session.commit).toHaveBeenCalledWith(snapshot.canvasRevision, expect.objectContaining({ compositionRepairNodeIds: ['a'] }), expect.any(Array))
    })

    it('rejects mismatched payload schemas even if two producers declare the same named port type', async () => {
        const publisher: CompositionManifest = {
            ...manifest,
            dataTypes: { 'example/dataset': {
                type: 'integer',
                minimum: 1,
            } },
        }
        const subscriber: CompositionManifest = {
            ...manifest,
            pin: {
                entryId: 'fixture/consumer',
                revision: 1,
            },
            dataTypes: { 'example/dataset': {
                type: 'number',
                minimum: 0,
            } },
        }
        const receiver = node('b', 200)
        receiver.composition.pin = subscriber.pin
        const graph: CanvasState = {
            ...empty,
            nodes: [node('a', 0), receiver],
            edges: [{
                edgeId: 'typed',
                sourceNodeId: 'a',
                targetNodeId: 'b',
                sourcePortId: 'emit',
                targetPortId: 'receive',
            }],
        }
        const access = (target: CompositionManifest) => ({
            list: async () => [publisher, target],
            resolve: async (pin: CompositionManifest['pin']) => pin.entryId === target.pin.entryId ? target : publisher,
            authorizeDeployment: async () => {},
        })

        await expect(validateCanvasCompositionChanges(empty, graph, access(subscriber))).resolves.toBeUndefined()
        await expect(validateCanvasCompositionChanges(empty, graph, access({
            ...subscriber,
            dataTypes: { 'example/dataset': {
                type: 'number',
                minimum: 5,
            } },
        }))).rejects.toThrow('CANVAS_COMPOSITION_PORT_INCOMPATIBLE')
        await expect(validateCanvasCompositionChanges(empty, graph, access({
            ...subscriber,
            dataTypes: { 'example/dataset': { type: 'string' } },
        }))).rejects.toThrow('CANVAS_COMPOSITION_PORT_INCOMPATIBLE')
        await expect(validateCanvasCompositionChanges(empty, graph, access({
            ...subscriber,
            dataTypes: undefined,
        }))).rejects.toThrow('CANVAS_COMPOSITION_PORT_INCOMPATIBLE')
    })
})

describe('canvas agent layout safeguards', () => {
    const shape = (nodeId: string, x: number, y: number, width = 100, height = 70): ShapeCanvasNode => ({
        nodeId,
        type: 'shape',
        shape: 'rectangle',
        style: {},
        position: {
            x,
            y,
        },
        dimensions: {
            width,
            height,
        },
    })

    it('reports the measured overlap from the failed detail placement without saving it', async () => {
        const {
            session,
            snapshot,
        } = fixture()
        snapshot.canvasState!.nodes = [shape('dependency', -50, 150, 220, 70)]
        snapshot.canvasState!.edges = []
        const create = createCanvasAgentTools(async () => session).find(tool => tool.name === 'create_canvas_node')!

        const result = await create.execute({
            kind: 'shape',
            shape: 'rectangle',
            position: {
                x: -54,
                y: 130,
            },
            dimensions: {
                width: 240,
                height: 90,
            },
        }, {} as never)

        expect(result).toMatchObject({
            status: 'error',
            error: {
                code: 'CANVAS_LAYOUT_CONFLICT',
                recoverable: true,
                layout: {
                    revision: snapshot.canvasRevision,
                    violations: [{
                        nodeIds: expect.arrayContaining(['dependency']),
                        intersection: {
                            width: 220,
                            height: 70,
                        },
                    }],
                    suggestions: [expect.objectContaining({ bounds: expect.any(Object) })],
                },
            },
        })
        expect(session.commit).not.toHaveBeenCalled()
    })

    it('rejects a batch when moving an ancestor would overlap an unrelated node with its child', async () => {
        const {
            operations,
            session,
            snapshot,
        } = fixture()
        snapshot.canvasState!.nodes = [
            shape('parent', 0, 0),
            {
                ...shape('child', 200, 0),
                parentId: 'parent',
            },
            shape('external', 400, 0),
        ]
        snapshot.canvasState!.edges = []

        await expect(operations.editGeometry([{
            nodeId: 'parent',
            position: {
                x: 200,
                y: 0,
            },
        }])).rejects.toMatchObject({
            feedback: { violations: [expect.objectContaining({ nodeIds: ['child', 'external'] })] },
        })
        expect(session.updatePresence).not.toHaveBeenCalled()
        expect(session.commit).not.toHaveBeenCalled()
    })

    it('repairs a saved overlap only through an identical, current preview', async () => {
        const {
            operations,
            session,
            snapshot,
        } = fixture()
        snapshot.canvasState!.nodes = [shape('first', 0, 0), shape('second', 40, 0), shape('outside', 0, 300)]
        snapshot.canvasState!.edges = []
        const spec = {
            nodeIds: ['first', 'second'],
            operation: 'arrange' as const,
            columns: 2,
            gap: 50,
        }
        const assumed = await operations.previewLayout(spec) as {
            previewId: string
            revision: number
            canApply: boolean
        }
        expect(assumed.canApply).toBe(true)
        expect(session.commit).not.toHaveBeenCalled()
        await expect(operations.applyLayout({
            ...spec,
            gap: 51,
        }, assumed.revision, assumed.previewId)).rejects.toThrow('CANVAS_LAYOUT_PREVIEW_MISMATCH')
        await expect(operations.applyLayout(spec, assumed.revision - 1, assumed.previewId)).rejects.toThrow('CANVAS_LAYOUT_PREVIEW_STALE')
        expect(session.commit).not.toHaveBeenCalled()

        await expect(operations.applyLayout(spec, assumed.revision, assumed.previewId)).resolves.toMatchObject({
            layout: {
                complete: true,
                overlapCount: 0,
                revision: 13,
            },
            nodes: [{
                nodeId: 'first',
                position: {
                    x: 0,
                    y: 0,
                },
            }, {
                nodeId: 'second',
                position: {
                    x: 150,
                    y: 0,
                },
            }],
        })
        expect(session.commit).toHaveBeenCalledOnce()
    })

    it('rejects a placement when the proposal creates a newly blocked authoritative connector', async () => {
        const {
            operations,
            session,
            snapshot,
        } = fixture()
        snapshot.canvasState!.nodes = [shape('from', 0, 0), shape('to', 500, 0)]
        snapshot.canvasState!.edges = [{
            edgeId: 'edge',
            sourceNodeId: 'from',
            targetNodeId: 'to',
        }]
        session.assessRoutes = state => ({
            referenceZooms: [1],
            blocked: state.nodes.length === 3 ? [{
                edgeId: 'edge',
                zoom: 1,
                authoritative: true,
            }] : [],
            crossingCount: 2,
            crossings: [],
            routes: [],
            unverifiedCount: 0,
            unverifiedEdgeIds: [],
        })

        await expect(operations.place({ position: {
            x: 250,
            y: 0,
        } }, { shape: {
            shape: 'rectangle',
            style: {},
        } })).rejects.toMatchObject({
            feedback: {
                violationCount: 1,
                blockedRouteViolations: [{
                    edgeId: 'edge',
                    zoom: 1,
                    authoritative: true,
                }],
            },
        })
        expect(session.commit).not.toHaveBeenCalled()
    })
})

// A registry holding the generated definitions plus one preset that exists only
// in the registry, at two revisions.
const chartRegistry = () => {
    const base = chartCatalog[0]!
    const template = (
        id: string,
        revision: number,
        entry: typeof base,
    ): ChartTemplateDefinition => ({
        ...entry,
        id,
        revision,
        instructions: `Instructions for ${id}`,
        useCases: [entry.description],
        interpretation: `Read ${id} from left to right.`,
    })
    const preset = {
        ...base,
        name: 'Quarterly forecast',
        description: 'Compare a forecast with actual results.',
    }
    const current = [
        ...chartCatalog.map(entry => template(entry.kind, 1, entry)),
        {
            ...template('forecast-line', 2, preset),
            style: { smooth: true },
        },
    ]
    const templates = [...current, template('forecast-line', 1, preset)]
    const examples: ChartExampleDefinition[] = chartExamples.map(entry => ({
        ...entry,
        ...chartExampleDetails[entry.id]!,
        revision: 1,
        interpretation: `Read ${entry.id} by category.`,
    }))
    const find = <Entry extends {
        id: string
        revision: number
    }>(
        entries: readonly Entry[],
        id: string,
        revision: number,
    ): Entry => {
        const entry = entries.find(item => item.id === id && item.revision === revision)

        if (!entry)
            throw new Error('Not found')

        return structuredClone(entry)
    }

    return {
        index: vi.fn<ChartRegistrySource['index']>(async () => ({
            templates: current.map(entry => ({
                id: entry.id,
                revision: entry.revision,
                kind: entry.kind,
                name: entry.name,
                description: entry.description,
            })),
            examples: examples.map(entry => ({
                id: entry.id,
                name: entry.name,
                category: entry.category,
                revision: entry.revision,
                guidance: entry.guidance,
                url: entry.url,
            })),
        })),
        template: vi.fn<ChartRegistrySource['template']>(async (id, revision) => find(templates, id, revision)),
        example: vi.fn<ChartRegistrySource['example']>(async (id, revision) => find(examples, id, revision)),
    }
}

const chartTool = (registry?: ChartRegistrySource) => {
    const tool = createChartCatalogTool(registry)

    if (
        tool.kind !== 'tool'
        || !('execute' in tool)
    )
        throw new Error('Expected executable chart tool')

    return {
        schema: tool.schema,
        read: async (input: Record<string, unknown>) => await tool.execute(input, {} as never),
    }
}

describe('canvas agent chart tools', () => {
    const chart = chartCatalog[0]!.sample

    afterEach(() => {
        vi.unstubAllEnvs()
        vi.unstubAllGlobals()
    })

    it('publishes an inspect-only chart catalog tool for built-in and native agent sessions', async () => {
        const { session } = fixture()
        const catalog = new CapabilityModuleCatalog()
        catalog.registerModule(
            createWorkspaceCanvasModule(
                async () => session,
                {
                    storeResource: vi.fn(),
                    seedBuiltInCapability: vi.fn(),
                },
                undefined,
                undefined,
                undefined,
                undefined,
                undefined,
                undefined,
                undefined,
                chartRegistry(),
            ),
        )
        const entry = catalog.createAgentRegistry().get('search_chart_catalog')

        expect(entry).toMatchObject({
            kind: 'tool',
            externalSession: true,
            intent: 'inspect',
            operationFamilies: [],
            owner: {
                kind: 'module',
                moduleId: 'workspace-canvas',
            },
        })

        if (
            entry?.kind !== 'tool'
            || !('execute' in entry)
        )
            throw new Error('Expected executable chart tool')

        expect(await entry.execute({
            query: 'line',
            limit: 1,
        }, {} as never)).toMatchObject({
            status: 'completed',
            data: {
                templates: expect.arrayContaining([expect.objectContaining({ id: 'line' })]),
                examples: expect.any(Array),
            },
        })
        expect(session.inspect).not.toHaveBeenCalled()
    })

    it('searches templates and pages examples from the registry index alone', async () => {
        const registry = chartRegistry()
        const index = await registry.index()
        const first = searchChartCatalog(index, '', 0, 1)
        const second = searchChartCatalog(index, '', first.nextOffset!, 1)

        expect(first.templates).toEqual(index.templates)
        expect(first.totalExamples).toBe(index.examples.length)
        expect(first.examples[0]!.id).not.toBe(second.examples[0]!.id)
        expect(searchChartCatalog(index, 'histogram', 0, 1).examples[0]!.id).toBe('bar-histogram')

        await chartTool(registry).read({ query: 'line' })
        expect(registry.template).not.toHaveBeenCalled()
        expect(registry.example).not.toHaveBeenCalled()
    })

    it('finds an example by its published keywords and leaves them out of the results', async () => {
        const index = await chartRegistry().index()
        const example = index.examples.find(entry => entry.id === 'boxplot-light-velocity')!
        const published = {
            ...index,
            examples: index.examples.map(entry => entry === example ? {
                ...entry,
                keywords: 'michelson experiment',
            } : entry),
        }

        expect(searchChartCatalog(index, 'Michelson', 0, 10).totalExamples).toBe(0)
        const [found] = searchChartCatalog(published, 'the Michelson experiment', 0, 10).examples
        expect(found).toStrictEqual(example)
    })

    it('reads the live index on every search', async () => {
        const registry = chartRegistry()
        const tool = chartTool(registry)
        const index = await registry.index()
        const added = {
            ...index.templates[0]!,
            id: 'published-later',
            name: 'Published later',
        }

        expect(await tool.read({ query: 'published-later' })).toMatchObject({ data: { templates: [] } })
        registry.index.mockResolvedValue({
            ...index,
            templates: [...index.templates, added],
        })
        expect(await tool.read({ query: 'published-later' })).toMatchObject({ data: { templates: [added] } })
    })

    it('returns one example in full by ID', async () => {
        const registry = chartRegistry()
        const tool = chartTool(registry)

        expect(validateJsonSchemaValue(tool.schema, { exampleId: 'bar-histogram' }).valid).toBe(true)
        expect(await tool.read({ exampleId: 'bar-histogram' })).toEqual({
            status: 'completed',
            data: { example: await registry.example('bar-histogram', 1) },
        })
    })

    it('pins the current or requested template revision in the returned sample', async () => {
        const tool = chartTool(chartRegistry())

        expect(validateJsonSchemaValue(tool.schema, {
            templateId: 'forecast-line',
            revision: 1,
        }).valid).toBe(true)

        for (const [input, revision] of [
            [{ templateId: 'forecast-line' }, 2],
            [{
                templateId: 'forecast-line',
                revision: 1,
            }, 1],
        ] as const)
            expect(await tool.read(input)).toMatchObject({
                status: 'completed',
                data: { template: {
                    id: 'forecast-line',
                    revision,
                    instructions: 'Instructions for forecast-line',
                    sample: {
                        kind: chart.kind,
                        definition: {
                            id: 'forecast-line',
                            revision,
                        },
                    },
                } },
            })
    })

    it('reports unknown IDs and registry failures as recoverable errors', async () => {
        const registry = chartRegistry()
        const tool = chartTool(registry)
        const expectError = async (
            input: Record<string, unknown>,
            code: string,
        ) => expect(await tool.read(input)).toMatchObject({
            status: 'error',
            error: {
                code,
                recoverable: true,
            },
        })

        for (const id of ['missing', 'constructor']) {
            await expectError({ exampleId: id }, 'CHART_EXAMPLE_NOT_FOUND')
            await expectError({ templateId: id }, 'CHART_TEMPLATE_NOT_FOUND')
        }

        await expectError({
            templateId: 'forecast-line',
            revision: 9,
        }, 'CHART_REGISTRY_UNAVAILABLE')
        registry.index.mockRejectedValue(new Error('offline'))
        await expectError({ query: 'line' }, 'CHART_REGISTRY_UNAVAILABLE')
    })

    it('requests the configured registry when none is injected', async () => {
        const request = vi.fn(async (
            _input: string | URL | Request,
            _init?: RequestInit,
        ) => new Response(null, { status: 503 }))
        vi.stubEnv('COMPOSITION_CATALOG_URL', 'http://charts.example/')
        vi.stubGlobal('fetch', request)

        expect(await chartTool().read({ query: 'line' })).toMatchObject({
            status: 'error',
            error: { code: 'CHART_REGISTRY_UNAVAILABLE' },
        })
        expect(request).toHaveBeenCalled()
        const [input, init] = request.mock.calls[0]!
        const url = input instanceof Request ? input.url : input.toString()

        expect(url.startsWith('http://charts.example/compositions/charts/')).toBe(true)
        expect(init?.signal).toBeInstanceOf(AbortSignal)
    })

    it('uses a retrieved template with new data on the canvas, in a document and in a reply', async () => {
        const {
            operations,
            session,
        } = fixture()
        const result = await chartTool(chartRegistry()).read({ templateId: 'forecast-line' }) as {
            data: { template: ChartTemplateDefinition }
        }
        const spec = {
            ...result.data.template.sample,
            title: 'Actual revenue',
            columns: ['Quarter', 'Revenue'],
            rows: [['Q1', 12], ['Q2', 18]],
        }
        const tools = createCanvasAgentTools(async () => session)
        const schemaOf = (name: string) => tools.find(tool => tool.name === name)!.schema

        expect(spec.definition).toEqual({
            id: 'forecast-line',
            revision: 2,
        })
        expect(validateJsonSchemaValue(schemaOf('create_canvas_node'), {
            kind: 'chart',
            chart: spec,
        }).valid).toBe(true)
        expect(validateJsonSchemaValue(schemaOf('configure_canvas_node'), {
            nodeId: 'chart',
            chart: spec,
        }).valid).toBe(true)
        expect(validateJsonSchemaValue(schemaOf('edit_canvas_document'), {
            nodeId: 'a',
            role: 'content',
            expectedVersion: 2,
            edit: {
                chart: spec,
                position: 0,
            },
        }).valid).toBe(true)

        const created = await operations.place(
            { position: {
                x: 800,
                y: 800,
            } },
            { chart: spec },
        )

        expect(created).toMatchObject({ node: { chart: spec } })

        const engine = new HeadlessProseMirrorEngine({
            registry: createCoreDocumentKindRegistry(),
            kindId: DOCUMENT_TYPE.ASSET_CONTENT,
            doc: createCanvasDocumentContent('alpha'),
            version: 2,
        })
        const prepared = prepareCanvasDocumentStep(
            engine,
            {
                chart: spec,
                position: engine.doc.content.size,
            },
        )

        expect(prepared?.after).toMatchObject({ content: [{ type: 'paragraph' }, {
            type: 'chart',
            attrs: { spec },
        }] })
        // Conversation replies store the fenced JSON through the same parser.
        const reply = JSON.stringify(spec)
        expect(parseChartSpec(JSON.parse(reply))).toEqual(spec)
    })

    it('rejects a malformed definition pin', () => {
        const create = createCanvasAgentTools(async () => fixture().session).find(tool => tool.name === 'create_canvas_node')!

        for (const definition of [{ id: 'line' }, {
            id: 'line',
            revision: 0,
        }, {
            id: 'line',
            revision: 1,
            url: 'https://example.com',
        }])
            expect(validateJsonSchemaValue(create.schema, {
                kind: 'chart',
                chart: {
                    ...chart,
                    definition,
                },
            }).valid).toBe(false)
    })

    it('creates and configures a chart through graph commits', async () => {
        const {
            operations,
            session,
            snapshot,
        } = fixture()
        const created = await operations.place(
            { position: {
                x: 800,
                y: 800,
            } },
            { chart },
        ) as { node: CanvasState['nodes'][number] }

        expect(created.node).toMatchObject({
            type: 'chart',
            chart,
        })
        expect(session.commit).toHaveBeenCalledExactlyOnceWith(
            12,
            { nodes: [created.node] },
            expect.any(Array),
        )
        expect(session.createDocument).not.toHaveBeenCalled()
        snapshot.canvasState!.nodes.push(created.node)

        const updated = {
            ...chart,
            title: 'Updated',
        }
        await operations.configure(
            created.node.nodeId,
            { chart: updated },
        )

        expect(session.commit).toHaveBeenLastCalledWith(
            12,
            { nodes: [expect.objectContaining({
                type: 'chart',
                chart: updated,
            })] },
            expect.any(Array),
        )
    })

    it('checks chart schema and rejects invalid data before committing', async () => {
        const {
            operations,
            session,
        } = fixture()
        const create = createCanvasAgentTools(async () => session).find(tool => tool.name === 'create_canvas_node')!

        expect(validateJsonSchemaValue(create.schema, {
            kind: 'chart',
            chart,
        }).valid).toBe(true)

        await expect(operations.place({}, { chart: {
            ...chart,
            columns: ['Invalid'],
        } })).rejects.toThrow('CANVAS_CHART_INVALID')
        expect(session.commit).not.toHaveBeenCalled()
    })
})

describe('canvas agent rich-text edits', () => {
    const document = () => new HeadlessProseMirrorEngine({
        registry: createCoreDocumentKindRegistry(),
        kindId: DOCUMENT_TYPE.ASSET_CONTENT,
        doc: createCanvasDocumentContent('alpha'),
        version: 2,
    })

    it('produces one ProseMirror step with the same resulting document', () => {
        const engine = document()
        const prepared = prepareCanvasDocumentStep(engine, {
            from: 1,
            to: 6,
            text: 'beta',
        })

        expect(prepared?.after).toEqual(createCanvasDocumentContent('beta'))
        expect(engine.applyStepJson(prepared!.step).version).toBe(3)
        expect(engine.snapshot()).toEqual(prepared?.after)
    })

    it('inserts a chart at the document block boundary', () => {
        const engine = document()
        const chart = chartCatalog[0]!.sample
        const prepared = prepareCanvasDocumentStep(
            engine,
            {
                chart,
                position: engine.doc.content.size,
            },
        )

        expect(prepared?.after).toEqual({
            type: 'doc',
            content: [
                {
                    type: 'paragraph',
                    content: [{
                        type: 'text',
                        text: 'alpha',
                    }],
                },
                {
                    type: 'chart',
                    attrs: { spec: chart },
                },
            ],
        })
        expect(engine.applyStepJson(prepared!.step).version).toBe(3)
        expect(engine.snapshot()).toEqual(prepared?.after)
    })

    it('requires new live document sources to resolve on the current canvas', () => {
        const engine = document()
        const chart = chartCatalog[0]!.sample
        const prepared = prepareCanvasDocumentStep(
            engine,
            {
                chart: {
                    ...chart,
                    source: { nodeId: 'chart-source' },
                },
                position: engine.doc.content.size,
            },
        )!

        expect(() => validateDocumentChartSources(prepared, [])).toThrow('CANVAS_CHART_SOURCE_NOT_FOUND')
        expect(() => validateDocumentChartSources(prepared, [{
            nodeId: 'chart-source',
            type: 'chart',
            chart,
            position: {
                x: 0,
                y: 0,
            },
            dimensions: {
                width: 480,
                height: 320,
            },
        }])).not.toThrow()
    })

    it('rejects an invalid document range before producing a step', () => {
        expect(() => prepareCanvasDocumentStep(document(), {
            from: 10,
            to: 20,
            text: 'beta',
        }))
            .toThrow('CANVAS_DOCUMENT_STEP_INVALID')
    })
})
