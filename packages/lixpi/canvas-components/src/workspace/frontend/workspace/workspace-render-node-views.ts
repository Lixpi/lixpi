import {
    type CanvasNode,
    type CanvasState,
} from '@lixpi/constants'
import {
    buildNodesById,
    computeWorldPosition,
} from '@lixpi/canvas-engine/shared'
import {
    type CanvasRenderAsset,
} from '@lixpi/capability-system/shared'
import {
    type CapabilityArtifactFrontendRegistry,
    type CapabilityArtifactSharedRegistry,
} from '@lixpi/capability-system/frontend'
import {
    type DocumentKindRegistry,
} from '@lixpi/prosemirror/shared/document-kind'
import {
    capabilityArtifactEditorView,
    editorDocumentViews,
    mountEditorDocument,
    type EditorServices,
} from '@lixpi/prosemirror/frontend/editor'
import {
    OperationStatusNode,
    WorkspaceCapabilityNode,
    WorkspaceDocumentNodes,
    WorkspaceDomNodes,
    WorkspaceNodeShells,
    type WorkspaceDomNodeView,
} from '../nodes/index.ts'
import {
    type WorkspaceRenderReferences,
} from './workspace-render-references.ts'
import { createWorkspaceRenderBranchMarkers } from './workspace-render-branch-markers.ts'
import {
    type WorkspaceCanvasHost,
} from './workspace-canvas-host.ts'

export type WorkspaceRenderNodeViewsOptions = {
    document: Document
    state: CanvasState
    assets: CanvasRenderAsset[]
    settings: WorkspaceCanvasHost['settings']
    zoom: number
    references: WorkspaceRenderReferences
    registry: DocumentKindRegistry
    services: EditorServices
    capabilities: {
        frontend: CapabilityArtifactFrontendRegistry
        shared: CapabilityArtifactSharedRegistry
        ensureStyles: (document: Document) => void
    }
    onError: (error: unknown) => void
}

// Uses the production workspace node shells and node factories with frozen,
// read-only asset and editor ports. Missing content is an explicit failure.
export class WorkspaceRenderNodeViews {
    private readonly shells: WorkspaceNodeShells
    private readonly documents: WorkspaceDocumentNodes
    private readonly nodes: WorkspaceDomNodes
    private readonly assets: Map<string, CanvasRenderAsset>
    private readonly branchMarkers: ReturnType<typeof createWorkspaceRenderBranchMarkers>
    private readonly pending = new Set<Promise<unknown>>()
    private readonly failures: unknown[] = []

    constructor(private readonly options: WorkspaceRenderNodeViewsOptions) {
        this.assets = new Map(
            options.assets.map(item => [item.asset.assetId, item]),
        )
        this.shells = new WorkspaceNodeShells({
            document: options.document,
            getBounds: node => ({
                ...computeWorldPosition(
                    node,
                    buildNodesById(options.state.nodes),
                ),
                ...node.dimensions,
            }),
            getLayer: () => 0,
            getZoom: () => options.zoom,
            getResizeSettings: () => ({
                ...options.settings.mediaNode.resizeHandle,
                useZoomCompensatedScaling: options.settings.mediaNode.useZoomCompensatedResizeHandleScaling,
            }),
            consumeSuppressedClick: () => false,
            select: () => {},
            toggleSelection: () => {},
            startDrag: () => {},
            startResize: () => {},
            onCreate: () => {},
            togglePlayback: () => {},
        })
        this.documents = new WorkspaceDocumentNodes(
            this.shells,
            {
                beginLoading: () => { throw new Error('CANVAS_RENDER_INPUT_UNAVAILABLE') },
                onError: error => this.fail(error),
                mountEditor: request => mountEditorDocument({
                    registry: options.registry,
                    definition: editorDocumentViews.assetContent!,
                    container: request.container,
                    document: request.document.content,
                    readOnly: true,
                    context: {
                        services: options.services,
                        promptReferences: {},
                    },
                }),
            },
        )
        this.branchMarkers = createWorkspaceRenderBranchMarkers({
            document: options.document,
            state: options.state,
            assets: this.assets,
            references: options.references,
            settings: options.settings,
            models: options.services.models.getModels(),
            shells: this.shells,
        })
        this.nodes = new WorkspaceDomNodes({
            shells: this.shells,
            readNodes: () => options.state.nodes,
            document: node => {
                const item = this.requireAsset(node.assetId)
                const content = item.documents.content

                if (!content)
                    throw new Error('CANVAS_RENDER_INPUT_UNAVAILABLE')

                return this.documents.create(
                    node,
                    {
                        documentId: node.assetId,
                        organizationId: item.asset.organizationId,
                        title: item.asset.title,
                        content: content.doc,
                        proseMirrorVersion: content.version,
                    },
                )
            },
            capability: node => {
                const item = this.requireAsset(node.assetId)

                if (!item.documents.capabilityArtifact)
                    throw new Error('CANVAS_RENDER_INPUT_UNAVAILABLE')

                return new WorkspaceCapabilityNode(
                    node,
                    this.shells,
                    {
                        beginLoading: () => { throw new Error('CANVAS_RENDER_INPUT_UNAVAILABLE') },
                        ensureStyles: options.capabilities.ensureStyles,
                        getAsset: assetId => this.assets.get(assetId)?.asset,
                        getDocument: assetId => this.assets.get(assetId)?.documents.capabilityArtifact,
                        refreshAsset: async assetId => this.requireAsset(assetId).asset,
                        ensureAssetsLoaded: async ids => {
                            const task = (async () => ids.map(id => this.requireAsset(id).asset))()
                            this.pending.add(task)

                            try {
                                return await task
                            } finally {
                                this.pending.delete(task)
                            }
                        },
                        getDefinitions: id => ({
                            frontend: options.capabilities.frontend.require(id),
                            shared: options.capabilities.shared.require(id),
                        }),
                        createAssetReferenceView: options.references.createAssetReferenceView,
                        mountEditor: request => {
                            const editor = mountEditorDocument({
                                registry: options.registry,
                                definition: capabilityArtifactEditorView(request.documentView),
                                container: request.container,
                                document: request.document,
                                readOnly: true,
                                context: {
                                    services: options.services,
                                    promptReferences: {},
                                },
                            })

                            return {
                                destroy: () => editor.destroy(),
                                updateDocument: document => editor.replaceDocument(document),
                            }
                        },
                        onHeightChange: () => {},
                        onError: error => this.fail(error),
                    },
                ).element
            },
            operation: node => new OperationStatusNode(
                node,
                this.shells,
                {
                    verify: async () => { throw new Error('CANVAS_RENDER_READ_ONLY') },
                    cancel: async () => { throw new Error('CANVAS_RENDER_READ_ONLY') },
                    edit: async () => { throw new Error('CANVAS_RENDER_READ_ONLY') },
                    dismissUpload: () => { throw new Error('CANVAS_RENDER_READ_ONLY') },
                },
            ).element,
            branch: this.branchMarkers.create,
            updateBranch: this.branchMarkers.sync,
        })
    }

    mountDom = (node: CanvasNode): WorkspaceDomNodeView => this.nodes.mount(node)

    async waitForContent(): Promise<void> {
        while (this.pending.size)
            await Promise.all([...this.pending])

        if (this.failures.length)
            throw new Error('CANVAS_RENDER_INPUT_UNAVAILABLE', { cause: this.failures[0] })
    }

    destroy(): void {
        this.branchMarkers.destroy()
        this.documents.destroy()
        this.shells.destroy()
    }

    private requireAsset(assetId: string): CanvasRenderAsset {
        const item = this.assets.get(assetId)

        if (!item)
            throw new Error('CANVAS_RENDER_INPUT_UNAVAILABLE')

        return item
    }

    private fail(error: unknown): void {
        this.failures.push(error)
        this.options.onError(error)
    }
}
