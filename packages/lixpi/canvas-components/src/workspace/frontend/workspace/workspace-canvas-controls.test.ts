// @vitest-environment happy-dom
import {
    afterEach,
    describe,
    expect,
    it,
} from 'vitest'
import {
    WorkspaceCanvasControls,
    type WorkspaceCanvasControlsSettings,
} from './workspace-canvas-controls.ts'

const owners: WorkspaceCanvasControls[] = []
const setup = (controls = true) => {
    const settings: WorkspaceCanvasControlsSettings = {
        panel: {
            defaultDimensions: { width: 500 },
            dimensions: { maxPaneMargin: 30 },
            layout: { contentInset: 12 },
            typography: {
                contentFontSize: 14,
                tagPillFontSize: 12,
                tagPillFontWeight: 500,
            },
        },
    }
    const owner = new WorkspaceCanvasControls(settings, { document }, { controls })
    owners.push(owner)
    document.body.append(owner.element)

    return { owner }
}

afterEach(() => {
    for (const owner of owners.splice(0))
        owner.destroy()
})

describe('workspace canvas controls', () => {
    it('mounts just the viewport and zoom indicator', () => {
        const { owner } = setup()
        expect([...owner.element.children]).toEqual([owner.element.querySelector('.workspace-zoom-indicator'), owner.pane])
        expect([...owner.pane.children]).toEqual([owner.viewportMount])
        expect(owner.element.querySelector('input, button, [role="toolbar"]')).toBeNull()
        owner.destroy()
        expect(owner.element.isConnected).toBe(false)
    })

    it('keeps zoom and panel state local to each canvas', () => {
        const first = setup()
        const second = setup()
        first.owner.setZoom(0.755)
        first.owner.setRightPanelOpen(true)
        expect(first.owner.element.querySelector('.workspace-zoom-indicator')?.textContent).toBe('76%')
        expect(second.owner.element.querySelector('.workspace-zoom-indicator')?.textContent).toBe('100%')
        expect(first.owner.element.classList.contains('workspace-canvas-right-side-panel-open')).toBe(true)
        expect(second.owner.element.classList.contains('workspace-canvas-right-side-panel-open')).toBe(false)
        expect(first.owner.element.style.getPropertyValue('--workspace-right-side-panel-content-inset')).toBe('12px')
    })

    it('can mount the viewport alone', () => {
        const { owner } = setup(false)
        owner.setZoom(2)
        expect([...owner.element.children]).toEqual([owner.pane])
    })
})
