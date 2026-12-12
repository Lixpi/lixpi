import {
    type CanvasRenderAsset,
} from '@lixpi/capability-system/workspace-canvas/render-contract'
import {
    type AiModel,
    type CanvasState,
} from '@lixpi/constants'
import {
    getAiModelIcon,
    getAiProviderIcon,
} from '@lixpi/prosemirror/frontend/editor'

import {
    WorkspaceHistory,
    getBranchMarkerReasoningResponseText,
    type BranchMarkerNode,
} from '../../shared/index.ts'
import { createCanvasPromptReferenceRenderer } from '../context/branch-prompt-reference-renderer.ts'
import {
    BranchMarkerContent,
    BranchMediaModelCircleStyles,
    type WorkspaceNodeShells,
} from '../nodes/index.ts'
import {
    type WorkspaceCanvasHost,
} from './workspace-canvas-host.ts'
import { WorkspaceBranchMarkerModels } from './workspace-branch-marker-models.ts'
import { getWorkspaceBranchMarkerLabel } from './workspace-branch-marker-presentation.ts'
import {
    type WorkspaceRenderReferences,
} from './workspace-render-references.ts'

type WorkspaceRenderBranchMarkersOptions = {
    document: Document
    state: CanvasState
    assets: ReadonlyMap<string, CanvasRenderAsset>
    settings: WorkspaceCanvasHost['settings']
    models: readonly AiModel[]
    shells: WorkspaceNodeShells
    references: Pick<WorkspaceRenderReferences, 'projection' | 'preview'>
}

type BranchMarkerView = {
    host: HTMLElement
    anchor: HTMLElement
    content: BranchMarkerContent
}

class WorkspaceRenderBranchMarkers {
    private readonly entries = new Map<string, BranchMarkerView>()
    private readonly history: WorkspaceHistory
    private readonly models: WorkspaceBranchMarkerModels
    private readonly circleStyles: BranchMediaModelCircleStyles

    constructor(private readonly options: WorkspaceRenderBranchMarkersOptions) {
        const getNodes = () => options.state.nodes
        this.history = new WorkspaceHistory({
            getNodes,
            getThreadContent: assetId => {
                const item = options.assets.get(assetId)

                if (
                    !item
                    || (item.asset.documents.conversation && !item.documents.conversation)
                )
                    throw new Error('CANVAS_RENDER_INPUT_UNAVAILABLE')

                return item.documents.conversation?.doc
            },
            getProvenanceContent: assetId => options.assets.get(assetId)?.documents.provenance?.doc,
            isBranchActive: () => false,
            isBranchGroupActive: () => false,
            isBranchCancelled: () => false,
        })
        this.models = new WorkspaceBranchMarkerModels({
            models: {
                read: () => options.models,
                modelIcon: getAiModelIcon,
                providerIcon: getAiProviderIcon,
            },
            getCanvasNodes: getNodes,
            getGeneratedOutputNodes: node => this.history.getBranchMarkerGeneratedOutputNodes(node),
        })
        this.circleStyles = new BranchMediaModelCircleStyles(options.settings.mediaBranchLineage.mediaModelCircle)
    }

    create = (node: BranchMarkerNode): HTMLElement => {
        const {
            nodeEl,
            dragOverlay,
            own,
        } = this.options.shells.createBranchMarker(node, () => {})

        const content = this.createContent(node)
        dragOverlay.before(content.element)
        this.entries.set(
            node.nodeId,
            {
                host: nodeEl,
                anchor: dragOverlay,
                content,
            },
        )
        own(() => this.remove(node.nodeId))

        return nodeEl
    }

    sync = (
        node: BranchMarkerNode,
        element?: HTMLElement,
    ): void => {
        const entry = this.entries.get(node.nodeId)

        if (
            !entry
            || (element && entry.host !== element)
        )
            return

        const content = this.createContent(node)
        entry.content.destroy()
        entry.anchor.before(content.element)
        entry.content = content
    }

    destroy(): void {
        for (const nodeId of this.entries.keys())
            this.remove(nodeId)

        this.circleStyles.clear()
    }

    private remove(nodeId: string): void {
        const entry = this.entries.get(nodeId)
        this.entries.delete(nodeId)
        entry?.content.destroy()
    }

    private createContent(node: BranchMarkerNode): BranchMarkerContent {
        const preview = this.history.getBranchMarkerConversationPreview(node)
        const responseText = getBranchMarkerReasoningResponseText(node, preview)

        return new BranchMarkerContent({
            document: this.options.document,
            label: getWorkspaceBranchMarkerLabel(node, node.pendingState?.phase === 'preflight'),
            headerHeight: node.dimensions.height,
            promptParts: this.options.references.projection.getBranchMarkerPromptPartsForNode(node, preview),
            renderReference: createCanvasPromptReferenceRenderer({
                document: this.options.document,
                previewRenderer: this.options.references.preview,
                inlinePopover: true,
            }),
            reasoningModel: this.models.getReasoningModel(node),
            mediaModels: this.models.getTooltipEntries(node).map(
                ({
                    label,
                    entry,
                }) => ({
                    ...entry,
                    label,
                    glassImage: this.circleStyles.getGlassImage(entry.color),
                    textureImage: this.circleStyles.getTextureImage(entry.color),
                }),
            ),
            modelSummary: this.models.getSummary(node),
            responseText,
            responsePhase: preview?.phase ?? 'preamble',
            responseIsReceiving: false,
            showResponseLine: Boolean(responseText),
            pending: Boolean(node.pendingState),
            active: false,
            tooltipHideDelayMs: this.options.settings.helpTooltip.interactiveHideDelayMs,
        })
    }
}

export const createWorkspaceRenderBranchMarkers = (options: WorkspaceRenderBranchMarkersOptions): WorkspaceRenderBranchMarkers =>
    new WorkspaceRenderBranchMarkers(options)
