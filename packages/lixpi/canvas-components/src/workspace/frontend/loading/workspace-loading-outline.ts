import { documentTheme } from '@lixpi/themes/browser'
import {
    getAdaptiveBoundedZoomScalingOptions,
    scaleCanvasControlsWorldSizeForZoom,
    type BoundedZoomScalingOptions,
} from '@lixpi/canvas-engine/shared'
import {
    LoadingLayer,
    type LoadingLease,
} from '@lixpi/canvas-components/loading/layer'
import {
    type LoadingOverlayOptions,
} from '@lixpi/canvas-components/loading'
import {
    TravelingSnakeGlassMaterial,
    type GlassMaterialStyle,
} from '@lixpi/canvas-components/effects/glass'
import {
    type WorkspaceLoadingOutlineSettings,
} from '../settings/types.ts'

export * from './workspace-node-content-loading.ts'

export type WorkspaceLoadingSettings = {
    mediaBranchLineage: { generatedMediaSize: number }
    workspaceLoadingOutline: WorkspaceLoadingOutlineSettings
    mediaNode: {
        styles: {
            borderRadius: number
            backgroundColor?: string
        }
        inProgressOutlineAnimation: {
            radius: number
            gap: number
            snakeWidth: number
            snakeTailWidthFraction: number
            snakeTailThinLengthFraction: number
            snakeWidthTaperPower: number
            snakeLengthFraction: number
            snakeHeadRoundLengthFraction: number
            animationDurationMs: number
            preFrameCircleScale: number
            zoomScaling: BoundedZoomScalingOptions
            styles: {
                snakeColors: string[]
                snakeTailAlpha: number
                glassMaterial: GlassMaterialStyle
            }
        }
    }
}

export type WorkspaceLoadingOutlineConfig = {
    paneEl: HTMLElement
    settings: WorkspaceLoadingSettings
    onRetry?: () => void
    onError?: (error: unknown) => void
    layer?: LoadingLayer
}

export type WorkspaceLoadingOutlineInstance = LoadingLease

export const getWorkspaceLoadingPresentation = (
    settings: WorkspaceLoadingSettings,
    appearance: Pick<WorkspaceLoadingOutlineSettings, 'colors' | 'glassMaterial'> = settings.workspaceLoadingOutline,
): Pick<LoadingOverlayOptions, 'outline' | 'errorTitle' | 'retryLabel'> => {
    const animation = settings.mediaNode.inProgressOutlineAnimation
    const loading = settings.workspaceLoadingOutline
    const glassMaterial = {
        ...animation.styles.glassMaterial,
        ...appearance.glassMaterial,
    }
    const getStrokeScale = () => scaleCanvasControlsWorldSizeForZoom(
        1,
        1,
        getAdaptiveBoundedZoomScalingOptions(animation.zoomScaling ?? { minZoom: 0 }),
    )

    return {
        errorTitle: 'Workspace failed to load',
        retryLabel: 'Retry',
        outline: {
            size: loading.diameter,
            durationMs: loading.animationDurationMs,
            spinCycle: loading.spinCycle,
            // Measure the trail against this circle, not the larger media node.
            snakeLengthFraction: loading.snakeLengthFraction,
            getStrokeScale,
            style: {
                radius: animation.radius,
                gap: animation.gap ?? 0,
                snakeHeadWidth: animation.snakeWidth,
                snakeTailWidthFraction: animation.snakeTailWidthFraction ?? 0.18,
                snakeTailThinLengthFraction: animation.snakeTailThinLengthFraction,
                snakeWidthTaperPower: animation.snakeWidthTaperPower,
                snakeLengthFraction: loading.snakeLengthFraction,
                snakeHeadRoundLengthFraction: animation.snakeHeadRoundLengthFraction,
                edgeFeatherFraction: glassMaterial.edgeFeatherFraction,
                durationMs: loading.animationDurationMs,
            },
            texture: new TravelingSnakeGlassMaterial(
                appearance.colors ?? animation.styles.snakeColors,
                animation.styles.snakeTailAlpha,
                glassMaterial,
            ).bake(),
        },
    }
}

type LoadingLayerConfig = Pick<WorkspaceLoadingOutlineConfig, 'paneEl' | 'settings' | 'onError'>

class WorkspaceLoadingLayer extends LoadingLayer {
    private readonly observer?: MutationObserver

    constructor({
        paneEl,
        settings,
        onError,
    }: LoadingLayerConfig) {
        const document = paneEl.ownerDocument
        const root = document.documentElement
        const loading = settings.workspaceLoadingOutline
        const followDocument = root.dataset.colorTheme && !loading.colors
        let preset = documentTheme(document)
        const presentation = () =>
            getWorkspaceLoadingPresentation(
                settings,
                {
                    ...loading,
                    colors: followDocument ? preset.components.loadingSpinner.colors : loading.colors,
                },
            )

        super({
            root: document.body,
            ...presentation(),
            onError: onError ?? (error => console.error('Failed to initialize workspace loading outline:', error)),
        })

        // A first-paint preference can change as the account loads. Repaint
        // only the strip so a running slowdown keeps its place.
        if (followDocument) {
            this.observer = new MutationObserver(() => {
                const next = documentTheme(document)

                if (next === preset)
                    return

                preset = next
                this.setAppearance(
                    presentation(),
                )
            })
            this.observer.observe(root, { attributeFilter: ['data-color-theme'] })
        }
    }

    override destroy(): void {
        this.observer?.disconnect()
        super.destroy()
    }
}

export const createWorkspaceLoadingLayer = (config: LoadingLayerConfig): LoadingLayer => new WorkspaceLoadingLayer(config)

export const createWorkspaceLoadingOutline = (config: WorkspaceLoadingOutlineConfig): WorkspaceLoadingOutlineInstance => {
    const layer = config.layer ?? createWorkspaceLoadingLayer(config)
    const lease = layer.acquire({ onRetry: config.onRetry })

    return {
        setVisible: lease.setVisible,
        setErrorMessage: lease.setErrorMessage,
        destroy: () => {
            lease.destroy()

            if (!config.layer)
                layer.destroy()
        },
    }
}
