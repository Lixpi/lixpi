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

type Page = 'main' | 'agents'
type AgentsView = { destroy(): void }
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

export const workspaceAgentsPage = ({
    conversations,
    mountOutputPreview,
    appearance,
    theme,
}: WorkspaceAgentsPagePorts): MountAgents =>
async (
    container,
    workspaceId,
    signal,
) => {
    const [{ WorkspaceAgentMonitor }, { WorkspaceAgentsCanvas }] = await Promise.all([
        import('./workspace-agent-monitor.ts'),
        import('./workspace-agents-canvas.ts'),
    ])
    signal.throwIfAborted()
    const monitor = new WorkspaceAgentMonitor(workspaceId, conversations)
    const view = new WorkspaceAgentsCanvas(
        container.ownerDocument,
        {
            appearance,
            theme,
            expandWorkflow: true,
            selectModelConfiguration: monitor.selectModelConfiguration.bind(monitor),
            listModelProfiles: monitor.listModelProfiles.bind(monitor),
            mountOutputPreview: mountOutputPreview && ((assetId, target) => mountOutputPreview(
                workspaceId,
                assetId,
                target,
            )),
        },
    )
    container.append(view.element)
    const update = () => view.update(monitor.state)
    const unsubscribe = monitor.onChange(update)
    const destroy = () => {
        unsubscribe()
        monitor.destroy()
        view.destroy()
    }

    try {
        update()
        void monitor.start()

        return { destroy }
    } catch (error) {
        destroy()

        throw error
    }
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
                aria-label="Agents canvas"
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
            .attr('width', 164)
            .attr('height', 30)
            .attr('aria-label', 'Workspace canvas')
        this.switcher = createSlidingSwitch<Page>(
            svg,
            {
                id: 'workspace-canvas-pages',
                x: 0,
                y: 0,
                width: 164,
                height: 30,
                options: [{
                    label: 'Main',
                    value: 'main',
                }, {
                    label: 'Agents',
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
        this.main.classList.toggle('workspace-main-canvas-inactive', page !== 'main')
        this.agents.inert = page !== 'agents'

        if (
            page === 'agents'
            && !this.mounting
            && !this.mounted
        )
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
            else
                this.mounted = view
        } catch {
            if (!signal.aborted)
                container.replaceChildren(html`<p role="status">The Agents canvas could not load.</p>` as HTMLElement)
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
