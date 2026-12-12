import {
    type CanvasRenderDiagnostic,
    type CanvasRenderInput,
} from '@lixpi/capability-system/workspace-canvas/render-contract'

declare global {
    interface Window {
        renderCanvas: (input: CanvasRenderInput) => Promise<{
            image: Blob
            complete: boolean
            diagnostics: CanvasRenderDiagnostic[]
        }>
    }
}
