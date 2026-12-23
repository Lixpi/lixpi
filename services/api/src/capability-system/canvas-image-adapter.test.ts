import {
    beforeEach,
    describe,
    expect,
    it,
    vi,
} from 'vitest'
import {
    type Asset,
    type CanvasState,
} from '@lixpi/constants'
import {
    type CapabilityActionAuthorizationContext,
} from '@lixpi/capability-system/backend'
import {
    type CanvasRenderOutput,
} from '@lixpi/capability-system/workspace-canvas/render-contract'
import { AgentToolInvocation } from '../llm/agent/agent-tool-invocation.ts'
import { CanvasImageAdapter } from './canvas-image-adapter.ts'
import { CanvasRendererClient } from './canvas-renderer-client.ts'
import {
    CanvasToolScope,
    type CanvasToolExecution,
} from './canvas-tool-scope.ts'

const mocks = vi.hoisted(() => ({
    asset: vi.fn(),
    document: vi.fn(),
    workspace: vi.fn(),
    user: vi.fn(),
    publish: vi.fn(),
}))

vi.mock('../models/asset.ts', () => ({ default: { get: mocks.asset } }))
vi.mock('../models/ai-model.ts', () => ({ default: { listAiModels: vi.fn(async () => []) } }))
vi.mock('../models/user.ts', () => ({ default: { get: mocks.user } }))
vi.mock('../models/workspace.ts', () => ({ default: { getWorkspace: mocks.workspace } }))
vi.mock('../services/asset-document-service.ts', () => ({ default: { loadCurrentSnapshot: mocks.document } }))
vi.mock('../services/asset-requester-context.ts', () => ({
    getAssetRequesterContext: vi.fn(async (userId: string) => ({
        userId,
        workspaceIds: ['workspace', 'foreign'],
        editableWorkspaceIds: ['workspace'],
        organizationIds: ['org'],
    })),
}))
vi.mock('../llm/agent/agent-tool-images.ts', () => ({ AgentToolImages: class { readonly publish = mocks.publish } }))
vi.mock('./capability-artifacts.ts', () => ({ capabilityArtifactBackendRegistry: { get: vi.fn() } }))

const owner = {
    userId: 'owner',
    workspaceId: 'workspace',
    organizationId: 'org',
    conversationAssetId: 'chat',
}
const context: CapabilityActionAuthorizationContext = {
    ...owner,
    rootCapabilityId: 'view_canvas',
    runId: 'turn',
    origin: 'model',
    variant: {
        axis: 'request',
        variantKey: 'request',
    },
}
const canvasState: CanvasState = {
    viewport: {
        x: 0,
        y: 0,
        zoom: 1,
    },
    nodes: [
        {
            type: 'shape',
            nodeId: 'parent',
            shape: 'rectangle',
            style: {},
            position: {
                x: 100,
                y: 120,
            },
            dimensions: {
                width: 80,
                height: 80,
            },
        },
        {
            type: 'document',
            nodeId: 'child',
            assetId: 'document',
            parentId: 'parent',
            extent: 'parent',
            position: {
                x: 100,
                y: 5,
            },
            dimensions: {
                width: 32,
                height: 20,
            },
        },
    ],
    edges: [],
}
const savedWorkspace = {
    ...owner,
    canvasState,
    canvasStateUpdatedAt: 17,
}
const capture: Extract<CanvasRenderOutput, { status: 'rendered' }> = {
    status: 'rendered',
    bytes: Uint8Array.of(42),
    mimeType: 'image/png',
    canvasRevision: 17,
    bounds: {
        x: 199,
        y: 124,
        width: 34,
        height: 22,
    },
    width: 34,
    height: 22,
    complete: true,
    diagnostics: [],
}
const asset = (assetId: string, content = false): Asset => ({
    ...owner,
    assetId,
    scope: 'workspace',
    scopeOwnerId: owner.workspaceId,
    revision: 5,
    states: { lifecycle: 'active' },
    documents: content ? { content: { byteSize: 120 } } : {},
}) as unknown as Asset
const documentRef = (assetId: string) => ({
    type: 'doc',
    content: [{
        type: 'image',
        attrs: { assetId },
    }],
})

const scope = (options: Partial<CanvasToolExecution> = {}): CanvasToolExecution => ({
    owner: {
        job: owner,
        ownerId: 'invocation',
        abort: new AbortController(),
        fences: async () => [],
    },
    continuationEpoch: 1,
    createdAssetIds: new Set(),
    turn: { fragment: {
        type: 'paragraph',
        content: [{
            type: 'text',
            text: 'Inspect the canvas',
        }],
    } },
    assertReadTargets: vi.fn(async () => {}),
    assertMutationTargets: vi.fn(),
    ...options,
})

const adapter = new CanvasImageAdapter(new CanvasRendererClient('/tmp/test-canvas-renderer.sock'))

beforeEach(() => {
    vi.resetAllMocks()
    mocks.workspace.mockResolvedValue(savedWorkspace)
    mocks.user.mockResolvedValue({ preferences: { appearance: 'light' } })
    mocks.document.mockImplementation(async ({ assetId }: Asset) => ({
        version: 6,
        doc: assetId === 'document' ? documentRef('embedded') : documentRef('nested'),
    }))
    mocks.asset.mockImplementation(async ({ assetId }: { assetId: string }) => asset(assetId, assetId !== 'nested'))
    mocks.publish.mockResolvedValue('capture')
})

describe('API canvas image snapshots', () => {
    it('selects the actual parent-relative renderer bounds even outside connector extent', async () => {
        await CanvasToolScope.run(scope(), async () => {
            const graph = await (await adapter.access(context)).readGraph()

            expect(graph.projectedBounds.get('child')).toEqual({
                x: 200,
                y: 125,
                width: 32,
                height: 20,
            })
            expect(graph.canvasState).toBe(canvasState)
        })
    })

    it('reauthorizes the complete embedded Asset chain and publishes its version receipt', async () => {
        const current = scope()

        await CanvasToolScope.run(current, async () => await AgentToolInvocation.run('call', async () => {
            const session = await adapter.access(context)
            await session.readGraph()
            const assets = await session.readAssets(['document'])

            expect(assets.map(item => item.asset.assetId)).toEqual(['document', 'embedded', 'nested'])
            expect(current.assertReadTargets).toHaveBeenNthCalledWith(1, ['document'])
            expect(current.assertReadTargets).toHaveBeenNthCalledWith(2, ['embedded'])
            expect(current.assertReadTargets).toHaveBeenNthCalledWith(3, ['nested'])
            expect(mocks.asset).toHaveBeenCalledWith(expect.objectContaining({
                assetId: 'nested',
                requester: expect.objectContaining({ workspaceIds: ['workspace'] }),
            }))

            await expect(session.publish(capture, assets)).resolves.toMatchObject({
                captureId: 'capture',
                canvasRevision: 17,
                assetVersions: [
                    {
                        assetId: 'document',
                        revision: 5,
                        documents: { content: 6 },
                    },
                    {
                        assetId: 'embedded',
                        revision: 5,
                        documents: { content: 6 },
                    },
                    {
                        assetId: 'nested',
                        revision: 5,
                        documents: {},
                    },
                ],
            })
            expect(mocks.publish).toHaveBeenCalledExactlyOnceWith(expect.any(Object), 'call', capture, ['document', 'embedded', 'nested'], 'context')
        }))
    })

    it('stops before fetching a nested Asset denied by the turn context', async () => {
        const assertReadTargets = vi.fn(async (assetIds: readonly string[]) => {
            if (assetIds.includes('embedded'))
                throw new Error('Outside context')
        })

        await CanvasToolScope.run(scope({ assertReadTargets }), async () => {
            const session = await adapter.access(context)

            await expect(session.readAssets(['document'])).rejects.toThrow('CANVAS_RENDER_INPUT_UNAVAILABLE')
            expect(mocks.asset).toHaveBeenCalledTimes(1)
            expect(mocks.asset).toHaveBeenCalledWith(expect.objectContaining({ assetId: 'document' }))
            expect(mocks.publish).not.toHaveBeenCalled()
        })
    })

    it.each(['canvas', 'asset', 'document'] as const)('rejects a changed %s revision before publishing the image', async source => {
        await CanvasToolScope.run(scope(), async () => {
            const session = await adapter.access(context)
            await session.readGraph()
            const assets = await session.readAssets(['document'])

            if (source === 'canvas')
                mocks.workspace.mockResolvedValueOnce({
                    ...savedWorkspace,
                    canvasStateUpdatedAt: 18,
                })
            else if (source === 'asset')
                mocks.asset.mockResolvedValueOnce({
                    ...asset('document', true),
                    revision: 6,
                })
            else
                mocks.document.mockResolvedValueOnce({
                    version: 7,
                    doc: documentRef('embedded'),
                })

            await expect(session.publish(capture, assets)).rejects.toThrow('STALE_CANVAS_STATE')
            expect(mocks.publish).not.toHaveBeenCalled()
        })
    })

    it('loads exact chart revisions from the trusted catalog and leaves out unavailable ones', async () => {
        const definition = {
            id: 'brand-trend',
            revision: 2,
            kind: 'line',
            name: 'Brand trend',
            description: 'Shows changes over time.',
            data: 'A date and one numeric series.',
            sample: {
                kind: 'line',
                title: 'Orders',
                columns: ['Month', 'Orders'],
                rows: [['Jan', 2]],
            },
            instructions: 'Draw a line chart of orders by month.',
            useCases: ['Follow orders.'],
            interpretation: 'Follow the line from left to right.',
            style: { smooth: true },
        }
        const definitionUrl = 'http://charts.example/compositions/charts/templates/brand-trend/2.json'
        const request = vi.fn<typeof fetch>(async input => String(input) === definitionUrl
            ? Response.json({
                ...definition,
                script: 'alert(1)',
            })
            : new Response(null, { status: 404 }))
        const warning = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
        vi.stubEnv('COMPOSITION_CATALOG_URL', 'http://charts.example/')
        vi.stubGlobal('fetch', request)

        try {
            await CanvasToolScope.run(scope(), async () => {
                const session = await new CanvasImageAdapter(
                    new CanvasRendererClient('/tmp/test-canvas-renderer.sock'),
                ).access(context)

                await expect(session.readCharts([
                    {
                        id: 'brand-trend',
                        revision: 2,
                    },
                    {
                        id: 'missing',
                        revision: 1,
                    },
                ])).resolves.toEqual([definition])
            })
            expect(request.mock.calls.map(([input]) => String(input))).toEqual([
                definitionUrl,
                'http://charts.example/compositions/charts/templates/missing/1.json',
            ])
            expect(warning).toHaveBeenCalledOnce()
        } finally {
            warning.mockRestore()
            vi.unstubAllEnvs()
            vi.unstubAllGlobals()
        }
    })

    it('rejects a text-only reasoning model before reading the canvas or any source', async () => {
        await CanvasToolScope.run(scope({ modelAcceptsImageInput: false }), async () => {
            await expect(adapter.access(context)).rejects.toThrow('AGENT_MODEL_IMAGE_UNSUPPORTED')
            expect(mocks.workspace).not.toHaveBeenCalled()
            expect(mocks.asset).not.toHaveBeenCalled()
            expect(mocks.publish).not.toHaveBeenCalled()
        })
    })
})
