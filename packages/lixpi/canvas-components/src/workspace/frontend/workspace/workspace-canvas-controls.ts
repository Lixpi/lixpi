import { createDocumentHtml } from '@lixpi/ui-primitives/dom'

export type WorkspaceCanvasControlsSettings = {
    panel: {
        defaultDimensions: { width: number }
        dimensions: { maxPaneMargin: number }
        layout: { contentInset: number }
        typography: {
            contentFontSize: number
            tagPillFontSize: number
            tagPillFontWeight: number
        }
    }
}

export type WorkspaceCanvasControlsOptions = {
    controls?: boolean
}

export type WorkspaceCanvasControlsPorts = {
    document: Document
}

export class WorkspaceCanvasControls {
    readonly element: HTMLElement
    readonly pane: HTMLDivElement
    readonly viewportMount: HTMLDivElement
    private readonly zoomIndicator: HTMLSpanElement | null
    private disposed = false

    constructor(
        settings: WorkspaceCanvasControlsSettings,
        ports: WorkspaceCanvasControlsPorts,
        options: WorkspaceCanvasControlsOptions = {},
    ) {
        const html = createDocumentHtml(ports.document)
        this.viewportMount = html`<div className="workspace-viewport-mount"></div>` as HTMLDivElement
        this.pane = html`<div className="workspace-pane">${this.viewportMount}</div>` as HTMLDivElement
        this.zoomIndicator = options.controls === false
            ? null
            : html`<span className="workspace-zoom-indicator"></span>` as HTMLSpanElement

        this.element = html`<div className="workspace-canvas">${this.zoomIndicator}${this.pane}</div>` as HTMLElement
        this.applySettings(settings)
        this.setZoom(1)
    }

    setZoom(zoom: number): void {
        if (
            !this.disposed
            && Number.isFinite(zoom)
            && this.zoomIndicator
        )
            this.zoomIndicator.textContent = `${Math.round(zoom * 100)}%`
    }

    setRightPanelOpen(open: boolean): void {
        if (!this.disposed)
            this.element.classList.toggle('workspace-canvas-right-side-panel-open', open)
    }

    destroy(): void {
        if (this.disposed)
            return

        this.disposed = true
        this.element.remove()
    }

    private applySettings({
        panel,
    }: WorkspaceCanvasControlsSettings): void {
        const properties = {
            '--workspace-right-side-panel-width': `min(${panel.defaultDimensions.width}px, calc(100vw - ${panel.dimensions.maxPaneMargin}px))`,
            '--workspace-right-side-panel-content-inset': `${panel.layout.contentInset}px`,
            '--workspace-right-sidebar-content-font-size': `${panel.typography.contentFontSize}px`,
            '--workspace-right-sidebar-tag-pill-font-size': `${panel.typography.tagPillFontSize}px`,
            '--workspace-right-sidebar-tag-pill-font-weight': String(panel.typography.tagPillFontWeight),
        }

        for (const [name, value] of Object.entries(properties))
            this.element.style.setProperty(name, value)
    }
}
