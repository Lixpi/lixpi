import {
    type CanvasState,
} from '@lixpi/constants'
import {
    type CanvasRenderAsset,
} from '@lixpi/capability-system/shared'
import {
    type CapabilityArtifactAssetReferenceRequest,
    type CapabilityArtifactAssetReferenceView,
} from '@lixpi/capability-system/frontend'
import {
    createMediaPromptReferencePreview,
    type PromptReferencePreviewRenderer,
} from '../context/index.ts'
import { WorkspaceReferenceProjection } from '../../shared/context/workspace-reference-projection.ts'
import {
    type WorkspaceRenderEditorEnvironment,
} from './workspace-render-editor-services.ts'
import {
    type WorkspaceCanvasHost,
} from './workspace-canvas-host.ts'

export type WorkspaceRenderReferencesOptions = {
    document: Document
    state: CanvasState
    assets: CanvasRenderAsset[]
    environment: WorkspaceRenderEditorEnvironment
    settings: WorkspaceCanvasHost['settings']
    onError: (error: unknown) => void
}

export class WorkspaceRenderReferences {
    readonly projection: WorkspaceReferenceProjection
    readonly preview: PromptReferencePreviewRenderer
    private readonly assets: Map<string, CanvasRenderAsset>

    constructor(private readonly options: WorkspaceRenderReferencesOptions) {
        this.assets = new Map(
            options.assets.map(item => [item.asset.assetId, item]),
        )
        this.projection = new WorkspaceReferenceProjection({
            getNodes: () => options.state.nodes,
            getAsset: id => this.requireAsset(id).asset,
            getDocumentTitles: () => new Map(
                options.assets.map(item => [item.asset.assetId, item.asset.title]),
            ),
            getSubmittedPromptParts: () => undefined,
        })
        this.preview = {
            getNode: reference => {
                this.requireAsset(reference.assetId)

                return this.projection.getPromptReferencePreviewNode(reference)
            },
            inlinePopover: true,
            environment: {
                document: options.document,
                staticMedia: true,
                getAsset: id => this.requireAsset(id).asset,
                getDocuments: () => options.assets.filter(item => item.documents.content).map(
                    item => ({
                        documentId: item.asset.assetId,
                        title: item.asset.title,
                        content: item.documents.content!.doc,
                    }),
                ),
                getThreads: () => options.assets.filter(item => item.documents.conversation).map(
                    item => ({
                        threadId: item.asset.assetId,
                        title: item.asset.title,
                        content: item.documents.conversation!.doc,
                    }),
                ),
                tooltipHideDelayMs: options.settings.helpTooltip.interactiveHideDelayMs,
                getArtifactIcon: options.environment.capabilities.icon,
                extractDocumentText: content => {
                    if (!content)
                        return ''

                    const value = typeof content === 'string' ? JSON.parse(content) : content
                    const doc = options.environment.registry.schema('assetContent').nodeFromJSON(value)

                    return doc.textBetween(
                        0,
                        doc.content.size,
                        '\n',
                    )
                },
                initialRenditionUrl: id => options.environment.mediaUrl(id),
                resolveRenditionUrl: async (
                    id,
                    _rendition,
                    signal,
                ) => {
                    signal.throwIfAborted()

                    return options.environment.mediaUrl(id)
                },
                onError: options.onError,
            },
        }
    }

    createAssetReferenceView = ({
        assetId,
        displayName,
        variant,
    }: CapabilityArtifactAssetReferenceRequest): CapabilityArtifactAssetReferenceView | undefined => {
        const { asset } = this.requireAsset(assetId)
        const mediaKind = asset.media?.kind

        if (!mediaKind)
            return undefined

        return (
            createMediaPromptReferencePreview(
                {
                    referenceType: 'media',
                    assetId,
                    mediaKind,
                    displayName: asset.title.trim() || displayName?.trim() || assetId,
                },
                this.preview,
                {
                    variant,
                    preferredPlacement: 'top',
                },
            ) ?? undefined
        )
    }

    private requireAsset(id: string): CanvasRenderAsset {
        const asset = this.assets.get(id)

        if (!asset) {
            const error = new Error('CANVAS_RENDER_INPUT_UNAVAILABLE')
            this.options.onError(error)

            throw error
        }

        return asset
    }
}
