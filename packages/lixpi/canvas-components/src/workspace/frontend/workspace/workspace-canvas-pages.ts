import { select } from 'd3-selection'
import { createDocumentHtml } from '@lixpi/ui-primitives/dom'
import {
    createSlidingSwitch,
    type SlidingSwitchInstance,
} from '@lixpi/ui-kit/components/sliding-switch'
import {
    type CanvasThemeSource,
} from '@lixpi/canvas-components/theme'
import {
    type LixpiCanvasSettings,
} from '../settings/index.ts'
import {
    type WorkspaceConversationPorts,
} from './workspace-conversation-controller.ts'
import { WorkspaceAgentConfiguration } from './workspace-agent-configuration.ts'
import { WorkspaceAgentConfigurationDecision } from './workspace-agent-configuration-decision.ts'
import {
    type WorkspaceAgentMonitor,
} from './workspace-agent-monitor.ts'
import {
    type WorkspaceAgentsCanvas,
} from './workspace-agents-canvas.ts'

// Matches `--workspace-follow-width` on `.workspace-canvas-page-switch`.
const pageSwitchWidth = 280

type Page = 'main' | 'agents'
type AgentsPage = 'overview' | 'activity'
type AgentsActivityMount = {
    view?: WorkspaceAgentsCanvas
    monitor?: WorkspaceAgentMonitor
}
type AgentsView = {
    refreshInventory?(): Promise<void>
    setVisible?(visible: boolean): void
    destroy(): void
}
type MountAgents = (
    container: HTMLElement,
    workspaceId: string,
    signal: AbortSignal,
) => Promise<AgentsView>

export type WorkspaceAgentsPagePorts = {
    conversations: WorkspaceConversationPorts
    mountOutputPreview?: (
        workspaceId: string,
        assetId: string,
        target: HTMLElement,
    ) => () => void
    appearance: LixpiCanvasSettings
    theme?: CanvasThemeSource
}

class WorkspaceAgentsPage implements AgentsView {
    private readonly overview: WorkspaceAgentsCanvas
    private readonly configuration: WorkspaceAgentConfiguration
    private readonly decision: WorkspaceAgentConfigurationDecision
    private readonly activityHost: HTMLElement
    private readonly activityStatus: HTMLElement
    private readonly switchHost: HTMLElement
    private readonly approvalMode: HTMLSelectElement
    private readonly approvalLabel: HTMLElement
    private readonly switcher: SlidingSwitchInstance<AgentsPage>
    private page: AgentsPage = 'overview'
    private visible = false
    private activity?: AgentsActivityMount

    constructor(
        container: HTMLElement,
        private readonly workspaceId: string,
        private readonly ports: WorkspaceAgentsPagePorts,
        private readonly Canvas: typeof WorkspaceAgentsCanvas,
    ) {
        const document = container.ownerDocument
        const html = createDocumentHtml(document)
        this.configuration = new WorkspaceAgentConfiguration(
            workspaceId,
            ports.conversations.agentConfiguration,
            this.updateConfiguration,
        )
        this.overview = new Canvas(
            document,
            {
                appearance: ports.appearance,
                theme: ports.theme,
                overview: true,
                workspaceId,
                changeLead: lead => this.configuration.changeLead(lead),
                changeModelRouting: routing => this.configuration.changeModelRouting(routing),
                changeNativeSubagents: (harness, enabled) => this.configuration.changeNativeSubagents(harness, enabled),
                readInventory: ports.conversations.agentHarnessInventory,
            },
        )
        this.activityStatus = html`
            <p
                class="workspace-agents-status"
                role="status"
            ></p>
        ` as HTMLElement
        this.activityHost = html`
            <div
                class="workspace-agents-activity"
                hidden
            >${this.activityStatus}</div>
        ` as HTMLElement
        this.switchHost = html`<div class="workspace-agents-view-switch"></div>` as HTMLElement
        this.approvalMode = html`
            <select
                aria-label="Composition approvals for all workspace agents"
                disabled
            >
                <option value="ask">Ask for approval</option>
                <option value="review">Approve for me</option>
                <option value="full">Full access</option>
            </select>
        ` as HTMLSelectElement
        this.approvalMode.addEventListener('change', () => {
            const mode = this.approvalMode.value

            if (
                mode === 'ask'
                || mode === 'review'
                || mode === 'full'
            )
                this.configuration.changeCompositionApprovalMode(mode)
        })
        const svg = select(this.switchHost)
            .append<SVGSVGElement>('svg:svg')
            .attr('width', 164)
            .attr('height', 30)
            .attr('aria-label', 'Agent Configuration view')
        this.switcher = createSlidingSwitch<AgentsPage>(
            svg,
            {
                id: 'workspace-agents-views',
                x: 0,
                y: 0,
                width: 164,
                height: 30,
                options: [{
                    label: 'Overview',
                    value: 'overview',
                }, {
                    label: 'Activity',
                    value: 'activity',
                }],
                selectedValue: 'overview',
                onChange: page => this.show(page),
            },
        )
        this.approvalLabel = html`<label>Composition approvals ${this.approvalMode}</label>` as HTMLElement
        container.append(
            this.overview.element,
            this.activityHost,
            this.switchHost,
        )
        this.decision = new WorkspaceAgentConfigurationDecision(container, this.configuration)
        this.updateConfiguration()
    }

    private readonly updateConfiguration = (): void => {
        const {
            state,
            busy,
            message,
        } = this.configuration
        this.approvalMode.disabled = busy
            || !!state?.pending
            || !state?.canManageCompositionPolicy
        this.approvalMode.value = state?.applied.settings.compositionApprovalMode ?? 'ask'

        if (
            this.page !== 'overview'
            || !state?.canManageCompositionPolicy
        )
            this.approvalLabel.remove()
        else if (!this.approvalLabel.parentElement)
            this.switchHost.append(this.approvalLabel)

        const phase = state?.pending?.phase
        const messages = {
            'decision-required': 'A workspace editor must decide when to apply the change.',
            draining: 'Scheduled to apply after current work finishes.',
            interrupting: 'Interrupting current work before applying the change.',
            applying: 'Applying workspace agent settings.',
        }
        const status = message || (busy
            ? 'Saving workspace agent settings.'
            : state?.pending?.blockedReason
                ? 'The editor who requested this change must reopen the Agent Configuration overview to resume it.'
                : phase
                    ? messages[phase]
                    : '')
        this.overview.updateConfiguration(
            state,
            busy,
            status,
        )
        this.decision.update(this.visible && this.page === 'overview')
    }

    refreshInventory(): Promise<void> {
        return this.page === 'overview' ? this.overview.refreshInventory() : Promise.resolve()
    }

    setVisible(visible: boolean): void {
        this.visible = visible
        this.configuration.setVisible(visible && this.page === 'overview')
        this.decision.update(visible && this.page === 'overview')

        if (
            visible
            && this.page === 'activity'
        )
            void this.mountActivity()
        else
            this.unmountActivity()
    }

    private show(page: AgentsPage): void {
        if (this.page === page)
            return

        this.page = page
        this.updateConfiguration()
        this.overview.element.inert = page !== 'overview'
        this.activityHost.hidden = page !== 'activity'
        this.configuration.setVisible(this.visible && page === 'overview')
        this.decision.update(this.visible && page === 'overview')

        if (
            page === 'activity'
            && this.visible
        )
            void this.mountActivity()
        else {
            this.unmountActivity()
            void this.refreshInventory()
        }
    }

    private async mountActivity(): Promise<void> {
        if (this.activity)
            return

        const activity: AgentsActivityMount = {}
        this.activity = activity
        this.activityStatus.hidden = false
        this.activityStatus.textContent = 'Loading agent activity'

        try {
            const { WorkspaceAgentMonitor } = await import('./workspace-agent-monitor.ts')

            if (this.activity !== activity)
                return

            const {
                appearance,
                theme,
                conversations,
                mountOutputPreview,
            } = this.ports
            const view = new this.Canvas(
                this.activityHost.ownerDocument,
                {
                    appearance,
                    theme,
                    readNativeActivity: conversations.session?.nativeAgentActivity,
                    mountOutputPreview: mountOutputPreview && ((assetId, target) => mountOutputPreview(
                        this.workspaceId,
                        assetId,
                        target,
                    )),
                },
            )
            const monitor = new WorkspaceAgentMonitor(this.workspaceId, conversations)
            activity.view = view
            activity.monitor = monitor
            this.activityHost.prepend(view.element)
            this.activityStatus.hidden = true
            monitor.onChange(() => view.update(monitor.state))
            view.update(monitor.state)
            await monitor.start()
        } catch {
            if (this.activity === activity) {
                this.unmountActivity()
                this.activityStatus.hidden = false
                this.activityStatus.textContent = 'The Activity canvas could not load.'
            }
        }
    }

    private unmountActivity(): void {
        this.activity?.monitor?.destroy()
        this.activity?.view?.destroy()
        this.activity = undefined
    }

    destroy(): void {
        this.unmountActivity()
        this.configuration.destroy()
        this.decision.destroy()
        this.switcher.destroy()
        this.overview.destroy()
        this.activityHost.remove()
        this.switchHost.remove()
    }
}

export const workspaceAgentsPage = (ports: WorkspaceAgentsPagePorts): MountAgents =>
async (
    container,
    workspaceId,
    signal,
) => {
    const { WorkspaceAgentsCanvas: Canvas } = await import('./workspace-agents-canvas.ts')
    signal.throwIfAborted()

    return new WorkspaceAgentsPage(
        container,
        workspaceId,
        ports,
        Canvas,
    )
}

export class WorkspaceCanvasPages {
    readonly element: HTMLElement
    private readonly agents: HTMLElement
    private readonly switcher: SlidingSwitchInstance<Page>
    private workspaceId: string | null = null
    private mounted?: AgentsView
    private mounting = false
    private scope = new AbortController()

    constructor(
        private readonly main: HTMLElement,
        private readonly mountAgents: MountAgents,
    ) {
        const html = createDocumentHtml(main.ownerDocument)
        this.agents = html`
            <section
                className="workspace-agents-page"
                aria-label="Agent Configuration"
                inert
            ></section>
        ` as HTMLElement
        const switchHost = html`<div className="workspace-canvas-page-switch"></div>` as HTMLElement
        this.element = html`<div className="workspace-canvas-pages">${main}${this.agents}${switchHost}</div>` as HTMLElement
        this.element.style.setProperty(
            '--workspace-right-side-panel-width',
            main.style.getPropertyValue('--workspace-right-side-panel-width'),
        )
        const svg = select(switchHost)
            .append<SVGSVGElement>('svg:svg')
            .attr('width', pageSwitchWidth)
            .attr('height', 30)
            .attr('aria-label', 'Workspace page')
        this.switcher = createSlidingSwitch<Page>(
            svg,
            {
                id: 'workspace-canvas-pages',
                x: 0,
                y: 0,
                width: pageSwitchWidth,
                height: 30,
                options: [{
                    label: 'Agent',
                    value: 'main',
                }, {
                    label: 'Agent Configuration',
                    value: 'agents',
                }],
                selectedValue: 'main',
                onChange: value => this.show(value),
            },
        )
    }

    setWorkspace(id: string | null): void {
        if (id === this.workspaceId)
            return

        this.scope.abort()
        this.scope = new AbortController()
        this.workspaceId = id
        this.mounted?.destroy()
        this.mounted = undefined
        this.mounting = false
        this.agents.replaceChildren()
        this.show('main')
    }

    private show(value: Page): void {
        const page = value === 'agents'
            && this.workspaceId
            ? 'agents'
            : 'main'
        this.switcher.setValue(page)
        this.main.inert = page !== 'main'
        this.main.setAttribute(
            'aria-hidden',
            String(page !== 'main'),
        )
        this.main.classList.toggle('workspace-main-canvas-inactive', page !== 'main')
        this.agents.inert = page !== 'agents'
        this.mounted?.setVisible?.(page === 'agents')

        if (page !== 'agents')
            return

        if (this.mounted)
            void this.mounted.refreshInventory?.()
        else if (!this.mounting)
            void this.mount()
    }

    private async mount(): Promise<void> {
        const id = this.workspaceId

        if (!id)
            return

        const { signal } = this.scope
        this.mounting = true
        const html = createDocumentHtml(this.main.ownerDocument)
        const container = html`<div className="workspace-agents-page-content"></div>` as HTMLElement
        this.agents.replaceChildren(container)

        try {
            const view = await this.mountAgents(
                container,
                id,
                signal,
            )

            if (signal.aborted)
                view.destroy()
            else {
                this.mounted = view
                view.setVisible?.(!this.agents.inert)

                if (!this.agents.inert)
                    void view.refreshInventory?.()
            }
        } catch {
            if (!signal.aborted)
                container.replaceChildren(html`<p role="status">Agent Configuration could not load.</p>` as HTMLElement)
        } finally {
            if (!signal.aborted)
                this.mounting = false
        }
    }

    destroy(): void {
        this.scope.abort()
        this.mounted?.destroy()
        this.switcher.destroy()
        this.element.remove()
    }
}
