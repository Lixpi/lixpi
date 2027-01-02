import { createDocumentHtml } from '@lixpi/ui-primitives/dom'
import {
    createActionPanel,
    type ActionPanelInstance,
} from '@lixpi/ui-kit/components/action-panel'

// The fixture editor owns its controls. The gallery rail supplies their mount points.
export class PromptControlRail {
    readonly element: HTMLDivElement
    readonly mediaModeSwitchMount: HTMLDivElement
    readonly modelMenuControlMount: HTMLDivElement
    private readonly panel: ActionPanelInstance
    private destroyed = false

    constructor(document: Document) {
        const html = createDocumentHtml(document)
        this.mediaModeSwitchMount = html`<div className="documentation-prompt-mode-panel"></div>` as HTMLDivElement
        this.modelMenuControlMount = html`<div className="documentation-prompt-model-panel"></div>` as HTMLDivElement
        this.panel = createActionPanel({
            document,
            className: 'documentation-prompt-control-rail',
            children: [
                this.mediaModeSwitchMount,
                this.modelMenuControlMount,
            ],
        })
        this.element = this.panel.element
    }

    mountMediaModeSwitch = (element: HTMLElement): void => {
        if (!this.destroyed)
            this.mediaModeSwitchMount.replaceChildren(element)
    }

    mountModelMenuControl = (element: HTMLElement): void => {
        if (!this.destroyed)
            this.modelMenuControlMount.replaceChildren(element)
    }

    destroy(): void {
        if (this.destroyed)
            return

        this.destroyed = true
        this.panel.destroy()
    }
}
