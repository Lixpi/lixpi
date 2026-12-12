import { createDocumentHtml } from '@lixpi/ui-primitives/dom'
import {
    createApplicationPanel,
    type ApplicationPanelInstance,
} from '@lixpi/ui-kit/components/application-panel'
import {
    createButton,
    type ButtonInstance,
} from '@lixpi/ui-kit/components/button'
import {
    type WorkspaceAgentConfiguration,
} from './workspace-agent-configuration.ts'

export class WorkspaceAgentConfigurationDecision {
    private readonly obstacles: HTMLElement
    private readonly error: HTMLElement
    private readonly interruptStatus: HTMLElement
    private readonly content: HTMLElement
    private panel?: ApplicationPanelInstance
    private readonly finish: ButtonInstance
    private readonly interrupt: ButtonInstance
    private readonly cancel: ButtonInstance
    private readonly pendingAction: ButtonInstance
    private obstaclesDigest?: string
    private dismissedChangeId?: string

    constructor(
        private readonly container: HTMLElement,
        private readonly configuration: WorkspaceAgentConfiguration,
    ) {
        const document = container.ownerDocument
        const html = createDocumentHtml(document)
        this.obstacles = html`<ul class="workspace-agent-change-obstacles"></ul>` as HTMLElement
        this.error = html`<p role="status"></p>` as HTMLElement
        this.interruptStatus = html`<p hidden>Any work you cannot interrupt must finish before the settings apply.</p>` as HTMLElement
        this.finish = createButton({
            document,
            variant: 'primary',
            label: 'Finish current work, then apply',
            onClick: () => this.configuration.decide('finish-current-work'),
        })
        this.interrupt = createButton({
            document,
            variant: 'secondary',
            label: 'Interrupt and restart now',
            onClick: () => this.configuration.decide('interrupt-and-restart'),
        })
        this.cancel = createButton({
            document,
            variant: 'secondary',
            label: 'Cancel change',
            onClick: () => this.configuration.cancel(),
        })
        this.pendingAction = createButton({
            document,
            variant: 'secondary',
            size: 'xxx-small',
            label: 'Cancel scheduled change',
            onClick: () => {
                if (this.configuration.state?.pending?.phase === 'decision-required') {
                    this.dismissedChangeId = undefined
                    this.update(true)
                } else
                    this.configuration.cancel()
            },
        })
        this.pendingAction.element.classList.add('workspace-agent-pending-action')
        this.pendingAction.element.hidden = true
        this.content = html`
            <div
                class="workspace-agent-change-content"
                tabIndex="-1"
            >
                <h2>Work is in progress</h2>
                <p>This change affects the workspace. Choose when to apply it.</p>
                ${this.obstacles}
                ${this.interruptStatus}
                ${this.error}
                <div class="workspace-agent-change-actions">
                    ${this.finish.element}${this.interrupt.element}${this.cancel.element}
                </div>
            </div>
        ` as HTMLElement
        container.append(this.pendingAction.element)
    }

    update(visible: boolean): void {
        const {
            state,
            busy,
            message,
        } = this.configuration
        const pending = state?.pending
        const editable = Boolean(visible && state?.canEdit)
        const needsDecision = pending?.phase === 'decision-required'
        const dismissed = Boolean(pending && this.dismissedChangeId === pending.changeId)
        this.pendingAction.element.hidden = !editable || !(needsDecision ? dismissed : pending?.canCancel)
        this.pendingAction.setLabel(needsDecision ? 'Review pending change' : 'Cancel scheduled change')
        this.pendingAction.setDisabled(busy)

        if (
            !editable
            || !needsDecision
            || dismissed
        ) {
            this.panel?.destroy()
            this.panel = undefined

            if (
                !visible
                || !needsDecision
            )
                this.dismissedChangeId = undefined

            return
        }

        if (this.obstaclesDigest !== pending.obstacleDigest) {
            const html = createDocumentHtml(this.content.ownerDocument)
            this.obstacles.replaceChildren(...pending.obstacles.map(obstacle => html`<li>${obstacle.label}</li>` as HTMLElement))

            if (pending.hasMoreObstacles)
                this.obstacles.append(html`<li>Other work is in progress.</li>` as HTMLElement)

            this.obstaclesDigest = pending.obstacleDigest
        }

        this.error.textContent = message
        this.error.hidden = !message
        this.finish.setDisabled(busy)
        const canInterrupt = !pending.hasMoreObstacles && pending.obstacles.some(obstacle => obstacle.canInterrupt)
        this.interruptStatus.hidden = !canInterrupt || pending.obstacles.every(obstacle => obstacle.canInterrupt)
        this.interrupt.setDisabled(busy || !canInterrupt)
        this.cancel.setDisabled(busy)
        this.cancel.element.hidden = !pending.canCancel

        if (!this.panel) {
            this.panel = createApplicationPanel({
                container: this.container,
                side: 'right',
                label: 'Apply workspace agent settings',
                open: true,
                placement: 'overlay',
                body: 'content',
                onOpenChange: open => {
                    if (!open) {
                        this.dismissedChangeId = pending.changeId
                        this.update(true)
                    }
                },
            })
            this.panel.body.append(this.content)
            this.content.focus()
        }
    }

    destroy(): void {
        this.panel?.destroy()
        this.finish.destroy()
        this.interrupt.destroy()
        this.cancel.destroy()
        this.pendingAction.destroy()
        this.pendingAction.element.remove()
        this.content.remove()
    }
}
