import {
    type Asset,
    type AssetDocumentRole,
    type CanvasCollaborationChanges,
    type CanvasCollaborationLease,
    type CanvasCollaborationPresence,
    type CanvasCollaborationSnapshot,
    type CanvasNode,
    type CanvasNodeDimensions,
    type CanvasNodePosition,
    type CanvasShapeKind,
    type CanvasShapeStyle,
    type CanvasState,
    type CanvasViewport,
    type ChartSpec,
    type WorkspaceEdge,
} from '@lixpi/constants'
import {
    type CompositionManifest,
    type CompositionPin,
} from '@lixpi/svg-shapes-library/compositions'
import {
    type HeadlessProseMirrorEngine,
} from '@lixpi/prosemirror/backend/headless-engine'
import {
    type CapabilityActionAuthorizationContext,
} from '../../../backend/capability-action-registry.ts'

export type CanvasAgentDocumentRole = Extract<AssetDocumentRole, 'content' | 'capabilityArtifact'>

export type CanvasAgentDocument = {
    version: number
    doc: object
}

export type CanvasAgentDocumentEdit =
    | { stepJson: string }
    | {
        text: string
        from: number
        to: number
    }
    | {
        chart: ChartSpec
        position: number
    }
    | { contentJson: string }

export type CanvasAgentPreparedStep = {
    step: object
    before: object
    after: object
}

export type CanvasAgentAsset = Pick<Asset, 'assetId' | 'title' | 'revision' | 'documents' | 'artifact' | 'media'>

type CanvasAgentPlacementMutation = {
    node: CanvasNode
    state: CanvasState
    revision: number
    leases: CanvasCollaborationLease[]
}

export type CanvasAgentRouteAssessment = {
    referenceZooms: number[]
    blocked: Array<{
        edgeId: string
        zoom: number
        authoritative: boolean
    }>
    unverifiedCount: number
    unverifiedEdgeIds: string[]
    crossingCount: number
    crossings: Array<[string, string]>
    routes: Array<{
        edgeId: string
        bends: number
    }>
}

export type CanvasAgentPreparedImport = {
    asset: Pick<CanvasAgentAsset, 'assetId' | 'documents' | 'artifact'> & { media?: Pick<NonNullable<CanvasAgentAsset['media']>, 'kind' | 'aspectRatio'> }
    create?: (mutation: CanvasAgentPlacementMutation) => Promise<void>
}

export type CanvasAgentSession = {
    requestId: string
    compositions?: {
        list: () => Promise<CompositionManifest[]>
        resolve: (pin: CompositionPin) => Promise<CompositionManifest>
        authorizeDeployment?: (
            pin: CompositionPin,
            deploymentId: string,
        ) => Promise<void>
        authorizeUpgrade?: (proposal: {
            current: CompositionPin
            candidate: CompositionPin
            nodeId: string
            configuration: Record<string, unknown>
            connections: Record<string, number>
            repair?: boolean
        }) => Promise<void>
        setUpgradePolicyRevision?: (revision: number) => void
    }
    preparePublicMedia: (url: string) => Promise<CanvasAgentPreparedImport>
    signal: AbortSignal
    inspect: () => Promise<CanvasCollaborationSnapshot>
    assessRoutes?: (state: CanvasState) => CanvasAgentRouteAssessment
    updatePresence: (presence: CanvasCollaborationPresence) => Promise<CanvasCollaborationSnapshot>
    follow: (actorId: string | null) => Promise<CanvasCollaborationSnapshot>
    acquire: (target: string) => Promise<CanvasCollaborationLease>
    release: (lease: CanvasCollaborationLease) => Promise<void>
    commit: (
        revision: number,
        changes: CanvasCollaborationChanges,
        leases: CanvasCollaborationLease[],
    ) => Promise<CanvasCollaborationSnapshot>
    createDocument: (
        mutation: CanvasAgentPlacementMutation,
        title: string,
        doc: object,
    ) => Promise<void>
    prepareManagedRemoval: (
        state: CanvasState,
        node: CanvasNode,
    ) => Promise<{
        targets: string[]
        requiresAtomicLayoutReview?: boolean
        execute: (leases: CanvasCollaborationLease[]) => Promise<boolean>
    } | undefined>
    attachAsset: (mutation: CanvasAgentPlacementMutation) => Promise<void>
    detachAsset: (mutation: CanvasAgentPlacementMutation) => Promise<void>
    replaceAsset: (mutation: {
        nodeId: string
        previousAssetId: string
        assetId: string
        revision: number
        leases: CanvasCollaborationLease[]
    }) => Promise<void>
    readAsset: (assetId: string) => Promise<CanvasAgentAsset>
    renameAsset: (
        assetId: string,
        title: string,
        expectedRevision: number,
        lease: CanvasCollaborationLease,
    ) => Promise<CanvasAgentAsset>
    readDocument: (
        assetId: string,
        role: CanvasAgentDocumentRole,
    ) => Promise<CanvasAgentDocument>
    editDocument: (
        assetId: string,
        role: CanvasAgentDocumentRole,
        expectedVersion: number,
        prepare: (engine: HeadlessProseMirrorEngine) => CanvasAgentPreparedStep | undefined,
        lease: CanvasCollaborationLease,
    ) => Promise<CanvasAgentDocument>
}

export type CanvasAgentAccess = (context: CapabilityActionAuthorizationContext) => Promise<CanvasAgentSession>

export type CanvasNodePatch = {
    nodeId: string
    position?: CanvasNodePosition
    offset?: CanvasNodePosition
    dimensions?: CanvasNodeDimensions
    parentId?: string | null
}

export type CanvasConnectionEdit = {
    action: 'connect' | 'update' | 'disconnect'
    edgeId?: string
    sourceNodeId?: string
    targetNodeId?: string
    sourceHandle?: string
    targetHandle?: string
    sourcePortId?: string
    targetPortId?: string
    sourceT?: number
    targetT?: number
    pathType?: WorkspaceEdge['pathType']
}

export type CanvasCameraEdit = {
    center?: CanvasNodePosition
    offset?: CanvasNodePosition
    zoom?: CanvasViewport['zoom']
    focusNodeId?: string
}

export type CanvasShapePatch = {
    shape?: CanvasShapeKind
    style?: CanvasShapeStyle
    text?: string | null
    textColor?: string | null
}

export type CanvasPlacement = {
    position?: CanvasNodePosition
    dimensions?: CanvasNodeDimensions
    parentId?: string
    avoidOverlap?: boolean
}
