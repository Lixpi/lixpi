import {
    type CanvasScrollCapture,
} from '@lixpi/canvas-engine/frontend/runtime'
import {
    type ViewportControllerOptions,
} from '@lixpi/canvas-engine/frontend/viewport'

export const workspaceCanvasScrollCapture: CanvasScrollCapture = 'always'

export const workspaceCanvasViewportOptions = (
    pane: HTMLElement,
    config?: ViewportControllerOptions['config'],
): Omit<ViewportControllerOptions, 'root' | 'viewport' | 'onTransformChange'> => ({
    ...(config && { config }),
    minZoom: 0.1,
    maxZoom: 2,
    onDraggingChange: dragging => void pane.classList.toggle('is-dragging', dragging),
})
