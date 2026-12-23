import {
    resolveCanvasChart,
    type AiModel,
    type CanvasNode,
} from '@lixpi/constants'
import {
    registerCapabilityArtifactDocumentKinds,
    type CanvasRenderAsset,
    type CapabilityArtifactSharedRegistry,
} from '@lixpi/capability-system/shared'
import {
    type CapabilityArtifactFrontendRegistry,
} from '@lixpi/capability-system/frontend'
import { createCoreDocumentKindRegistry } from '@lixpi/prosemirror'
import {
    type EditorServices,
} from '@lixpi/prosemirror/frontend/editor'
import { renderMediaModelBadge } from '@lixpi/ui-kit/components/media-model-badge'
import { createPromptReferenceChipElement } from '../context/index.ts'
import {
    type WorkspaceCanvasHost,
} from './workspace-canvas-host.ts'
import {
    applyMediaModelBadgeStyleProperties,
    resolveMediaModelBadgeConfig,
} from './workspace-media-model-badge.ts'

export type WorkspaceRenderEditorOptions = {
    document: Document
    assets: CanvasRenderAsset[]
    chartNodes?: readonly CanvasNode[]
    settings: WorkspaceCanvasHost['settings'] & EditorServices['settings']
    models: readonly AiModel[]
    capabilities: {
        frontend: CapabilityArtifactFrontendRegistry
        shared: CapabilityArtifactSharedRegistry
        ensureStyles: (document: Document) => void
        icon: (artifactTypeId: string) => string
    }
    onError: (error: unknown) => void
}

// Frozen editor ports resolve only the authorized media included with this job.
// There are no network, model invocation, mutation or live subscription ports.
export class WorkspaceRenderEditorEnvironment {
    readonly registry = createCoreDocumentKindRegistry()
    readonly services: EditorServices
    readonly capabilities: WorkspaceRenderEditorOptions['capabilities']
    private readonly urls = new Map<string, string>()
    private readonly ownedUrls = new Set<string>()
    private failure?: Error
    private destroyed = false

    constructor(private readonly options: WorkspaceRenderEditorOptions) {
        const readOnly = (): never => this.fail()
        this.capabilities = options.capabilities
        registerCapabilityArtifactDocumentKinds(
            options.capabilities.shared.list(),
            this.registry,
        )

        for (const item of options.assets) {
            if (!item.media)
                continue

            const bytes = new Uint8Array(item.media.bytes)
            const url = URL.createObjectURL(
                new Blob([bytes], { type: item.media.mimeType }),
            )
            this.urls.set(item.asset.assetId, url)
            this.ownedUrls.add(url)
        }

        this.services = {
            chartSources: {
                resolve: spec => resolveCanvasChart(spec, options.chartNodes ?? []),
                subscribe: () => () => {},
            },
            media: {
                resolveUrl: async (url, options) => this.resolveUrl(url, options?.base64MimeType),
                renditionPath: assetId => this.mediaUrl(assetId),
                modelBadge: {
                    decorate: container => applyMediaModelBadgeStyleProperties(
                        container,
                        options.settings,
                        { scale: options.settings.mediaNode.generatedMediaControls.chatScale },
                    ),
                    render: (target, modelId) => renderMediaModelBadge(
                        target,
                        resolveMediaModelBadgeConfig(
                            { modelId },
                            options.settings,
                            options.models,
                        ),
                    ),
                    subscribe: () => () => {},
                },
            },
            settings: options.settings,
            previews: { createReferenceChip: createPromptReferenceChipElement },
            promptControls: {
                createMediaModeSwitch: readOnly,
                createModelMenuTrigger: readOnly,
            },
            models: {
                getModels: () => [...options.models],
                getMediaGenerationConfigMatrix: readOnly,
                subscribe: () => () => {},
            },
            segments: { subscribeForThread: () => () => {} },
            capabilityArtifacts: {
                createPromptReferenceView: (id, configuration) => options.capabilities.frontend.require(id).createPromptReferenceView(configuration),
                icon: options.capabilities.icon,
                ensureStyles: options.capabilities.ensureStyles,
            },
            createCapabilityRunProgress: readOnly,
            modelControls: {
                applyAiModelMenuStyleSettings: readOnly,
                createAiModelMenuContent: readOnly,
                createMediaGenerationConfigMatrixView: readOnly,
                getModelOptionsForCapability: readOnly,
                transformModelsToOptions: readOnly,
            },
        }
    }

    mediaUrl(assetId: string): string {
        const url = this.urls.get(assetId)

        if (
            this.destroyed
            || !url
        )
            return this.fail()

        return url
    }

    assertReady(): void {
        if (this.destroyed)
            this.fail()

        if (this.failure)
            throw this.failure
    }

    destroy(): void {
        if (this.destroyed)
            return

        this.destroyed = true

        for (const url of this.ownedUrls)
            URL.revokeObjectURL(url)

        this.ownedUrls.clear()
        this.urls.clear()
    }

    private resolveUrl(
        url: string,
        base64MimeType?: string,
    ): string {
        this.assertReady()

        if (this.ownedUrls.has(url))
            return url

        if (/^data:image\/(?:png|jpeg|webp|avif|gif);base64,[A-Za-z0-9+/=]+$/u.test(url))
            return url

        if (
            base64MimeType
            && /^image\/(?:png|jpeg|webp|avif|gif)$/u.test(base64MimeType)
            && /^[A-Za-z0-9+/=]+$/u.test(url)
        )
            return `data:${base64MimeType};base64,${url}`

        let path: string

        try {
            path = new URL(url, 'http://canvas-render.invalid').pathname
        } catch {
            return this.fail()
        }

        const match = /^\/api\/assets\/([^/]+)\/renditions\/[^/]+$/u.exec(path)

        if (!match)
            return this.fail()

        try {
            return this.mediaUrl(
                decodeURIComponent(match[1]!),
            )
        } catch {
            return this.fail()
        }
    }

    private fail(): never {
        this.failure ??= new Error('CANVAS_RENDER_INPUT_UNAVAILABLE')
        this.options.onError(this.failure)

        throw this.failure
    }
}

export const createWorkspaceRenderEditorEnvironment = (options: WorkspaceRenderEditorOptions): WorkspaceRenderEditorEnvironment =>
    new WorkspaceRenderEditorEnvironment(options)
