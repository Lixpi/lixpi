// @vitest-environment happy-dom

import {
    describe,
    expect,
    it,
    vi,
} from 'vitest'
import {
    type LoadingOverlayOptions,
} from '@lixpi/canvas-components/loading'
import {
    WorkspaceNodeContentLoading,
    type WorkspaceNodeContentLoadingOptions,
} from './workspace-node-content-loading.ts'

const presentation = {
    errorTitle: 'Failed',
    retryLabel: 'Retry',
    outline: {} as LoadingOverlayOptions['outline'],
}

const createFixture = (presented: boolean) => {
    const state = { presented }
    const lease = {
        setVisible: vi.fn(),
        setErrorMessage: vi.fn(),
        destroy: vi.fn(),
    }
    const layer = { acquire: vi.fn(() => lease) }
    const overlays: Array<{
        options: LoadingOverlayOptions
        setVisible: ReturnType<typeof vi.fn>
        destroy: ReturnType<typeof vi.fn>
    }> = []
    const createOverlay = vi.fn<NonNullable<WorkspaceNodeContentLoadingOptions['createOverlay']>>(options => {
        const overlay = {
            options,
            setVisible: vi.fn(),
            destroy: vi.fn(),
        }
        overlays.push(overlay)

        return overlay
    })
    const onError = vi.fn()
    const loading = new WorkspaceNodeContentLoading({
        getLayer: () => layer,
        isScenePresented: () => state.presented,
        getPresentation: () => presentation,
        onError,
        createOverlay,
    })
    const host = document.createElement('div')

    return {
        state,
        lease,
        layer,
        overlays,
        createOverlay,
        onError,
        loading,
        host,
    }
}

describe('WorkspaceNodeContentLoading', () => {
    it('joins the pane-wide loading layer while the scene is first presented', () => {
        const fixture = createFixture(false)
        const loading = fixture.loading.begin(fixture.host)

        expect(fixture.layer.acquire).toHaveBeenCalledExactlyOnceWith({ visible: true })
        expect(fixture.createOverlay).not.toHaveBeenCalled()

        loading.destroy()
        expect(fixture.lease.destroy).toHaveBeenCalledOnce()
    })

    it('keeps a node added to a presented scene from covering the workspace', () => {
        const fixture = createFixture(true)
        const loading = fixture.loading.begin(fixture.host)

        expect(fixture.layer.acquire).not.toHaveBeenCalled()
        expect(fixture.overlays).toHaveLength(1)
        expect(fixture.overlays[0]!.options.root).toBe(fixture.host)
        expect(fixture.overlays[0]!.setVisible).toHaveBeenCalledWith(true)
        expect(fixture.host.classList.contains('workspace-node-content-loading')).toBe(true)

        loading.destroy()
        loading.destroy()
        expect(fixture.overlays[0]!.destroy).toHaveBeenCalledOnce()
        expect(fixture.host.classList.contains('workspace-node-content-loading')).toBe(false)
    })

    it('decides at each load whether the scene is presented', () => {
        const fixture = createFixture(false)
        fixture.loading.begin(fixture.host).destroy()
        fixture.state.presented = true
        fixture.loading.begin(fixture.host).destroy()

        expect(fixture.layer.acquire).toHaveBeenCalledOnce()
        expect(fixture.createOverlay).toHaveBeenCalledOnce()
    })

    it('reports a node spinner that cannot be drawn without covering the workspace', () => {
        const fixture = createFixture(true)
        const failure = new Error('No canvas context')
        fixture.createOverlay.mockImplementationOnce(() => {
            throw failure
        })
        const loading = fixture.loading.begin(fixture.host)

        expect(fixture.onError).toHaveBeenCalledExactlyOnceWith(failure)
        expect(fixture.layer.acquire).not.toHaveBeenCalled()
        expect(fixture.host.classList.contains('workspace-node-content-loading')).toBe(false)
        expect(() => loading.destroy()).not.toThrow()
    })
})
