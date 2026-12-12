import {
    type ConversationNativeAgentActivity,
} from '@lixpi/constants'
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
    agentsGraphStateLabel,
    type AgentsGraphNode,
    type NativeAgentActivityIdentity,
} from './workspace-agents-graph.ts'
import {
    type WorkspaceConversationSessionPorts,
} from './workspace-conversation-session.ts'

type ReadActivity = NonNullable<WorkspaceConversationSessionPorts['nativeAgentActivity']>
const unavailableActivityCodes = new Set([
    'ACCOUNT_ADMISSION_DENIED',
    'CONVERSATION_WORKSPACE_ACCESS_DENIED',
    'CONVERSATION_NOT_FOUND',
    'CONVERSATION_NATIVE_AGENT_NOT_FOUND',
    'CONVERSATION_RESERVATION_EXPIRED',
    'STALE_CONVERSATION_SESSION',
])
type Selection = {
    observation: NativeAgentActivityIdentity
    panel: ApplicationPanelInstance
    status: HTMLElement
    list: HTMLElement
    refresh: ButtonInstance
    more: ButtonInstance
    returnFocus: Element | null
    seen: Set<string>
    cursors: Set<string>
    cursor?: string
    loading: boolean
}

export class WorkspaceNativeAgentActivity {
    private selected?: Selection

    constructor(
        private readonly container: HTMLElement,
        private readonly read: ReadActivity,
    ) {}

    open(node: AgentsGraphNode): void {
        const observation = node.nativeObservation

        if (!observation)
            return

        this.close()
        const document = this.container.ownerDocument
        const html = createDocumentHtml(document)
        const panel = createApplicationPanel({
            container: this.container,
            side: 'right',
            label: 'Native subagent activity',
            open: true,
            placement: 'overlay',
            body: 'content',
            onOpenChange: open => {
                if (!open)
                    this.close(true)
            },
        })
        const title = html`
            <h2
                class="workspace-native-activity-title"
                tabIndex="-1"
            >${node.label}</h2>
        ` as HTMLElement
        const detail = html`<p class="workspace-native-activity-status">${node.detail}</p>` as HTMLElement
        const status = html`
            <p
                class="workspace-native-activity-status"
                role="status"
            ></p>
        ` as HTMLElement
        const list = html`<ol class="workspace-native-activity-list"></ol>` as HTMLElement
        const refresh = createButton({
            document,
            label: 'Refresh',
            variant: 'secondary',
            size: 'xxx-small',
            onClick: () => {
                if (this.selected)
                    void this.load(this.selected, true)
            },
        })
        const more = createButton({
            document,
            label: 'Load more',
            variant: 'secondary',
            size: 'xxx-small',
            onClick: () => {
                if (this.selected)
                    void this.load(this.selected)
            },
        })
        this.selected = {
            observation,
            panel,
            status,
            list,
            refresh,
            more,
            returnFocus: document.activeElement,
            seen: new Set(),
            cursors: new Set(),
            loading: false,
        }
        panel.pane.addEventListener('keydown', event => {
            if (event.key === 'Escape') {
                event.stopPropagation()
                this.close(true)
            }
        })
        panel.body.append(
            title,
            detail,
            status,
            list,
        )
        more.element.hidden = true
        panel.footer.classList.add('workspace-native-activity-actions')
        panel.footer.append(refresh.element, more.element)
        title.focus()
        void this.load(this.selected)
    }

    reconcile(nodes: readonly AgentsGraphNode[]): void {
        const observation = this.selected?.observation

        if (
            observation
            && !nodes.some(
                ({ nativeObservation: next }) =>
                    next?.observationId === observation.observationId && next.sessionGeneration === observation.sessionGeneration && next.conversationAssetId === observation.conversationAssetId && next.workspaceId === observation.workspaceId,
            )
        )
            this.close()
    }

    close(restoreFocus = false): void {
        const selected = this.selected
        this.selected = undefined
        selected?.list.replaceChildren()
        selected?.refresh.destroy()
        selected?.more.destroy()
        selected?.panel.destroy()

        if (
            restoreFocus
            && selected?.returnFocus instanceof HTMLElement
            && selected.returnFocus.isConnected
        )
            selected.returnFocus.focus()
    }

    private async load(
        selection: Selection,
        refresh = false,
    ): Promise<void> {
        if (selection.loading)
            return

        selection.loading = true
        selection.refresh.setDisabled(true)
        selection.more.setDisabled(true)
        selection.status.textContent = 'Loading observed activity'
        const { observation } = selection
        const cursor = refresh ? undefined : selection.cursor

        try {
            const page = await this.read({
                ...observation,
                protocolVersion: 1,
                view: 'native-agent-activity',
                cursor,
                limit: 30,
            })

            if (this.selected !== selection)
                return

            if (
                page.view !== 'native-agent-activity'
                || page.observationId !== observation.observationId
                || page.sessionGeneration !== observation.sessionGeneration
                || (!refresh && page.cursor && selection.cursors.has(page.cursor))
            )
                throw new Error('Native agent activity changed while loading.')

            if (refresh) {
                selection.list.replaceChildren()
                selection.seen.clear()
                selection.cursors.clear()
            }

            for (const item of page.items) {
                if (
                    item.observationId !== observation.observationId
                    || selection.seen.has(item.activityId)
                )
                    continue

                selection.seen.add(item.activityId)
                this.append(selection.list, item)
            }

            selection.cursor = page.cursor

            if (page.cursor)
                selection.cursors.add(page.cursor)

            selection.status.textContent = selection.seen.size ? '' : 'No observed activity is available.'
        } catch (error) {
            if (this.selected !== selection)
                return

            if (
                error instanceof Error
                && 'code' in error
                && typeof error.code === 'string'
                && unavailableActivityCodes.has(error.code)
            )
                this.close(true)
            else
                selection.status.textContent = 'Could not load observed activity.'
        } finally {
            selection.loading = false

            if (this.selected === selection) {
                selection.refresh.setDisabled(false)
                selection.more.setDisabled(false)
                selection.more.element.hidden = !selection.cursor
            }
        }
    }

    private append(
        list: HTMLElement,
        item: ConversationNativeAgentActivity,
    ): void {
        const html = createDocumentHtml(list.ownerDocument)
        const label = item.kind === 'message'
            ? item.role === 'assistant'
                ? 'Subagent response'
                : 'Delegated instruction'
            : item.kind === 'tool'
                ? item.name
                : agentsGraphStateLabel(item.state)
        const text = item.kind === 'message'
            ? item.text
            : item.kind === 'tool'
                ? item.summary
                : undefined
        const detail = item.kind === 'tool'
            && item.state
            ? agentsGraphStateLabel(item.state)
            : undefined
        list.append(
            html`
                <li class="workspace-native-activity-entry">
                    <strong>${label}</strong>
                    ${detail ? html`<small>${detail}</small>` : null}
                    ${item.historical ? html`<small>Recovered activity</small>` : null}
                    ${text ? html`<p class="workspace-native-activity-text">${text}</p>` : null}
                    ${'truncated' in item
                        && item.truncated
                        ? html`<small>Excerpt</small>`
                        : null}
                </li>
            ` as HTMLElement,
        )
    }
}
