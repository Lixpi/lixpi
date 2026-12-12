import {
    LoadingOverlay,
    type LoadingOverlayOptions,
} from '@lixpi/canvas-components/loading'
import {
    type LoadingLayer,
} from '@lixpi/canvas-components/loading/layer'

export type WorkspaceNodeContentLoadingLease = {
    destroy: () => void
}

type NodeOverlay = Pick<LoadingOverlay, 'setVisible' | 'destroy'>

export type WorkspaceNodeContentLoadingOptions = {
    // Covers the pane while a scene is first presented.
    getLayer: () => Pick<LoadingLayer, 'acquire'> | undefined
    // True once the current scene's first render has finished. Nodes that
    // mount after that, such as nodes an agent adds, load inside themselves.
    isScenePresented: () => boolean
    getPresentation: () => Pick<LoadingOverlayOptions, 'outline' | 'errorTitle' | 'retryLabel'>
    onError: (error: unknown) => void
    createOverlay?: (options: LoadingOverlayOptions) => NodeOverlay
}

const hostClassName = 'workspace-node-content-loading'

// Decides where a node shows that its content is still loading. While the
// scene is first presented, node loads join the pane-wide loading layer so
// the workspace appears at once. A node that mounts into a presented scene
// shows its own spinner and never covers the rest of the workspace.
export class WorkspaceNodeContentLoading {
    constructor(private readonly options: WorkspaceNodeContentLoadingOptions) {}

    begin(host: HTMLElement): WorkspaceNodeContentLoadingLease {
        const layer = this.options.getLayer()

        if (
            layer
            && !this.options.isScenePresented()
        )
            return layer.acquire({ visible: true })

        return this.beginInNode(host)
    }

    private beginInNode(host: HTMLElement): WorkspaceNodeContentLoadingLease {
        let overlay: NodeOverlay

        try {
            overlay = (this.options.createOverlay ?? (options => new LoadingOverlay(options)))({
                ...this.options.getPresentation(),
                root: host,
                onError: this.options.onError,
            })
        } catch (error) {
            this.options.onError(error)

            return { destroy: () => {} }
        }

        const addedClass = !host.classList.contains(hostClassName)
        host.classList.add(hostClassName)
        overlay.setVisible(true)
        let released = false

        return {
            destroy: () => {
                if (released)
                    return

                released = true
                overlay.destroy()

                if (addedClass)
                    host.classList.remove(hostClassName)
            },
        }
    }
}
