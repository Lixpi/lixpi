import {
    type CanvasController,
} from '@lixpi/canvas-engine/frontend/runtime'
import '@lixpi/canvas-engine/styles/interaction'

// Only load the renderer once the desktop panel is visible. Sign-in remains
// usable if the browser cannot initialize the GPU.
export const mountSignInCanvas = (root: HTMLElement): (() => void) => {
    let canvas: CanvasController | undefined
    let disposed = false
    const onError = (error: unknown) => console.warn('Could not render the sign-in illustration', error)

    const mount = async (): Promise<void> => {
        try {
            const [{
                CanvasController,
                NodeRegistry,
            }, { createSignInSwarm }] = await Promise.all([
                import('@lixpi/canvas-engine/frontend/runtime'),
                import('./signInSwarm.ts'),
            ])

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
                interaction: false,
                locked: true,
                onIntent: () => {},
                onError,
            })

            const [ready, swarm] = await Promise.all([
                canvas.ready,
                createSignInSwarm(),
            ])

            if (
                ready
                && !disposed
            )
                canvas.installExtension(swarm)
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
