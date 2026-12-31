import { select } from 'd3-selection'
import {
    type WorkspaceAgentConfigurationState,
} from '@lixpi/constants'
import { createDocumentHtml } from '@lixpi/ui-primitives/dom'
import {
    createSlidingDropdown,
    type SlidingDropdownInstance,
    type SlidingDropdownOption,
} from '@lixpi/ui-kit/components/sliding-dropdown'
import { PromptControlPortalScope } from '../composer/native-prompt-controls.ts'
import {
    WorkspaceAgentConfiguration,
    type WorkspaceAgentConfigurationPorts,
} from './workspace-agent-configuration.ts'
import { WorkspaceAgentConfigurationDecision } from './workspace-agent-configuration-decision.ts'

const workflowChoices = (state: WorkspaceAgentConfigurationState) => {
    const routing = state.applied.settings.modelRouting
    const options: SlidingDropdownOption[] = state.modelProfileOptions.map(
        ({
            id,
            name,
        }) => ({
            value: id,
            label: name,
        }),
    )
    const defaultName = routing.kind === 'account-default'
        ? state.effectiveModelProfile?.name
        : undefined
    options.push({
        value: '',
        label: defaultName ? `${defaultName} (account default)` : 'Follow account default',
    })

    if (routing.kind === 'account-default')
        return {
            options,
            selectedValue: '',
        }

    // Another account can have a profile with the same ID as one of ours.
    if (
        state.effectiveModelProfileBelongsToViewer
        && state.modelProfileOptions.some(profile => profile.id === routing.profileId)
    )
        return {
            options,
            selectedValue: routing.profileId,
        }

    const selectedValue = '/shared-policy'
    options.push({
        value: selectedValue,
        label: state.effectiveModelProfile?.name ?? 'Unavailable profile',
    })

    return {
        options,
        selectedValue,
    }
}

export class WorkspaceWorkflowSelector {
    readonly element: HTMLElement
    private readonly control: HTMLElement
    private readonly status: HTMLElement
    private readonly configuration: WorkspaceAgentConfiguration
    private readonly visibility?: MutationObserver
    private decision?: WorkspaceAgentConfigurationDecision
    private dropdown?: SlidingDropdownInstance
    private signature = ''

    constructor(
        private readonly pane: HTMLElement,
        workspaceId: string,
        ports: WorkspaceAgentConfigurationPorts,
    ) {
        const html = createDocumentHtml(pane.ownerDocument)
        this.control = html`<div className="workspace-workflow-control"></div>` as HTMLElement
        this.status = html`
            <span
                className="workspace-workflow-status"
                role="status"
            >Loading…</span>
        ` as HTMLElement
        this.element = html`
            <div className="workspace-workflow-selector nopan nowheel">
                ${this.control}${this.status}
            </div>
        ` as HTMLElement

        for (const type of ['pointerdown', 'click', 'keydown'])
            this.element.addEventListener(type, event => event.stopPropagation())

        this.configuration = new WorkspaceAgentConfiguration(
            workspaceId,
            ports,
            this.render,
        )
        const main = pane.closest<HTMLElement>('.workspace-canvas')

        if (main) {
            this.visibility = new MutationObserver(() => {
                this.configuration.setVisible(!main.inert)

                if (main.inert) {
                    this.dropdown?.setOpen(false)
                    this.decision?.update(false)
                }
            })
            this.visibility.observe(main, { attributeFilter: ['inert'] })
        }

        this.configuration.setVisible(!main?.inert)
    }

    private readonly render = (): void => {
        const {
            state,
            busy,
            message,
        } = this.configuration
        this.decision?.update(!this.pane.closest('[inert]'))
        this.status.textContent = message || (busy
            ? 'Saving…'
            : state?.pending
                ? 'Change pending'
                : '')
        this.control.inert = !state?.canEdit
            || busy
            || Boolean(state.pending)

        if (!state) {
            this.clearDropdown()

            return
        }

        const choices = workflowChoices(state)
        const signature = JSON.stringify(choices)

        if (
            this.dropdown
            && this.signature === signature
        ) {
            if (this.control.inert)
                this.dropdown.setOpen(false)

            if (this.dropdown.getValue() !== choices.selectedValue)
                this.dropdown.setValue(choices.selectedValue)

            return
        }

        this.clearDropdown()
        this.signature = signature
        this.dropdown = createSlidingDropdown(
            select(this.control).append('svg'),
            {
                ...new PromptControlPortalScope(this.control).options,
                portalStyleSource: this.element,
                ...choices,
                id: crypto.randomUUID(),
                x: 0,
                y: 0,
                width: 234,
                height: 30,
                indicatorBoxShadow: 'none',
                optionHorizontalPadding: 6,
                ariaLabel: 'Workflow for all chats in this workspace',
                onChange: this.selectWorkflow,
            },
        )
        this.dropdown.render()
    }

    private readonly selectWorkflow = (profileId: string): void => {
        if (
            this.control.inert
            || profileId === '/shared-policy'
        )
            return

        this.decision ??= new WorkspaceAgentConfigurationDecision(this.pane, this.configuration)
        this.configuration.changeModelRouting(profileId
            ? {
                kind: 'saved-profile',
                profileId,
            }
            : { kind: 'account-default' })
    }

    private clearDropdown(): void {
        this.dropdown?.destroy()
        this.dropdown = undefined
        this.control.replaceChildren()
    }

    destroy(): void {
        this.visibility?.disconnect()
        this.configuration.destroy()
        this.decision?.destroy()
        this.clearDropdown()
        this.element.remove()
    }
}
