import {
    type CanvasThemeSource,
} from '@lixpi/canvas-components/theme'
import {
    type CompositionManifest,
    type CompositionPin,
} from '@lixpi/svg-shapes-library/compositions'
import {
    type WorkspaceCompositionRuntimePort,
} from '../nodes/workspace-composition-node.ts'
import {
    type LoadingLayer,
} from '@lixpi/canvas-components/loading/layer'
import {
    type Asset,
    type AssetDocumentRole,
    type CanvasGeometryUpdate,
    type LoadingStatus,
    type MediaGenerationRequest,
    type WorkspaceArtifact,
    type WorkspaceArtifactRequest,
    type WorkspaceArtifactResult,
} from '@lixpi/constants'
import {
    type CapabilityArtifactFrontendRegistry,
    type CapabilityCatalogClient,
} from '@lixpi/capability-system/frontend'
import {
    type CapabilityArtifactSharedRegistry,
} from '@lixpi/capability-system/shared'
import {
    type LixpiCanvasSettings,
} from '../settings/index.ts'
import {
    type WorkspaceCanvasEditors,
    type WorkspacePromptCatalog,
} from './workspace-canvas-editors.ts'
import {
    type WorkspaceRightPanelOptions,
} from './workspace-right-panel.ts'
import {
    type CanvasConversationRunPorts,
} from './canvas-conversation-run.ts'
import {
    type WorkspaceCanvasConversation,
} from './workspace-canvas-surface.ts'
import {
    type WorkspaceConversationPorts,
} from './workspace-conversation-controller.ts'
import {
    type WorkspaceMediaSourcePorts,
    type WorkspaceVideoControlsSettings,
} from '../media/index.ts'
import {
    type ContextPreviewEnvironment,
    type PromptReferencePreviewRenderer,
} from '../context/index.ts'
import {
    type WorkspaceAssetDetailsPorts,
    type WorkspaceOutputReviewPorts,
    type WorkspaceGenerationHistoryPorts,
} from '../review/index.ts'
import {
    type LibraryAssetPorts,
} from '../library/index.ts'
import {
    type WorkspaceConversationProjectionPorts,
    type WorkspaceMediaOperationRecoveryPorts,
    type WorkspaceMediaAnalysisPorts,
} from '../../shared/index.ts'

export type WorkspaceCanvasAppearance = LixpiCanvasSettings & {
    aiChatThread: {
        styles: {
            nodeBorder: string
            nodeBoxShadow: string
            panelSectionDividerBorder: string
        }
        contextPreview: { styles: Readonly<Record<string, string>> }
        panelSwitch: WorkspaceRightPanelOptions['switchSettings']
    }
    rightSidePanel: WorkspaceRightPanelOptions['settings']
    videoControls: WorkspaceVideoControlsSettings
    helpTooltip: { interactiveHideDelayMs: number }
    dropdown: { styles: { popoverBoxShadow: string } }
    aiPromptInput: {
        useShiftingGradientBackground: boolean
        useGlassBorder: boolean
    }
    gradient: { styles: { shiftingColors: string[] } }
}

export type WorkspaceCanvasAssetPorts = {
    read: (assetId: string) => Asset | undefined
    upsert: (asset: Asset) => void
    subscribe: (changed: (snapshot: { items: ReadonlyMap<string, Asset> }) => void) => () => void
    subscribeDocuments?: (changed: () => void) => () => void
    readDocument: (
        assetId: string,
        role: AssetDocumentRole,
    ) => {
        doc: object
        version: number
    } | undefined
    create: (request: {
        workspaceId: string
        organizationId: string
        assetId: string
        title: string
        initialDoc: object
        primaryCategory: 'conversation'
    }) => Promise<Asset>
    get: (
        assetId: string,
        workspaceId?: string,
    ) => Promise<Asset | { error: string }>
    refresh: (
        assetId: string,
        workspaceId?: string,
    ) => Promise<Asset | { error: string }>
    loadWorkspaceAssets: (workspaceId: string) => Promise<Asset[]>
    hydrateArtifact?: (
        assetId: string,
        workspaceId: string,
    ) => Promise<Asset | { error: string }>
    ensureAssetsLoaded: (assetIds: readonly string[]) => Promise<Asset[]>
    updateMetadata: WorkspaceAssetDetailsPorts['updateMetadata']
    changeScope: WorkspaceAssetDetailsPorts['changeScope']
    attestSubjectIdentity: WorkspaceAssetDetailsPorts['attestSubjectIdentity']
    reviewGeneratedOutput: WorkspaceOutputReviewPorts['review']
    list: LibraryAssetPorts['list']
    resumeDocument: LibraryAssetPorts['resumeDocument']
    detach: (request: {
        assetId: string
        referenceType: 'catalog'
    }) => Promise<unknown>
}

export type WorkspaceCanvasModelEntry = {
    provider?: string
    model?: string
    title?: string
    shortTitle?: string
    iconName?: string
    color?: string
}

type GenerationRequestCoordinate = {
    generationRequestId: string
    workspaceId: string
    requestRevision: number
}
export type WorkspaceCanvasGenerationPorts = {
    connect: CanvasConversationRunPorts['connect']
    fetchConversation: WorkspaceConversationProjectionPorts<WorkspaceCanvasConversation>['fetchThread']
    subscribe: WorkspaceMediaOperationRecoveryPorts['subscribe']
    replay: WorkspaceMediaOperationRecoveryPorts['replay']
    get: (request: {
        workspaceId: string
        generationRequestId: string
        includeCheckpoint?: boolean
    }) => Promise<{
        request: MediaGenerationRequest
        liveSubject: string
        checkpoint?: {
            promptDocument: unknown
            selectedReferences: Array<{
                assetId: string
                nodeId?: string
            }>
            modelSelection: unknown
            configuration: unknown
        }
    }>
    cancel: (request: GenerationRequestCoordinate) => Promise<unknown>
    resolveReference: (request: GenerationRequestCoordinate & {
        bindingId: string
        assetId: string
    }) => Promise<unknown>
    startVerification: (request: GenerationRequestCoordinate & {
        generationRun: number
        assetId: string
    }) => Promise<{
        verificationUrl: string
        expiresAt: number
        requestRevision: number
    }>
    stopConversation: (request: {
        workspaceId: string
        conversationAssetId: string
        generationRequestId?: string
    }) => Promise<{
        status: 'stopped'
        generationRequestId?: string
        canvasGeometry?: CanvasGeometryUpdate
    }>
    describeMedia: WorkspaceMediaAnalysisPorts['describe']
}

export type WorkspaceCanvasHost = {
    resolveComposition?: (
        workspaceId: string,
        pin: CompositionPin,
        signal?: AbortSignal,
    ) => Promise<CompositionManifest>
    compositionRuntime?: (workspaceId: string) => WorkspaceCompositionRuntimePort
    theme?: CanvasThemeSource
    loadingLayer?: LoadingLayer
    createId: () => string
    openExternalUrl: (url: string) => void
    onOpenCapabilityLibrary?: (callback: (workspaceId?: string) => void) => () => void
    settings: WorkspaceCanvasAppearance
    editors: WorkspaceCanvasEditors
    assets: WorkspaceCanvasAssetPorts
    generation: WorkspaceCanvasGenerationPorts
    conversations: WorkspaceConversationPorts
    workspace: {
        artifacts?: (request: WorkspaceArtifactRequest) => Promise<WorkspaceArtifactResult>
        activeArtifact?: () => WorkspaceArtifact | null
        openArtifact?: (
            workspaceId: string,
            artifact: WorkspaceArtifact | null,
        ) => Promise<void>
        organizationId: () => string
        userId: () => string
        loadingStatus: () => LoadingStatus
        subscribe: (changed: (snapshot: {
            loadingStatus: LoadingStatus
            error?: unknown
        }) => void) => () => void
        reload: (workspaceId: string) => Promise<unknown>
        exportArchive?: (workspaceId: string) => Promise<void>
        // Opens a conversation in another workspace, such as the parent
        // conversation whose agent started a delegated one.
        openConversation?: (
            workspaceId: string,
            conversationAssetId: string,
        ) => void
    }
    models: {
        read: () => readonly WorkspaceCanvasModelEntry[]
        subscribe: (changed: () => void) => () => void
        modelIcon: (name: string | null | undefined) => string | null
        providerIcon: (name: string | null | undefined) => string | null
        createBadge: (options: {
            modelId?: string | null
            modelProvider?: string | null
            iconOnly?: boolean
            monochromeIcon?: boolean
        }) => HTMLElement | null
        styleBadge: (
            element: HTMLElement,
            options?: { scale?: number },
        ) => void
    }
    capabilities: {
        frontend: Pick<CapabilityArtifactFrontendRegistry, 'get' | 'require'>
        shared: Pick<CapabilityArtifactSharedRegistry, 'get' | 'require'>
        ensureStyles: (document: Document) => void
        catalog: (
            workspaceId: string,
            organizationId: string,
        ) => Pick<CapabilityCatalogClient, 'list' | 'get' | 'invalidate'>
        promptCatalog: (
            workspaceId: string,
            organizationId: string,
        ) => WorkspacePromptCatalog
    }
    media: {
        sources: WorkspaceMediaSourcePorts
        renditionPath: (
            assetId: string,
            rendition: string,
        ) => string
        prepareRenditionUrls: () => Promise<(
            assetId: string,
            rendition: string,
        ) => string>
        download: (request: {
            assetId: string
            rendition: string
            attachment: boolean
            document: Document
            signal: AbortSignal
        }) => Promise<void>
        uploadReplacement: (request: {
            workspaceId: string
            file: File
            signal: AbortSignal
            isCurrent: () => boolean
        }) => Promise<{
            assetId?: string
            kind?: string
        } | null>
    }
    contextEnvironment: (sources: Pick<ContextPreviewEnvironment, 'document' | 'getDocuments' | 'getThreads' | 'getAsset'>) => ContextPreviewEnvironment
    extractText: (content: unknown) => string
    traceDetail: (options: {
        previewRenderer: PromptReferencePreviewRenderer
        inlinePopover?: boolean
        preferredPlacement?: 'top' | 'bottom' | 'left' | 'right'
    }) => WorkspaceGenerationHistoryPorts['progressDetails']
    storage: Pick<Storage, 'getItem' | 'setItem'>
    debugEnabled: () => boolean
}
