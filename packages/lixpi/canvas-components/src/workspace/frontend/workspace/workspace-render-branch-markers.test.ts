// @vitest-environment happy-dom
import { afterEach, describe, expect, it } from 'vitest'
import { type CanvasRenderAsset } from '@lixpi/capability-system/workspace-canvas/render-contract'
import { type BranchForkCanvasNode, type CanvasState } from '@lixpi/constants'
import { createLixpiUiSettings } from '../settings/ui-settings.ts'
import { createWorkspaceRenderBranchMarkers } from './workspace-render-branch-markers.ts'
import { WorkspaceRenderReferences } from './workspace-render-references.ts'
import {
    type WorkspaceRenderEditorEnvironment,
} from './workspace-render-editor-services.ts'
import { WorkspaceNodeShells } from '../nodes/workspace-node-shells.ts'

const marker: BranchForkCanvasNode = {
    nodeId: 'fork',
    type: 'branchFork',
    branchId: 'branch',
    generationRequestId: 'generation',
    reasoningModelId: 'local-model',
    conversationAssetId: 'thread',
    position: {
        x: 0,
        y: 0,
    },
    dimensions: {
        width: 180,
        height: 60,
    },
    temporary: true,
}

const state: CanvasState = {
    viewport: {
        x: 0,
        y: 0,
        zoom: 1,
    },
    nodes: [marker],
    edges: [],
}

const thread = {
    type: 'doc',
    content: [{
        type: 'aiChatThread',
        attrs: { threadId: 'thread' },
        content: [{
            type: 'aiUserMessage',
            content: [{
                type: 'paragraph',
                content: [{
                    type: 'text',
                    text: 'Inspect ',
                }, {
                    type: 'prompt_reference',
                    attrs: {
                        referenceType: 'media',
                        assetId: 'frame',
                        mediaKind: 'image',
                        displayName: 'Frame',
                    },
                }],
            }],
        }],
    }],
}

const cleanup: Array<() => void> = []
afterEach(() => {
    for (const destroy of cleanup.splice(0).reverse())
        destroy()

    document.body.replaceChildren()
})

const fixture = (assets: Map<string, CanvasRenderAsset> = new Map()) => {
    const settings = createLixpiUiSettings()
    const shells = new WorkspaceNodeShells({
        document,
        getBounds: node => ({
            ...node.position,
            ...node.dimensions,
        }),
        getLayer: () => 0,
        getZoom: () => 1,
        getResizeSettings: () => ({
            ...settings.mediaNode.resizeHandle,
            useZoomCompensatedScaling: settings.mediaNode.useZoomCompensatedResizeHandleScaling,
        }),
        consumeSuppressedClick: () => false,
        select: () => {},
        toggleSelection: () => {},
        startDrag: () => {},
        startResize: () => {},
        onCreate: () => {},
        togglePlayback: () => {},
    })
    const references = new WorkspaceRenderReferences({
        document,
        state,
        assets: [...assets.values()],
        settings,
        environment: {
            mediaUrl: () => 'blob:canvas-rendered-preview',
            capabilities: { icon: () => '' },
        } as WorkspaceRenderEditorEnvironment,
        onError: () => {},
    })
    const views = createWorkspaceRenderBranchMarkers({
        document,
        state,
        assets,
        settings,
        models: [{
            model: 'local-model',
            shortTitle: 'Frozen model',
        }] as Parameters<typeof createWorkspaceRenderBranchMarkers>[0]['models'],
        shells,
        references,
    })
    cleanup.push(() => shells.destroy(), () => views.destroy())

    return views
}

describe('frozen workspace branch markers', () => {
    it('uses the shared branch shell, frozen prompt reference and model display metadata', () => {
        const asset = {
            asset: {
                assetId: 'thread',
                documents: {},
            },
            documents: { conversation: {
                doc: thread,
                version: 1,
            } },
        } as CanvasRenderAsset
        const frame = {
            asset: {
                assetId: 'frame',
                title: 'Frame',
                media: {
                    kind: 'image',
                    width: 20,
                    height: 10,
                },
            },
            documents: {},
        } as CanvasRenderAsset
        const views = fixture(new Map([
            ['thread', asset],
            ['frame', frame],
        ]))
        const element = views.create(marker)
        document.body.append(element)

        expect(element.classList.contains('workspace-branch-fork-node')).toBe(true)
        const content = element.querySelector('.workspace-branch-marker-content')
        expect(content?.textContent).toContain('Inspect')
        expect(content?.textContent).toContain('Frame')
        expect(content?.getAttribute('aria-label')).toContain('Reasoning: Frozen model')

        views.sync(marker, element)
        expect(element.querySelectorAll('.workspace-branch-marker-content')).toHaveLength(1)
        views.destroy()
        expect(element.querySelector('.workspace-branch-marker-content')).toBeNull()
    })

    it('fails closed when a branch references a conversation outside the supplied job', () => {
        const views = fixture()
        expect(() => views.create(marker)).toThrow('CANVAS_RENDER_INPUT_UNAVAILABLE')
    })
})
