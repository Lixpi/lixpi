import {
    type CanvasCollaborationPresence,
} from '@lixpi/constants'
import { WorkspacePromptControlRail } from '../composer/workspace-prompt-control-rail.ts'
import { createDocumentHtml } from '@lixpi/ui-primitives/dom'
import { createButton } from '@lixpi/ui-kit/components/button'
import { createTextInput } from '@lixpi/ui-kit/components/text-input'
import {
    hslToRgb,
    parseHexColor,
    rgbToHex,
    rgbToHsl,
} from '@lixpi/ui-primitives/gradients'
import {
    createNewFileIcon,
    imageIcon,
} from '@lixpi/ui-kit/svg'
import {
    createActionPanel,
    type ActionPanelInstance,
} from '@lixpi/ui-kit/components/action-panel'
import {
    type LixpiCanvasPalette,
} from '../settings/index.ts'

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
    modelMenuHoverBackground: string
    palette: LixpiCanvasPalette
}

export type WorkspaceCanvasControlsOptions = {
    controls?: boolean
    showToolbars?: boolean
}

export type WorkspaceCanvasControlsPorts = {
    document: Document
    createDocument: () => Promise<void>
    uploadFile: (file: File) => Promise<void>
    importUrl: (url: string) => Promise<void>
    reportError: (error: unknown) => void
    onMenuChange?: (menu: CanvasCollaborationPresence['menu']) => void
}

export class WorkspaceCanvasControls {
    readonly element: HTMLElement
    readonly pane: HTMLDivElement
    readonly viewportMount: HTMLDivElement
    readonly mediaModeSwitchMount: HTMLDivElement
    readonly modelMenuControlMount: HTMLDivElement
    readonly conversationControls?: {
        left: HTMLElement
        right: HTMLElement
    }
    private readonly html: ReturnType<typeof createDocumentHtml>
    private readonly promptControls: WorkspacePromptControlRail
    private readonly actions: ActionPanelInstance | null
    private readonly imageWrapper: HTMLDivElement | null
    private readonly imageButton: HTMLButtonElement | null
    private readonly fileInput: HTMLInputElement | null
    private readonly zoomIndicator: HTMLSpanElement | null
    private menuOpen = false
    private menuMode: 'menu' | 'url' = 'menu'
    private followed = false
    private ownMenu: CanvasCollaborationPresence['menu'] = null
    private imageUrl = ''
    private releaseOutsideClick: (() => void) | null = null
    private disposed = false

    constructor(
        settings: WorkspaceCanvasControlsSettings,
        private readonly ports: WorkspaceCanvasControlsPorts,
        options: WorkspaceCanvasControlsOptions = {},
    ) {
        const html = (this.html = createDocumentHtml(ports.document))
        this.viewportMount = html`<div className="workspace-viewport-mount"></div>` as HTMLDivElement
        this.pane = html`<div className="workspace-pane">${this.viewportMount}</div>` as HTMLDivElement
        this.promptControls = new WorkspacePromptControlRail({
            document: ports.document,
            modelMenuHoverBackground: settings.modelMenuHoverBackground,
        })
        this.mediaModeSwitchMount = this.promptControls.mediaModeSwitchMount
        this.modelMenuControlMount = this.promptControls.modelMenuControlMount

        this.zoomIndicator = options.controls === false
            ? null
            : html`<span className="workspace-zoom-indicator"></span>` as HTMLSpanElement

        if (
            options.controls === false
            || options.showToolbars === false
        ) {
            this.fileInput = null
            this.imageButton = null
            this.imageWrapper = null
            this.actions = null
            this.element = html`<div className="workspace-canvas">${this.zoomIndicator}${this.pane}</div>` as HTMLElement
            this.applySettings(settings)
            this.setZoom(1)

            return
        }

        this.fileInput = html`
            <input
                type="file"
                accept="image/*,video/*,audio/*,application/pdf,.doc,.docx,.ppt,.pptx,.odt,.rtf,.txt,.md"
                style="display: none"
                onchange=${this.onFileChange}
            />
        ` as HTMLInputElement
        const actions = createActionPanel({
            document: ports.document,
            className: 'workspace-canvas-action-panel-left',
        })
        this.actions = actions
        this.imageButton = actions.createButton({
            iconSvg: imageIcon,
            ariaLabel: 'Add Image',
            onClick: this.toggleUploadMenu,
        })
        this.imageWrapper = html`<div className="workspace-floating-toolbar-image-wrapper">${this.imageButton}</div>` as HTMLDivElement
        actions.element.append(
            actions.createButton({
                iconSvg: createNewFileIcon,
                ariaLabel: 'New Document',
                onClick: () => void this.invoke(ports.createDocument),
            }),
            this.imageWrapper,
        )
        const controls = this.promptControls.element
        const leftControls = html`<div className="workspace-canvas-left-control-rail">${actions.element}</div>` as HTMLDivElement
        this.conversationControls = {
            left: leftControls,
            right: controls,
        }
        this.element = html`
            <div className="workspace-canvas">
                ${leftControls}
                ${controls}${this.fileInput}${this.zoomIndicator}${this.pane}
            </div>
        ` as HTMLElement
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

    getMenu(): CanvasCollaborationPresence['menu'] {
        if (!this.menuOpen)
            return null

        return { kind: this.menuMode === 'url' ? 'upload-url' : 'upload' }
    }

    setFollowedMenu(
        active: boolean,
        menu: CanvasCollaborationPresence['menu'],
    ): void {
        if (
            !active
            && !this.followed
        )
            return

        if (
            active
            && !this.followed
        )
            this.ownMenu = this.getMenu()

        const next = active ? menu : this.ownMenu
        const menuOpen = next?.kind === 'upload' || next?.kind === 'upload-url'
        const menuMode = next?.kind === 'upload-url' ? 'url' : 'menu'
        const changed = active !== this.followed
            || menuOpen !== this.menuOpen
            || menuMode !== this.menuMode
        this.followed = active

        if (changed) {
            this.menuOpen = menuOpen
            this.menuMode = menuMode
            this.renderUploadMenu()
        }
    }

    closeUploadMenu(): void {
        if (this.disposed)
            return

        this.menuOpen = false
        this.menuMode = 'menu'
        this.imageUrl = ''
        this.renderUploadMenu()
    }

    destroy(): void {
        if (this.disposed)
            return

        this.disposed = true
        this.promptControls.destroy()
        this.actions?.destroy()
        this.releaseOutsideClick?.()
        this.releaseOutsideClick = null
        this.element.remove()
    }

    private applySettings({
        panel,
        palette,
    }: WorkspaceCanvasControlsSettings): void {
        const hsl = rgbToHsl(
            parseHexColor(palette.nightBlue),
        )
        const properties = {
            '--workspace-right-side-panel-width': `min(${panel.defaultDimensions.width}px, calc(100vw - ${panel.dimensions.maxPaneMargin}px))`,
            '--workspace-right-side-panel-content-inset': `${panel.layout.contentInset}px`,
            '--workspace-right-sidebar-content-font-size': `${panel.typography.contentFontSize}px`,
            '--workspace-right-sidebar-tag-pill-font-size': `${panel.typography.tagPillFontSize}px`,
            '--workspace-right-sidebar-tag-pill-font-weight': String(panel.typography.tagPillFontWeight),
            '--workspace-controls-steel-blue': palette.steelBlue,
            '--workspace-controls-night-blue': palette.nightBlue,
            '--workspace-controls-off-white': palette.offWhite,
            '--workspace-controls-insert-hover': rgbToHex(
                hslToRgb({
                    ...hsl,
                    l: Math.max(0, hsl.l - 0.05),
                }),
            ),
        }

        for (const [name, value] of Object.entries(properties))
            this.element.style.setProperty(name, value)
    }

    private async invoke(action: () => Promise<void>): Promise<void> {
        if (this.disposed)
            return

        try {
            await action()
        } catch (error) {
            if (!this.disposed)
                this.ports.reportError(error)
        }
    }

    private readonly onFileChange = (): void => {
        if (!this.fileInput)
            return

        if (this.disposed)
            return

        const file = this.fileInput.files?.[0]

        if (!file)
            return

        this.closeUploadMenu()
        this.fileInput.value = ''
        void this.invoke(() => this.ports.uploadFile(file))
    }

    private readonly toggleUploadMenu = (): void => {
        if (
            this.disposed
            || this.followed
        )
            return

        this.menuOpen = !this.menuOpen
        this.menuMode = 'menu'
        this.imageUrl = ''
        this.renderUploadMenu()
    }

    private readonly submitUrl = (): void => {
        const url = this.imageUrl
        void this.invoke(() => this.ports.importUrl(url))
    }

    private renderUploadMenu(): void {
        const {
            imageButton,
            imageWrapper,
            fileInput,
        } = this

        if (
            !imageButton
            || !imageWrapper
            || !fileInput
        )
            return

        const html = this.html
        imageButton.classList.toggle('active', this.menuOpen)
        imageWrapper.querySelector('.workspace-image-submenu')?.remove()

        if (!this.followed)
            this.ports.onMenuChange?.(
                this.getMenu(),
            )

        this.releaseOutsideClick?.()
        this.releaseOutsideClick = null

        if (!this.menuOpen)
            return

        let menu: HTMLElement

        if (this.menuMode === 'menu') {
            menu = html`
                <div className="workspace-image-submenu">
                    <button
                        className="workspace-image-submenu-option"
                        onclick=${() => {
                            if (!this.disposed)
                                fileInput.click()
                        }}
                    >Upload from Device</button>
                    <button
                        className="workspace-image-submenu-option"
                        onclick=${() => {
                            if (this.disposed)
                                return

                            this.menuMode = 'url'
                            this.renderUploadMenu()
                        }}
                    >Paste Image URL</button>
                </div>
            ` as HTMLElement
        } else {
            const input = createTextInput({
                type: 'url',
                ariaLabel: 'Image URL',
                placeholder: 'https://example.com/image.jpg',
                value: this.imageUrl,
                className: 'workspace-image-submenu-url-input',
                document: this.ports.document,
                onInput: value => void (this.imageUrl = value),
            }).element
            input.addEventListener('keydown', (event: KeyboardEvent) => {
                if (event.key === 'Enter')
                    this.submitUrl()
            })
            menu = html`
                <div className="workspace-image-submenu">
                    <div className="workspace-image-submenu-url-form">
                        ${input}
                        <div className="workspace-image-submenu-url-actions">
                            ${
                                createButton({
                                    label: 'Back',
                                    className: 'workspace-image-submenu-url-back',
                                    document: this.ports.document,
                                    onClick: () => {
                                        if (this.disposed)
                                            return

                                        this.menuMode = 'menu'
                                        this.renderUploadMenu()
                                    },
                                }).element
                            }
                            ${
                                createButton({
                                    label: 'Add',
                                    variant: 'primary',
                                    className: 'workspace-image-submenu-url-insert',
                                    document: this.ports.document,
                                    onClick: this.submitUrl,
                                }).element
                            }
                        </div>
                    </div>
                </div>
            ` as HTMLElement
        }

        imageWrapper.append(menu)

        if (this.followed) {
            menu.inert = true

            return
        }

        const outsideClick = (event: MouseEvent) => {
            const target = event.target
            const NodeType = this.ports.document.defaultView?.Node

            if (
                NodeType
                && target instanceof NodeType
                && this.ports.document.contains(target)
                && !imageWrapper.contains(target)
            )
                this.closeUploadMenu()
        }
        const timer = setTimeout(() => this.ports.document.addEventListener('click', outsideClick), 0)
        this.releaseOutsideClick = () => {
            clearTimeout(timer)
            this.ports.document.removeEventListener('click', outsideClick)
        }
    }
}
