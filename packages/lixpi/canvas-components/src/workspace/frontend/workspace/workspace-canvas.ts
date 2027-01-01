import {
    applyCanvasTheme,
    bindCanvasTheme,
    type CanvasTheme,
} from '@lixpi/canvas-components/theme'
import {
    resolveWorkspaceCanvasTheme,
    updateWorkspaceCanvasSettings,
} from './workspace-theme.ts'
import {
    type LoadingLayer,
} from '@lixpi/canvas-components/loading/layer'
import {
    type WorkspaceCanvasHost,
} from './workspace-canvas-host.ts'
import { WorkspaceConversationController } from './workspace-conversation-controller.ts'
import { WorkspaceConversationPanel } from './workspace-conversation-panel.ts'
import { WorkspaceWorkflowSelector } from './workspace-workflow-selector.ts'
import { WorkspaceConversationLayout } from './workspace-conversation-layout.ts'
import { WorkspaceBrowser } from './workspace-browser.ts'
import {
    workspaceCanvasScrollCapture,
    workspaceCanvasViewportOptions,
} from './workspace-canvas-viewport.ts'
import {
    type WorkspacePromptCatalog,
} from './workspace-canvas-editors.ts'
import {
    type WorkspaceCanvasDocument as Document,
    type WorkspaceCanvasConversation as AiChatThread,
} from './workspace-canvas-surface.ts'
import {
    type CanvasGenerationSubmitOptions,
} from '../../shared/generation/canvas-generation-submission.ts'
import { WorkspaceGenerationContext } from '../../shared/generation/workspace-generation-context.ts'
import {
    WorkspaceNodeDeletion,
    WorkspaceMediaTrackers,
    WorkspaceApiCanvasGeometry,
    WorkspaceGenerationSettlement,
    WorkspacePreflightMarkers,
    WorkspaceBranchMarkerHandoff,
    WorkspaceLineageProjection,
    WorkspaceGenerationPlacements,
    WorkspaceGeometry,
    WorkspaceConversationProjection,
    WorkspaceMediaOperationRecovery,
    WorkspaceMediaAnalysis,
    WorkspaceHistory,
    getBranchMarkerThreadId,
    WorkspaceReferenceProjection,
    WorkspaceBranchActivity,
    CanvasGenerationEvents,
    createPendingCanvasVisualCommit,
    getCanvasVisualSyncKey,
    getNodeStructureKey,
    updatePendingCanvasVisualCommitViewport,
    BranchCapabilityProgress,
    buildBranchMarkerProgress,
    getAiChatPanelState,
    setAiChatPanelState,
    type WorkspaceBranchMarkerSettlementOptions as BranchMarkerSettlementOptions,
    type PendingGeneratedImagePlacement,
    type BranchMarkerUiPhase,
    type GeneratedOutputCanvasNode,
    type GeneratedMediaRebalancePipeline,
    type BranchMarkerNode,
    type CanvasGeometry,
    type PendingCanvasVisualCommit,
} from '@lixpi/canvas-components/workspace/shared'
import {
    WorkspaceNodeGestures,
    CanvasConversationRun,
    WorkspaceConversationRuns,
    WorkspaceRightPanel,
} from '@lixpi/canvas-components/workspace'
import {
    defaultPanZoomConfig,
    createViewportBridge,
    type ViewportController,
    type ViewportBridge,
} from '@lixpi/canvas-engine/frontend/viewport'

import {
    CapabilityModulePromiseCache,
    createCanvasPromptReferenceRenderer,
} from '@lixpi/canvas-components/workspace/context'
import {
    Lifetime,
    createNodeLayerManager,
    lockCanvasScrollLayers,
    type CanvasConnectionControls,
    type CanvasScrollCapture,
} from '@lixpi/canvas-engine/frontend/runtime'
import {
    WorkspaceNodeShells,
    WorkspaceDomNodes,
    WorkspaceDocumentNodes,
    WorkspaceCapabilityNode,
    createBranchReferenceResolution,
    WORKSPACE_SHAPE_NODE_MIN_SIZE,
    type WorkspaceDocumentEditorOptions,
} from '@lixpi/canvas-components/workspace/nodes'
import {
    getAdaptiveBoundedZoomScalingOptions,
    scaleCanvasControlsToScreenForZoom,
    scaleCanvasControlsWorldSizeForZoom,
    type ViewportSnapshot as Viewport,
    type CanvasEngineRect as Rect,
} from '@lixpi/canvas-engine/shared'
import {
    LoadingStatus,
    type CanvasCollaborationActor,
    type CanvasCollaborationPresence,
    type CanvasState,
    type CanvasNode,
    type ImageCanvasNode,
    type VideoCanvasNode,
    type CapabilityArtifactCanvasNode,
    type OperationStatusCanvasNode,
    type BranchForkCanvasNode,
    type BranchLineCanvasNode,
    type WorkspaceEdge,
    type CanvasAiChatPanelState,
    type CanvasRightSidePanelMode,
    type CanvasGeometryUpdate,
    type CapabilityRunEvent,
    type ContentDescriptor,
    type WorkspaceContextResolution,
    type WorkspaceContextSelection,
    type MediaGenerationRunMeta,
    type AiInteractionMediaGenerationRequest,
    type MediaPromptReference,
} from '@lixpi/constants'
import { buildCanvasConversationModelPreferences } from '../../shared/composer/canvas-conversation-content.ts'
import {
    WorkspacePromptComposer,
    type AiPromptComposerSubmitData,
} from '@lixpi/canvas-components/workspace/composer'
import {
    type BranchMarkerConversationPreview,
} from '@lixpi/prosemirror/shared/thread-doc'
import { createArrowRightMarker } from '@lixpi/ui-kit/svg'

import { createDocumentHtml } from '@lixpi/ui-primitives/dom'

import {
    createMediaGenerationProgress,
    type MediaGenerationProgressInstance,
} from '@lixpi/canvas-components/workspace/progress'
import {
    WorkspaceOutputReview,
    WorkspaceAssetViews,
} from '@lixpi/canvas-components/workspace/review'

import {
    WorkspaceGenerationHandlers,
    createWorkspaceMediaLayer,
    WorkspaceVideoControls,
    WorkspaceOutputControls,
    WorkspaceGenerationVisuals,
    type WorkspaceMediaLayer,
    type SelectionColors,
} from '@lixpi/canvas-components/workspace/media'
import {
    createWorkspaceLoadingOutline,
    createWorkspaceLoadingLayer,
    getWorkspaceLoadingPresentation,
    WorkspaceNodeContentLoading,
    type WorkspaceLoadingOutlineInstance,
} from '@lixpi/canvas-components/workspace/loading'
import { WorkspaceCanvasLibraries } from './workspace-canvas-libraries.ts'
import { WorkspaceBranchMarkerModels } from './workspace-branch-marker-models.ts'
import { WorkspaceMediaGeometry } from './workspace-media-geometry.ts'
import { WorkspaceCanvasSelection } from './workspace-canvas-selection.ts'
import {
    type WorkspaceConnectionDrafts,
} from './workspace-canvas-collaboration.ts'
import { WorkspaceBranchMarkerGeneration } from './workspace-branch-marker-generation.ts'
import { WorkspaceOperationStatusNodes } from './workspace-operation-status-nodes.ts'
import { WorkspaceBranchMarkerPresentation } from './workspace-branch-marker-presentation.ts'
import { WorkspaceMediaReplacement } from './workspace-media-replacement.ts'
import { WorkspaceCanvasContext } from './workspace-canvas-context.ts'
import { WorkspaceBranchMarkerProjection } from './workspace-branch-marker-projection.ts'
import { WorkspaceGeneratedOutputDetails } from './workspace-generated-output-details.ts'
import { WorkspaceCanvasInteractions } from './workspace-canvas-interactions.ts'
import { applyWorkspaceCanvasTheme } from '../settings/canvas-theme.ts'
import { getWorkspaceRightPanelCssProperties } from './workspace-canvas-theme.ts'
import { WorkspaceCanvasRendering } from './workspace-canvas-rendering.ts'
import { destroyWorkspaceCanvasResources } from './workspace-canvas-cleanup.ts'
import { WorkspaceCanvasVisibility } from './workspace-canvas-visibility.ts'
import { WorkspaceCanvasAssets } from './workspace-canvas-assets.ts'
import { WorkspaceCanvasThreadState } from './workspace-canvas-thread-state.ts'
import {
    type DragStartOptions,
    type ResizeHandle,
    type WorkspaceCanvasInsertionStatePatch,
    type WorkspaceCanvasNodeInsertion,
    type WorkspaceCanvasOptions,
} from './workspace-canvas-contracts.ts'

export { type WorkspaceCanvasOptions } from './workspace-canvas-contracts.ts'
const NODE_DRAG_START_THRESHOLD_PX = 6
// Must match the `workspace-branch-marker-spin` animation duration in
// workspace-canvas.scss (0.8s). Used to phase-align recreated spinners to a
// shared rotation clock so the spinner never visibly restarts.
const GENERATED_IMAGE_COMPLETION_OUTLINE_FALLBACK_MS = 30000
export class LixpiWorkspaceCanvas {
    private readonly callbacks = new Lifetime()
    private readonly editors: WorkspaceCanvasHost['editors']
    private readonly paneEl
    private readonly html: ReturnType<typeof createDocumentHtml>
    private readonly window: Window
    private readonly viewportMount
    private readonly onViewportChange
    private readonly onCanvasStateChange
    private readonly onAuthoritativeCanvasStateChange
    private readonly onDocumentContentChange
    private readonly onAiChatThreadContentChange
    private readonly onAssetDetach
    private readonly onAssetAttach
    private rendererDestroyed
    private viewportEl: HTMLDivElement
    private workspaceId
    private readonly capabilityModuleCache
    private promptReferenceCatalogClient: WorkspacePromptCatalog | undefined
    private promptReferenceCatalogOrganizationId
    private promptReferenceCatalogWorkspaceId = ''
    private readonly getPromptReferenceCatalogClient
    private readonly debugLoggingEnabled
    private readonly selectionStyles
    private readonly mediaModelCircleSettings
    private readonly normalizedInitialCanvasState: CanvasState | null
    private readonly initialMediaAnalysisState
    private currentCanvasState: CanvasState | null
    private initialStaleMediaAnalysisReset
    private currentDocuments: Document[]
    private currentAiChatThreads: AiChatThread[]
    private panZoom: ViewportController | null
    private lastTransform: [number, number, number]
    private connectionManager: CanvasConnectionControls | null
    private canvasMediaLayer: WorkspaceMediaLayer | null
    private workspaceLoadingOutline: WorkspaceLoadingOutlineInstance | null
    private loadingLayer?: LoadingLayer
    private viewportBridge: ViewportBridge | null
    private lastWorkspaceLoadingStatus
    private renderedWorkspaceId: string | null
    // Set once a workspace's first render has finished. The rendered id is
    // set before the first render, so it cannot tell node loading apart from
    // the scene's own first load.
    private presentedWorkspaceId: string | null = null
    private readonly nodeContentLoading: WorkspaceNodeContentLoading
    private mediaControlsViewportEl: HTMLDivElement | null
    private generatedOutputDetailsRefreshRaf: number | null
    private readonly nodeShells
    private readonly branchMarkerProjectionOverrideNodeIds: Set<string>
    private readonly manuallyPositionedBranchMarkerNodeIds: Set<string>
    private readonly branchMarkerHandoffDebugKeys: Set<string>
    private edgesRaf: number | null
    private transformSideEffectsRaf: number | null
    private pendingHandleZoom: number | null
    private readonly canvasAssetViews
    private readonly assets
    private readonly generationContext
    private readonly generationEvents
    private readonly generationPlacements
    private readonly mediaGenerationProgressInstances
    private readonly capabilityProgressRuns
    private readonly detachedAiChatThreadEditors
    private readonly nodeLayerManager
    private readonly documentNodes
    private readonly referenceProjection
    private readonly branchActivity
    private readonly workspaceHistory
    private readonly branchMarkerModels
    private readonly branchMarkerPresentation
    private readonly branchMarkerProjection
    private readonly outputDetails
    private globalCanvasComposer: WorkspacePromptComposer | null
    private agentConversation: WorkspaceConversationController | null = null
    private agentConversationPanel: WorkspaceConversationPanel | null = null
    private workflowSelector?: WorkspaceWorkflowSelector
    private conversationLayout: WorkspaceConversationLayout | null = null
    private browser?: WorkspaceBrowser
    private activeCanvasId?: string
    private contextDraftConversationId = 'new'
    private contextDraftInitialized = false
    private readonly DETACHED_CANVAS_PREFLIGHT_REATTACH_WINDOW_MS
    private readonly context
    private readonly libraries
    private aiChatPanelState: CanvasAiChatPanelState
    private pendingLocalCanvasVisualCommit: PendingCanvasVisualCommit | null
    private readonly mediaTrackers
    private readonly partialImageTracker
    private readonly cancelledMediaGenerationRequestIds
    private paneRect: DOMRect | null
    private readonly videoGenerationTracker
    private readonly generationVisuals
    private readonly canvasSelectionColors: SelectionColors
    private readonly connectorIcon
    private readonly domNodes
    private readonly mediaGeometry
    private readonly mediaReplacement
    private readonly canvasRuntime
    private readonly liveNodeOverrides
    private readonly workspaceGeometry
    private readonly lineageProjection
    private readonly markerHandoff
    private readonly preflightMarkers
    private readonly generationSettlement
    private readonly apiCanvasGeometry
    private readonly selection
    private readonly selectionController
    private readonly mediaOperationRecovery
    private readonly conversationProjection
    private readonly threadState
    private readonly mediaAnalysis
    private readonly outputReview
    private projectionOverrides
    private remoteGeometryOverrides
    private remoteGeometryNodeIds = new Set<string>()
    private followedActor: CanvasCollaborationActor | null = null
    private releaseFollowPan: (() => void) | null = null
    private ownInteraction: Pick<CanvasCollaborationPresence, 'selection' | 'menu'> | null = null
    private ownContextChips: string[] | null = null
    private projectionSceneKey
    private readonly videoControls
    private readonly outputControls
    private readonly interactions
    private canvasToastEl: HTMLElement | null
    private readonly nodeGestures
    private readonly nodeDeletion
    private readonly rightPanel: WorkspaceRightPanel | null
    private readonly pendingGeneratedImagePlacements
    private readonly pendingBranchMarkers
    private readonly branchMarkerUiPhaseByNodeId
    private readonly generationHandlers
    private readonly branchMarkerGeneration
    private readonly operationStatusNodes
    private readonly visibility
    private readonly rendering
    private readonly resizeObserver
    private persistedViewportApplied
    private readonly panZoomConfig
    private lastNodeStructureKey
    private lastVisualSyncKey
    private lastDocumentsKey
    private lastThreadsKey
    private readonly unlockCanvasScrollLayers
    private hasObservedInitialAiModelsStore
    private readonly unsubscribeAiModelsStore
    private observedAssetRevisions
    private hasObservedInitialAssetsStore
    private readonly unsubscribeAssetsStore
    private readonly unsubscribeWorkspaceStore
    private readonly themeBaseSettings: WorkspaceCanvasHost['settings']

    constructor(
        private readonly options: WorkspaceCanvasOptions,
        private readonly host: WorkspaceCanvasHost,
    ) {
        this.themeBaseSettings = structuredClone(host.settings)

        try {
            if (host.theme)
                this.host = {
                    ...host,
                    settings: resolveWorkspaceCanvasTheme(host.theme.value, this.themeBaseSettings),
                }

            this.editors = this.host.editors
            this.paneEl = this.options.paneEl

            if (this.host.theme) {
                const root = this.paneEl.closest<HTMLElement>('.workspace-canvas') ?? this.paneEl
                this.callbacks.own(
                    bindCanvasTheme(root, this.host.theme),
                )
            }

            this.loadingLayer = host.loadingLayer ?? createWorkspaceLoadingLayer({
                paneEl: this.paneEl,
                settings: this.host.settings,
            })
            // Workspace and document loading covers only this pane, so switching
            // projects leaves the navigation beside the canvas in place.
            this.callbacks.own(
                this.loadingLayer.contain(this.paneEl),
            )

            if (
                this.host.theme
                && this.loadingLayer
            )
                this.callbacks.own(
                    bindCanvasTheme(this.loadingLayer.dom, this.host.theme),
                )

            this.html = createDocumentHtml(this.paneEl.ownerDocument)
            this.window = this.paneEl.ownerDocument.defaultView ?? window
            this.viewportMount = this.options.viewportEl
            this.onViewportChange = this.options.onViewportChange
            this.onCanvasStateChange = this.options.onCanvasStateChange
            this.onAuthoritativeCanvasStateChange = this.options.onAuthoritativeCanvasStateChange
            this.onDocumentContentChange = this.options.onDocumentContentChange
            this.onAiChatThreadContentChange = this.options.onAiChatThreadContentChange
            this.onAssetDetach = this.options.onAssetDetach
            this.onAssetAttach = this.options.onAssetAttach
            this.rendererDestroyed = false
            this.viewportEl = this.viewportMount
            this.workspaceId = this.options.workspaceId
            this.capabilityModuleCache = new CapabilityModulePromiseCache()
            this.promptReferenceCatalogOrganizationId = ''
            this.getPromptReferenceCatalogClient = (organizationId = String(this.host.workspace.organizationId() ?? '')): WorkspacePromptCatalog => {
                if (
                    !this.promptReferenceCatalogClient
                    || organizationId !== this.promptReferenceCatalogOrganizationId
                    || this.workspaceId !== this.promptReferenceCatalogWorkspaceId
                ) {
                    this.promptReferenceCatalogOrganizationId = organizationId
                    this.promptReferenceCatalogWorkspaceId = this.workspaceId
                    this.promptReferenceCatalogClient = this.host.capabilities.promptCatalog(this.workspaceId, organizationId)
                }

                return this.promptReferenceCatalogClient
            }
            this.debugLoggingEnabled = this.isWorkspaceCanvasDebugEnabled()
            this.selectionStyles = this.host.settings.selection.styles
            this.mediaModelCircleSettings = this.host.settings.mediaBranchLineage.mediaModelCircle
            applyWorkspaceCanvasTheme(this.paneEl, this.host.settings)
            this.host.models.styleBadge(this.paneEl)
            this.normalizedInitialCanvasState = this.options.canvasState
                ? WorkspaceBranchMarkerProjection.normalizeState(this.options.canvasState)
                : this.options.canvasState
            this.initialMediaAnalysisState = this.normalizedInitialCanvasState
                ? this.resetStaleAnalyzingMediaDescriptors(this.normalizedInitialCanvasState)
                : {
                    state: this.normalizedInitialCanvasState,
                    changed: false,
                }
            this.currentCanvasState = this.initialMediaAnalysisState.state
            this.initialStaleMediaAnalysisReset = this.initialMediaAnalysisState.changed
            this.currentDocuments = this.options.documents
            this.currentAiChatThreads = this.options.aiChatThreads
            this.panZoom = null
            this.lastTransform = [0, 0, 1]
            this.connectionManager = null
            this.canvasMediaLayer = null
            this.workspaceLoadingOutline = null
            this.viewportBridge = null
            this.lastWorkspaceLoadingStatus = this.host.workspace.loadingStatus() as LoadingStatus
            this.renderedWorkspaceId = this.currentCanvasState ? this.workspaceId : null
            this.mediaControlsViewportEl = null
            this.generatedOutputDetailsRefreshRaf = null
            this.nodeShells = new WorkspaceNodeShells({
                document: this.paneEl.ownerDocument,
                getBounds: node => ({
                    ...this.getNodeWorldPosition(node),
                    ...node.dimensions,
                }),
                getLayer: () => this.nodeLayerManager.currentTopIndex(),
                getZoom: () => this.currentCanvasState?.viewport?.zoom ?? 1,
                getResizeSettings: () => ({
                    ...this.host.settings.mediaNode.resizeHandle,
                    useZoomCompensatedScaling: this.host.settings.mediaNode.useZoomCompensatedResizeHandleScaling,
                }),
                consumeSuppressedClick: () => this.nodeGestures.consumeNodeClick(),
                select: this.selectNode,
                toggleSelection: nodeId => this.selectionController.toggleNode(nodeId),
                startDrag: this.handleDragStart,
                startResize: this.handleResizeStart,
                onCreate: this.updatePendingGeneratedMediaBeforeFrameClass,
                togglePlayback: nodeId => {
                    if (this.canvasMediaLayer?.playback.hasEntry(nodeId))
                        void this.canvasMediaLayer.playback.toggle(nodeId)
                },
            })
            this.branchMarkerProjectionOverrideNodeIds = new Set()
            this.manuallyPositionedBranchMarkerNodeIds = new Set()
            // Streamed AI tokens are dispatched with `skipDispatch`, so the aiChatThreads
            // store lags behind the live editor doc until the stream settles. Branch
            // lineage markers read their preview text from this override while a thread is
            // actively streaming so the response line tracks the doc token-by-token; it is
            // cleared once the store catches up via onEditorChange.
            this.branchMarkerHandoffDebugKeys = new Set()
            this.edgesRaf = null
            this.transformSideEffectsRaf = null
            this.pendingHandleZoom = null
            this.canvasAssetViews = new WorkspaceAssetViews(() => this.assets.createViewPorts())
            this.generationContext = new WorkspaceGenerationContext({
                readAsset: assetId => this.host.assets.read(assetId),
                renditionPath: this.host.media.renditionPath,
            })
            this.generationEvents = new CanvasGenerationEvents(
                error => console.error('[CANVAS] Generated media event failed:', error),
                () => this.activeCanvasId,
            )
            this.generationPlacements = new WorkspaceGenerationPlacements({
                readCanvasState: () => this.currentCanvasState,
                hasStartedMedia: this.hasStartedGeneratedMediaForBranchMarkerNode,
            })
            this.mediaGenerationProgressInstances = new Map<string, MediaGenerationProgressInstance>()
            this.capabilityProgressRuns = new BranchCapabilityProgress()
            this.detachedAiChatThreadEditors = new WorkspaceConversationRuns<CanvasConversationRun>({
                pane: this.paneEl,
                setTimer: (callback, delayMs) => this.window.setTimeout(callback, delayMs),
                clearTimer: handle => this.window.clearTimeout(handle),
            })
            this.nodeLayerManager = createNodeLayerManager()
            this.nodeContentLoading = new WorkspaceNodeContentLoading({
                getLayer: () => this.loadingLayer,
                isScenePresented: () => Boolean(this.workspaceId) && this.presentedWorkspaceId === this.workspaceId,
                getPresentation: () => getWorkspaceLoadingPresentation(this.host.settings),
                onError: error => console.error('Failed to show node loading:', error),
            })
            this.documentNodes = new WorkspaceDocumentNodes(
                this.nodeShells,
                {
                    mountEditor: this.mountDocumentEditor,
                    beginLoading: host => this.nodeContentLoading.begin(host),
                    onError: (error, nodeId) => console.error(
                        'Failed to create document editor:',
                        {
                            nodeId,
                            error,
                        },
                    ),
                },
            )
            // Per-node debounce timers for document/thread descriptor regeneration. Keyed
            // by canvas nodeId so rapid edits collapse into one describe call once typing
            // (or a streaming transcript) settles.
            this.referenceProjection = new WorkspaceReferenceProjection({
                getNodes: () => this.currentCanvasState?.nodes ?? [],
                getAsset: assetId => this.host.assets.read(assetId),
                getDocumentTitles: () => new Map(
                    this.currentDocuments.map(document => [document.documentId, document.title]),
                ),
                getSubmittedPromptParts: placementKey => this.pendingGeneratedImagePlacements.get(placementKey)?.promptParts,
            })
            this.branchActivity = new WorkspaceBranchActivity({
                getNodes: () => this.currentCanvasState?.nodes ?? [],
                getOutputs: this.getBranchMarkerGeneratedOutputNodes,
                getAsset: assetId => this.host.assets.read(assetId),
                getPlacements: () => this.pendingGeneratedImagePlacements,
                isCancelled: this.isBranchMarkerGenerationCancelled,
                hasStartedMedia: this.hasStartedGeneratedMediaForBranchMarkerNode,
                isPending: this.isBranchMarkerPendingForUi,
            })
            this.workspaceHistory = new WorkspaceHistory({
                getNodes: () => this.currentCanvasState?.nodes ?? [],
                getThreadContent: this.getAiChatThreadContentForProjection,
                getProvenanceContent: assetId => this.host.assets.readDocument(assetId, 'provenance')?.doc,
                isBranchActive: this.isBranchMarkerGenerationActive,
                isBranchGroupActive: this.isBranchMarkerGenerationGroupActive,
                isBranchCancelled: this.isBranchMarkerGenerationCancelled,
            })
            this.branchMarkerModels = new WorkspaceBranchMarkerModels({
                models: this.host.models,
                getCanvasNodes: () => this.currentCanvasState?.nodes ?? [],
                getGeneratedOutputNodes: node => this.workspaceHistory.getBranchMarkerGeneratedOutputNodes(node),
            })
            this.branchMarkerProjection = new WorkspaceBranchMarkerProjection({
                getState: () => this.currentCanvasState,
                getConversationPreview: node => this.workspaceHistory.getBranchMarkerConversationPreview(node),
                getPromptParts: (node, preview) => this.referenceProjection.getBranchMarkerPromptPartsForNode(node, preview),
                getPromptTraceHandles: (node, preview) => this.referenceProjection.getBranchMarkerPromptTraceHandles(node, preview),
                getLiveOverride: nodeId => this.liveNodeOverrides.get(nodeId),
                deleteProjectionOverride: nodeId => this.projectionOverrides.delete(nodeId),
                projectionOverrideNodeIds: this.branchMarkerProjectionOverrideNodeIds,
                manuallyPositionedNodeIds: this.manuallyPositionedBranchMarkerNodeIds,
                syncMarker: node => this.branchMarkerPresentation.sync(node),
                commit: this.commitTransientCanvasStatePreservingEditors,
                syncGeometry: this.syncCanvasNodeDomGeometry,
                syncMedia: state => this.canvasMediaLayer?.sync(state),
                scheduleEdges: this.scheduleEdgesRender,
            })
            this.branchMarkerPresentation = new WorkspaceBranchMarkerPresentation({
                document: this.paneEl.ownerDocument,
                shells: this.nodeShells,
                modelCircleSettings: this.mediaModelCircleSettings,
                tooltipHideDelayMs: this.host.settings.helpTooltip.interactiveHideDelayMs,
                models: this.branchMarkerModels,
                getState: () => this.currentCanvasState,
                findElement: this.findBranchMarkerNodeElForNode,
                getUiPhase: this.getBranchMarkerUiPhase,
                hasStartedMedia: this.hasStartedGeneratedMediaForBranchMarkerNode,
                isPending: this.isBranchMarkerPendingForUi,
                isGenerationGroupActive: this.isBranchMarkerGenerationGroupActive,
                getOutputs: this.getBranchMarkerGeneratedOutputNodes,
                isAccepted: node => this.outputDetails.isAccepted(node),
                isReviewReady: node => this.outputDetails.isReviewReady(node),
                stop: this.stopBranchMarkerGeneration,
                accept: nodeId => this.outputDetails.accept('branch-lineage', nodeId),
                regenerate: request => this.outputDetails.regenerate(request),
                getZoomScale: () => this.getBranchMarkerReviewZoomScale(
                    this.getCurrentViewportZoom(),
                ),
                getConversationPreview: this.getBranchMarkerConversationPreview,
                getPromptParts: this.branchMarkerProjection.getPromptParts,
                getPromptPreviewRenderer: () => this.context.getPromptReferencePreviewRenderer({ inlinePopover: true }),
                showResponseLine: this.branchMarkerProjection.shouldShowResponseLine,
                createProgress: this.createBranchMarkerGlobalProgress,
                destroyProgress: nodeId => this.destroyMediaGenerationProgressInstance(`branch:${nodeId}`),
                createReferenceResolution: this.createBranchMarkerReferenceResolution,
                openDetails: nodeId => this.outputDetails.open(
                    {
                        kind: 'branch-marker',
                        nodeId,
                    },
                    { toggle: true },
                ),
                log: (event, detail) => console.info(
                    '[CANVAS][branch-marker-info]',
                    event,
                    detail,
                ),
            })
            // Screen-fixed, canvas-wide composer mounted at the bottom-center of the
            // viewport. Each submission creates one hidden ProseMirror-backed message
            // instance whose visible projection is the spatial branch lineage marker.
            this.globalCanvasComposer = null
            // In-flight detached canvas message ids for stream reattachment and delayed
            // editor teardown. Generated-media event routing uses normal thread and
            // workspace state.
            this.DETACHED_CANVAS_PREFLIGHT_REATTACH_WINDOW_MS = 30 * 60 * 1000
            this.context = new WorkspaceCanvasContext({
                host: this.host,
                document: this.paneEl.ownerDocument,
                window: this.window,
                capabilityModuleCache: this.capabilityModuleCache,
                getPromptCatalog: this.getPromptReferenceCatalogClient,
                getDocuments: () => this.currentDocuments,
                getThreads: () => this.currentAiChatThreads,
                getState: () => this.currentCanvasState,
                getPanelState: () => this.aiChatPanelState,
                persistPanelState: state => {
                    this.aiChatPanelState = state
                    this.persistAiChatSidebarState()
                },
                // Conversation selection and context chips are private per user, so they never enter shared canvas state.
                applyLocalPanelState: state => {
                    if (!this.followedActor)
                        this.aiChatPanelState = state
                },
                findNode: this.findCanvasNodeById,
                getPreviewNode: reference => this.referenceProjection.getPromptReferencePreviewNode(reference),
            })
            this.assets = new WorkspaceCanvasAssets({
                host: this.host,
                document: this.paneEl.ownerDocument,
                editors: this.editors,
                context: this.context,
                getWorkspaceId: () => this.workspaceId,
                refreshControls: () => {
                    this.resetGeneratedMediaControlsSyncKey()
                    this.scheduleGeneratedMediaControlsSync()
                },
                reportError: (message, error) => console.error(message, error),
            })
            this.libraries = new WorkspaceCanvasLibraries({
                onViewChange: this.options.onPresenceChange ? library => this.options.onPresenceChange?.({ library }) : undefined,
                host: this.host,
                document: this.paneEl.ownerDocument,
                getWorkspaceId: () => this.workspaceId,
                getCanvasState: () => this.currentCanvasState,
                getComposer: () => this.globalCanvasComposer,
                captureAdmission: this.captureSceneAdmission,
                createLibraryPorts: this.assets.createLibraryPorts,
                createAssetViewPorts: this.assets.createViewPorts,
                insertNode: node => this.insertNodeAtViewportCenterInternal(
                    node,
                    {},
                    false,
                ),
                attachAsset: this.onAssetAttach,
                commit: this.commitTransientCanvasStatePreservingEditors,
                applyGeometry: this.applyApiCanvasGeometry,
            })
            this.aiChatPanelState = getAiChatPanelState(this.currentCanvasState)
            this.pendingLocalCanvasVisualCommit = null
            this.mediaTrackers = new WorkspaceMediaTrackers({
                readScope: () => !this.rendererDestroyed
                    && this.workspaceId
                    ? {
                        workspaceId: this.workspaceId,
                        sceneKey: this.canvasRuntime.scene.scene.sceneKey,
                    }
                    : null,
                readCanvasState: () => this.currentCanvasState,
                placements: this.generationPlacements,
                hasDecodedFrame: nodeId => this.generationVisuals.hasDecodedFrame(nodeId),
                hasReadyOriginal: assetId => this.host.assets.read(assetId)?.media?.renditions.original?.status === 'ready',
                forgetDecodedFrame: nodeId => this.generationVisuals.forgetDecodedFrame(nodeId),
                clearCompletion: this.clearFinalizingGeneratedImageOutline,
                debug: this.debugGeneratedMediaLifecycle,
            })
            this.partialImageTracker = this.mediaTrackers.images
            this.cancelledMediaGenerationRequestIds = this.generationPlacements.cancelledRequests
            this.paneRect = null
            // Pending video-generation tracker: mirrors partialImageTracker. VEO has no
            // partial frames, so the sequence is VIDEO_PENDING (apply the API-persisted
            // placeholder + tracker entry) -> VIDEO_GENERATING keepalives (no state mutation) ->
            // VIDEO_COMPLETE (finalize the same node + clear tracker). Source-shape
            // tests guard that this is the ONLY tracker used for video generation —
            // there is no DOM spinner, mirroring PR #202's image pattern.
            this.videoGenerationTracker = this.mediaTrackers.videos
            this.generationVisuals = new WorkspaceGenerationVisuals({
                getState: () => this.currentCanvasState,
                getAsset: assetId => this.host.assets.read(assetId),
                images: this.partialImageTracker,
                videos: this.videoGenerationTracker,
                alwaysOn: () => this.host.settings.mediaNode.inProgressOutlineAnimation.developmentFlags.alwaysOn,
                setTargets: targets => this.canvasMediaLayer?.setGeneratingImageNodes(targets),
                completionTimeoutMs: GENERATED_IMAGE_COMPLETION_OUTLINE_FALLBACK_MS,
                setTimer: (callback, delayMs) => this.window.setTimeout(callback, delayMs),
                clearTimer: handle => this.window.clearTimeout(handle),
                getPendingInset: this.getPendingGeneratedMediaBeforeFrameCircleInset,
                onFinalized: nodeId => {
                    const nodeEl = this.viewportEl.querySelector(`[data-node-id="${nodeId}"]`) as HTMLElement | null

                    if (nodeEl)
                        this.updatePendingGeneratedMediaBeforeFrameClass(nodeEl, nodeId)

                    this.syncCanvasMediaLayer(this.currentCanvasState)
                    this.syncConnectionManagerForCurrentCanvasState({ flushRenderer: true })
                },
            })
            this.canvasSelectionColors = {
                marqueeStroke: this.selectionStyles.marqueeBorderColor,
                marqueeFill: this.selectionStyles.marqueeBackgroundColor,
                groupOverlayStroke: this.selectionStyles.overlayBorderColor,
                groupOverlayFill: this.selectionStyles.overlayBackgroundColor,
            }
            this.connectorIcon = createArrowRightMarker()
            this.domNodes = new WorkspaceDomNodes({
                shells: this.nodeShells,
                readNodes: () => this.currentCanvasState?.nodes ?? [],
                resolveComposition: this.host.resolveComposition ? (pin, signal) => this.host.resolveComposition!(
                    this.options.workspaceId,
                    pin,
                    signal,
                ) : undefined,
                compositionRuntime: this.host.compositionRuntime?.(this.options.workspaceId),
                document: node => this.documentNodes.create(
                    node,
                    this.currentDocuments.find(document => document.documentId === node.assetId),
                ),
                capability: this.createCapabilityArtifactNode,
                operation: node => this.operationStatusNodes.create(node),
                branch: node => this.branchMarkerPresentation.create(node),
                updateBranch: (node, element) => this.branchMarkerPresentation.sync(node, element),
            })
            this.mediaGeometry = new WorkspaceMediaGeometry({
                getState: () => this.currentCanvasState,
                getActiveGesture: () => ({
                    draggingNodeId: this.nodeGestures.draggingNodeId,
                    resizingNodeId: this.nodeGestures.resizingNodeId,
                }),
                getWorldPosition: this.getNodeWorldPosition,
                toParentRelativePosition: (
                    position,
                    parentId,
                    nodesById,
                ) => this.workspaceGeometry.toParentRelativePosition(
                    position,
                    parentId,
                    nodesById,
                ),
                rebalance: this.rebalanceGeneratedMediaTrees,
                commit: (state, options) => {
                    if (options.preserveEditors)
                        this.commitCanvasStatePreservingEditors(state)
                    else
                        this.commitCanvasState(state)
                },
                markImageFrameDecoded: nodeId => this.generationVisuals.markFrameDecoded(nodeId),
                clearImageCompletion: this.clearFinalizingGeneratedImageOutline,
            })
            this.mediaReplacement = new WorkspaceMediaReplacement({
                host: this.host,
                document: this.paneEl.ownerDocument,
                lifetime: this.callbacks,
                canAct: () => !this.rendererDestroyed,
                getWorkspaceId: () => this.workspaceId,
                getSceneKey: () => this.canvasRuntime.scene.scene.sceneKey,
                isCurrentScene: this.isCurrentScene,
                getState: () => this.currentCanvasState,
                findNode: this.findCanvasNodeById,
                detach: this.onAssetDetach,
                attach: this.onAssetAttach,
                commitTransient: this.commitTransientCanvasStatePreservingEditors,
                reportError: (message, error) => console.error(message, error),
            })
            this.canvasMediaLayer = createWorkspaceMediaLayer({
                paneEl: this.paneEl,
                viewportEl: this.viewportMount,
                nodes: {
                    visible: state => this.visibility.getVisibleNodes(state),
                    mountDom: node => this.domNodes.mount(node),
                    geometry: type => ({
                        measure: projected => {
                            const node = {
                                ...projected.data.node,
                                parentId: undefined,
                                position: projected.position,
                                dimensions: projected.dimensions,
                            } as CanvasNode
                            const bounds = {
                                ...node.position,
                                ...node.dimensions,
                            }
                            const pending = this.generationVisuals.isFinalizing(node.nodeId)
                                ? null
                                : this.getPendingGeneratedMediaBeforeFrameVisualGeometry(
                                    node.nodeId,
                                    node.position,
                                    node.dimensions,
                                )

                            return {
                                visualBounds: bounds,
                                hitBounds: bounds,
                                selectionBounds: bounds,
                                collisionBounds: this.getCanvasNodeCollisionRect(node, node.position),
                                connectorBounds: pending ? {
                                    ...pending.position,
                                    ...pending.dimensions,
                                } : bounds,
                            }
                        },
                        resize: {
                            min: type === 'shape'
                                ? {
                                    width: WORKSPACE_SHAPE_NODE_MIN_SIZE,
                                    height: WORKSPACE_SHAPE_NODE_MIN_SIZE,
                                }
                                : {
                                    width: type === 'image' ? 50 : 200,
                                    height: type === 'image' ? 1 : 150,
                                },
                            preserveAspectRatio: type === 'image',
                        },
                        movable: true,
                    }),
                },
                getWorkspaceId: () => this.workspaceId,
                selectionColors: this.canvasSelectionColors,
                onImageIntrinsicSize: this.mediaGeometry.handleImageIntrinsicSize,
                onVideoIntrinsicSize: this.mediaGeometry.handleVideoIntrinsicSize,
                onPlaybackReady: () => this.scheduleGeneratedMediaControlsSync(),
                onPlaybackPresence: this.options.onPlaybackPresence,
                marker: this.connectorIcon,
                onEdgesChange: edges => {
                    if (this.currentCanvasState)
                        this.commitCanvasState({
                            ...this.currentCanvasState,
                            edges,
                        })
                },
                onEdgeSelectionChange: edgeId => this.selectionController.setEdgeSelection(edgeId),
                onConnectionDraft: this.options.onConnectionDraft,
                settings: this.host.settings,
                sources: this.host.media.sources,
                onError: error => console.error('Canvas media rendering failed:', error),
            })
            this.canvasRuntime = this.canvasMediaLayer.canvas
            this.connectionManager = this.canvasMediaLayer.connections
            this.liveNodeOverrides = this.canvasRuntime.geometry
            this.workspaceGeometry = new WorkspaceGeometry({
                workspaceId: this.workspaceId,
                settings: this.host.settings,
                getViewport: this.getLiveViewport,
                getPaneSize: this.getInsertionPaneSize,
                getWorldPosition: this.getNodeWorldPosition,
                getWorldRect: this.getNodeWorldRect,
                getLiveDimensions: nodeId => this.liveNodeOverrides.get(nodeId)?.dimensions,
                isPending: this.isPendingGeneratedMediaBeforeFirstFrame,
            })
            this.lineageProjection = new WorkspaceLineageProjection({
                readCanvasState: () => this.currentCanvasState,
                placements: this.generationPlacements,
                geometry: this.workspaceGeometry,
                settings: this.host.settings.mediaBranchLineage,
                getWorldPosition: this.getNodeWorldPosition,
                getWorldRect: this.getNodeWorldRect,
                resizeMarker: node => this.branchMarkerProjection.resize(node) as typeof node,
            })
            this.markerHandoff = new WorkspaceBranchMarkerHandoff({
                readScope: () => !this.rendererDestroyed
                    && this.workspaceId
                    ? {
                        workspaceId: this.workspaceId,
                        sceneKey: this.canvasRuntime.scene.scene.sceneKey,
                    }
                    : null,
                readCanvasState: () => this.currentCanvasState,
                placements: this.generationPlacements,
                lineage: this.lineageProjection,
                geometry: this.workspaceGeometry,
                resizeMarker: this.branchMarkerProjection.resize,
                liveGeometry: this.branchMarkerProjection.applyLiveGeometry,
                isManuallyPositioned: nodeId => this.manuallyPositionedBranchMarkerNodeIds.has(nodeId),
                preservePreview: this.branchMarkerProjection.preserveAcrossPromotion,
                cleanup: this.cleanupBranchMarkerArtifacts,
                clearProjection: nodeId => {
                    this.projectionOverrides.delete(nodeId)
                    this.branchMarkerProjectionOverrideNodeIds.delete(nodeId)
                },
                commit: this.commitTransientCanvasStatePreservingEditors,
                syncMarker: node => this.branchMarkerPresentation.sync(node),
                refreshConversation: this.branchMarkerProjection.refresh,
                hasElement: nodeId => Boolean(
                    this.findBranchMarkerNodeEl(nodeId),
                ),
                debugHandoff: this.debugBranchMarkerHandoff,
                log: (
                    level,
                    message,
                    details,
                ) => console[level](message, details),
            })
            this.preflightMarkers = new WorkspacePreflightMarkers({
                readScope: () => !this.rendererDestroyed
                    && this.workspaceId
                    ? {
                        workspaceId: this.workspaceId,
                        sceneKey: this.canvasRuntime.scene.scene.sceneKey,
                    }
                    : null,
                readCanvasState: () => this.currentCanvasState,
                placements: this.generationPlacements,
                lineage: this.lineageProjection,
                handoff: this.markerHandoff,
                geometry: this.workspaceGeometry,
                activeThreadIds: this.getActiveDetachedCanvasRunThreadIds,
                isRunActive: threadId => this.detachedAiChatThreadEditors.isActive(threadId),
                readThread: this.getPersistedAiChatThread,
                resizeMarker: this.branchMarkerProjection.resize,
                rebalance: this.rebalanceGeneratedMediaTrees,
                commit: this.commitTransientCanvasStatePreservingEditors,
                append: this.appendCanvasNodeToDOM,
                createId: this.host.createId,
                log: (
                    level,
                    message,
                    details,
                ) => console[level](message, details),
            })
            this.generationSettlement = new WorkspaceGenerationSettlement({
                readScope: () => !this.rendererDestroyed
                    && this.workspaceId
                    ? {
                        workspaceId: this.workspaceId,
                        sceneKey: this.canvasRuntime.scene.scene.sceneKey,
                    }
                    : null,
                readCanvasState: () => this.currentCanvasState,
                placements: this.generationPlacements,
                lineage: this.lineageProjection,
                handoff: this.markerHandoff,
                preflight: this.preflightMarkers,
                setReferences: this.setGeneratingReferenceNodeIds,
                clearReferences: this.clearGeneratingReferenceNodeIds,
                scheduleConversationRefresh: this.schedulePersistedAiChatThreadRefreshForBranchMarkers,
                refreshConversation: this.branchMarkerProjection.refresh,
                settleConversation: this.settleDetachedCanvasRun,
                scheduleTeardown: this.scheduleDetachedCanvasRunTeardown,
                cleanup: this.cleanupBranchMarkerArtifacts,
                commit: this.commitTransientCanvasStatePreservingEditors,
                syncMedia: this.syncCanvasMediaLayer,
                liveGeometry: this.branchMarkerProjection.applyLiveGeometry,
                resizeMarker: this.branchMarkerProjection.resize,
                isManuallyPositioned: nodeId => this.manuallyPositionedBranchMarkerNodeIds.has(nodeId),
                syncMarker: node => this.branchMarkerPresentation.sync(node),
                log: (message, details) => console.info(message, details),
            })
            this.apiCanvasGeometry = new WorkspaceApiCanvasGeometry({
                readScope: () => !this.rendererDestroyed
                    && this.workspaceId
                    ? {
                        workspaceId: this.workspaceId,
                        sceneKey: this.canvasRuntime.scene.scene.sceneKey,
                    }
                    : null,
                readCanvasState: () => this.currentCanvasState,
                placements: this.generationPlacements,
                settlement: this.generationSettlement,
                cleanupMarkers: this.cleanupBranchMarkerArtifacts,
                pruneTrackers: this.pruneApiCanvasRemovedGeneratedMediaTrackers,
                commit: this.commitTransientCanvasStatePreservingEditors,
                publishAuthoritative: snapshot => this.onAuthoritativeCanvasStateChange?.(snapshot),
                syncMedia: this.syncCanvasMediaLayer,
                syncGeneratingMedia: this.syncGeneratingMediaNodes,
                appendNode: this.appendCanvasNodeToDOM,
                syncOperationNode: this.syncExistingOperationStatusNodeToDOM,
                syncNodeGeometry: this.syncCanvasNodeDomGeometry,
                preserveUntilAcknowledged: state => void (this.pendingLocalCanvasVisualCommit = createPendingCanvasVisualCommit(state)),
                log: (event, details) => {
                    if (this.debugLoggingEnabled)
                        console.info(
                            '[CANVAS][api-geometry]',
                            event,
                            details,
                        )
                },
            })
            this.selection = this.canvasRuntime.selection
            this.mediaOperationRecovery = new WorkspaceMediaOperationRecovery({
                readScope: () => !this.rendererDestroyed
                    && this.workspaceId
                    ? {
                        workspaceId: this.workspaceId,
                        sceneKey: this.canvasRuntime.scene.scene.sceneKey,
                    }
                    : null,
                readCanvasState: () => this.currentCanvasState,
                fetch: this.host.generation.get,
                replay: this.host.generation.replay,
                subscribe: this.host.generation.subscribe,
                apply: (result, progressOnly) => {
                    if (progressOnly)
                        this.operationStatusNodes.applyProgress(result)
                    else
                        this.operationStatusNodes.applyRecovery(result)
                },
                reportError: error => console.error('[CANVAS] Media operation recovery failed:', error),
            })
            this.conversationProjection = new WorkspaceConversationProjection<AiChatThread>({
                readScope: () => !this.rendererDestroyed
                    && this.workspaceId
                    ? {
                        workspaceId: this.workspaceId,
                        sceneKey: this.canvasRuntime.scene.scene.sceneKey,
                    }
                    : null,
                getThreads: () => this.currentAiChatThreads,
                setThreads: threads => void (this.currentAiChatThreads = threads),
                getNodes: () => this.currentCanvasState?.nodes ?? [],
                retainedThreadIds: () => [...this.detachedAiChatThreadEditors.activeIds(), ...this.detachedAiChatThreadEditors.keys()],
                canUseLatestTurnFallback: (node, content) => this.workspaceHistory.canUseLatestBranchMarkerTurnFallback(node, content),
                fetchThread: this.host.generation.fetchConversation,
                refreshProjection: threadId => {
                    this.branchMarkerProjection.refresh(threadId)
                    this.refreshGeneratedMediaProjectionsForAiChatThread(threadId)
                },
                setTimer: (callback, delay) => {
                    const timer = this.window.setTimeout(callback, delay)

                    return () => this.window.clearTimeout(timer)
                },
                now: Date.now,
                reportError: (error, threadId) => console.error(
                    '[CANVAS] Conversation refresh failed:',
                    {
                        threadId,
                        error,
                    },
                ),
            })
            this.threadState = new WorkspaceCanvasThreadState({
                getState: () => this.currentCanvasState,
                merge: (
                    threads,
                    state,
                    workspaceChanged,
                ) => this.conversationProjection.merge(
                    threads,
                    state,
                    workspaceChanged,
                ),
                now: Date.now,
                reattachWindowMs: this.DETACHED_CANVAS_PREFLIGHT_REATTACH_WINDOW_MS,
            })
            this.mediaAnalysis = new WorkspaceMediaAnalysis({
                readScope: () => ({
                    workspaceId: this.workspaceId,
                    sceneKey: this.canvasRuntime.scene.scene.sceneKey,
                }),
                readNode: this.getCurrentCanvasMediaNode,
                describe: this.host.generation.describeMedia,
                patchDescriptor: (
                    assetId,
                    descriptor,
                    title,
                ) => {
                    const asset = this.host.assets.read(assetId)

                    if (asset)
                        this.host.assets.upsert({
                            ...asset,
                            ...(title ? { title } : {}),
                            descriptor,
                        })
                },
                refreshAsset: (assetId, capturedWorkspaceId) => this.host.assets.refresh(assetId, capturedWorkspaceId),
                loadWorkspaceAssets: async capturedWorkspaceId => void (await this.host.assets.loadWorkspaceAssets(capturedWorkspaceId)),
                refreshVideo: node => {
                    this.canvasMediaLayer?.retryAssetTextures(
                        new Set([node.assetId]),
                    )
                    this.syncCanvasMediaLayer(this.currentCanvasState)
                    this.appendCanvasNodeToDOM(node)
                },
                refreshControls: this.scheduleGeneratedMediaControlsSync,
                refreshMarkers: () => this.branchMarkerPresentation.syncAll(),
                refreshContext: this.context.refresh,
                setTimer: (callback, delayMs) => {
                    const timer = this.window.setTimeout(callback, delayMs)

                    return () => this.window.clearTimeout(timer)
                },
                now: Date.now,
                reportError: error => console.error('[CANVAS] Media analysis or Asset refresh failed:', error),
            })
            this.outputReview = new WorkspaceOutputReview({
                readScope: () => ({
                    workspaceId: this.workspaceId,
                    sceneKey: this.canvasRuntime.scene.scene.sceneKey,
                }),
                readCanvasState: () => this.currentCanvasState,
                readAsset: assetId => this.host.assets.read(assetId),
                readProvenance: assetId => this.host.assets.readDocument(assetId, 'provenance')?.doc,
                readMediaHistory: this.getGeneratedMediaHistoryContent,
                readArtifactReplay: node => this.host.capabilities.frontend.require(node.artifactTypeId).buildReplaySubmitData(
                    { provenance: this.assets.getArtifactProvenance(node) },
                ),
                readPrompt: node => this.workspaceHistory.getGeneratedOutputUserMessageText(node),
                findNode: this.findCanvasNodeById,
                review: request => this.host.assets.reviewGeneratedOutput(request),
                refreshAsset: async (assetId, capturedWorkspaceId) => {
                    const result = await this.host.assets.refresh(assetId, capturedWorkspaceId)

                    return 'error' in result ? result : {}
                },
                applyGeometry: this.applyApiCanvasGeometry,
                removeContextChips: this.context.removeLocal,
                refreshControls: this.scheduleGeneratedMediaControlsSync,
                refreshMarkers: () => this.branchMarkerPresentation.syncAll(),
                submit: this.submitCanvasGenerationRun,
                reportError: (message, detail) => console.error(message, detail),
            })
            this.outputDetails = new WorkspaceGeneratedOutputDetails({
                document: this.paneEl.ownerDocument,
                host: this.host,
                editors: this.editors,
                context: this.context,
                libraries: this.libraries,
                history: this.workspaceHistory,
                review: this.outputReview,
                createAssetViewPorts: this.assets.createViewPorts,
                getState: () => this.currentCanvasState,
                getPanelState: () => this.aiChatPanelState,
                persistPanelState: state => {
                    this.aiChatPanelState = state
                    this.persistAiChatSidebarState()
                },
                renderPanel: options => this.rightPanel?.render(options),
                syncFooters: state => this.outputControls.updateState(state),
                getMediaContent: this.getGeneratedMediaHistoryContent,
                getCapabilityProgressStatus: node => {
                    const generatedBy = node.generatedBy

                    return generatedBy
                        ? this.capabilityProgressRuns.get(generatedBy.conversationAssetId)?.get(generatedBy.capabilityRunId)?.status
                        : undefined
                },
                findNode: this.findCanvasNodeById,
                now: () => this.window.performance.now(),
                reportError: (message, error) => console.error(message, error),
            })
            this.projectionOverrides = this.liveNodeOverrides.createScope()
            this.remoteGeometryOverrides = this.liveNodeOverrides.createScope(1)
            this.projectionSceneKey = this.canvasRuntime.scene.scene.sceneKey
            this.callbacks.own(
                this.canvasRuntime.scene.subscribeScene(scene => {
                    if (
                        this.rendererDestroyed
                        || scene.sceneKey === this.projectionSceneKey
                    )
                        return

                    this.generationPlacements.clear()
                    this.mediaAnalysis.clear()
                    this.outputReview.clear()
                    this.conversationProjection.clear()
                    this.detachedAiChatThreadEditors.clear()
                    this.mediaOperationRecovery.clear()
                    this.projectionSceneKey = scene.sceneKey
                    this.projectionOverrides.destroy()
                    this.projectionOverrides = this.liveNodeOverrides.createScope()
                    this.resetRemoteGeometry()
                }),
            )
            this.viewportEl = this.canvasMediaLayer.worldElement as HTMLDivElement
            this.selectionController = new WorkspaceCanvasSelection({
                pane: this.paneEl,
                viewport: this.viewportEl,
                runtime: this.canvasRuntime,
                media: this.canvasMediaLayer,
                layers: this.nodeLayerManager,
                getState: () => this.currentCanvasState,
                getNodeWorldPosition: node => this.getNodeWorldPosition(node),
                getNodeGeometryOverride: nodeId => this.liveNodeOverrides.get(nodeId),
                getConnections: () => this.connectionManager,
                lockPan: () => this.panZoom?.lock({ selection: true }) ?? (() => {}),
                startGroupDrag: (event, nodeId) => this.handleDragStart(event, nodeId),
                suppressPaneClick: () => this.nodeGestures.suppressPaneClick(),
                addContext: this.context.add,
                scheduleEdges: this.scheduleEdgesRender,
                onChanged: selection => this.options.onPresenceChange?.({ selection }),
                menu: {
                    showNode: nodeId => this.interactions.menu.showNode(nodeId),
                    showEdge: edgeId => this.interactions.menu.showEdge(edgeId),
                    hide: () => this.interactions.menu.hide(),
                    repositionNode: nodeId => this.interactions.menu.repositionNode(nodeId),
                    repositionEdge: edgeId => this.interactions.menu.repositionEdge(edgeId),
                },
            })
            this.workspaceLoadingOutline = createWorkspaceLoadingOutline({
                layer: this.loadingLayer,
                paneEl: this.paneEl,
                settings: this.host.settings,
                onRetry: () => {
                    const targetWorkspaceId = this.workspaceId

                    if (!targetWorkspaceId)
                        return

                    this.workspaceLoadingOutline?.setErrorMessage(null)
                    void this.host.workspace.reload(targetWorkspaceId)
                },
            })
            this.videoControls = new WorkspaceVideoControls({
                document: this.paneEl.ownerDocument,
                settings: this.host.settings.videoControls,
                getVideo: nodeId => this.canvasMediaLayer?.playback.getVideoElement(nodeId),
                getAudio: nodeId => this.canvasMediaLayer?.playback.getAudioElement(nodeId),
                getBounds: node => this.canvasMediaLayer?.getNodeBounds(node.nodeId) ?? {
                    ...this.getNodeWorldPosition(node),
                    ...node.dimensions,
                },
                getViewport: this.getLiveViewport,
                getResizeSettings: () => ({
                    ...this.host.settings.mediaNode.resizeHandle,
                    useZoomCompensatedScaling: this.host.settings.mediaNode.useZoomCompensatedResizeHandleScaling,
                }),
                startDrag: (event, nodeId) => this.handleDragStart(event, nodeId),
                startResize: this.handleResizeStart,
                togglePlayback: nodeId => void this.canvasMediaLayer?.playback.toggle(nodeId),
            })
            this.mediaControlsViewportEl = this.videoControls.element
            this.paneEl.appendChild(this.mediaControlsViewportEl)
            this.outputControls = new WorkspaceOutputControls({
                document: this.paneEl.ownerDocument,
                settings: this.host.settings.mediaNode.generatedMediaControls,
                getState: () => this.currentCanvasState,
                getViewport: this.getLiveViewport,
                getBounds: (node, nodesById) => ({
                    ...this.getNodeWorldPosition(node, nodesById),
                    ...(this.liveNodeOverrides.get(node.nodeId)?.dimensions ?? node.dimensions),
                }),
                getPendingBounds: (nodeId, bounds) => {
                    const circle = this.getPendingGeneratedMediaBeforeFrameCircleGeometry(
                        nodeId,
                        bounds,
                        bounds,
                    )

                    return circle ? {
                        ...circle.position,
                        ...circle.dimensions,
                    } : null
                },
                getPendingNodeIds: this.getPendingGeneratedMediaBeforeFirstFrameNodeIds,
                getAsset: assetId => this.host.assets.read(assetId),
                getDocumentVersion: (assetId, role) => this.host.assets.readDocument(assetId, role)?.version,
                getDescriptor: this.assets.getDescriptor,
                getTraceStatus: node => this.outputDetails.getTraceState(node)?.status,
                isProgressActive: this.outputDetails.isProgressActive,
                isSelected: nodeId => this.outputDetails.targetsMatch(
                    this.aiChatPanelState.generatedOutputDetailsTarget,
                    {
                        kind: 'output',
                        nodeId,
                    },
                ),
                getVideo: nodeId => this.canvasMediaLayer?.playback.getVideoElement(nodeId),
                getAudio: nodeId => this.canvasMediaLayer?.playback.getAudioElement(nodeId),
                video: this.videoControls,
                createModelBadge: options => this.host.models.createBadge(options),
                mountTitle: (node, host) => this.canvasAssetViews.mountMetadata(
                    node,
                    host,
                    'node',
                ),
                queueAnalysis: node => this.queueCanvasMediaAnalysis(
                    node.nodeId,
                    this.getMediaDescriptorStillAssetId(node),
                ),
                onOpenDetails: nodeId => this.outputDetails.open(
                    {
                        kind: 'output',
                        nodeId,
                    },
                    { toggle: true },
                ),
                onAccept: nodeId => void this.outputDetails.accept('output-node', nodeId),
                onReject: nodeId => void this.deleteCanvasNodes(
                    new Set([nodeId]),
                ),
                onRegenerate: node => void this.outputDetails.regenerate({
                    scope: 'output-node',
                    mode: 'existing-prompt',
                    targetNodeId: node.nodeId,
                    outputNodes: [node],
                }),
                requestFrame: callback => this.window.requestAnimationFrame(callback),
                cancelFrame: handle => this.window.cancelAnimationFrame(handle),
                onError: error => console.error('[CANVAS][generated-media-controls]', error),
                onSync: event => {
                    if (this.debugLoggingEnabled)
                        console.info(
                            '[CANVAS][generated-media-controls]',
                            event.rebuilt ? 'sync-rebuild' : 'sync-skip-same-key',
                            event,
                        )
                },
            })
            this.paneEl.append(this.outputControls.element, this.outputControls.pendingElement)
            this.viewportBridge = createViewportBridge({
                viewportEl: this.viewportEl,
                viewportOverlayEls: [this.mediaControlsViewportEl],
                targets: () => [this.canvasMediaLayer],
            })

            if (this.currentCanvasState?.viewport)
                this.viewportBridge.applyViewport(this.currentCanvasState.viewport)

            this.createGlobalCanvasComposer()
            // In-place confirmation for canvas actions (e.g. saving an image to the Media Library).
            // Auto-dismisses via a single CSS animation, removed on animationend.
            this.canvasToastEl = null
            this.nodeGestures = new WorkspaceNodeGestures({
                pane: this.paneEl,
                readScope: () => !this.rendererDestroyed
                    && this.workspaceId
                    ? {
                        workspaceId: this.workspaceId,
                        sceneKey: this.canvasRuntime.scene.scene.sceneKey,
                    }
                    : null,
                readState: () => this.currentCanvasState,
                runtime: this.canvasRuntime,
                findElement: nodeId => this.viewportEl?.querySelector<HTMLElement>(`[data-node-id="${nodeId}"]`) ?? null,
                media: () => this.canvasMediaLayer,
                connections: () => this.connectionManager,
                geometry: this.workspaceGeometry,
                collisionSettings: this.host.settings.workspaceCollision.dragRelease,
                selectedNodeIds: () => this.selection.nodeIds,
                isSelected: nodeId => this.selectionController.isNodeSelected(nodeId),
                select: this.selectNode,
                toggleSelection: nodeId => this.selectionController.toggleNode(nodeId),
                bringToFront: element => this.nodeLayerManager.bringToFront(element),
                lockPan: () => this.panZoom?.lock() ?? (() => {}),
                getViewport: this.getLiveViewport,
                updateControlsTransform: this.updateGeneratedMediaControlsLiveTransform,
                updateControlsLayout: this.updateGeneratedMediaControlsLayout,
                scheduleEdges: this.scheduleEdgesRender,
                cancelEdges: this.cancelScheduledEdgesRender,
                repositionMenu: () => this.selectionController.repositionNodeMenu(),
                updateSelectionOverlay: this.selectionController.updateGroupOverlay,
                getSelectionBounds: this.selectionController.getOverlayBounds,
                shouldFillSelectionBounds: this.selectionController.shouldFillOverlayBounds,
                syncNodeGeometry: this.syncCanvasNodeDomGeometry,
                syncMedia: this.syncCanvasMediaLayer,
                rememberManualMarker: (node, dimensions) => {
                    this.projectionOverrides.set(
                        node.nodeId,
                        {
                            position: node.position,
                            dimensions,
                        },
                    )
                    this.branchMarkerProjectionOverrideNodeIds.add(node.nodeId)
                    this.manuallyPositionedBranchMarkerNodeIds.add(node.nodeId)
                },
                commit: this.commitCanvasState,
                preview: bounds => this.options.onGeometryPreview?.(
                    Array.from(
                        bounds,
                        ([nodeId, rect]) => ({
                            nodeId,
                            ...rect,
                        }),
                    ),
                ),
                finishPreview: this.options.onGeometryFinish,
                setTimer: (callback, delay) => {
                    const timer = this.window.setTimeout(callback, delay)

                    return () => this.window.clearTimeout(timer)
                },
            })
            this.nodeDeletion = new WorkspaceNodeDeletion({
                readScope: () => !this.rendererDestroyed
                    && this.workspaceId
                    ? {
                        workspaceId: this.workspaceId,
                        sceneKey: this.canvasRuntime.scene.scene.sceneKey,
                    }
                    : null,
                readState: () => this.currentCanvasState,
                getAsset: assetId => this.host.assets.read(assetId),
                clearSelection: () => this.selectionController.setNodes(
                    new Set(),
                ),
                resolveTree: this.resolveGeneratedMediaTreeState,
                rejectOutput: this.outputDetails.reject,
                getRequest: this.host.generation.get,
                cancelRequest: this.host.generation.cancel,
                removeOperation: (nodeId, operation) => this.operationStatusNodes.remove(nodeId, operation),
                detachAsset: this.onAssetDetach,
                commitTransient: this.commitTransientCanvasStatePreservingEditors,
                commit: this.commitCanvasState,
                removeContextChips: this.context.removeLocal,
                reportError: (message, detail) => console.error(message, detail),
                warn: (message, detail) => console.warn(message, detail),
            })
            this.interactions = new WorkspaceCanvasInteractions({
                pane: this.paneEl,
                viewport: this.viewportEl,
                gestures: this.nodeGestures,
                selection: this.selectionController,
                isDestroyed: () => this.rendererDestroyed,
                getState: () => this.currentCanvasState,
                getNode: this.findCanvasNodeById,
                getConnections: () => this.connectionManager,
                getWorldRect: (node, nodesById) => this.getNodeWorldRect(node, nodesById),
                getPendingCircle: this.getPendingGeneratedMediaBeforeFrameCircleGeometry,
                clientToWorld: (clientX, clientY) => this.canvasRuntime.clientToWorld({
                    x: clientX,
                    y: clientY,
                }),
                cancelInteraction: () => this.canvasRuntime.cancelInteraction('replaced'),
                suspendPanZoom: this.suspendPanZoomForNodePointer,
                startDrag: this.handleDragStart,
                deleteNodes: this.deleteCanvasNodes,
                downloadMedia: this.mediaReplacement.download,
                replaceMedia: this.mediaReplacement.choose,
                openAsset: assetId => {
                    this.openRightSidePanelToMode('media')
                    this.libraries.showMediaAsset(assetId)
                },
                commit: this.commitCanvasState,
                defaultConnectorCurve: this.host.settings.connector.lineCurve,
                onMenuChange: menu => this.options.onPresenceChange?.({ menu }),
                getMenuVisualScale: () =>
                    scaleCanvasControlsToScreenForZoom(
                        1,
                        this.getCurrentViewportZoom(),
                        getAdaptiveBoundedZoomScalingOptions(this.host.settings.canvasBubbleMenu.zoomScaling),
                    ),
            })
            this.rightPanel = this.options.sidePanel === false ? null : new WorkspaceRightPanel({
                pane: this.paneEl,
                widthHost: this.paneEl.closest<HTMLElement>('.workspace-canvas') ?? this.paneEl,
                settings: this.host.settings.rightSidePanel,
                switchSettings: this.host.settings.aiChatThread.panelSwitch,
                cssProperties: getWorkspaceRightPanelCssProperties(this.host.settings),
                getState: () => this.aiChatPanelState,
                onWidthChange: width => {
                    this.aiChatPanelState = {
                        ...this.aiChatPanelState,
                        width,
                    }
                    this.persistAiChatSidebarState()
                },
                onModeChange: topLevelMode => {
                    this.aiChatPanelState = {
                        ...this.aiChatPanelState,
                        topLevelMode,
                        generatedOutputDetailsTarget: undefined,
                    }
                    this.persistAiChatSidebarState()
                },
                onOpenChange: open => {
                    if (open)
                        this.openAiChatPanel()
                    else
                        void this.closeAiChatPanel()
                },
                mountContent: (host, mode) => {
                    if (
                        this.browser
                        && (mode === 'artifacts' || (mode === 'aiThreads' && !this.aiChatPanelState.generatedOutputDetailsTarget))
                    )
                        return this.browser.mount(host, mode)

                    return this.outputDetails.mountContent(host, mode)
                },
                acquirePanLock: () => this.panZoom?.lock() ?? (() => {}),
                requestFrame: callback => this.window.requestAnimationFrame(callback),
                cancelFrame: handle => this.window.cancelAnimationFrame(handle),
                setTimer: (callback, delay) => this.window.setTimeout(callback, delay),
                clearTimer: handle => this.window.clearTimeout(handle),
                onError: error => console.error('[CANVAS][right-panel]', error),
            })
            this.pendingGeneratedImagePlacements = this.generationPlacements.placements
            this.pendingBranchMarkers = this.generationPlacements.markers
            // Explicit branch-marker UI phase, driven by media pipeline events instead of
            // ProseMirror receiving flags. ProseMirror's isReceivingAnimation stays true for
            // the whole media workflow, so it cannot distinguish "visible assistant text is
            // streaming" from "text is done but the media placeholder has not appeared yet".
            // Keyed by marker nodeId so the phase survives incoming workspace-state
            // replacements that drop the marker's transient pendingState.
            this.branchMarkerUiPhaseByNodeId = this.generationPlacements.phases
            this.generationHandlers = new WorkspaceGenerationHandlers(
                this.generationEvents,
                {
                    readScope: () => !this.rendererDestroyed
                        && this.workspaceId
                        ? {
                            workspaceId: this.workspaceId,
                            sceneKey: this.canvasRuntime.scene.scene.sceneKey,
                        }
                        : null,
                    readCanvasState: () => this.currentCanvasState,
                    readThreads: () => this.currentAiChatThreads,
                    placements: this.generationPlacements,
                    trackers: this.mediaTrackers,
                    settlement: this.generationSettlement,
                    handoff: this.markerHandoff,
                    lineage: this.lineageProjection,
                    geometry: this.workspaceGeometry,
                    apiGeometry: { applyApiCanvasGeometry: this.applyApiCanvasGeometry },
                    recovery: this.mediaOperationRecovery,
                    analysis: this.mediaAnalysis,
                    visuals: this.generationVisuals,
                    refreshAsset: async (assetId, sourceWorkspaceId) => {
                        const refreshed = await this.host.assets.refresh(assetId, sourceWorkspaceId)

                        if ('error' in refreshed)
                            throw new Error(`GENERATED_ASSET_REFRESH_FAILED:${refreshed.error}`)
                    },
                    reloadWorkspace: this.host.workspace.reload,
                    applyCapabilityRunEventToBranchMarkers: this.applyCapabilityRunEventToBranchMarkers,
                    handleWorkspaceContextResolution: this.handleWorkspaceContextResolution,
                    setGeneratingReferenceNodeIds: this.setGeneratingReferenceNodeIds,
                    clearGeneratingReferenceNodeIds: this.clearGeneratingReferenceNodeIds,
                    clearGeneratingReferencesAfterPromptHandoff: this.clearGeneratingReferencesAfterPromptHandoff,
                    clearGeneratingReferencesOnFirstPixels: this.clearGeneratingReferencesOnFirstPixels,
                    settleDetachedCanvasRun: this.settleDetachedCanvasRun,
                    scheduleDetachedCanvasRunTeardown: this.scheduleDetachedCanvasRunTeardown,
                    applyMediaOperationRecoveryResult: result => this.operationStatusNodes.applyRecovery(result),
                    syncGeneratingMediaNodes: this.syncGeneratingMediaNodes,
                    syncCanvasMediaLayer: this.syncCanvasMediaLayer,
                    syncCanvasNodeDomGeometry: this.syncCanvasNodeDomGeometry,
                    setTransientImageSource: (nodeId, source) => this.canvasMediaLayer?.setTransientImageSource(nodeId, source),
                    renderNow: () => this.canvasMediaLayer?.renderNow(),
                    removeSelection: nodeId => this.selection.remove(nodeId),
                    rebalanceGeneratedMediaTrees: this.rebalanceGeneratedMediaTrees,
                    commitTransientCanvasStatePreservingEditors: this.commitTransientCanvasStatePreservingEditors,
                    appendCanvasNodeToDOM: this.appendCanvasNodeToDOM,
                    appendBranchMarkerNodeToDOM: this.appendBranchMarkerNodeToDOM,
                    hasNodeElement: nodeId => Boolean(
                        this.viewportEl.querySelector(`[data-node-id="${nodeId}"]`),
                    ),
                    debugLoggingEnabled: this.debugLoggingEnabled,
                    debugGeneratedMediaLifecycle: this.debugGeneratedMediaLifecycle,
                    log: (level, ...details) => console[level](...details),
                },
            )
            this.branchMarkerGeneration = new WorkspaceBranchMarkerGeneration({
                canAct: () => !this.rendererDestroyed,
                getState: () => this.currentCanvasState,
                getScene: () => ({
                    workspaceId: this.workspaceId,
                    sceneKey: this.canvasRuntime.scene.scene.sceneKey,
                }),
                isCurrentScene: this.isCurrentScene,
                imageTrackers: this.partialImageTracker,
                videoTrackers: this.videoGenerationTracker,
                isWaitingForFrame: this.isGeneratedMediaCanvasNodeWaitingForFrame,
                pruneTrackers: this.pruneApiCanvasRemovedGeneratedMediaTrackers,
                removeSelection: nodeId => this.selection.remove(nodeId),
                commit: this.commitTransientCanvasStatePreservingEditors,
                removeNodes: this.removeApiCanvasRemovedNodesFromDOM,
                syncConnections: () => this.syncConnectionManagerForCurrentCanvasState({ flushRenderer: true }),
                cancelledRequests: this.cancelledMediaGenerationRequestIds,
                settleRequest: (
                    threadId,
                    generationRequestId,
                    options,
                ) => this.settleMediaGenerationRequest(
                    threadId,
                    generationRequestId,
                    undefined,
                    options,
                ),
                clearPlacements: this.clearPendingGeneratedMediaPlacementsForThread,
                settleMarkers: this.settleBranchMarkersForGenerationRequest,
                settleConversation: this.settleDetachedCanvasRun,
                scheduleTeardown: this.scheduleDetachedCanvasRunTeardown,
                refreshMarkers: this.branchMarkerProjection.refresh,
                stopConversation: this.host.generation.stopConversation,
                applyGeometry: this.applyApiCanvasGeometry,
                refreshConversation: threadId => this.conversationProjection.refresh(threadId),
                reportError: (message, detail) => console.error(message, detail),
            })
            this.operationStatusNodes = new WorkspaceOperationStatusNodes({
                host: this.host,
                shells: this.nodeShells,
                getWorkspaceId: () => this.workspaceId,
                getState: () => this.currentCanvasState,
                replaceState: state => void (this.currentCanvasState = state),
                captureAdmission: this.captureSceneAdmission,
                commit: this.commitCanvasStatePreservingEditors,
                commitTransient: this.commitTransientCanvasStatePreservingEditors,
                removeSelection: nodeId => this.selection.remove(nodeId),
                rebalance: this.rebalanceGeneratedMediaTrees,
                removeNodes: this.removeApiCanvasRemovedNodesFromDOM,
                pruneTrackers: this.pruneApiCanvasRemovedGeneratedMediaTrackers,
                clearTransientImage: nodeId => this.canvasMediaLayer?.setTransientImageSource(nodeId, null),
                syncNode: this.syncExistingOperationStatusNodeToDOM,
                syncGeometry: this.syncCanvasNodeDomGeometry,
                syncMedia: state => this.syncCanvasMediaLayer(state),
                syncControls: this.scheduleGeneratedMediaControlsSync,
                syncMarkers: () => this.branchMarkerPresentation.syncAll(),
                syncConnections: this.syncConnectionsAfterManualNodeAppend,
                syncProgress: this.outputDetails.syncProgress,
                ensureRecovery: node => void this.mediaOperationRecovery.ensure(node),
                addContext: this.context.add,
                getComposer: () => this.globalCanvasComposer,
            })
            this.visibility = new WorkspaceCanvasVisibility({
                hasStartedMedia: this.hasStartedGeneratedMediaForBranchMarkerNode,
                ensureOperation: node => this.mediaOperationRecovery.ensure(node),
                reportedOwnershipKeys: this.branchMarkerHandoffDebugKeys,
                reportUnknownType: nodeType => console.warn(`Unknown canvas node type: ${nodeType}`),
                reportOwnership: details => console.info('[CANVAS] branch marker structural ownership', details),
            })
            // Re-clamp the product panel when its available pane size changes.
            this.resizeObserver = new ResizeObserver(() => {
                this.paneRect = this.paneEl.getBoundingClientRect()
                // The max width depends on pane width, so re-clamp through the SidePanel.
                // It re-emits the clamped width, which reflectRightSidePanelWidth applies.
                this.rightPanel?.applyConstraints()
            })
            this.resizeObserver.observe(this.paneEl)
            // Guards viewport reporting during startup. Until the persisted viewport
            // has been applied (initializePanZoom or the first render pass), any
            // pan/zoom event is spurious — e.g. a 1px scroll nudge from side-panel
            // controls mounting — and reporting it would persist a default viewport
            // over the stored one.
            this.persistedViewportApplied = false
            this.panZoomConfig = {
                ...defaultPanZoomConfig(transform => {
                    const zoomChanged = transform[2] !== this.lastTransform[2]
                    const vp: Viewport = {
                        x: transform[0],
                        y: transform[1],
                        zoom: transform[2],
                    }
                    this.syncViewportInteractionState(vp)

                    if (this.persistedViewportApplied)
                        this.updateCurrentCanvasViewport(vp)

                    this.viewportBridge?.applyViewport(vp)
                    this.updateGeneratedMediaControlsLayout()

                    if (zoomChanged) {
                        this.branchMarkerPresentation.updateZoom(
                            this.getBranchMarkerReviewZoomScale(vp.zoom),
                        )

                        if (this.host.settings.mediaNode.useZoomCompensatedResizeHandleScaling)
                            this.pendingHandleZoom = vp.zoom

                        if (this.host.settings.connector.useZoomCompensatedScaling) {
                            const hasPreFrameConnectorBounds = this.getPendingGeneratedMediaBeforeFirstFrameNodeIds().size > 0

                            if (
                                hasPreFrameConnectorBounds
                                && this.connectionManager
                                && this.currentCanvasState
                            ) {
                                this.canvasMediaLayer?.sync(this.currentCanvasState)
                                this.connectionManager.render()
                                this.canvasMediaLayer?.renderNow()
                            } else {
                                // Recompute and flush the connector canvas in the same turn as the DOM
                                // viewport transform. If the pan/zoom callback runs inside a rAF, waiting
                                // for PIXI's scheduled rAF lets the browser paint one frame where nodes
                                // have moved but connectors still show the previous canvas bitmap.
                                const connectorsRecomputed = this.connectionManager?.recomputeConnectorGeometry(vp.zoom) ?? false

                                if (connectorsRecomputed)
                                    this.canvasMediaLayer?.renderNow()
                            }

                            this.scheduleEdgesRender()
                        }
                    }

                    // Defer all layout-forcing DOM work to a separate frame
                    this.scheduleTransformSideEffects()

                    if (this.persistedViewportApplied)
                        this.onViewportChange?.(vp)
                }),
                ...this.options.panZoomConfig,
            }
            // Every generated output hanging off the marker, regardless of kind. Branch
            // marker controls must never vary by what was generated.
            this.lastNodeStructureKey = getNodeStructureKey(this.currentCanvasState)
            this.lastVisualSyncKey = getCanvasVisualSyncKey(this.currentCanvasState)
            this.lastDocumentsKey = this.threadState.getDocumentsKey(this.currentDocuments)
            this.lastThreadsKey = this.threadState.getThreadsKey(this.currentAiChatThreads)
            this.rendering = new WorkspaceCanvasRendering({
                getWorkspaceId: () => this.workspaceId,
                setWorkspaceId: workspaceId => void (this.workspaceId = workspaceId),
                getRenderedWorkspaceId: () => this.renderedWorkspaceId,
                setRenderedWorkspaceId: workspaceId => {
                    this.renderedWorkspaceId = workspaceId
                    this.presentedWorkspaceId = workspaceId
                },
                getLoadingStatus: () => this.lastWorkspaceLoadingStatus as LoadingStatus,
                setLoadingVisible: visible => this.workspaceLoadingOutline?.setVisible(visible),
                getPendingVisualCommit: () => this.pendingLocalCanvasVisualCommit,
                setPendingVisualCommit: commit => void (this.pendingLocalCanvasVisualCommit = commit),
                getState: () => this.currentCanvasState,
                setState: state => void (this.currentCanvasState = state),
                setDocuments: documents => void (this.currentDocuments = documents),
                setThreads: threads => void (this.currentAiChatThreads = threads),
                getPanelState: () => this.aiChatPanelState,
                getKeys: () => ({
                    nodeStructure: this.lastNodeStructureKey,
                    visual: this.lastVisualSyncKey,
                    documents: this.lastDocumentsKey,
                    threads: this.lastThreadsKey,
                }),
                setKeys: keys => {
                    if (keys.nodeStructure !== undefined)
                        this.lastNodeStructureKey = keys.nodeStructure

                    if (keys.visual !== undefined)
                        this.lastVisualSyncKey = keys.visual

                    if (keys.documents !== undefined)
                        this.lastDocumentsKey = keys.documents

                    if (keys.threads !== undefined)
                        this.lastThreadsKey = keys.threads
                },
                getLiveViewport: this.getLiveViewport,
                isViewportLocked: () => this.panZoom?.locked ?? false,
                syncPanZoom: viewport => this.panZoom?.syncViewport(viewport),
                syncViewportInteraction: this.syncViewportInteractionState,
                applyViewport: viewport => this.viewportBridge?.applyViewport(viewport),
                resetStaleMediaAnalysis: this.resetStaleAnalyzingMediaDescriptors,
                preserveActiveMedia: this.preserveActiveGeneratedMediaTrackersInState,
                mergeThreads: this.threadState.merge,
                getDocumentsKey: this.threadState.getDocumentsKey,
                getThreadsKey: this.threadState.getThreadsKey,
                clearWorkspaceRuntime: this.clearWorkspaceRuntime,
                releaseWorkspaceResources: this.releaseWorkspaceResources,
                publishState: state => this.onCanvasStateChange?.(state),
                syncPanelState: this.syncActiveAiChatPanelFromState,
                clearVisualContent: this.clearWorkspaceVisualContent,
                renderNodes: this.renderNodes,
                syncDocuments: documents => this.documentNodes.syncDocuments(documents),
                syncMarkers: () => this.branchMarkerPresentation.syncAll(),
                hasPanelElement: () => Boolean(this.rightPanel?.element),
                isPanelClosing: () => this.rightPanel?.isClosing ?? false,
                renderDetails: this.outputDetails.render,
                destroyPanel: () => this.destroyActiveAiChatPanel(false),
                refreshMarkerThreads: this.branchMarkerProjection.refreshThreads,
                hasConnections: () => Boolean(this.connectionManager),
                syncNodeGeometry: state => this.syncCanvasNodeDomGeometry(state.nodes),
                syncCanvasLayer: state => this.canvasMediaLayer?.sync(state),
                scheduleEdges: this.scheduleEdgesRender,
                syncMedia: this.syncCanvasMediaLayer,
                syncControls: this.syncGeneratedMediaControls,
                updateControlsLayout: this.updateGeneratedMediaControlsLayout,
                reattachRuns: this.reattachDetachedCanvasRunListenersForActiveMarkers,
                createComposer: this.createGlobalCanvasComposer,
                markPersistedViewportApplied: () => void (this.persistedViewportApplied = true),
                isDebugEnabled: () => this.debugLoggingEnabled,
                debug: (event, details) => console.info(
                    '[CANVAS][render-state]',
                    event,
                    details,
                ),
            })
            this.unlockCanvasScrollLayers = lockCanvasScrollLayers([this.paneEl, this.viewportEl, this.paneEl.parentElement])
            this.canvasRuntime.installKeyboard({
                onEscape: () => {
                    if (this.followedActor)
                        return

                    this.selectionController.clearEdgeSelection(true)
                    this.selectNode(null)
                },
                onDelete: () => {
                    if (this.followedActor)
                        return false

                    if (this.selection.nodeIds.size > 0) {
                        void this.deleteCanvasNodes(
                            new Set(this.selection.nodeIds),
                        )

                        return true
                    }

                    if (!this.selectionController.selectedEdgeId)
                        return false

                    this.connectionManager?.deleteSelectedEdge()
                    this.interactions.menu.hide()

                    return true
                },
            })
            const releaseCommands = this.options.sidePanel === false ? undefined : this.host.onOpenCapabilityLibrary?.(targetWorkspaceId => {
                if (
                    this.rendererDestroyed
                    || targetWorkspaceId && targetWorkspaceId !== this.workspaceId
                )
                    return

                this.openRightSidePanelToMode('capabilities')
            })

            if (releaseCommands)
                this.callbacks.own(releaseCommands)

            this.initializePanZoom()
            this.canvasRuntime.setScrollCapture(this.options.scrollCapture ?? workspaceCanvasScrollCapture)
            this.canvasRuntime.setFitOptions(this.options.fit ?? {})
            this.setLocked(this.options.locked ?? false)
            this.canvasRuntime.setAutoFit(this.options.autoFit ?? false)
            this.syncActiveAiChatPanelFromState()

            if (!this.aiChatPanelState.isOpen)
                this.ensureActiveRightSidePanel()

            // Create the connection manager up front so connector edges render even when
            // the canvas mounts empty. renderNodes() only calls ensureConnectionManager()
            // after an early-return guard on currentCanvasState, so a workspace that starts
            // with no nodes (e.g. the first branch from the canvas-wide composer) would
            // otherwise never get a connection manager — edges get committed to state but
            // never drawn until a reload runs renderNodes() with a non-null state.
            this.ensureConnectionManager()
            this.renderNodes()

            if (this.currentCanvasState)
                this.presentedWorkspaceId = this.workspaceId

            this.reattachDetachedCanvasRunListenersForActiveMarkers()
            this.syncCanvasMediaLayer(this.currentCanvasState)

            if (
                this.initialStaleMediaAnalysisReset
                && this.currentCanvasState
            ) {
                this.initialStaleMediaAnalysisReset = false
                this.pendingLocalCanvasVisualCommit = createPendingCanvasVisualCommit(this.currentCanvasState)
                this.onCanvasStateChange?.(this.currentCanvasState)
            }

            this.hasObservedInitialAiModelsStore = false
            this.unsubscribeAiModelsStore = this.host.models.subscribe(() => {
                if (this.rendererDestroyed)
                    return

                if (!this.hasObservedInitialAiModelsStore) {
                    this.hasObservedInitialAiModelsStore = true

                    return
                }

                this.scheduleGeneratedMediaControlsSync()
                this.branchMarkerPresentation.syncAll()
            })
            this.observedAssetRevisions = new Map<string, number>()
            this.hasObservedInitialAssetsStore = false
            this.unsubscribeAssetsStore = this.host.assets.subscribe(({ items }) => {
                if (this.rendererDestroyed)
                    return

                const nextAssetRevisions = new Map(
                    Array.from(items, ([assetId, asset]) => [assetId, asset.revision]),
                )

                if (!this.hasObservedInitialAssetsStore) {
                    this.hasObservedInitialAssetsStore = true
                    this.observedAssetRevisions = nextAssetRevisions

                    return
                }

                const changedAssetIds = new Set<string>()

                for (const [assetId, revision] of nextAssetRevisions) {
                    if (this.observedAssetRevisions.get(assetId) !== revision)
                        changedAssetIds.add(assetId)
                }

                this.observedAssetRevisions = nextAssetRevisions
                this.canvasMediaLayer?.refreshAssets(changedAssetIds)

                if (changedAssetIds.size > 0)
                    this.syncCanvasMediaLayer(this.currentCanvasState)

                this.scheduleGeneratedMediaControlsSync()
                this.branchMarkerPresentation.syncAll()
                const detailsNode = this.outputDetails.resolveNode(this.aiChatPanelState.generatedOutputDetailsTarget)
                const detailsAssetId = detailsNode
                    ? this.isBranchMarkerNode(detailsNode)
                        ? detailsNode.conversationAssetId
                        : detailsNode.assetId
                    : null

                if (
                    detailsAssetId
                    && changedAssetIds.has(detailsAssetId)
                    && this.rightPanel?.element
                )
                    this.outputDetails.render({
                        preserveModeSwitch: true,
                        animateOpen: false,
                    })
            })
            this.unsubscribeWorkspaceStore = this.host.workspace.subscribe(({
                loadingStatus,
                error,
            }) => {
                if (this.rendererDestroyed)
                    return

                this.lastWorkspaceLoadingStatus = loadingStatus

                if (loadingStatus === LoadingStatus.error) {
                    this.workspaceLoadingOutline?.setVisible(false)
                    this.workspaceLoadingOutline?.setErrorMessage(
                        this.getWorkspaceLoadErrorMessage(error),
                    )
                } else if (loadingStatus === LoadingStatus.loading)
                    this.workspaceLoadingOutline?.setErrorMessage(null)
            })

            if (this.host.theme)
                this.callbacks.own(
                    this.host.theme.subscribe(theme => this.setTheme(theme)),
                )
        } catch (error) {
            try {
                this.destroy()
            } catch (cleanupError) {
                throw new AggregateError([error, cleanupError], 'Workspace canvas construction failed')
            }

            throw error
        }
    }

    private resetStaleAnalyzingMediaDescriptors = (canvasState: CanvasState): {
        state: CanvasState
        changed: boolean
    } => ({
        state: canvasState,
        changed: false,
    })

    private isWorkspaceCanvasDebugEnabled = (): boolean => this.host.debugEnabled()

    private isCurrentScene = (
        originWorkspaceId: string,
        originSceneKey: string,
    ): boolean => !this.rendererDestroyed && this.workspaceId === originWorkspaceId && this.canvasRuntime.scene.scene.sceneKey === originSceneKey

    private deleteCanvasNodes = async (nodeIds: ReadonlySet<string>): Promise<void> => void (await this.nodeDeletion.deleteCanvasNodes(nodeIds))

    private getCanvasNodesById = (nodes: CanvasNode[] = this.currentCanvasState?.nodes ?? []): Map<string, CanvasNode> => new Map(
        nodes.map((node: CanvasNode) => [node.nodeId, node]),
    )

    private getNodeWorldPosition = (
        node: CanvasNode,
        nodesById: Map<string, CanvasNode> = this.getCanvasNodesById(),
    ): {
        x: number
        y: number
    } => this.liveNodeOverrides.worldPosition(node, nodesById)

    private getNodeWorldRect = (
        node: CanvasNode,
        nodesById: Map<string, CanvasNode> = this.getCanvasNodesById(),
    ): Rect => this.liveNodeOverrides.worldBounds(node, nodesById)

    private syncCanvasNodeDomGeometry = (nodes: CanvasNode[]): void => {
        if (!this.viewportEl)
            return

        const nodesById = this.getCanvasNodesById(this.currentCanvasState?.nodes ?? nodes)

        for (const node of nodes) {
            const position = this.getNodeWorldPosition(node, nodesById)
            const dimensions = this.liveNodeOverrides.get(node.nodeId)?.dimensions ?? node.dimensions
            const nodeEl = this.viewportEl.querySelector(`[data-node-id="${node.nodeId}"]`) as HTMLElement | null
            this.canvasMediaLayer?.setNodeLiveTransform(
                node.nodeId,
                position,
                dimensions,
            )

            if (nodeEl)
                this.updatePendingGeneratedMediaBeforeFrameClass(nodeEl, node.nodeId)

            this.updateGeneratedMediaControlsLiveTransform(
                node.nodeId,
                position,
                dimensions,
                this.getLiveViewport(),
            )
        }

        this.selectionController.updateGroupOverlay()
        this.selectionController.repositionNodeMenu()
    }

    private findBranchMarkerNodeEl = (nodeId: string): HTMLElement | null =>
        this.viewportEl.querySelector(`[data-node-id="${nodeId}"]`) as HTMLElement | null

    private findBranchMarkerNodeElForNode = (node: BranchMarkerNode): HTMLElement | null => this.findBranchMarkerNodeEl(node.nodeId)

    private updateGeneratedMediaControlsLiveTransform = (
        nodeId: string,
        position: {
            x: number
            y: number
        },
        dimensions: {
            width: number
            height: number
        },
        viewport: Viewport,
    ): void =>
        void this.outputControls.update(
            nodeId,
            {
                ...position,
                ...dimensions,
            },
            viewport,
        )

    private updateGeneratedMediaControlsLayout = (viewport: Viewport = this.getLiveViewport()): void => void this.outputControls.layout(viewport)

    private destroyGeneratedMediaControls = (): void => {
        try {
            this.outputControls.clear()
        } finally {
            this.canvasAssetViews.clear()
        }
    }

    private destroyMediaGenerationProgressInstance = (instanceKey: string): void => {
        this.mediaGenerationProgressInstances.get(instanceKey)?.destroy()
        this.mediaGenerationProgressInstances.delete(instanceKey)
    }

    private resetGeneratedMediaControlsSyncKey = (): void => void this.outputControls.invalidate()

    private scheduleGeneratedMediaControlsSync = (): void => void this.outputControls.schedule()

    private syncGeneratedOutputNodeFooters = (canvasState: CanvasState | null): void => void this.outputControls.updateState(canvasState)

    private syncGeneratedMediaControls = (canvasState: CanvasState | null = this.currentCanvasState): void =>
        void this.outputControls.sync(canvasState)

    private syncGeneratingMediaNodes = (canvasState: CanvasState | null = this.currentCanvasState): void =>
        void this.generationVisuals.sync(canvasState)

    private clearFinalizingGeneratedImageOutline = (nodeId: string): void => void this.generationVisuals.clearCompletion(nodeId)

    private getPendingGeneratedMediaBeforeFirstFrameNodeIds = (): Set<string> => this.generationVisuals.pendingNodeIds()

    private isGeneratedMediaCanvasNodeWaitingForFrame = (node: CanvasNode): node is ImageCanvasNode | VideoCanvasNode =>
        this.generationVisuals.isWaitingForFrame(node)

    private isPendingGeneratedMediaBeforeFirstFrame = (nodeId: string): boolean => this.generationVisuals.isPending(nodeId)

    private updatePendingGeneratedMediaBeforeFrameClass = (
        nodeEl: HTMLElement,
        nodeId: string,
    ): void => void this.generationVisuals.updateHitArea(nodeEl, nodeId)

    private syncCanvasMediaLayer = (canvasState: CanvasState | null = this.currentCanvasState): void => {
        this.syncGeneratingMediaNodes(canvasState)
        this.canvasMediaLayer?.sync(canvasState)
        this.syncGeneratedMediaControls(canvasState)
    }

    private getInsertionPaneSize = (): {
        width: number
        height: number
    } => {
        const rect = this.paneRect ?? this.paneEl.getBoundingClientRect()

        return {
            width: rect.width,
            height: rect.height,
        }
    }

    private getCanvasVisibleAreaForApiProjection = (): {
        width: number
        height: number
    } | undefined => this.workspaceGeometry.getCanvasVisibleAreaForApiProjection()

    private getCenteredInsertionPosition = (dimensions: {
        width: number
        height: number
    }): {
        x: number
        y: number
    } => this.workspaceGeometry.getCenteredInsertionPosition(dimensions)

    private getCanvasNodeCollisionRect = (
        node: CanvasNode,
        worldPosition: {
            x: number
            y: number
        },
    ): Rect => this.workspaceGeometry.getCanvasNodeCollisionRect(node, worldPosition)

    private resolveTopLevelNodeCollisions = (nodes: CanvasNode[]): CanvasNode[] => this.workspaceGeometry.resolveTopLevelNodeCollisions(nodes)

    private clearStartedBranchMarkerProjectionOverrides = (startedMarkerNodeIds: Iterable<string>): void => {
        for (const markerId of startedMarkerNodeIds) {
            this.projectionOverrides.delete(markerId)
            this.branchMarkerProjectionOverrideNodeIds.delete(markerId)
            this.manuallyPositionedBranchMarkerNodeIds.delete(markerId)
        }
    }

    private createGeneratedMediaRebalancePipeline = (): GeneratedMediaRebalancePipeline =>
        this.workspaceGeometry.createGeneratedMediaRebalancePipeline()

    private rebalanceGeneratedMediaTrees = (
        nodes: CanvasNode[],
        edges: WorkspaceEdge[],
    ): CanvasNode[] => {
        const result = this.createGeneratedMediaRebalancePipeline().rebalance(nodes, edges)
        this.clearStartedBranchMarkerProjectionOverrides(result.startedMarkerNodeIds)

        return result.nodes
    }

    private getPendingGeneratedMediaBeforeFrameCircleGeometry = (
        nodeId: string,
        position: {
            x: number
            y: number
        },
        dimensions: {
            width: number
            height: number
        },
    ): CanvasGeometry | null => this.workspaceGeometry.getPendingGeneratedMediaBeforeFrameCircleGeometry(
        nodeId,
        position,
        dimensions,
    )

    private getPendingGeneratedMediaBeforeFrameCircleInset = (dimensions: {
        width: number
        height: number
    }): {
        x: number
        y: number
        size: number
    } => this.workspaceGeometry.getPendingGeneratedMediaBeforeFrameCircleInset(dimensions)

    private getPendingGeneratedMediaBeforeFrameVisualGeometry = (
        nodeId: string,
        position: {
            x: number
            y: number
        },
        dimensions: {
            width: number
            height: number
        },
    ): CanvasGeometry | null => {
        const circleGeometry = this.getPendingGeneratedMediaBeforeFrameCircleGeometry(
            nodeId,
            position,
            dimensions,
        )

        if (!circleGeometry)
            return null

        const animation = this.host.settings.mediaNode.inProgressOutlineAnimation
        const outlineStrokeScale = scaleCanvasControlsWorldSizeForZoom(
            1,
            this.getCurrentViewportZoom(),
            getAdaptiveBoundedZoomScalingOptions(animation.zoomScaling),
        )
        const outlineGap = Number.isFinite(animation.gap) ? Math.max(0, animation.gap) : 0
        const outlineWidth = Number.isFinite(animation.snakeWidth) ? Math.max(0, animation.snakeWidth) : 0
        const outlineOutset = (outlineGap + outlineWidth) * outlineStrokeScale

        return {
            position: {
                x: circleGeometry.position.x - outlineOutset,
                y: circleGeometry.position.y - outlineOutset,
            },
            dimensions: {
                width: circleGeometry.dimensions.width + outlineOutset * 2,
                height: circleGeometry.dimensions.height + outlineOutset * 2,
            },
        }
    }

    private syncViewportInteractionState = (viewport: Viewport): void => {
        this.lastTransform = [viewport.x, viewport.y, viewport.zoom]
        this.paneRect = this.paneEl.getBoundingClientRect()
    }

    private updateCurrentCanvasViewport = (viewport: Viewport): void => {
        if (!this.currentCanvasState)
            return

        this.currentCanvasState = {
            ...this.currentCanvasState,
            viewport,
        }
        this.pendingLocalCanvasVisualCommit = updatePendingCanvasVisualCommitViewport(this.pendingLocalCanvasVisualCommit, viewport)
    }

    private getLiveViewport = (): Viewport => ({
        x: this.lastTransform[0],
        y: this.lastTransform[1],
        zoom: this.lastTransform[2],
    })

    private ensureActiveRightSidePanel = (): void => void this.rightPanel?.ensure()

    private destroyActiveAiChatPanel = (destroySidePanel = false): void => {
        if (destroySidePanel)
            this.rightPanel?.destroy()
        else
            this.rightPanel?.clear()

        this.context.refresh()
    }

    private persistAiChatSidebarState = (): void => {
        if (
            !this.currentCanvasState
            || this.followedActor
        )
            return

        this.options.onPresenceChange?.({ panel: this.getPresencePanel() })
        this.writeConversationContext()
        const nextCanvasState = setAiChatPanelState(
            this.currentCanvasState,
            {
                ...this.aiChatPanelState,
                contextChips: getAiChatPanelState(this.currentCanvasState).contextChips,
            },
        )

        if (JSON.stringify(this.currentCanvasState.aiChatPanel) === JSON.stringify(nextCanvasState.aiChatPanel))
            return

        this.commitCanvasMetadataState(nextCanvasState)
    }

    private syncActiveAiChatPanelFromState = (): void => {
        const previousChips = this.aiChatPanelState.contextChips
        this.aiChatPanelState = getAiChatPanelState(this.currentCanvasState)
        const panel = this.followedActor?.panel

        if (panel) {
            this.aiChatPanelState = {
                ...this.aiChatPanelState,
                isOpen: panel.isOpen,
                topLevelMode: panel.mode,
                width: panel.width,
                generatedOutputDetailsTarget: panel.detailsTarget ?? undefined,
            }
        }

        const contextChips = panel?.contextNodeIds
            ? panel.contextNodeIds.filter(
                nodeId => Boolean(
                    this.findCanvasNodeById(nodeId),
                ),
            )
            : this.followedActor
                ? []
                : previousChips
        this.aiChatPanelState.contextChips = contextChips

        if (JSON.stringify(previousChips) !== JSON.stringify(contextChips))
            this.context.refresh()

        this.rightPanel?.syncState()
    }

    private writeConversationContext(): void {
        try {
            this.host.storage.setItem(
                `lixpi:conversation-context:${this.host.workspace.userId()}:${this.workspaceId}:${this.contextDraftConversationId}`,
                JSON.stringify(this.ownContextChips ?? this.aiChatPanelState.contextChips),
            )
        } catch {}
    }

    private selectConversationContext(conversationAssetId: string): void {
        this.writeConversationContext()
        this.contextDraftConversationId = conversationAssetId || 'new'
        let saved: unknown
        let migrated = false
        const migrationKey = `lixpi:conversation-context-migrated:${this.host.workspace.userId()}:${this.workspaceId}`

        try {
            const raw = this.host.storage.getItem(
                `lixpi:conversation-context:${this.host.workspace.userId()}:${this.workspaceId}:${this.contextDraftConversationId}`,
            )
            saved = raw ? JSON.parse(raw) : undefined
            migrated = this.host.storage.getItem(migrationKey) === 'true'
            this.host.storage.setItem(migrationKey, 'true')
        } catch {}

        const contextChips = Array.isArray(saved)
            ? saved.filter((id): id is string => typeof id === 'string' && this.currentCanvasState?.nodes.some(node => node.nodeId === id) === true)
            : this.contextDraftInitialized
                || migrated
                ? []
                : this.ownContextChips ?? this.aiChatPanelState.contextChips

        if (this.followedActor) {
            this.ownContextChips = contextChips
            this.contextDraftInitialized = true
            this.writeConversationContext()

            return
        }

        this.aiChatPanelState = {
            ...this.aiChatPanelState,
            contextChips,
        }
        this.contextDraftInitialized = true
        this.writeConversationContext()
        this.context.refresh()
    }

    private openAiChatPanel = (): void => {
        if (!this.rightPanel)
            return

        this.syncActiveAiChatPanelFromState()
        this.aiChatPanelState = {
            ...this.aiChatPanelState,
            isOpen: true,
        }
        this.persistAiChatSidebarState()
        this.outputDetails.render()
    }

    private closeAiChatPanel = async (): Promise<void> => {
        if (this.rightPanel?.isClosing)
            return

        this.aiChatPanelState = {
            ...this.aiChatPanelState,
            isOpen: false,
        }
        const closing = this.rightPanel?.close()
        this.persistAiChatSidebarState()
        await closing
    }

    private toggleAiChatPanelVisibility = (): void => {
        if (this.aiChatPanelState.isOpen)
            void this.closeAiChatPanel()
        else
            this.openAiChatPanel()
    }

    private createGlobalCanvasComposer = (): void => {
        if (
            this.globalCanvasComposer
            || this.agentConversation
        )
            return

        if (
            this.options.composer === false
            && this.options.conversationPanel === false
        )
            return

        const composerActions = this.options.composer === false
            ? undefined
            : this.html`<div className="workspace-composer-actions"></div>` as HTMLElement

        if (composerActions) {
            this.globalCanvasComposer = new WorkspacePromptComposer({
                document: this.paneEl.ownerDocument,
                workspaceId: this.workspaceId,
                userId: this.host.workspace.userId(),
                storage: this.host.storage,
                onDraftChange: this.options.onComposerPresence,
                mountContextTray: () => {
                    const element = this.context.createTray("canvas")

                    return {
                        element,
                        destroy: () => this.context.releaseTray(element),
                    }
                },
                appearance: {
                    popoverBoxShadow: this.host.settings.dropdown.styles.popoverBoxShadow,
                    useShiftingGradientBackground: this.host.settings.aiPromptInput.useShiftingGradientBackground,
                    gradientColors: this.host.settings.gradient.styles.shiftingColors,
                },
                mountEditor: this.editors.createPrompt({
                    composerActions,
                    submitOnEnter: true,
                    requireReasoningModel: false,
                    promptReferenceCatalog: this.getPromptReferenceCatalogClient(),
                    promptReferencePreviewRenderer: this.context.getPromptReferencePreviewRenderer(),
                }),
                onSubmit: data => this.submitCanvasGenerationRun(data),
                onSubmitError: error => this.agentConversation?.reportSubmissionError(error),
            })
            this.paneEl.appendChild(this.globalCanvasComposer.element)

            if (this.host.conversations.agentConfiguration) {
                this.workflowSelector = new WorkspaceWorkflowSelector(
                    this.paneEl,
                    this.workspaceId,
                    this.host.conversations.agentConfiguration,
                )

                composerActions.append(this.workflowSelector.element)
            }
        }

        const composer = this.globalCanvasComposer
        const controller = new WorkspaceConversationController(
            this.workspaceId,
            this.host.workspace.userId(),
            this.host.conversations,
            this.host.storage,
            this.host.createId,
        )
        this.agentConversation = controller
        this.options.onConversationControllerChange?.(controller)

        if (this.options.conversationPanel !== false) {
            this.agentConversationPanel = new WorkspaceConversationPanel(
                controller,
                this.paneEl.ownerDocument,
                id => {
                    this.window.setTimeout(
                        () => {
                            if (
                                this.agentConversation === controller
                                && controller.current?.conversationAssetId === id
                            ) {
                                this.selectConversationContext(id)
                                composer?.selectConversation(id, controller.current?.settings.models)
                            }
                        },
                        0,
                    )
                },
                {
                    resolve: async assetId => {
                        const asset = await this.host.assets.refresh(assetId, this.workspaceId)

                        if ("error" in asset)
                            throw new Error(asset.error)

                        return { title: asset.title }
                    },
                    open: assetId => this.openConversationOutput(assetId),
                },
                {
                    load: conversationAssetId => this.host.generation.fetchConversation({
                        workspaceId: this.workspaceId,
                        threadId: conversationAssetId,
                    }),
                    mount: this.editors.createConversation({
                        createContextTray: () => this.context.createTray("chat"),
                        promptReferencePreviewRenderer: this.context.getPromptReferencePreviewRenderer(),
                        contextPreview: this.context.getAiUserMessagePreviewRenderer(),
                    }),
                },
                this.host.workspace.openConversation,
                {
                    upload: async (file, interruptId) => {
                        if (!this.options.uploadConversationFile)
                            throw new Error('File upload is unavailable in this workspace.')

                        const conversationAssetId = controller.current?.conversationAssetId

                        if (!conversationAssetId)
                            throw new Error('This conversation is no longer active.')

                        return await this.options.uploadConversationFile(
                            file,
                            {
                                conversationAssetId,
                                interruptId,
                            },
                        )
                    },
                    attest: async action => {
                        const asset = await this.host.assets.refresh(action.assetId, this.workspaceId)

                        if ('error' in asset)
                            throw new Error(asset.error)

                        const result = await this.host.assets.attestSubjectIdentity(
                            action.assetId,
                            asset.revision,
                            action.classification,
                        )

                        if ('error' in result)
                            throw new Error(result.error)
                    },
                    download: action => this.host.media.download({
                        assetId: action.assetId,
                        rendition: action.rendition,
                        attachment: true,
                        document: this.paneEl.ownerDocument,
                        signal: this.callbacks.signal,
                    }),
                    exportWorkspace: async workspaceId => {
                        if (!this.host.workspace.exportArchive)
                            throw new Error('Workspace export is unavailable.')

                        await this.host.workspace.exportArchive(workspaceId)
                    },
                    openVerification: async action => {
                        const coordinate = {
                            workspaceId: this.workspaceId,
                            generationRequestId: action.generationRequestId,
                        }
                        const { request } = await this.host.generation.get({
                            ...coordinate,
                            includeCheckpoint: false,
                        })
                        const session = await this.host.generation.startVerification({
                            ...coordinate,
                            generationRun: action.generationRun,
                            requestRevision: request.revision,
                            assetId: action.assetId,
                        })
                        this.host.openExternalUrl(session.verificationUrl)
                    },
                },
                conversationAssetId => composer?.clearConversationDraft(conversationAssetId),
                composerActions,
            )

            if (composer)
                composer.mountConversation(this.agentConversationPanel.element)
            else
                this.paneEl.prepend(this.agentConversationPanel.element)

            this.conversationLayout = new WorkspaceConversationLayout({
                pane: this.paneEl,
                element: composer?.element ?? this.agentConversationPanel.element,
                storage: this.host.storage,
                settings: this.host.settings.rightSidePanel,
            })

            if (
                this.host.workspace.artifacts
                && this.host.workspace.openArtifact
            ) {
                this.browser = new WorkspaceBrowser(
                    this.paneEl.parentElement!,
                    this.host,
                    controller,
                    this.agentConversationPanel.artifactCards,
                    this.conversationLayout,
                    this.options.onCreateCanvasDocument,
                )
                this.browser.sync()

                if (this.aiChatPanelState.isOpen)
                    this.outputDetails.render({ animateOpen: false })
            }
        }

        void controller.initialize(this.currentCanvasState?.lastActiveConversationAssetId)
        this.updateComposerRim()
        this.context.refresh()
    }

    private updateComposerRim = (): void => {
        const input = this.globalCanvasComposer?.input
        const {
            useShiftingGradientBackground,
            useGlassBorder,
        } = this.host.settings.aiPromptInput
        input?.setGradient(useShiftingGradientBackground ? this.host.settings.gradient.styles.shiftingColors : null)
        this.canvasMediaLayer?.setGlassTargets(input
            && useGlassBorder
            ? [{
                id: 'workspace-global-composer',
                element: input.element,
            }]
            : [])
    }

    private teardownDetachedCanvasRun = (threadId: string): void => void this.detachedAiChatThreadEditors.teardown(threadId)

    private failDetachedCanvasRun = (threadId: string): void => {
        this.detachedAiChatThreadEditors.settle(threadId)
        this.pendingGeneratedImagePlacements.delete(threadId)
        this.clearGeneratingReferenceNodeIds(threadId)
        this.removePendingBranchMarkerForRun(threadId)
        this.teardownDetachedCanvasRun(threadId)
    }

    private scheduleDetachedCanvasRunTeardown = (threadId: string): void => void this.detachedAiChatThreadEditors.defer(threadId, 1500)

    private settleDetachedCanvasRun = (threadId: string): void => void this.detachedAiChatThreadEditors.settle(threadId)

    private createDetachedCanvasThreadEditor = ({
        thread,
        submittedData,
        explicitContextNodeIds = [],
        excludedCanvasNodeIds = [],
        regeneration,
        sourceGenerationRequestId,
        placementCanvasId,
    }: {
        thread: AiChatThread
        submittedData?: AiPromptComposerSubmitData
        explicitContextNodeIds?: string[]
        excludedCanvasNodeIds?: string[]
        regeneration?: NonNullable<AiInteractionMediaGenerationRequest['regeneration']>
        sourceGenerationRequestId?: string
        placementCanvasId?: string
    }): CanvasConversationRun => {
        const threadId = thread.threadId
        const runWorkspaceId = this.workspaceId

        return this.detachedAiChatThreadEditors.mount(
            threadId,
            scope =>
                new CanvasConversationRun(
                    scope,
                    {
                        workspaceId: runWorkspaceId,
                        thread,
                        submittedData,
                        explicitContextNodeIds,
                        excludedCanvasNodeIds,
                        regeneration,
                        sourceGenerationRequestId,
                        placementCanvasId,
                    },
                    {
                        mountEditor: this.editors.createConversation({
                            createContextTray: () => this.context.createTray('chat'),
                            promptReferencePreviewRenderer: this.context.getPromptReferencePreviewRenderer(),
                            contextPreview: this.context.getAiUserMessagePreviewRenderer(),
                        }),
                        connect: this.host.generation.connect,
                        onSegment: (event, options) => this.generationEvents.route(event, options),
                        context: this.generationContext,
                        readCanvasState: () => this.currentCanvasState,
                        getContextTitles: this.buildWorkspaceContextTitlesByNodeId,
                        getVisibleArea: this.getCanvasVisibleAreaForApiProjection,
                        createRequestId: () => `media-${this.host.createId()}`,
                        now: () => Date.now(),
                        publishContent: content => this.onAiChatThreadContentChange?.({
                            workspaceId: runWorkspaceId,
                            threadId,
                            content,
                        }),
                        rememberContent: (
                            id,
                            content,
                            streaming,
                        ) => this.conversationProjection.rememberContent(
                            id,
                            content,
                            streaming,
                        ),
                        refreshProjection: id => {
                            this.branchMarkerProjection.refresh(id)
                            this.refreshGeneratedMediaProjectionsForAiChatThread(id)
                        },
                        hasPendingPlacement: id => this.pendingGeneratedImagePlacements.has(id),
                        deferTeardown: this.scheduleDetachedCanvasRunTeardown,
                        preflight: (
                            placement,
                            data,
                            regeneration,
                        ) => {
                            this.pendingGeneratedImagePlacements.set(threadId, placement)
                            this.setGeneratingReferenceNodeIds(threadId, placement.referenceNodeIds)

                            if (regeneration?.mode === 'existing-prompt') {
                                this.branchMarkerUiPhaseByNodeId.set(regeneration.lineageParentNodeId, 'preflight')
                                this.branchMarkerPresentation.syncAll()
                            } else {
                                this.insertPendingBranchMarkerForCanvasRun(
                                    threadId,
                                    placement.promptText,
                                    data,
                                )
                            }
                        },
                        clearContext: this.context.clear,
                        fail: () => this.failDetachedCanvasRun(threadId),
                        teardown: () => this.teardownDetachedCanvasRun(threadId),
                        reportError: error => console.error('[CANVAS-RUN] detached canvas generation failed', error),
                    },
                ),
        )
    }

    private getActiveDetachedCanvasRunThreadIds = (): string[] => {
        const threadIds = new Set<string>()
        const threadsById = new Map(
            this.currentAiChatThreads.map(thread => [thread.threadId, thread]),
        )

        if (this.currentCanvasState) {
            for (const node of this.currentCanvasState.nodes) {
                if (!this.isBranchMarkerNode(node))
                    continue

                const threadId = getBranchMarkerThreadId(node)

                if (!this.threadState.isDetached(threadId))
                    continue

                if (this.detachedAiChatThreadEditors.isSettled(threadId))
                    continue

                const thread = threadsById.get(threadId)

                if (!thread)
                    continue

                if (
                    !this.isBranchMarkerGenerationActive(node)
                    && !this.threadState.hasInProgressContent(thread)
                )
                    continue

                threadIds.add(threadId)
            }
        }

        for (const thread of this.currentAiChatThreads) {
            if (!this.threadState.isDetached(thread.threadId))
                continue

            if (this.detachedAiChatThreadEditors.isSettled(thread.threadId))
                continue

            if (thread.workspaceId !== this.workspaceId)
                continue

            if (this.threadState.hasCanvasProjection(thread.threadId))
                continue

            if (!this.threadState.isRecentUpdate(thread))
                continue

            if (!this.threadState.hasRecoverableTurn(thread))
                continue

            threadIds.add(thread.threadId)
        }

        return [...threadIds]
    }

    private reattachDetachedCanvasRunListenersForActiveMarkers = (): void => {
        this.restoreDetachedCanvasPreflightMarkersForActiveThreads()

        for (const threadId of this.getActiveDetachedCanvasRunThreadIds()) {
            if (this.detachedAiChatThreadEditors.isActive(threadId))
                continue

            if (this.detachedAiChatThreadEditors.has(threadId))
                continue

            const thread = this.getPersistedAiChatThread(threadId)

            if (!thread)
                continue

            this.detachedAiChatThreadEditors.activate(threadId)
            this.createDetachedCanvasThreadEditor({ thread })
        }
    }

    private submitCanvasGenerationRun = async (
        data: AiPromptComposerSubmitData,
        options?: CanvasGenerationSubmitOptions,
    ): Promise<void> => {
        if (
            options?.sourceConversationAssetId
            && options.regeneration
        ) {
            const threadId = options.sourceConversationAssetId
            const workspaceId = this.workspaceId
            const placementCanvasId = this.activeCanvasId

            if (!placementCanvasId)
                throw new Error('CANVAS_REQUIRED')

            const asset = await this.host.assets.refresh(threadId, workspaceId)

            if ('error' in asset)
                throw new Error(asset.error)

            if (
                this.rendererDestroyed
                || workspaceId !== this.workspaceId
                || placementCanvasId !== this.activeCanvasId
            )
                return

            if (asset.conversationRuntime !== 'deep-agents') {
                const thread = this.getPersistedAiChatThread(threadId) ?? await this.host.generation.fetchConversation({
                    workspaceId,
                    threadId,
                })

                if (
                    !thread
                    || this.detachedAiChatThreadEditors.isActive(threadId)
                )
                    throw new Error('The source generation conversation is unavailable or already running.')

                if (
                    this.rendererDestroyed
                    || workspaceId !== this.workspaceId
                    || placementCanvasId !== this.activeCanvasId
                )
                    return

                if (this.detachedAiChatThreadEditors.has(threadId))
                    this.teardownDetachedCanvasRun(threadId)

                if (!options.sourceGenerationRequestId)
                    throw new Error('This output does not have a retained generation request.')

                this.detachedAiChatThreadEditors.activate(threadId)
                await this.createDetachedCanvasThreadEditor({
                    thread,
                    submittedData: data,
                    explicitContextNodeIds: options.explicitContextNodeIds,
                    excludedCanvasNodeIds: options.excludedCanvasNodeIds,
                    regeneration: options.regeneration,
                    sourceGenerationRequestId: options.sourceGenerationRequestId,
                    placementCanvasId,
                }).submitRegeneration()

                return
            }

            throw new Error('This output requires regeneration through its current media pipeline.')
        }

        if (!this.agentConversation)
            throw new Error('The conversation is not ready yet.')

        const references = new Map<string, {
            assetId: string
            role: 'media' | 'artifact' | 'content' | 'conversation'
        }>()
        const visit = (node: {
            attrs?: Record<string, unknown>
            content?: unknown[]
        }): void => {
            const attrs = node.attrs

            if (typeof attrs?.assetId === 'string')
                references.set(
                    attrs.assetId,
                    {
                        assetId: attrs.assetId,
                        role: attrs.referenceType === 'capability-artifact' ? 'artifact' : 'media',
                    },
                )

            for (const child of node.content ?? [])
                if (
                    child
                    && typeof child === 'object'
                )
                    visit(child as typeof node)
        }

        for (const node of data.contentJSON)
            visit(node)

        const excluded = new Set(options?.excludedCanvasNodeIds)
        const contextNodeIds = [...new Set([
            ...this.aiChatPanelState.contextChips,
            ...options?.explicitContextNodeIds ?? [],
        ])]

        for (const nodeId of contextNodeIds) {
            if (excluded.has(nodeId))
                continue

            const node = this.currentCanvasState?.nodes.find(candidate => candidate.nodeId === nodeId)

            if (
                node
                && 'assetId' in node
                && typeof node.assetId === 'string'
            )
                references.set(
                    node.assetId,
                    {
                        assetId: node.assetId,
                        role: node.type === 'capabilityArtifact'
                            ? 'artifact'
                            : node.type === 'document'
                                ? 'content'
                                : 'media',
                    },
                )
        }

        await this.agentConversation.submit(
            {
                type: 'aiUserMessage',
                content: data.contentJSON,
            },
            [...references.values()],
            buildCanvasConversationModelPreferences(data),
        )
        this.context.clear()
    }

    private async openConversationOutput(assetId: string): Promise<void> {
        const workspaceId = this.workspaceId
        const asset = await this.host.assets.refresh(assetId, workspaceId)

        if ('error' in asset)
            throw new Error(asset.error)

        if (
            this.rendererDestroyed
            || workspaceId !== this.workspaceId
        )
            return

        const node = this.currentCanvasState?.nodes.find(node => 'assetId' in node && node.assetId === assetId)

        if (node)
            this.selectNode(node.nodeId)

        if (asset.artifact) {
            this.openRightSidePanelToMode('artifacts')
            this.libraries.showArtifactAsset(assetId)
        } else {
            this.openRightSidePanelToMode('media')
            this.libraries.showMediaAsset(assetId)
        }
    }

    private isBranchMarkerGenerationCancelled = (node: BranchMarkerNode): boolean => this.generationPlacements.isBranchMarkerGenerationCancelled(node)

    private getBranchMarkerUiPhase = (node: BranchMarkerNode): BranchMarkerUiPhase | undefined =>
        this.generationPlacements.getBranchMarkerUiPhase(node)

    private isBranchMarkerPendingForUi = (node: BranchMarkerNode): boolean => this.generationPlacements.isBranchMarkerPendingForUi(node)

    private getGeneratedMediaPlacementKey = (
        threadId: string,
        generationRun?: MediaGenerationRunMeta,
    ): string => this.generationPlacements.getGeneratedMediaPlacementKey(threadId, generationRun)

    private getGeneratedMediaRunKey = (
        threadId: string,
        generationRun?: MediaGenerationRunMeta,
    ): string => this.generationPlacements.getGeneratedMediaRunKey(threadId, generationRun)

    private deletePendingBranchMarkerAliasesForNodeId = (nodeId: string): void =>
        void this.generationPlacements.deletePendingBranchMarkerAliasesForNodeId(nodeId)

    private cleanupBranchMarkerArtifacts = (nodeIds: Iterable<string>): void => {
        for (const nodeId of nodeIds) {
            this.deletePendingBranchMarkerAliasesForNodeId(nodeId)
            this.branchMarkerUiPhaseByNodeId.delete(nodeId)
            this.branchMarkerPresentation.destroyNode(nodeId)
            this.destroyMediaGenerationProgressInstance(`branch:${nodeId}`)
            this.projectionOverrides.delete(nodeId)
            this.branchMarkerProjectionOverrideNodeIds.delete(nodeId)
            this.manuallyPositionedBranchMarkerNodeIds.delete(nodeId)
        }
    }

    private hasStartedGeneratedMediaForBranchMarkerNode = (nodeId: string): boolean => {
        for (const tracker of this.partialImageTracker.values()) {
            if (tracker.sourceNodeId === nodeId)
                return true
        }

        for (const tracker of this.videoGenerationTracker.values()) {
            if (tracker.sourceNodeId === nodeId)
                return true
        }

        const nodesById = this.getCanvasNodesById(this.currentCanvasState?.nodes ?? [])

        return Boolean(
            this.currentCanvasState?.edges.some((edge: WorkspaceEdge) => {
                if (edge.sourceNodeId !== nodeId)
                    return false

                const targetNode = nodesById.get(edge.targetNodeId)

                return targetNode?.type === 'image' || targetNode?.type === 'video'
            }),
        )
    }

    private debugBranchMarkerHandoff = (
        event: string,
        marker: BranchMarkerNode,
        details: Record<string, unknown> = {},
    ): void => {
        if (!this.debugLoggingEnabled)
            return

        const key = [
            event,
            marker.nodeId,
            getBranchMarkerThreadId(marker),
            marker.generationRequestId,
            details.reason,
            details.placementKey,
            details.previousNodeId,
        ].join(':')

        if (this.branchMarkerHandoffDebugKeys.has(key))
            return

        this.branchMarkerHandoffDebugKeys.add(key)
        console.info(
            '[CANVAS][branch-marker-handoff]',
            event,
            {
                markerNodeId: marker.nodeId,
                markerType: marker.type,
                threadId: getBranchMarkerThreadId(marker),
                generationRequestId: marker.generationRequestId,
                pendingPhase: marker.pendingState?.phase ?? '',
                uiPhase: this.branchMarkerUiPhaseByNodeId.get(marker.nodeId) ?? '',
                ...details,
            },
        )
    }

    private restoreDetachedCanvasPreflightMarkersForActiveThreads = (): void =>
        void this.preflightMarkers.restoreDetachedCanvasPreflightMarkersForActiveThreads()

    private insertPendingBranchMarkerForCanvasRun = (
        placementKey: string,
        promptText: string,
        data: AiPromptComposerSubmitData,
    ): void => void this.preflightMarkers.insertPendingBranchMarkerForCanvasRun(
        placementKey,
        promptText,
        data,
    )

    private ensurePendingGeneratedMediaPlacementForApiRun = (
        threadId: string,
        generationRun: MediaGenerationRunMeta | undefined,
        seed?: PendingGeneratedImagePlacement,
    ): PendingGeneratedImagePlacement | undefined => this.generationPlacements.ensurePendingGeneratedMediaPlacementForApiRun(
        threadId,
        generationRun,
        seed,
    )

    private setPendingGeneratedMediaPlacement = (
        threadId: string,
        generationRun: MediaGenerationRunMeta | undefined,
        placement: PendingGeneratedImagePlacement,
    ): void => void this.generationPlacements.setPendingGeneratedMediaPlacement(
        threadId,
        generationRun,
        placement,
    )

    private removePendingBranchMarkerForRun = (
        threadId: string,
        generationRun?: MediaGenerationRunMeta,
    ): void => void this.markerHandoff.removePendingBranchMarkerForRun(threadId, generationRun)

    private settleBranchMarkersForGenerationRequest = (
        generationRequestId: string,
        options: BranchMarkerSettlementOptions = {},
    ): void => void this.generationSettlement.settleBranchMarkersForGenerationRequest(generationRequestId, options)

    private settleMediaGenerationRequest = (
        threadId: string,
        generationRequestId: string,
        generationRun?: MediaGenerationRunMeta,
        options: BranchMarkerSettlementOptions = {},
    ): void => void this.generationSettlement.settleMediaGenerationRequest(
        threadId,
        generationRequestId,
        generationRun,
        options,
    )

    private clearPendingGeneratedMediaPlacementsForThread = (threadId: string): void =>
        void this.generationSettlement.clearPendingGeneratedMediaPlacementsForThread(threadId)

    private findCanvasNodeById = (nodeId: string | undefined): CanvasNode | undefined => this.lineageProjection.findCanvasNodeById(nodeId)

    private getExistingMediaNodeIds = (nodeIds: Iterable<string | null | undefined>): string[] =>
        this.lineageProjection.getExistingMediaNodeIds(nodeIds)

    private appendBranchMarkerNodeToDOM = (
        rebalancedNodes: CanvasNode[],
        markerNode: BranchForkCanvasNode | BranchLineCanvasNode | undefined,
    ): void => {
        if (!markerNode)
            return

        const placed = rebalancedNodes.find((n: CanvasNode) => n.nodeId === markerNode.nodeId) ?? markerNode

        if (placed.type === 'branchFork')
            this.appendCanvasNodeToDOM(placed as BranchForkCanvasNode)
        else if (placed.type === 'branchLine')
            this.appendCanvasNodeToDOM(placed as BranchLineCanvasNode)
    }

    private setGeneratingReferenceNodeIds = (
        threadId: string,
        referenceNodeIds: Iterable<string>,
    ): void => {
        this.generationVisuals.setReferences(threadId, referenceNodeIds)
        this.syncGeneratingMediaNodes()
    }

    private clearGeneratingReferenceNodeIds = (threadId: string): void => {
        if (!this.generationVisuals.removeReferences(threadId))
            return

        this.syncGeneratingMediaNodes()
    }

    private clearGeneratingReferenceNodeIdsForPromptHandoff = (
        threadId: string,
        generationRun?: MediaGenerationRunMeta,
    ): void => {
        const placementKey = this.getGeneratedMediaPlacementKey(threadId, generationRun)
        const placement = this.ensurePendingGeneratedMediaPlacementForApiRun(threadId, generationRun)
        const expectedRunKeys = placement?.lineagePlan?.runAssignments.map(assignment => assignment.mediaRunId ?? assignment.reasoningRunId).filter(
            (runKey): runKey is string => Boolean(runKey),
        )
            ?? []

        if (
            placement
            && expectedRunKeys.length > 0
        ) {
            const promptHandoffRunKeys = new Set(placement.promptHandoffRunKeys ?? [])
            promptHandoffRunKeys.add(
                this.getGeneratedMediaRunKey(threadId, generationRun),
            )
            this.pendingGeneratedImagePlacements.set(
                placementKey,
                {
                    ...placement,
                    promptHandoffRunKeys,
                },
            )

            if (expectedRunKeys.some(runKey => !promptHandoffRunKeys.has(runKey)))
                return
        }

        const keysToClear = new Set<string>([
            threadId,
            placementKey,
        ])
        let didClear = false

        for (const key of keysToClear) {
            didClear = this.generationVisuals.removeReferences(key) || didClear
        }

        if (didClear)
            this.syncGeneratingMediaNodes()
    }

    private clearGeneratingReferencesOnFirstPixels = (
        threadId: string,
        generationRun?: MediaGenerationRunMeta,
    ): void => void this.clearGeneratingReferenceNodeIdsForPromptHandoff(threadId, generationRun)

    private clearGeneratingReferencesAfterPromptHandoff = (
        threadId: string,
        generationRun?: MediaGenerationRunMeta,
    ): void => void this.clearGeneratingReferenceNodeIdsForPromptHandoff(threadId, generationRun)

    private getPersistedAiChatThread = (threadId: string): AiChatThread | undefined => this.conversationProjection.get(threadId)

    private schedulePersistedAiChatThreadRefreshForBranchMarkers = (threadId: string): void => void this.conversationProjection.schedule(threadId)

    private getAiChatThreadContentForProjection = (threadId: string): unknown => this.conversationProjection.content(threadId)

    private getGeneratedMediaHistoryContent = (node: ImageCanvasNode | VideoCanvasNode): unknown =>
        this.workspaceHistory.getGeneratedMediaHistoryContent(node)

    private isBranchMarkerGenerationActive = (node: BranchMarkerNode): boolean => this.branchActivity.isBranchMarkerGenerationActive(node)

    private isBranchMarkerGenerationGroupActive = (node: BranchMarkerNode): boolean => this.branchActivity.isBranchMarkerGenerationGroupActive(node)

    private getBranchMarkerConversationPreview = (node: BranchMarkerNode): BranchMarkerConversationPreview | null =>
        this.workspaceHistory.getBranchMarkerConversationPreview(node)

    private refreshGeneratedMediaProjectionsForAiChatThread = (threadId: string): void => {
        const detailsNode = this.outputDetails.resolveNode(this.aiChatPanelState.generatedOutputDetailsTarget)
        const detailsThreadId = detailsNode
            ? this.isBranchMarkerNode(detailsNode)
                ? detailsNode.conversationAssetId
                : 'generatedBy' in detailsNode
                    ? detailsNode.generatedBy?.conversationAssetId
                    : undefined
            : undefined

        if (
            detailsThreadId !== threadId
            || !this.rightPanel?.element
        )
            return

        if (this.generatedOutputDetailsRefreshRaf !== null)
            return

        this.generatedOutputDetailsRefreshRaf = this.window.requestAnimationFrame(() => {
            this.generatedOutputDetailsRefreshRaf = null
            const currentDetailsNode = this.outputDetails.resolveNode(this.aiChatPanelState.generatedOutputDetailsTarget)
            const currentDetailsThreadId = currentDetailsNode
                ? this.isBranchMarkerNode(currentDetailsNode)
                    ? currentDetailsNode.conversationAssetId
                    : 'generatedBy' in currentDetailsNode
                        ? currentDetailsNode.generatedBy?.conversationAssetId
                        : undefined
                : undefined

            if (
                currentDetailsThreadId !== threadId
                || !this.rightPanel?.element
            )
                return

            this.outputDetails.render({
                preserveModeSwitch: true,
                animateOpen: false,
            })
        })
    }

    private buildWorkspaceContextTitlesByNodeId = (nodes: CanvasNode[]): Record<string, string> =>
        this.referenceProjection.buildWorkspaceContextTitlesByNodeId(nodes)

    private isGeneratedMediaNode = (node: CanvasNode): node is ImageCanvasNode | VideoCanvasNode => (node.type === 'image' || node.type === 'video') && Boolean(
        node.generatedBy?.branchId,
    )

    private pruneOrphanBranchMarkers = (
        nodes: CanvasNode[],
        edges: WorkspaceEdge[],
    ): {
        nodes: CanvasNode[]
        edges: WorkspaceEdge[]
    } => {
        const referencedOriginNodeIds = new Set<string>()
        const referencedForkNodeIds = new Set<string>()
        const referencedLineNodeIds = new Set<string>()

        for (const node of nodes) {
            if (
                node.type !== 'image'
                && node.type !== 'video'
                && node.type !== 'capabilityArtifact'
            )
                continue

            if (node.generatedBy?.branchOriginNodeId)
                referencedOriginNodeIds.add(node.generatedBy.branchOriginNodeId)

            if (node.generatedBy?.branchForkNodeId)
                referencedForkNodeIds.add(node.generatedBy.branchForkNodeId)

            if (node.generatedBy?.branchLineNodeId)
                referencedLineNodeIds.add(node.generatedBy.branchLineNodeId)
        }

        const removedMarkerNodeIds = new Set<string>()
        const prunedNodes = nodes.filter((node: CanvasNode) => {
            const shouldRemove = (node.type === 'branchOrigin' && !referencedOriginNodeIds.has(node.nodeId))
                || (node.type === 'branchFork' && !referencedForkNodeIds.has(node.nodeId))
                || (node.type === 'branchLine' && !referencedLineNodeIds.has(node.nodeId))

            if (shouldRemove)
                removedMarkerNodeIds.add(node.nodeId)

            return !shouldRemove
        })

        if (removedMarkerNodeIds.size === 0)
            return {
                nodes,
                edges,
            }

        return {
            nodes: prunedNodes,
            edges: edges.filter((edge: WorkspaceEdge) => !removedMarkerNodeIds.has(edge.sourceNodeId) && !removedMarkerNodeIds.has(edge.targetNodeId)),
        }
    }

    private resolveGeneratedMediaTreeState = (
        nodes: CanvasNode[],
        edges: WorkspaceEdge[],
    ): {
        nodes: CanvasNode[]
        edges: WorkspaceEdge[]
    } => {
        const pruned = this.pruneOrphanBranchMarkers(nodes, edges)

        return {
            nodes: this.rebalanceGeneratedMediaTrees(pruned.nodes, pruned.edges),
            edges: pruned.edges,
        }
    }

    private patchWorkspaceContextImprovedDescriptors = (improvedDescriptors: Record<string, ContentDescriptor> | undefined): void =>
        void this.mediaAnalysis.refreshWorkspaceDescriptors(improvedDescriptors)

    private updatePendingGeneratedImageReferencesFromWorkspaceContext = (
        threadId: string | undefined,
        resolution: WorkspaceContextResolution,
        generationRun?: MediaGenerationRunMeta,
    ): void => {
        if (!threadId)
            return

        const placement = this.ensurePendingGeneratedMediaPlacementForApiRun(threadId, generationRun)

        if (!placement)
            return

        const forcedChipNodeIds = resolution.selections.filter((selection: WorkspaceContextSelection) => selection.role === 'forced-chip').map(
            (selection: WorkspaceContextSelection) => selection.nodeId,
        )
        const referenceNodeIds = this.getExistingMediaNodeIds([
            ...forcedChipNodeIds,
            ...resolution.narrowedMediaNodeIds,
            ...resolution.selections.map((selection: WorkspaceContextSelection) => selection.nodeId),
        ])

        if (referenceNodeIds.length === 0)
            return

        this.setPendingGeneratedMediaPlacement(
            threadId,
            generationRun,
            {
                ...placement,
                placementAnchorNodeId: placement.placementAnchorNodeId ?? referenceNodeIds[0],
                referenceNodeIds,
            },
        )
        this.setGeneratingReferenceNodeIds(
            this.getGeneratedMediaPlacementKey(threadId, generationRun),
            referenceNodeIds,
        )
    }

    private handleWorkspaceContextResolution = (
        threadId: string | undefined,
        resolution: WorkspaceContextResolution,
        generationRun?: MediaGenerationRunMeta,
    ): void => {
        this.patchWorkspaceContextImprovedDescriptors(resolution.improvedDescriptors)
        this.updatePendingGeneratedImageReferencesFromWorkspaceContext(
            threadId,
            resolution,
            generationRun,
        )
    }

    private getCurrentCanvasMediaNode = (nodeId: string): ImageCanvasNode | VideoCanvasNode | undefined => {
        const node = this.currentCanvasState?.nodes.find((candidate: CanvasNode) => candidate.nodeId === nodeId)

        if (
            !node
            || (node.type !== 'image' && node.type !== 'video')
        )
            return undefined

        return node
    }

    private queueCanvasMediaAnalysis = (
        nodeId: string,
        stillAssetId: string | undefined,
    ): void => void this.mediaAnalysis.queue(nodeId, stillAssetId)

    private getMediaDescriptorStillAssetId = (node: ImageCanvasNode | VideoCanvasNode): string | undefined => node.assetId || undefined

    private debugGeneratedMediaLifecycle = (
        event: string,
        details: Record<string, unknown>,
    ): void => {
        if (this.debugLoggingEnabled)
            console.info(
                '[CANVAS][generated-media]',
                event,
                details,
            )
    }

    private preserveActiveGeneratedMediaTrackersInState = (state: CanvasState | null): CanvasState | null =>
        this.mediaTrackers.preserveActiveGeneratedMediaTrackersInState(state)

    private syncConnectionManagerForCurrentCanvasState = (options: { flushRenderer?: boolean } = {}): void => {
        if (
            !this.connectionManager
            || !this.currentCanvasState
        )
            return

        this.canvasMediaLayer?.sync(this.currentCanvasState)
        this.connectionManager.render()

        if (options.flushRenderer)
            this.canvasMediaLayer?.renderNow()
    }

    private syncConnectionsAfterManualNodeAppend = (): void => void this.syncConnectionManagerForCurrentCanvasState({ flushRenderer: true })

    private appendCanvasNodeToDOM = (node: CanvasNode): void => {
        if (!this.currentCanvasState?.nodes.some(candidate => candidate.nodeId === node.nodeId))
            return

        this.syncCanvasMediaLayer(this.currentCanvasState)
        this.syncConnectionsAfterManualNodeAppend()
    }

    private syncExistingOperationStatusNodeToDOM = (node: OperationStatusCanvasNode): void => {
        void this.mediaOperationRecovery.ensure(node)

        if (
            this.currentCanvasState
            && !this.visibility.shouldRenderOperation(node, this.currentCanvasState)
        )
            this.selection.remove(node.nodeId)

        this.appendCanvasNodeToDOM(node)
    }

    private prepareUploadReplacementNode = (
        placeholderNode: OperationStatusCanvasNode,
        node: WorkspaceCanvasNodeInsertion,
    ): CanvasNode => {
        const position = {
            x: placeholderNode.position.x + (placeholderNode.dimensions.width - node.dimensions.width) / 2,
            y: placeholderNode.position.y + (placeholderNode.dimensions.height - node.dimensions.height) / 2,
        }
        const positionedNode = {
            ...node,
            position,
        } as CanvasNode

        return positionedNode
    }

    private replaceUploadPlaceholderInternal = (
        placeholderNodeId: string,
        node: WorkspaceCanvasNodeInsertion,
        commit = true,
    ): CanvasState | null => {
        if (!this.currentCanvasState)
            return null

        const placeholderNode = this.currentCanvasState.nodes.find(
            (candidate: CanvasNode): candidate is OperationStatusCanvasNode =>
                candidate.type === 'operationStatus' && candidate.operation === 'upload' && candidate.nodeId === placeholderNodeId,
        )

        if (!placeholderNode)
            return null

        const preparedNode = this.prepareUploadReplacementNode(placeholderNode, node)
        const nodes = this.resolveTopLevelNodeCollisions(
            this.currentCanvasState.nodes.map(
                (candidate: CanvasNode): CanvasNode => (candidate.nodeId === placeholderNodeId ? preparedNode : candidate),
            ),
        )
        const edges = this.currentCanvasState.edges.map(
            (edge: WorkspaceEdge): WorkspaceEdge => ({
                ...edge,
                sourceNodeId: edge.sourceNodeId === placeholderNodeId ? preparedNode.nodeId : edge.sourceNodeId,
                targetNodeId: edge.targetNodeId === placeholderNodeId ? preparedNode.nodeId : edge.targetNodeId,
            }),
        )
        const nextState: CanvasState = {
            ...this.currentCanvasState,
            nodes,
            edges,
        }

        if (commit) {
            this.commitCanvasStatePreservingEditors(nextState)
            this.appendCanvasNodeToDOM(preparedNode)
            this.selection.remove(placeholderNodeId)
            this.selectNode(preparedNode.nodeId)

            if (
                preparedNode.type === 'image'
                || preparedNode.type === 'video'
            )
                this.queueCanvasMediaAnalysis(
                    preparedNode.nodeId,
                    this.getMediaDescriptorStillAssetId(preparedNode),
                )
        }

        return nextState
    }

    private markUploadPlaceholderFailedInternal = (
        placeholderNodeId: string,
        message: string,
    ): CanvasState | null => {
        if (!this.currentCanvasState)
            return null

        let failedNode: OperationStatusCanvasNode | null = null
        const nodes = this.currentCanvasState.nodes.map((node: CanvasNode): CanvasNode => {
            if (
                node.type !== 'operationStatus'
                || node.operation !== 'upload'
                || node.nodeId !== placeholderNodeId
            )
                return node

            failedNode = {
                ...node,
                status: 'failed',
                message,
                updatedAt: Date.now(),
            }

            return failedNode
        })

        if (!failedNode)
            return null

        const nextState: CanvasState = {
            ...this.currentCanvasState,
            nodes,
        }
        this.commitCanvasStatePreservingEditors(nextState)
        this.syncExistingOperationStatusNodeToDOM(failedNode)

        return nextState
    }

    private commitCanvasStatePreservingEditors = (nextState: CanvasState): void => {
        this.commitCanvasState(nextState)
        this.lastNodeStructureKey = getNodeStructureKey(this.currentCanvasState)
    }

    private commitTransientCanvasStatePreservingEditors = (nextState: CanvasState): void => {
        this.currentCanvasState = nextState
        this.pendingLocalCanvasVisualCommit = null

        this.syncCanvasNodeDomGeometry(nextState.nodes)
        this.syncCanvasMediaLayer(nextState)
        this.syncConnectionManagerForCurrentCanvasState()
        this.canvasMediaLayer?.renderNow()
        this.lastVisualSyncKey = getCanvasVisualSyncKey(nextState)
        this.lastNodeStructureKey = getNodeStructureKey(this.currentCanvasState)
    }

    private commitTransientCanvasNodeInsertionToScene = (
        nextState: CanvasState,
        nodeId: string,
        replacedPlaceholderNodeId?: string,
    ): void => {
        this.currentCanvasState = nextState
        this.pendingLocalCanvasVisualCommit = null

        if (replacedPlaceholderNodeId)
            this.selection.remove(replacedPlaceholderNodeId)

        const insertedNode = nextState.nodes.find((node: CanvasNode) => node.nodeId === nodeId)

        if (!insertedNode) {
            this.commitTransientCanvasStatePreservingEditors(nextState)

            return
        }

        this.appendCanvasNodeToDOM(insertedNode)
        this.syncCanvasNodeDomGeometry(nextState.nodes)
        this.syncConnectionManagerForCurrentCanvasState({ flushRenderer: true })
        this.lastVisualSyncKey = getCanvasVisualSyncKey(nextState)
        this.lastNodeStructureKey = getNodeStructureKey(nextState)

        if (
            insertedNode.type === 'image'
            || insertedNode.type === 'video'
        )
            this.queueCanvasMediaAnalysis(
                insertedNode.nodeId,
                this.getMediaDescriptorStillAssetId(insertedNode),
            )
    }

    private commitCanvasMetadataState = (nextState: CanvasState): void => {
        this.currentCanvasState = nextState
        this.onCanvasStateChange?.(nextState)
    }

    private removeApiCanvasRemovedNodesFromDOM = (nodeIds: Iterable<string>): void => {
        const nodeIdSet = new Set(nodeIds)

        if (nodeIdSet.size === 0)
            return

        this.syncCanvasMediaLayer(this.currentCanvasState)

        if (this.debugLoggingEnabled) {
            console.info(
                '[CANVAS][api-geometry]',
                'removed-dom-nodes',
                {
                    removedNodeIds: [...nodeIdSet],
                },
            )
        }
    }

    private pruneApiCanvasRemovedGeneratedMediaTrackers = (nodeIds: Iterable<string>): void =>
        void this.mediaTrackers.pruneApiCanvasRemovedGeneratedMediaTrackers(nodeIds)

    private applyApiCanvasGeometry = (canvasGeometry: CanvasGeometryUpdate): void => {
        if (
            canvasGeometry.canvasId !== this.activeCanvasId
            || (this.host.workspace.activeArtifact && !this.activeCanvasId)
        )
            return

        this.apiCanvasGeometry.applyApiCanvasGeometry(canvasGeometry)
    }

    private suspendPanZoomForNodePointer = (nodeId: string): void => void this.nodeGestures.suspendPanLock(nodeId)

    private releasePanZoomForNodePointer = (): void => void this.nodeGestures.releasePanLock()

    private selectNode = (nodeId: string | null) => void this.selectionController.selectNode(nodeId)

    private commitCanvasState = (nextState: CanvasState) => {
        this.currentCanvasState = nextState
        this.pendingLocalCanvasVisualCommit = createPendingCanvasVisualCommit(nextState)
        this.onCanvasStateChange?.(nextState)

        this.syncCanvasNodeDomGeometry(nextState.nodes)
        this.syncCanvasMediaLayer(nextState)
        this.syncConnectionManagerForCurrentCanvasState()
        this.canvasMediaLayer?.renderNow()
        this.lastVisualSyncKey = getCanvasVisualSyncKey(nextState)
    }

    private scheduleTransformSideEffects = () => {
        if (this.transformSideEffectsRaf !== null)
            return

        this.transformSideEffectsRaf = this.window.requestAnimationFrame(() => {
            this.transformSideEffectsRaf = null

            if (this.pendingHandleZoom !== null) {
                this.updateResizeHandles(this.pendingHandleZoom)
                this.pendingHandleZoom = null
            }

            this.selectionController.repositionNodeMenu()
            this.selectionController.repositionEdgeMenu()
        })
    }

    private scheduleEdgesRender = () => {
        if (
            !this.connectionManager
            || !this.currentCanvasState
        )
            return

        if (this.edgesRaf !== null)
            return

        this.edgesRaf = this.window.requestAnimationFrame(() => {
            this.edgesRaf = null

            if (
                !this.connectionManager
                || !this.currentCanvasState
            )
                return

            this.canvasMediaLayer?.sync(this.currentCanvasState)
            this.connectionManager.render()
            this.selectionController.repositionEdgeMenu()
        })
    }

    private cancelScheduledEdgesRender = (): void => {
        if (this.edgesRaf === null)
            return

        this.window.cancelAnimationFrame(this.edgesRaf)
        this.edgesRaf = null
    }

    private ensureConnectionManager = (): void => {
        if (!this.currentCanvasState)
            return

        this.syncCanvasMediaLayer(this.currentCanvasState)
        this.selectionController.restoreEdgeSelection()
        this.scheduleEdgesRender()
    }

    private updateResizeHandles = (zoom: number) => void this.nodeShells.setZoom(zoom)

    private getCurrentViewportZoom = (): number => this.getLiveViewport().zoom

    private handleDragStart = (
        event: MouseEvent,
        nodeId: string,
        options: DragStartOptions = {},
    ) => void this.nodeGestures.startDrag(
        event,
        nodeId,
        options,
    )

    private handleResizeStart = (
        event: MouseEvent,
        nodeId: string,
        handlePosition: ResizeHandle,
    ) => void this.nodeGestures.startResize(
        event,
        nodeId,
        handlePosition,
    )

    private mountDocumentEditor = (request: WorkspaceDocumentEditorOptions): { destroy: () => void } => {
        return this.editors.mountDocument({
            ...request,
            workspaceId: this.workspaceId,
            createContextTray: () => this.context.createTray('chat'),
            onChange: content =>
                this.onDocumentContentChange?.({
                    documentId: request.node.assetId,
                    title: request.document.title,
                    content,
                }),
        })
    }

    private applyCapabilityArtifactHeight = (
        nodeId: string,
        measuredHeight: number,
    ): void => {
        if (!this.currentCanvasState)
            return

        const node = this.currentCanvasState.nodes.find(
            (candidate): candidate is CapabilityArtifactCanvasNode => (
                candidate.nodeId === nodeId && candidate.type === 'capabilityArtifact'
            ),
        )

        if (!node)
            return

        const height = Math.max(
            140,
            Math.ceil(measuredHeight),
        )

        if (Math.abs(node.dimensions.height - height) <= 1)
            return

        const resizedNodes = this.currentCanvasState.nodes.map(
            candidate =>
                candidate.nodeId === nodeId
                    ? {
                        ...candidate,
                        dimensions: {
                            width: node.dimensions.width,
                            height,
                        },
                    }
                    : candidate,
        )
        const nodes = this.rebalanceGeneratedMediaTrees(resizedNodes, this.currentCanvasState.edges)
        this.commitCanvasStatePreservingEditors({
            ...this.currentCanvasState,
            nodes,
        })
        this.scheduleGeneratedMediaControlsSync()
    }

    private createCapabilityArtifactNode = (node: CapabilityArtifactCanvasNode): HTMLElement => {
        return new WorkspaceCapabilityNode(
            node,
            this.nodeShells,
            {
                ensureStyles: this.host.capabilities.ensureStyles,
                beginLoading: host => this.nodeContentLoading.begin(host),
                getAsset: assetId => this.host.assets.read(assetId),
                getDocument: assetId => this.host.assets.readDocument(assetId, 'capabilityArtifact'),
                refreshAsset: assetId => (this.host.assets.hydrateArtifact ?? this.host.assets.refresh)(assetId, this.workspaceId),
                subscribeContent: changed => {
                    const assets = this.host.assets.subscribe(changed)
                    const documents = this.host.assets.subscribeDocuments?.(changed)

                    return () => {
                        documents?.()
                        assets()
                    }
                },
                ensureAssetsLoaded: assetIds => this.host.assets.ensureAssetsLoaded(assetIds),
                getDefinitions: artifactTypeId => ({
                    frontend: this.host.capabilities.frontend.require(artifactTypeId),
                    shared: this.host.capabilities.shared.require(artifactTypeId),
                }),
                createAssetReferenceView: this.context.createArtifactAssetReferenceView,
                onHeightChange: this.applyCapabilityArtifactHeight,
                onError: (error, nodeId) => console.error(
                    'Failed to mount Capability Artifact:',
                    {
                        nodeId,
                        error,
                    },
                ),
                mountEditor: request =>
                    this.editors.mountCapability({
                        ...request,
                        workspaceId: this.workspaceId,
                        promptReferenceCatalog: this.getPromptReferenceCatalogClient(request.asset.organizationId),
                        promptReferencePreviewRenderer: this.context.getPromptReferencePreviewRenderer({ inlinePopover: true }),
                    }),
            },
        ).element
    }

    private getReferenceResolutionMediaKind = (assetId: string): MediaPromptReference['mediaKind'] | undefined =>
        this.referenceProjection.getReferenceResolutionMediaKind(assetId)

    private createBranchMarkerReferenceResolution = (operation: OperationStatusCanvasNode) => {
        const candidates = (operation.candidateAssetIds ?? []).flatMap(assetId => {
            const mediaKind = this.getReferenceResolutionMediaKind(assetId)

            if (!mediaKind)
                return []

            const asset = this.host.assets.read(assetId)
            const candidateNode = this.currentCanvasState?.nodes.find(candidate => 'assetId' in candidate && candidate.assetId === assetId)

            return [{
                referenceType: 'media' as const,
                assetId,
                mediaKind,
                ...(candidateNode ? { nodeId: candidateNode.nodeId } : {}),
                displayName: asset?.title.trim() || 'Attached Asset',
            }]
        })
        const view = createBranchReferenceResolution({
            document: this.paneEl.ownerDocument,
            operation,
            candidates,
            renderReference: createCanvasPromptReferenceRenderer({
                document: this.paneEl.ownerDocument,
                previewRenderer: this.context.getPromptReferencePreviewRenderer({ inlinePopover: true }),
                inlinePopover: true,
            }),
            resolveReference: request => this.host.generation.resolveReference({
                ...request,
                workspaceId: this.workspaceId,
            }),
        })

        return view
    }

    private getBranchMarkerGeneratedOutputNodes = (node: BranchMarkerNode): GeneratedOutputCanvasNode[] =>
        this.workspaceHistory.getBranchMarkerGeneratedOutputNodes(node)

    private stopBranchMarkerGeneration = async (node: BranchMarkerNode): Promise<void> => void (await this.branchMarkerGeneration.stop(node))

    private getBranchMarkerReviewZoomScale = (zoom: number): number => {
        return scaleCanvasControlsWorldSizeForZoom(
            1,
            zoom,
            getAdaptiveBoundedZoomScalingOptions(this.host.settings.mediaNode.generatedMediaControls.zoomScaling),
        )
    }

    private applyCapabilityRunEventToBranchMarkers = (
        threadId: string,
        event: CapabilityRunEvent,
    ): void => {
        if (!this.capabilityProgressRuns.apply(threadId, event))
            return

        this.syncGeneratedOutputNodeFooters(this.currentCanvasState)
        this.branchMarkerProjection.refresh(threadId)
    }

    private createBranchMarkerGlobalProgress = (
        node: BranchMarkerNode,
        threadPreview: BranchMarkerConversationPreview | null,
        responseText: string,
    ): HTMLElement | null => {
        const instanceKey = `branch:${node.nodeId}`
        const state = buildBranchMarkerProgress({
            nodeId: node.nodeId,
            generationRequestId: node.generationRequestId,
            nodes: this.currentCanvasState?.nodes ?? [],
            capabilityRuns: [...(this.capabilityProgressRuns.get(
                getBranchMarkerThreadId(node),
            )?.values() ?? [])],
            pending: this.isBranchMarkerPendingForUi(node),
            active: this.isBranchMarkerGenerationGroupActive(node),
            responseText,
            isReasoningReceiving: Boolean(threadPreview?.isReceiving),
            promptHandles: this.branchMarkerProjection.getPromptTraceHandles(node, threadPreview),
            reasoningModelDescriptor: this.branchMarkerModels.getReasoningDescriptor(node),
            mediaModelDescriptors: this.branchMarkerModels.getDescriptors(node),
            updatedAt: Date.now(),
        })
        this.destroyMediaGenerationProgressInstance(instanceKey)

        if (!state)
            return null

        const progress = createMediaGenerationProgress({
            id: instanceKey,
            className: 'workspace-branch-marker-progress',
            showSummaryWhenCollapsedItemIds: ['understand-request'],
            ...this.context.getExecutionTraceTimelineDetail(),
            state,
        })
        this.mediaGenerationProgressInstances.set(instanceKey, progress)

        return progress.element
    }

    private isBranchMarkerNode = (node: CanvasNode): node is BranchMarkerNode =>
        node.type === 'branchOrigin' || node.type === 'branchFork' || node.type === 'branchLine'

    private renderNodes = () => {
        if (!this.currentCanvasState)
            return

        this.ensureConnectionManager()
        const shouldAnimatePanelOpenAfterRender = this.aiChatPanelState.isOpen
            && !this.rightPanel?.element
            && this.rightPanel?.hasRendered

        // The catalog belongs to the workspace and keeps its scroll position across canvas changes.
        const keepBrowser = this.aiChatPanelState.isOpen
            && !this.aiChatPanelState.generatedOutputDetailsTarget
            && this.browser?.mountedMode === this.aiChatPanelState.topLevelMode

        if (
            !keepBrowser
            && !this.rightPanel?.isClosing
        )
            this.destroyActiveAiChatPanel(false)

        this.documentNodes.syncDocuments(this.currentDocuments)
        this.syncCanvasMediaLayer(this.currentCanvasState)

        const existingNodeIds = new Set(
            this.currentCanvasState.nodes.map((node: CanvasNode) => node.nodeId),
        )
        this.selectionController.reconcileMountedNodes(existingNodeIds)

        // Ensure edges render after a full rerender
        this.canvasMediaLayer?.sync(this.currentCanvasState)
        this.scheduleEdgesRender()

        if (!keepBrowser)
            this.outputDetails.render({ animateOpen: shouldAnimatePanelOpenAfterRender })

        this.lastNodeStructureKey = getNodeStructureKey(this.currentCanvasState)
    }

    private releaseWorkspaceResources = (): void => {
        this.browser?.destroy()
        this.browser = undefined
        this.writeConversationContext()
        this.contextDraftConversationId = 'new'
        this.contextDraftInitialized = false
        this.conversationLayout?.destroy()
        this.conversationLayout = null
        this.workflowSelector?.destroy()
        this.workflowSelector = undefined

        if (this.agentConversationPanel)
            this.agentConversationPanel.destroy()
        else
            this.agentConversation?.destroy()

        this.agentConversationPanel = null
        this.agentConversation = null
        this.options.onConversationControllerChange?.()
        this.detachedAiChatThreadEditors.clear()
        this.libraries.release()
        const composer = this.globalCanvasComposer
        this.globalCanvasComposer = null
        composer?.destroy()
    }

    private clearWorkspaceRuntime = (): void => {
        this.canvasRuntime.cancelInteraction('scene-change')
        this.releasePanZoomForNodePointer()
        this.liveNodeOverrides.clear()
        this.projectionOverrides = this.liveNodeOverrides.createScope()
        this.resetRemoteGeometry()
        this.branchMarkerProjectionOverrideNodeIds.clear()
        this.manuallyPositionedBranchMarkerNodeIds.clear()
        this.selectionController.clearState()
        this.nodeGestures.clear()
        this.nodeDeletion.clear()
        this.generationPlacements.clear()
        this.mediaAnalysis.clear()
        this.outputReview.clear()
        this.conversationProjection.clear()
        this.mediaTrackers.clear()
        this.generationVisuals.clear()
    }

    private clearWorkspaceVisualContent = (
        newDocuments: Document[],
        newAiChatThreads: AiChatThread[],
    ): void => {
        this.generationPlacements.clear()
        this.mediaAnalysis.clear()
        this.outputReview.clear()
        this.conversationProjection.clear()
        this.detachedAiChatThreadEditors.clear()
        this.mediaOperationRecovery.clear()
        this.capabilityProgressRuns.clear()
        this.destroyGeneratedMediaControls()
        this.resetGeneratedMediaControlsSyncKey()
        this.branchMarkerPresentation.clear()
        this.videoControls.clear()
        this.selectionController.reset()
        this.canvasMediaLayer?.sync(null)
        this.connectionManager?.render()
        this.syncCanvasMediaLayer(null)
        this.lastNodeStructureKey = getNodeStructureKey(null)
        this.lastVisualSyncKey = getCanvasVisualSyncKey(null)
        this.lastDocumentsKey = this.threadState.getDocumentsKey(newDocuments)
        this.lastThreadsKey = this.threadState.getThreadsKey(newAiChatThreads)
    }

    private getWorkspaceLoadErrorMessage = (error: unknown): string => {
        const message = error instanceof Error
            ? error.message
            : typeof error === 'string'
                ? error
                : ''

        if (message.toLowerCase().includes('timeout'))
            return 'The connection timed out while loading this workspace. Check the network connection and retry.'

        return message
            ? `The workspace could not be loaded: ${message}`
            : 'The workspace could not be loaded. Check the network connection and retry.'
    }

    private initializePanZoom = () => {
        const initialViewport = this.currentCanvasState?.viewport || {
            x: 0,
            y: 0,
            zoom: 1,
        }
        this.syncViewportInteractionState(initialViewport)

        this.panZoom = this.canvasRuntime.installViewport({
            ...workspaceCanvasViewportOptions(this.paneEl, this.panZoomConfig),
            onTransformChange: this.panZoomConfig.onTransformChange,
        })

        if (this.currentCanvasState?.viewport) {
            const vp = this.currentCanvasState.viewport
            this.syncViewportInteractionState(vp)
            this.viewportBridge?.applyViewport(vp)
            // Ensure handles match initial zoom
            this.updateResizeHandles(vp.zoom)
            this.panZoom.syncViewport(vp)
            this.persistedViewportApplied = true
        } else
            this.updateResizeHandles(1)
    }

    private captureSceneAdmission = (): () => boolean => {
        const workspaceId = this.workspaceId
        const scene = this.projectionOverrides

        return () => !this.rendererDestroyed && workspaceId === this.workspaceId && scene === this.projectionOverrides
    }

    private openRightSidePanelToMode = (mode: CanvasRightSidePanelMode): void => {
        const alreadyOnMode = this.aiChatPanelState.isOpen && this.aiChatPanelState.topLevelMode === mode
        this.aiChatPanelState = {
            ...this.aiChatPanelState,
            isOpen: true,
            topLevelMode: mode,
        }
        this.persistAiChatSidebarState()

        if (!alreadyOnMode)
            this.syncActiveAiChatPanelFromState()

        this.outputDetails.render()
    }

    private insertNodeAtViewportCenterInternal = (
        node: WorkspaceCanvasNodeInsertion,
        statePatch: WorkspaceCanvasInsertionStatePatch = {},
        persist = true,
    ) => {
        const baseCanvasState: CanvasState = this.currentCanvasState ?? {
            viewport: this.getLiveViewport(),
            edges: [],
            nodes: [],
        }
        const positionedNode = {
            ...node,
            position: this.getCenteredInsertionPosition(node.dimensions),
        } as CanvasNode
        const preparedNode = positionedNode
        const newCanvasState: CanvasState = {
            ...baseCanvasState,
            ...statePatch,
            viewport: baseCanvasState.viewport,
            edges: baseCanvasState.edges ?? [],
            nodes: this.resolveTopLevelNodeCollisions([...baseCanvasState.nodes, preparedNode]),
        }

        if (persist) {
            this.pendingLocalCanvasVisualCommit = createPendingCanvasVisualCommit(newCanvasState)
            this.onCanvasStateChange?.(newCanvasState)
        }

        return newCanvasState
    }

    // Repaint mounted components and materials without replacing editors or scene state.
    setTheme = (theme: CanvasTheme): void => {
        if (this.rendererDestroyed)
            return

        updateWorkspaceCanvasSettings(
            this.host.settings,
            resolveWorkspaceCanvasTheme(theme, this.themeBaseSettings),
        )
        const root = this.paneEl.closest<HTMLElement>('.workspace-canvas') ?? this.paneEl
        applyCanvasTheme(root, theme)
        applyWorkspaceCanvasTheme(this.paneEl, this.host.settings)
        this.canvasSelectionColors.marqueeStroke = this.selectionStyles.marqueeBorderColor
        this.canvasSelectionColors.marqueeFill = this.selectionStyles.marqueeBackgroundColor
        this.canvasSelectionColors.groupOverlayStroke = this.selectionStyles.overlayBorderColor
        this.canvasSelectionColors.groupOverlayFill = this.selectionStyles.overlayBackgroundColor
        this.canvasMediaLayer?.refreshTheme()
        this.updateComposerRim()

        if (this.loadingLayer) {
            applyCanvasTheme(this.loadingLayer.dom, theme)
            this.loadingLayer.setAppearance(
                getWorkspaceLoadingPresentation(this.host.settings),
            )
        }

        this.branchMarkerPresentation.refreshTheme()
        this.outputControls.invalidate()
        this.outputControls.sync(this.currentCanvasState)
        this.selectionController.updateGroupOverlay()
        this.rightPanel?.applyConstraints()
        this.updateResizeHandles(this.getLiveViewport().zoom)
        this.updateGeneratedMediaControlsLayout()
        this.scheduleEdgesRender()
    }

    getCanvasState = () => {
        if (this.rendererDestroyed)
            return null

        return this.currentCanvasState
            ? {
                ...this.currentCanvasState,
                viewport: this.getLiveViewport(),
            }
            : null
    }

    getViewport = () => this.getLiveViewport()

    get locked(): boolean {
        return this.canvasRuntime.locked
    }

    setLocked = (locked: boolean): void => {
        if (this.rendererDestroyed)
            return

        this.canvasRuntime.setLocked(locked)

        if (!locked)
            return

        this.selectNode(null)
        this.selectionController.clearEdgeSelection(true)
        this.interactions.menu.hide()
    }

    get autoFit(): boolean {
        return this.canvasRuntime.autoFit
    }

    setAutoFit = (enabled: boolean): void => {
        if (!this.rendererDestroyed)
            this.canvasRuntime.setAutoFit(enabled)
    }

    fitToContent = (): boolean => !this.rendererDestroyed && this.canvasRuntime.fitToContent()

    get scrollCapture(): CanvasScrollCapture {
        return this.canvasRuntime.scrollCapture
    }

    setScrollCapture = (mode: CanvasScrollCapture): void => {
        if (!this.rendererDestroyed)
            this.canvasRuntime.setScrollCapture(mode)
    }

    private resetRemoteGeometry(): void {
        this.remoteGeometryOverrides.destroy()
        this.remoteGeometryOverrides = this.liveNodeOverrides.createScope(1)
        this.remoteGeometryNodeIds.clear()
    }

    setRemoteGeometry = (geometry: NonNullable<CanvasCollaborationPresence['geometry']>): void => {
        if (
            this.rendererDestroyed
            || !this.currentCanvasState
        )
            return

        const changed = this.remoteGeometryNodeIds
        const next = new Set<string>()
        this.remoteGeometryOverrides.clear()

        for (const {
            nodeId,
            x,
            y,
            width,
            height,
        } of geometry) {
            this.remoteGeometryOverrides.set(
                nodeId,
                {
                    position: {
                        x,
                        y,
                    },
                    dimensions: {
                        width,
                        height,
                    },
                },
            )
            next.add(nodeId)
        }

        for (const nodeId of next)
            changed.add(nodeId)

        const nodes = this.currentCanvasState.nodes.filter(node => changed.has(node.nodeId))

        if (nodes.length) {
            this.syncCanvasNodeDomGeometry(nodes)
            this.scheduleEdgesRender()
        }

        this.remoteGeometryNodeIds = next
    }

    getComposerPresence = (): CanvasCollaborationPresence['composer'] => this.globalCanvasComposer?.getDraft()

    setFollowedComposer = (
        following: boolean,
        draft: CanvasCollaborationPresence['composer'],
    ): void => {
        this.globalCanvasComposer?.setFollowedDraft(following, draft)
        this.agentConversationPanel?.setFollowedConversation(following, draft?.conversationAssetId)
    }

    setFollowedPlayback = (
        following: boolean,
        state: CanvasCollaborationPresence['playback'],
    ): void => {
        this.canvasMediaLayer?.playback.setFollowedPlayback(following, state)
        this.videoControls.setExpandedPreview(following
            && state?.fullscreen
            ? state.nodeId
            : null, this.paneEl)
    }

    getRemoteNodeBounds = (nodeId: string): Rect | undefined => this.canvasMediaLayer?.getNodeBounds(nodeId)

    setRemoteSelectedEdges = (edgeIds: ReadonlySet<string>): void => void this.connectionManager?.setRemoteSelectedEdges(edgeIds)

    setRemoteConnectors = (connectors: WorkspaceConnectionDrafts): void => void this.canvasMediaLayer?.setRemoteConnectors(connectors)

    getPresencePanel = (): NonNullable<CanvasCollaborationPresence['panel']> => ({
        isOpen: this.aiChatPanelState.isOpen,
        mode: this.aiChatPanelState.topLevelMode,
        width: this.aiChatPanelState.width,
        detailsTarget: this.aiChatPanelState.generatedOutputDetailsTarget ?? null,
        contextNodeIds: this.aiChatPanelState.contextChips.slice(0, 32),
    })

    setFollowedActor = (actor: CanvasCollaborationActor | null): void => {
        if (this.rendererDestroyed)
            return

        const previous = this.followedActor
        this.followedActor = actor

        if (
            actor
            && !previous
        ) {
            this.ownContextChips = [...this.aiChatPanelState.contextChips]
            this.ownInteraction = {
                selection: this.selectionController.getSnapshot(),
                menu: this.interactions.menu.getSnapshot(),
            }
            this.canvasRuntime.cancelInteraction('replaced')
            this.releaseFollowPan = this.panZoom?.lock() ?? null
        }

        if (actor)
            this.reflectFollowedActor(actor)
        else if (previous) {
            this.releaseFollowPan?.()
            this.releaseFollowPan = null
            this.selectionController.setSnapshot(this.ownInteraction?.selection)
            this.interactions.menu.setSnapshot(this.ownInteraction?.menu)
            this.ownInteraction = null
            this.aiChatPanelState.contextChips = this.ownContextChips?.filter(
                nodeId => Boolean(
                    this.findCanvasNodeById(nodeId),
                ),
            ) ?? []
            this.ownContextChips = null
            this.reflectFollowedPanel()
            this.context.refresh()
            this.libraries.setFollowedView(false, null)
        }
    }

    private reflectFollowedActor(actor: CanvasCollaborationActor): void {
        this.selectionController.setSnapshot(actor.selection)
        this.interactions.menu.setSnapshot(actor.menu)

        this.reflectFollowedPanel()
        this.libraries.setFollowedView(true, actor.library)
    }

    private reflectFollowedPanel(): void {
        const previous = this.aiChatPanelState
        this.syncActiveAiChatPanelFromState()

        if (
            this.aiChatPanelState.isOpen
            && (!this.rightPanel?.element ||
                previous.topLevelMode !== this.aiChatPanelState.topLevelMode ||
                previous.generatedOutputDetailsTarget?.nodeId !== this.aiChatPanelState.generatedOutputDetailsTarget?.nodeId ||
                previous.generatedOutputDetailsTarget?.kind !== this.aiChatPanelState.generatedOutputDetailsTarget?.kind)
        )
            this.outputDetails.render({ animateOpen: false })
        else if (
            !this.aiChatPanelState.isOpen
            && this.rightPanel?.element
        )
            this.destroyActiveAiChatPanel(false)
    }

    setViewport = (nextViewport: Viewport) => {
        if (this.rendererDestroyed)
            return

        const vp = {
            x: nextViewport.x,
            y: nextViewport.y,
            zoom: nextViewport.zoom,
        }
        this.updateCurrentCanvasViewport(vp)
        this.syncViewportInteractionState(vp)
        this.viewportBridge?.applyViewport(vp)
        this.panZoom?.syncViewport(vp)
        this.updateResizeHandles(vp.zoom)
        this.updateGeneratedMediaControlsLayout()
        this.scheduleEdgesRender()
        this.persistedViewportApplied = true
    }

    insertNodeAtViewportCenter = (
        node: WorkspaceCanvasNodeInsertion,
        statePatch: WorkspaceCanvasInsertionStatePatch = {},
        commit = true,
    ) => {
        if (this.rendererDestroyed)
            return null

        return this.insertNodeAtViewportCenterInternal(
            node,
            statePatch,
            commit,
        )
    }

    replaceUploadPlaceholder = (
        placeholderNodeId: string,
        node: WorkspaceCanvasNodeInsertion,
        commit = true,
    ) => {
        if (this.rendererDestroyed)
            return null

        return this.replaceUploadPlaceholderInternal(
            placeholderNodeId,
            node,
            commit,
        )
    }

    commitTransientCanvasState = (canvasState: CanvasState) => {
        if (this.rendererDestroyed)
            return

        this.commitTransientCanvasStatePreservingEditors(canvasState)
    }

    commitTransientCanvasNodeInsertion = (
        canvasState: CanvasState,
        nodeId: string,
        replacedPlaceholderNodeId?: string,
    ) => {
        if (this.rendererDestroyed)
            return

        this.commitTransientCanvasNodeInsertionToScene(
            canvasState,
            nodeId,
            replacedPlaceholderNodeId,
        )
    }

    markUploadPlaceholderFailed = (
        placeholderNodeId: string,
        message: string,
    ) => {
        if (this.rendererDestroyed)
            return

        return this.markUploadPlaceholderFailedInternal(placeholderNodeId, message)
    }

    render = (
        newCanvasState: CanvasState | null,
        newDocuments: Document[],
        newAiChatThreads: AiChatThread[] = [],
        newWorkspaceId?: string,
    ) => {
        if (this.rendererDestroyed)
            return

        const active = this.host.workspace.activeArtifact?.()
        const canvasId = active?.kind === 'canvas' ? active.id : undefined
        const canvasChanged = canvasId !== this.activeCanvasId
        this.activeCanvasId = canvasId

        if (canvasChanged)
            this.aiChatPanelState.contextChips = []

        this.rendering.render(
            newCanvasState,
            newDocuments,
            newAiChatThreads,
            newWorkspaceId,
            canvasChanged,
        )
        this.browser?.sync()

        if (this.followedActor)
            this.reflectFollowedActor(this.followedActor)

        if (
            this.currentCanvasState
            && this.remoteGeometryNodeIds.size
        )
            this.syncCanvasNodeDomGeometry(
                this.currentCanvasState.nodes.filter(node => this.remoteGeometryNodeIds.has(node.nodeId)),
            )
    }

    toggleMediaLibrary = () => {
        if (this.rendererDestroyed)
            return

        if (
            this.aiChatPanelState.isOpen
            && this.aiChatPanelState.topLevelMode === 'media'
        ) {
            void this.closeAiChatPanel()

            return
        }

        this.openRightSidePanelToMode('media')
    }

    toggleAiChatPanel = () => {
        if (this.rendererDestroyed)
            return

        this.toggleAiChatPanelVisibility()
    }

    destroy = () => {
        if (this.rendererDestroyed)
            return

        this.rendererDestroyed = true
        destroyWorkspaceCanvasResources([
            () => {
                this.options.onConversationControllerChange?.()

                if (this.agentConversationPanel)
                    this.agentConversationPanel.destroy()
                else
                    this.agentConversation?.destroy()
            },
            () => this.context?.destroy(),
            () => void (this.globalCanvasComposer = null),
            () => this.globalCanvasComposer?.destroy(),
            () => void (this.conversationLayout = null),
            () => this.browser?.destroy(),
            () => this.conversationLayout?.destroy(),
            () => this.interactions?.destroy(),
            () => this.generationPlacements?.clear(),
            () => this.mediaTrackers?.destroy(),
            () => this.detachedAiChatThreadEditors?.destroy(),
            () => this.documentNodes?.destroy(),
            () => void (this.workspaceLoadingOutline = null),
            () => this.workspaceLoadingOutline?.destroy(),
            () => {
                if (!this.host.loadingLayer)
                    this.loadingLayer?.destroy()
            },
            () => void (this.canvasMediaLayer = null),
            () => this.canvasMediaLayer?.destroy(),
            () => void (this.mediaControlsViewportEl = null),
            () => this.mediaControlsViewportEl?.remove(),
            () => this.videoControls?.destroy(),
            () => this.mediaGenerationProgressInstances?.clear(),
            () => destroyWorkspaceCanvasResources(
                Array.from(this.mediaGenerationProgressInstances?.values() ?? [], progress => () => progress.destroy()),
            ),
            () => this.outputControls?.invalidate(),
            () => this.canvasAssetViews?.destroy(),
            () => {
                if (
                    this.outputControls
                    && this.canvasAssetViews
                )
                    this.destroyGeneratedMediaControls()
            },
            () => void (this.viewportBridge = null),
            () => void (this.connectionManager = null),
            () => this.generationVisuals?.destroy(),
            () => this.conversationProjection?.destroy(),
            () => this.outputReview?.destroy(),
            () => this.mediaAnalysis?.destroy(),
            () => {
                if (typeof this.transformSideEffectsRaf === 'number') {
                    this.window.cancelAnimationFrame(this.transformSideEffectsRaf)
                    this.transformSideEffectsRaf = null
                }
            },
            () => {
                if (typeof this.generatedOutputDetailsRefreshRaf === 'number') {
                    this.window.cancelAnimationFrame(this.generatedOutputDetailsRefreshRaf)
                    this.generatedOutputDetailsRefreshRaf = null
                }
            },
            () => this.outputControls?.destroy(),
            () => {
                if (typeof this.edgesRaf === 'number') {
                    this.window.cancelAnimationFrame(this.edgesRaf)
                    this.edgesRaf = null
                }
            },
            () => this.unsubscribeWorkspaceStore?.(),
            () => this.unsubscribeAssetsStore?.(),
            () => this.unsubscribeAiModelsStore?.(),
            () => this.nodeShells?.destroy(),
            () => this.unlockCanvasScrollLayers?.(),
            () => this.resizeObserver?.disconnect(),
            () => this.libraries.destroy(),
            () => this.rightPanel?.destroy(),
            () => this.nodeGestures?.destroy(),
            () => this.capabilityProgressRuns?.clear(),
            () => this.branchMarkerPresentation?.destroy(),
            () => this.generationEvents?.destroy(),
            () => this.apiCanvasGeometry?.destroy(),
            () => this.generationHandlers?.destroy(),
            () => this.mediaOperationRecovery?.destroy(),
            () => this.nodeDeletion?.destroy(),
            () => this.projectionOverrides?.destroy(),
            () => this.remoteGeometryOverrides?.destroy(),
            () => this.releaseFollowPan?.(),
            () => this.callbacks.destroy(),
        ])
    }
}

export const createWorkspaceCanvas = (
    options: WorkspaceCanvasOptions,
    host: WorkspaceCanvasHost,
): LixpiWorkspaceCanvas => new LixpiWorkspaceCanvas(options, host)
