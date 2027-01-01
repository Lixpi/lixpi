import {
    type CanvasController,
} from '@lixpi/canvas-engine/frontend/runtime'
import { createDiagramConnectorSettings } from '@lixpi/canvas-components/connectors'
import '@lixpi/canvas-engine/styles/interaction'

// Only load the renderer once the desktop panel is visible. Sign-in remains
// usable if the browser cannot initialize the GPU.
export const mountSignInCanvas = (root: HTMLElement): (() => void) => {
    let canvas: CanvasController | undefined
    let disposed = false
    const onError = (error: unknown) => console.warn('Could not render the sign-in illustration', error)

    const mount = async (): Promise<void> => {
        try {
            const {
                CanvasController,
                NodeRegistry,
            } = await import('@lixpi/canvas-engine/frontend/runtime')

            if (disposed)
                return

            canvas = new CanvasController({
                root,
                registry: new NodeRegistry(),
                scene: {
                    sceneKey: 'sign-in',
                    revision: '0',
                    nodes: [],
                    edges: [],
                },
                viewport: {
                    x: 0,
                    y: 0,
                    zoom: 1,
                },
                connectors: { settings: createDiagramConnectorSettings() },
                interaction: false,
                locked: true,
                autoFit: true,
                onIntent: () => {},
                onError,
            })
        } catch (error) {
            onError(error)
        }
    }

    const observer = new IntersectionObserver(([entry]) => {
        if (
            !entry.isIntersecting
            || disposed
        )
            return

        observer.disconnect()
        void mount()
    })
    observer.observe(root)

    return () => {
        disposed = true
        observer.disconnect()
        canvas?.destroy()
    }
}
