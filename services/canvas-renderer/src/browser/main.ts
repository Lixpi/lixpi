import 'pixi.js/unsafe-eval'
import '@lixpi/canvas-components/styles/workspace'
import '@lixpi/canvas-components/styles/workspace/document-node'
import '@lixpi/canvas-components/styles/workspace/branch-marker'
import '@lixpi/canvas-components/styles/workspace/operation-status'
import '@lixpi/canvas-engine/styles/interaction'
import '@lixpi/prosemirror/styles/editor'
import '@lixpi/prosemirror/styles/code-mirror'
import '@lixpi/web-client-service-factory/styles/foundation'
import '@lixpi/ui-kit/styles/fonts'
import {
    CapabilityArtifactFrontendRegistry,
    CapabilityArtifactSharedRegistry,
    createMediaPipelineFrontendDefinition,
    mediaPipelineSharedDefinition,
} from '@lixpi/capability-system/frontend'
import {
    canvasRenderBoundsOverlap,
    type CanvasRenderInput,
} from '@lixpi/capability-system/workspace-canvas/render-contract'
import {
    buildNodesById,
    computeWorldBounds,
    computeWorldPosition,
} from '@lixpi/canvas-engine/shared'
import { applyCanvasTheme } from '@lixpi/canvas-components/theme'
import { WorkspaceGeometry } from '@lixpi/canvas-components/workspace/shared'
import {
    applyWorkspaceCanvasTheme,
    createLixpiCanvasThemeFromPreset,
    createLixpiUiSettings,
} from '@lixpi/canvas-components/workspace/settings'
import {
    WorkspaceRenderEditorEnvironment,
    WorkspaceRenderNodeViews,
    WorkspaceRenderReferences,
    WorkspaceRenderScene,
    compositeWorkspaceRender,
    resolveWorkspaceCanvasTheme,
} from '@lixpi/canvas-components/workspace'
import {
    getTheme,
    lixpiLightTheme,
} from '@lixpi/themes'
import { browserChartRegistry } from '@lixpi/constants'
import { configureUiKit } from '@lixpi/ui-kit'
import { completeCharts } from '@lixpi/ui-kit/components/chart'
import {
    createArrowRightMarker,
    orderedListIcon,
} from '@lixpi/ui-kit/svg'

window.renderCanvas = async (job: CanvasRenderInput) => {
    // Every job gets a new page, so definitions never carry over to another one.
    // The page blocks registry requests, so a chart can only use these.
    browserChartRegistry().preload(job.charts)
    const byId = buildNodesById(job.canvasState.nodes)
    const media = new Map(
        job.assets.map(item => [item.asset.assetId, item]),
    )
    const inBounds = (node: typeof job.canvasState.nodes[number]): boolean => canvasRenderBoundsOverlap(
        computeWorldBounds(node, byId),
        job.bounds,
    )
    const pending = new Set(
        job.canvasState.nodes.filter(node => {
            if (node.type === 'audio')
                return inBounds(node) && media.get(node.assetId)?.media?.name === 'poster'

            if (
                node.type !== 'image'
                && node.type !== 'video'
                && node.type !== 'mediaDocument'
            )
                return false

            const visible = inBounds(node)

            if (visible) {
                const item = media.get(node.assetId)

                if (
                    !item?.media
                    || !item.asset.media?.renditions[item.media.name]
                    || ((node.type === 'video' || node.type === 'mediaDocument') && item.media.name !== 'poster')
                )
                    throw new Error('CANVAS_RENDER_INPUT_UNAVAILABLE')
            }

            return visible
        }).map(node => node.nodeId),
    )
    const preset = !job.appearance
        || job.appearance === 'system'
        ? lixpiLightTheme
        : getTheme(job.appearance)
    const settings = createLixpiUiSettings(preset)
    configureUiKit(settings)
    const canvasTheme = createLixpiCanvasThemeFromPreset(preset)
    const appearance = resolveWorkspaceCanvasTheme(canvasTheme, settings)
    document.documentElement.dataset.colorTheme = preset.name
    const root = document.createElement('div')
    root.className = 'workspace-canvas'
    const pane = document.createElement('div')
    pane.className = 'workspace-pane'
    Object.assign(
        pane.style,
        {
            position: 'relative',
            overflow: 'hidden',
            width: `${job.width}px`,
            height: `${job.height}px`,
            backgroundColor: preset.surface.page,
        },
    )
    const viewport = document.createElement('div')
    viewport.className = 'workspace-viewport-mount'
    pane.appendChild(viewport)
    root.appendChild(pane)
    document.body.appendChild(root)
    applyCanvasTheme(pane, canvasTheme)
    applyWorkspaceCanvasTheme(pane, appearance)
    const frontend = new CapabilityArtifactFrontendRegistry()
    frontend.register(
        createMediaPipelineFrontendDefinition(),
    )
    const shared = new CapabilityArtifactSharedRegistry()
    shared.register(mediaPipelineSharedDefinition)
    const capabilities = {
        frontend,
        shared,
        ensureStyles: () => {},
        icon: () => `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 768 896" aria-hidden="true"><path d="${orderedListIcon}"></path></svg>`,
    }
    const failures: unknown[] = []
    const onError = (error: unknown) => failures.push(error)
    const environment = new WorkspaceRenderEditorEnvironment({
        document,
        assets: job.assets,
        chartNodes: job.canvasState.nodes,
        settings: appearance,
        models: job.models,
        capabilities,
        onError,
    })
    const references = new WorkspaceRenderReferences({
        document,
        state: job.canvasState,
        assets: job.assets,
        environment,
        settings: appearance,
        onError,
    })
    const zoom = Math.min(job.width / job.bounds.width, job.height / job.bounds.height)
    const views = new WorkspaceRenderNodeViews({
        document,
        state: job.canvasState,
        assets: job.assets,
        settings: appearance,
        zoom,
        references,
        registry: environment.registry,
        services: environment.services,
        capabilities,
        onError,
    })
    const geometry = new WorkspaceGeometry({
        workspaceId: job.workspaceId,
        settings: appearance,
        getViewport: () => ({
            x: 0,
            y: 0,
            zoom,
        }),
        getPaneSize: () => ({
            width: job.width,
            height: job.height,
        }),
        getWorldPosition: (node, nodes) => computeWorldPosition(node, nodes),
        getWorldRect: (node, nodes) => ({
            ...computeWorldPosition(node, nodes),
            ...node.dimensions,
        }),
        getLiveDimensions: () => undefined,
        isPending: () => false,
    })
    const scene = new WorkspaceRenderScene({
        state: job.canvasState,
        bounds: job.bounds,
        width: job.width,
        height: job.height,
        layer: {
            paneEl: pane,
            viewportEl: viewport,
            nodes: {
                visible: state => state.nodes,
                mountContent: inBounds,
                mountDom: views.mountDom,
                geometry: () => ({
                    measure: projected => {
                        const node = {
                            ...projected.data.node,
                            parentId: undefined,
                            position: projected.position,
                            dimensions: projected.dimensions,
                        }
                        const bounds = {
                            ...projected.position,
                            ...projected.dimensions,
                        }

                        return {
                            visualBounds: bounds,
                            hitBounds: bounds,
                            selectionBounds: bounds,
                            collisionBounds: geometry.getCanvasNodeCollisionRect(node, node.position),
                            connectorBounds: bounds,
                        }
                    },
                    movable: true,
                    resize: {
                        min: {
                            width: 1,
                            height: 1,
                        },
                        preserveAspectRatio: false,
                    },
                }),
            },
            getWorkspaceId: () => job.workspaceId,
            sources: {
                getAsset: id => {
                    const item = media.get(id)

                    if (!item)
                        return undefined

                    if (!item.asset.media)
                        return item.asset

                    return {
                        ...item.asset,
                        media: {
                            ...item.asset.media,
                            renditions: Object.fromEntries(
                                Object.entries(item.asset.media.renditions).filter(([name]) => name === item.media?.name),
                            ),
                        },
                    }
                },
                resolveAssetRendition: async ({
                    assetId,
                    renditionId,
                    signal,
                }) => {
                    signal.throwIfAborted()

                    if (media.get(assetId)?.media?.name !== renditionId)
                        throw new Error('CANVAS_RENDER_INPUT_UNAVAILABLE')

                    return {
                        url: environment.mediaUrl(assetId),
                        release: () => {},
                    }
                },
                resolveTransientSource: async () => { throw new Error('CANVAS_RENDER_INPUT_UNAVAILABLE') },
            },
            selectionColors: {
                marqueeStroke: appearance.selection.styles.marqueeBorderColor,
                marqueeFill: appearance.selection.styles.marqueeBackgroundColor,
                groupOverlayStroke: appearance.selection.styles.overlayBorderColor,
                groupOverlayFill: appearance.selection.styles.overlayBackgroundColor,
            },
            marker: createArrowRightMarker(),
            settings: appearance,
            rendererPreference: 'webgl',
            onEdgesChange: () => { throw new Error('CANVAS_RENDER_READ_ONLY') },
            onImageReady: id => pending.delete(id),
            onError,
        },
        waitForContent: async () => {
            await views.waitForContent()
            const deadline = Date.now() + 10000

            while (
                pending.size
                && !failures.length
                && Date.now() < deadline
            )
                await new Promise(resolve => setTimeout(resolve, 20))

            await Promise.all(
                Array.from(
                    pane.querySelectorAll('img'),
                ).map(async image => {
                    await image.decode()

                    if (
                        !image.naturalWidth
                        || !image.naturalHeight
                    )
                        throw new Error('CANVAS_RENDER_INPUT_UNAVAILABLE')
                }),
            )

            // Images can still change the layout, so charts are completed last.
            try {
                await completeCharts(pane)
            } catch (cause) {
                throw new Error('CANVAS_RENDER_INPUT_UNAVAILABLE', { cause })
            }

            environment.assertReady()

            if (
                pending.size
                || failures.length
            )
                throw new Error('CANVAS_RENDER_INPUT_UNAVAILABLE')
        },
    })

    try {
        const {
            drawing,
            failedEdgeIds,
        } = await scene.render()
        const image = await compositeWorkspaceRender(
            pane,
            drawing,
            job.width,
            job.height,
        )
        environment.assertReady()
        const diagnostics = [
            ...failedEdgeIds.map(
                edgeId => ({
                    code: 'connector-route-failed' as const,
                    edgeId,
                }),
            ),
            ...job.canvasState.nodes.filter(node => node.type === 'audio' && inBounds(node) && media.get(node.assetId)?.media?.name !== 'poster').map(
                node => ({
                    code: 'audio-visual-unavailable' as const,
                    nodeId: node.nodeId,
                }),
            ),
        ]

        return {
            image,
            complete: diagnostics.length === 0,
            diagnostics,
        }
    } finally {
        scene.destroy()
        views.destroy()
        environment.destroy()
        root.remove()
    }
}
