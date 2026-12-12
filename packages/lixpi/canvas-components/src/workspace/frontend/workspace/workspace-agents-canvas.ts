import {
    CanvasController,
    NodeRegistry,
    type CanvasOptions,
    type ComponentContext,
    type NodeView,
} from '@lixpi/canvas-engine/frontend/runtime'
import {
    createCanvasSidePorts,
    layoutCanvasGraph,
    rectanglesOverlap,
    type CanvasIntent,
    type CanvasEnginePoint,
    type CanvasEngineSize,
    type EngineNode,
    type EngineEdge,
    type SceneSnapshot,
} from '@lixpi/canvas-engine/shared'
import { createDocumentHtml } from '@lixpi/ui-primitives/dom'
import {
    createButton,
    type ButtonInstance,
} from '@lixpi/ui-kit/components/button'
import {
    createPureDropdown,
    type PureDropdownInstance,
} from '@lixpi/ui-kit/components/dropdown'
import {
    type AgentHarnessInventoryEntry,
    type ConversationNativeDelegation,
    type WorkspaceAgentConfigurationState,
    type WorkspaceAgentLead,
    type WorkspaceAgentModelRouting,
    type WorkspaceNativeHarness,
} from '@lixpi/constants'
import {
    aiChatBubbleIcon,
    aiRobotFaceIcon,
    claudeIcon,
    documentIcon,
    gptAvatarIcon,
    inlineCodeIcon,
    lixpiLogo,
    orderedListIcon,
    promptIcon,
    refreshIcon,
    videoPlayGlyphIcon,
    arrowRightMarkerBodyLengthFraction,
    createArrowRightMarker,
} from '@lixpi/ui-kit/svg'
import {
    bindCanvasTheme,
    type CanvasTheme,
    type CanvasThemeSource,
} from '../../../frontend/theme/canvas-theme.ts'
import { applyWorkspaceCanvasTheme } from '../settings/canvas-theme.ts'
import { createLixpiCanvasSettings } from '../settings/canvas-settings.ts'
import {
    type LixpiCanvasSettings,
} from '../settings/types.ts'
import { resolveLixpiCanvasTheme } from './workspace-theme.ts'
import {
    workspaceCanvasScrollCapture,
    workspaceCanvasViewportOptions,
} from './workspace-canvas-viewport.ts'
import {
    agentsGraphStateLabel,
    projectWorkspaceAgentsGraph,
    type AgentsGraph,
    type AgentsGraphEdge,
    type AgentsGraphNode,
} from './workspace-agents-graph.ts'
import {
    type WorkspaceAgentMonitorState,
} from './workspace-agent-monitor.ts'
import {
    type WorkspaceConversationSessionPorts,
} from './workspace-conversation-session.ts'
import { WorkspaceNativeAgentActivity } from './workspace-native-agent-activity.ts'
import {
    visibleWorkspaceAgentsGraph,
    workspaceAgentGraphCanExpand,
} from './workspace-agents-graph-view.ts'

type AgentTraceNode = AgentsGraphNode & {
    relations: string[]
    expanded?: boolean
    lead?: boolean
    leadCandidates?: {
        id: string
        name: string
        lead: WorkspaceAgentLead
    }[]
    showUnavailableLead?: boolean
    promotionPending?: boolean
    overviewState?: string
    workspaceRouting?: {
        activeProfileId?: string
        selectedProfileId?: string
        effectiveProfileName?: string
        effectiveFromAnotherAccount: boolean
        profiles: {
            id: string
            name: string
        }[]
        canSelect: boolean
    }
    nativeSubagents?: {
        harness: WorkspaceNativeHarness
        enabled: boolean
        canEdit: boolean
        status?: ConversationNativeDelegation
    }
}
type AgentMenuChoice = {
    id: string
    title: string
}
type RoutingPolicyControls = {
    element: HTMLElement
    actions: HTMLElement
    trigger: ButtonInstance
}
type AgentsScene = SceneSnapshot<AgentTraceNode, AgentsGraphEdge>
type AgentCanvas = Pick<CanvasController, 'ready' | 'setScene' | 'setConnectionSettings' | 'destroy'> & Partial<Pick<CanvasController, 'scene' | 'fitToContent'>>
type LocalGeometry = {
    position: CanvasEnginePoint
    dimensions: CanvasEngineSize
}

type WorkspaceAgentsCanvasOptions = {
    workspaceId?: string
    changeLead?: (lead: WorkspaceAgentLead) => void
    changeModelRouting?: (routing: WorkspaceAgentModelRouting) => void
    changeNativeSubagents?: (
        harness: WorkspaceNativeHarness,
        enabled: boolean,
    ) => void
    expandWorkflow?: boolean
    overview?: boolean
    readInventory?: () => Promise<AgentHarnessInventoryEntry[]>
    readNativeActivity?: WorkspaceConversationSessionPorts['nativeAgentActivity']
    mountOutputPreview?: (
        assetId: string,
        target: HTMLElement,
    ) => () => void
    appearance?: LixpiCanvasSettings
    theme?: CanvasThemeSource
    createCanvas?: (options: CanvasOptions) => AgentCanvas
}

const nodeType = 'workspace-agent-trace'
const canvasUnavailable = 'The Agents canvas could not load.'
const routingPolicyLabel = 'Model routing policy'
const agentActionButton = {
    variant: 'secondary',
    size: 'xxx-small',
} as const
const leadTransitionMs = 260
const overviewColumnGap = 216
const overviewRowGap = 176
const systemAgents = ['lixpi', 'claude-code', 'codex'] as const
const accountLabels = {
    lixpi: 'Lixpi',
    'claude-code': 'Claude Code',
    codex: 'Codex',
    custom: 'Custom agent',
}

const nodeMetrics = {
    harness: {
        width: 156,
        height: 94,
        symbol: 52,
    },
    agent: {
        width: 144,
        height: 82,
        symbol: 38,
    },
    overview: {
        width: 144,
        height: 160,
        symbol: 42,
    },
    output: {
        width: 184,
        height: 138,
        symbol: 30,
    },
    trace: {
        width: 152,
        height: 84,
        symbol: 30,
    },
}
const metrics = (node: AgentsGraphNode & Pick<AgentTraceNode, 'lead'>) => nodeMetrics[node.lead !== undefined
    ? 'overview'
    : node.kind === 'harness'
        || node.kind === 'agent'
        ? node.kind
        : node.outputAssetId
            || node.modelConfiguration
            ? 'output'
            : 'trace']

const harnessGlyphs = {
    lixpi: lixpiLogo,
    'claude-code': claudeIcon,
    codex: gptAvatarIcon,
    custom: aiRobotFaceIcon,
}
const traceGlyphs = {
    task: orderedListIcon,
    attempt: refreshIcon,
    turn: promptIcon,
    run: videoPlayGlyphIcon,
    tool: inlineCodeIcon,
    report: documentIcon,
    output: documentIcon,
    message: aiChatBubbleIcon,
    conversation: aiChatBubbleIcon,
    'native-agent': aiRobotFaceIcon,
}
const glyphFor = (node: AgentsGraphNode): string => node.kind === 'harness'
    || node.kind === 'agent'
    ? harnessGlyphs[node.harness ?? 'custom']
    : traceGlyphs[node.kind]

const nodePorts = (
    node: AgentTraceNode,
    dimensions: CanvasEngineSize,
) => {
    const { symbol } = metrics(node)
    const left = (dimensions.width - symbol) / 2

    return createCanvasSidePorts({
        width: symbol,
        height: symbol,
    }).map(
        port => ({
            ...port,
            anchor: {
                x: left + port.anchor.x,
                y: port.anchor.y,
            },
        }),
    )
}

class AgentsCanvasNode implements NodeView<AgentTraceNode> {
    private readonly element: HTMLElement
    private readonly glyph: HTMLElement
    private readonly label: HTMLElement
    private readonly state: HTMLElement
    private readonly detail: HTMLElement
    private readonly preview: HTMLElement
    private readonly promote?: ButtonInstance
    private nativeToggle?: ButtonInstance
    private leadMenu?: PureDropdownInstance<AgentMenuChoice>
    private leadChoices = ''
    private previewAssetId?: string
    private releasePreview?: () => void
    private profileControls?: RoutingPolicyControls
    private profileMenu?: PureDropdownInstance<AgentMenuChoice>
    private followDefault?: ButtonInstance
    private profileSelection: AgentMenuChoice = {
        id: '',
        title: '',
    }
    private profileOptions = ''
    private data?: AgentTraceNode
    private artwork?: string

    constructor(
        node: EngineNode<AgentTraceNode>,
        context: ComponentContext,
        selectNode: (id: string) => void,
        private readonly options: WorkspaceAgentsCanvasOptions,
    ) {
        const html = createDocumentHtml(context.contentRoot.ownerDocument)
        this.glyph = html`
            <span
                class="workspace-agents-glyph"
                aria-hidden="true"
            ></span>
        ` as HTMLElement
        this.label = html`<strong class="workspace-agents-node-label"></strong>` as HTMLElement
        this.state = html`<span class="workspace-agents-node-state"></span>` as HTMLElement
        this.detail = html`<span class="workspace-agents-node-detail"></span>` as HTMLElement
        this.preview = html`<span class="workspace-agents-output-preview"></span>` as HTMLElement
        this.element = html`
            <article class="workspace-agents-node">
                ${this.glyph}
                ${this.label}
                ${this.state}
                ${this.detail}
                ${this.preview}
            </article>
        ` as HTMLElement

        if (options.overview) {
            this.promote = createButton({
                ...agentActionButton,
                document: this.element.ownerDocument,
                label: 'Make lead',
                onClick: this.makeLead,
            })

            for (const name of ['pointerdown', 'keydown'])
                this.promote.element.addEventListener(name, event => event.stopPropagation())

            this.element.append(this.promote.element)
        }

        this.element.addEventListener('keydown', event => {
            if (
                this.element.getAttribute('role') === 'button'
                && (event.key === 'Enter' || event.key === ' ')
            ) {
                event.preventDefault()
                event.stopPropagation()

                if (!event.repeat)
                    selectNode(node.nodeId)
            }
        })
        this.update(node)
        context.contentRoot.append(this.element)
    }

    private readonly makeLead = (event: MouseEvent): void => {
        event.stopPropagation()
        const data = this.data

        if (
            !data
            || data.promotionPending
        )
            return

        const candidate = data.leadCandidates?.[0]

        if (
            candidate
            && data.leadCandidates?.length === 1
        )
            this.options.changeLead?.(candidate.lead)
    }

    private createMenu(
        label: string,
        selectedValue: AgentMenuChoice,
        onSelect: (choice: AgentMenuChoice) => void,
        host = this.element,
        triggerButton?: HTMLButtonElement,
    ): PureDropdownInstance<AgentMenuChoice> {
        const menu = createPureDropdown<AgentMenuChoice>({
            id: `workspace-agent-${crypto.randomUUID()}`,
            selectedValue,
            options: [],
            triggerLabel: label,
            triggerButton,
            theme: this.options.theme?.value.colorScheme === 'dark' ? 'light' : 'dark',
            renderIconForSelectedValue: false,
            renderIconForOptions: false,
            mountToBody: true,
            onSelect,
        })
        menu.dom.classList.add('workspace-agents-menu')

        for (const eventName of ['pointerdown', 'click', 'keydown'])
            menu.dom.addEventListener(eventName, event => event.stopPropagation())

        host.append(menu.dom)

        return menu
    }

    private createProfileControls(): RoutingPolicyControls {
        const html = createDocumentHtml(this.element.ownerDocument)
        const trigger = createButton({
            ...agentActionButton,
            document: this.element.ownerDocument,
            label: '',
            ariaLabel: routingPolicyLabel,
        })
        trigger.element.dataset.helpTooltip = 'aria-description'
        const actions = html`<div class="workspace-agents-profile-actions">${trigger.element}</div>` as HTMLElement
        const element = html`
            <div class="workspace-agents-profile">
                <span class="workspace-agents-node-detail">${routingPolicyLabel}</span>
                ${actions}
            </div>
        ` as HTMLElement

        for (const type of ['pointerdown', 'click', 'keydown'])
            element.addEventListener(type, event => event.stopPropagation())

        this.element.append(element)

        return {
            element,
            actions,
            trigger,
        }
    }

    private clearProfileMenu(): void {
        this.profileMenu?.destroy()
        this.profileMenu?.dom.remove()
        this.profileMenu = undefined
        this.profileOptions = ''
    }

    private renderProfile(data: AgentTraceNode): void {
        const workspace = data.workspaceRouting
        const config = workspace ?? data.modelConfiguration

        if (!config) {
            this.clearProfileMenu()
            this.followDefault?.destroy()
            this.followDefault = undefined
            this.profileControls?.trigger.destroy()
            this.profileControls?.element.remove()
            this.profileControls = undefined

            return
        }

        const controls = (this.profileControls ??= this.createProfileControls())

        const active = config.profiles.find(profile => profile.id === config.activeProfileId)
        const displayName = workspace?.effectiveProfileName
            ?? active?.name
            ?? 'Policy unavailable'
        const alternatives = config.profiles.filter(profile => profile.id !== config.activeProfileId).map(
            profile => ({
                id: profile.id,
                title: workspace?.effectiveFromAnotherAccount
                    && profile.name === displayName
                    ? `${profile.name} · Your saved policy`
                    : profile.name,
            }),
        )
        const editable = Boolean(data.workspaceRouting && this.options.changeModelRouting)
        const showMenu = editable
            && alternatives.length > 0
        const following = !config.selectedProfileId
        const disabled = !config.canSelect
        this.profileSelection = {
            id: following
                ? ''
                : workspace?.effectiveFromAnotherAccount
                    ? '/shared-policy'
                    : config.selectedProfileId!,
            title: displayName,
        }
        const description = workspace
            ? `${routingPolicyLabel}. ${displayName}. Applies to every chat in this workspace. ${following
                ? 'Follows the workspace owner\'s account default.'
                : workspace.effectiveFromAnotherAccount
                    ? 'Pinned to a saved policy from another account.'
                    : 'Pinned to this workspace.'}`
            : `${routingPolicyLabel}. ${this.profileSelection.title}. Recorded for this chat.`
        const trigger = controls.trigger.element
        controls.trigger.setLabel(this.profileSelection.title)
        trigger.setAttribute('aria-description', description)

        if (!showMenu) {
            this.clearProfileMenu()

            if (trigger.parentElement !== controls.actions)
                controls.actions.prepend(trigger)

            controls.trigger.setDisabled(false)
            trigger.setAttribute('aria-disabled', 'true')

            if (editable)
                trigger.setAttribute('aria-description', `${description} This is the only policy available here.`)

            const showFollow = editable
                && !following

            if (
                showFollow
                && !this.followDefault
            ) {
                this.followDefault = createButton({
                    document: this.element.ownerDocument,
                    label: '',
                    ariaLabel: 'Follow account default',
                    icon: refreshIcon,
                    size: 'xxx-small',
                    onClick: event => {
                        event.stopPropagation()
                        this.changeProfile({
                            id: '',
                            title: 'Follow account default',
                        })
                    },
                })
                this.followDefault.element.dataset.helpTooltip = 'aria-label'

                for (const eventName of ['pointerdown', 'keydown'])
                    this.followDefault.element.addEventListener(eventName, event => event.stopPropagation())

                controls.actions.append(this.followDefault.element)
            } else if (!showFollow) {
                this.followDefault?.destroy()
                this.followDefault = undefined
            }

            this.followDefault?.setDisabled(disabled)

            return
        }

        this.followDefault?.destroy()
        this.followDefault = undefined
        trigger.removeAttribute('aria-disabled')
        this.profileMenu ??= this.createMenu(
            routingPolicyLabel,
            this.profileSelection,
            this.changeProfile,
            controls.actions,
            trigger,
        )
        const choices = [
            ...alternatives,
            ...(!following ? [{
                id: '',
                title: 'Follow account default',
            }] : []),
        ]
        const options = JSON.stringify([choices, this.profileSelection])

        if (options !== this.profileOptions) {
            this.profileOptions = options
            this.profileMenu.setOptions({
                options: choices,
                selectedValue: this.profileSelection,
            })
        }

        controls.trigger.setDisabled(disabled)
    }

    private readonly changeProfile = ({ id }: AgentMenuChoice): void => {
        this.profileMenu?.update(this.profileSelection)

        if (
            this.data?.workspaceRouting?.canSelect
            && id !== this.profileSelection.id
        )
            this.options.changeModelRouting?.(id ? {
                kind: 'saved-profile',
                profileId: id,
            } : { kind: 'account-default' })
    }

    private renderLeadAction(data: AgentTraceNode): void {
        if (!this.promote)
            return

        const candidates = data.leadCandidates ?? []
        const candidate = candidates[0]
        const choose = candidates.length > 1
        const disabled = Boolean(data.promotionPending)
        this.promote.element.hidden = !candidate && !data.showUnavailableLead
        this.promote.setDisabled(disabled || !candidate)
        this.promote.element.setAttribute('aria-label', `Make ${candidate?.name ?? data.label} lead`)

        if (!choose) {
            this.leadMenu?.destroy()
            this.leadMenu?.dom.remove()
            this.leadMenu = undefined
            this.leadChoices = ''

            if (this.promote.element.parentElement !== this.element)
                this.element.append(this.promote.element)

            return
        }

        const label = {
            id: '',
            title: 'Make lead',
        }
        this.leadMenu ??= this.createMenu(
            `Make ${data.label} lead`,
            label,
            choice => {
                this.leadMenu?.update(label)
                const current = this.data
                const target = current?.leadCandidates?.find(candidate => candidate.id === choice.id)

                if (
                    target
                    && !current?.promotionPending
                )
                    this.options.changeLead?.(target.lead)
            },
            this.element,
            this.promote.element,
        )
        const choices = JSON.stringify(candidates)

        if (choices !== this.leadChoices) {
            this.leadChoices = choices
            this.leadMenu.setOptions({
                options: candidates.map(
                    candidate => ({
                        id: candidate.id,
                        title: candidate.name,
                    }),
                ),
                selectedValue: label,
            })
        }

        this.leadMenu.dom.querySelector('button')!.disabled = disabled
    }

    private renderNativeSubagents(data: AgentTraceNode): void {
        const setting = data.nativeSubagents

        if (!setting) {
            this.nativeToggle?.destroy()
            this.nativeToggle = undefined

            return
        }

        if (!this.nativeToggle) {
            this.nativeToggle = createButton({
                ...agentActionButton,
                document: this.element.ownerDocument,
                label: 'Native subagents',
                onClick: event => {
                    event.stopPropagation()
                    const current = this.data?.nativeSubagents

                    if (current?.canEdit)
                        this.options.changeNativeSubagents?.(current.harness, !current.enabled)
                },
            })
            this.nativeToggle.element.dataset.helpTooltip = 'aria-description'

            for (const event of ['pointerdown', 'keydown'])
                this.nativeToggle.element.addEventListener(event, input => input.stopPropagation())

            this.element.append(this.nativeToggle.element)
        }

        const { status } = setting
        const support = status?.control === 'unsupported' ? 'This harness does not support changing native delegation.' : ''
        const mode = status?.effectiveMode === 'native-allowed'
            ? 'Running with native subagents allowed.'
            : status?.effectiveMode === 'managed-only'
                ? 'Running with Lixpi-managed delegation.'
                : 'The running mode is unverified.'
        const effective = status?.effectiveMode
        const activeModeLabel = setting.enabled
            ? effective === 'native-allowed'
                ? 'Native subagents: On'
                : effective
                    ? 'Native: On · Pending'
                    : 'Native: On · Unverified'
            : effective === 'native-allowed'
                ? 'Native: Off · Pending'
                : 'Native subagents: Off'
        this.nativeToggle.setLabel(activeModeLabel)
        this.nativeToggle.setDisabled(!setting.canEdit)
        this.nativeToggle.element.setAttribute('aria-label', `${data.label} native subagents`)
        this.nativeToggle.element.setAttribute(
            'aria-pressed',
            String(setting.enabled),
        )
        this.nativeToggle.element.setAttribute('aria-description', `Workspace setting for ${data.label}. ${support || mode}`)
    }

    update = ({ data }: EngineNode<AgentTraceNode>): void => {
        this.data = data
        this.renderProfile(data)

        if (this.previewAssetId !== data.outputAssetId) {
            this.releasePreview?.()
            this.previewAssetId = data.outputAssetId
            this.releasePreview = data.outputAssetId ? this.options.mountOutputPreview?.(data.outputAssetId, this.preview) : undefined
        }

        const artwork = glyphFor(data)

        if (artwork !== this.artwork) {
            this.glyph.innerHTML = artwork
            this.artwork = artwork
        }

        const isActor = data.kind === 'harness' || data.kind === 'agent'
        const state = data.overviewState ?? (data.kind === 'harness'
            && data.harness !== 'lixpi'
            && data.connected
            && data.state === 'idle'
            ? 'Connected · Idle'
            : agentsGraphStateLabel(data.state ?? data.kind))
        this.label.textContent = data.label
        const role = data.lead
            ? `Lead · ${state}`
            : data.kind === 'native-agent'
                && data.label !== 'Native subagent'
                ? `Native subagent · ${state}`
                : state
        this.state.textContent = role
        this.detail.textContent = isActor
            && !data.lead
            ? ''
            : (data.detail ?? '')
        this.detail.hidden = !this.detail.textContent
        const description = [data.detail, ...(data.history ?? []), ...data.relations].filter(Boolean).join(' · ')
        this.element.setAttribute('aria-label', `${data.label}, ${role}`)
        this.element.setAttribute('aria-description', description)

        if (description)
            this.element.dataset.helpTooltip = 'aria-description'
        else
            delete this.element.dataset.helpTooltip

        this.element.style.setProperty('--workspace-agent-symbol-size', `${metrics(data).symbol}px`)
        this.element.dataset.kind = data.kind
        this.element.dataset.harness = data.harness ?? ''
        this.element.dataset.state = data.state ?? ''
        this.element.classList.toggle('workspace-agents-node-lead', data.lead === true)

        this.renderLeadAction(data)
        this.renderNativeSubagents(data)

        if (
            data.expanded !== undefined
            || (data.nativeObservation && this.options.readNativeActivity)
        ) {
            this.element.setAttribute('role', 'button')
            this.element.tabIndex = 0
        } else {
            this.element.removeAttribute('role')
            this.element.removeAttribute('tabindex')
        }

        if (data.expanded === undefined)
            this.element.removeAttribute('aria-expanded')
        else
            this.element.setAttribute(
                'aria-expanded',
                String(data.expanded),
            )
    }

    setGeometry = (): void => {}
    setSelected = (selected: boolean): void => void this.element.classList.toggle('workspace-agents-node-selected', selected)
    setVisible = (visible: boolean): void => void (this.element.hidden = !visible)
    destroy = (): void => {
        this.data = undefined
        this.leadMenu?.destroy()
        this.profileMenu?.destroy()
        this.profileControls?.trigger.destroy()
        this.followDefault?.destroy()
        this.promote?.destroy()
        this.nativeToggle?.destroy()
        this.releasePreview?.()
        this.element.remove()
    }
}

const registry = (
    selectNode: (id: string) => void,
    options: WorkspaceAgentsCanvasOptions,
) =>
    new NodeRegistry().register<AgentTraceNode>({
        type: nodeType,
        geometry: {
            measure: node => {
                const bounds = {
                    ...node.position,
                    ...node.dimensions,
                }
                const { symbol } = metrics(node.data)

                return {
                    visualBounds: bounds,
                    hitBounds: bounds,
                    selectionBounds: bounds,
                    collisionBounds: bounds,
                    connectorBounds: {
                        x: bounds.x + (bounds.width - symbol) / 2,
                        y: bounds.y,
                        width: symbol,
                        height: symbol,
                    },
                }
            },
            resize: {
                min: {
                    width: 120,
                    height: 82,
                },
                preserveAspectRatio: false,
            },
            movable: true,
        },
        mount: (node, context) => new AgentsCanvasNode(
            node,
            context,
            selectNode,
            options,
        ),
    })

const makeEdge = (edge: AgentsGraphEdge): EngineEdge<AgentsGraphEdge> => ({
    edgeId: edge.id,
    source: {
        nodeId: edge.from,
        portId: 'right',
    },
    target: {
        nodeId: edge.to,
        portId: 'left',
    },
    path: edge.lineage ? 'horizontal-bezier' : 'bezier',
    data: edge,
})

const sceneFrom = (
    graph: AgentsGraph,
    revision: string,
    expanded: (node: AgentsGraphNode) => boolean,
): AgentsScene => {
    const nodes = new Map(
        graph.nodes.map(
            node => [node.id, {
                ...node,
                expanded: workspaceAgentGraphCanExpand(node) ? expanded(node) : undefined,
                relations: [] as string[],
            }],
        ),
    )

    for (const edge of graph.edges) {
        const from = nodes.get(edge.from)!
        const to = nodes.get(edge.to)!
        from.relations.push(`${edge.label}: ${to.label}`)
        to.relations.push(`From ${from.label}: ${edge.label}`)
    }

    return {
        sceneKey: 'workspace-agents',
        revision,
        nodes: [...nodes.values()].map(
            node => ({
                nodeId: node.id,
                type: nodeType,
                position: {
                    x: 0,
                    y: 0,
                },
                dimensions: {
                    width: metrics(node).width,
                    height: metrics(node).height,
                },
                ports: nodePorts(
                    node,
                    metrics(node),
                ),
                data: node,
            }),
        ),
        edges: graph.edges.map(makeEdge),
    }
}

const arrange = (scene: AgentsScene): AgentsScene => {
    if (!scene.nodes.length)
        return scene

    const { scene: arranged } = layoutCanvasGraph(
        {
            ...scene,
            edges: scene.edges.filter(edge => edge.data.lineage),
        },
        { spacing: {
            nodeGap: 36,
            siblingGap: 28,
        } },
    )

    return {
        ...arranged,
        edges: scene.edges,
    }
}

const inventoryState = (
    account: AgentHarnessInventoryEntry | undefined,
    checking: boolean,
    unavailable: boolean,
): Pick<AgentTraceNode, 'state' | 'overviewState'> => {
    if (account?.connection === 'connected')
        return {
            state: account.runnerAvailability === 'available' ? 'available' : 'waiting-tools',
            overviewState: account.runnerAvailability === 'available'
                ? 'Connected'
                : account.runnerAvailability === 'busy'
                    ? 'Connected · Busy'
                    : 'Connected · No runner',
        }

    if (account?.connection === 'disconnected')
        return {
            state: 'disconnected',
            overviewState: 'Signed out',
        }

    if (account?.runnerAvailability === 'offline')
        return {
            state: 'disconnected',
            overviewState: 'Runner offline',
        }

    return {
        state: 'unknown',
        overviewState: checking
            ? 'Checking connection'
            : unavailable
                || account
                ? 'Connection unavailable'
                : 'No connection reported',
    }
}

const systemOverview = (
    sceneKey: string,
    inventory: AgentHarnessInventoryEntry[],
    checking: boolean,
    unavailable: boolean,
    configuration: WorkspaceAgentConfigurationState | undefined,
    busy: boolean,
): AgentsScene => {
    const settings = configuration?.applied.settings
    const leadHarness = settings?.lead.harnessId
    const hub = leadHarness ?? 'lixpi'
    const harnesses: WorkspaceAgentLead['harnessId'][] = [...systemAgents]
    const canEdit = Boolean(configuration?.canEdit && !configuration.pending && !busy)
    const effective = configuration?.effectiveModelProfile
    const modelRouting = settings?.modelRouting
    const profileId = modelRouting?.kind === 'saved-profile' ? modelRouting.profileId : undefined
    const effectiveBelongsToViewer = profileId
        ? configuration?.effectiveModelProfileBelongsToViewer
        : configuration?.accountDefaultModelProfileBelongsToViewer

    if (
        configuration?.leadOptions.some(option => option.lead.harnessId === 'custom')
        || leadHarness === 'custom'
    )
        harnesses.push('custom')

    const others = harnesses.filter(harness => harness !== hub)
    const dimensions = nodeMetrics.overview
    const makeNode = (
        harness: WorkspaceAgentLead['harnessId'],
        x: number,
        y: number,
    ): EngineNode<AgentTraceNode> => {
        const account = inventory.find(item => item.harness === harness)
        const options = configuration?.leadOptions.filter(option => option.lead.harnessId === harness) ?? []
        const activeLead = harness === leadHarness
        const candidates = activeLead ? [] : options.filter(option => option.available)
        const available = harness === 'lixpi'
            || (harness === 'custom' && options.some(option => option.available))
        const nativeStatus = harness === 'codex'
            || harness === 'claude-code'
            ? configuration?.nativeSubagentStatus?.[harness]
            : undefined
        const data: AgentTraceNode = {
            id: harness,
            kind: 'harness',
            label: accountLabels[harness],
            harness,
            ...(available
                ? {
                    state: 'available',
                    overviewState: 'Available',
                }
                : inventoryState(
                    account,
                    checking && harness !== 'custom',
                    unavailable,
                )),
            lead: activeLead,
            leadCandidates: candidates.map(
                option => ({
                    id: JSON.stringify([option.lead.harnessId, option.lead.runnerId, option.lead.profileId]),
                    name: candidates.length > 1
                        ? [option.label, option.lead.profileId, option.lead.runnerId].filter(Boolean).join(' · ')
                        : option.label,
                    lead: option.lead,
                }),
            ),
            showUnavailableLead: !activeLead && (available || options.length > 0 || account?.connection === 'connected'),
            promotionPending: !canEdit,
            ...(activeLead && configuration && {
                workspaceRouting: {
                    activeProfileId: effectiveBelongsToViewer ? effective?.id ?? profileId ?? configuration.accountDefaultModelProfileId : undefined,
                    selectedProfileId: profileId,
                    effectiveProfileName: effective?.name,
                    effectiveFromAnotherAccount: effectiveBelongsToViewer === false,
                    profiles: configuration.modelProfileOptions,
                    canSelect: canEdit,
                },
            }),
            ...(settings && (harness === 'codex' || harness === 'claude-code') && {
                nativeSubagents: {
                    harness,
                    enabled: settings.nativeSubagents[harness],
                    canEdit: canEdit && (nativeStatus?.control !== 'unsupported' || settings.nativeSubagents[harness]),
                    status: nativeStatus,
                },
            }),
            relations: [],
        }

        return {
            nodeId: data.id,
            type: nodeType,
            position: {
                x,
                y,
            },
            dimensions,
            ports: nodePorts(data, dimensions),
            data,
        }
    }

    const nodes = [
        makeNode(
            hub,
            0,
            Math.max(0, others.length - 1) * overviewRowGap / 2,
        ),
        ...others.map(
            (harness, index) => makeNode(
                harness,
                overviewColumnGap,
                index * overviewRowGap,
            ),
        ),
    ]

    return {
        sceneKey,
        revision: '',
        nodes,
        edges: others.map(
            harness => makeEdge({
                id: JSON.stringify(
                    [hub, harness].sort(),
                ),
                from: hub,
                to: harness,
                label: 'System agent',
                lineage: true,
            }),
        ),
    }
}

export class WorkspaceAgentsCanvas {
    private readonly nativeActivity?: WorkspaceNativeAgentActivity
    readonly element: HTMLElement
    private readonly pane: HTMLElement
    private readonly renderRoot: HTMLElement
    private readonly viewport: HTMLElement
    private readonly status: HTMLElement
    private readonly overviewStatus: HTMLElement
    private readonly baseAppearance: LixpiCanvasSettings
    private appearance: LixpiCanvasSettings
    private readonly releaseTheme?: () => void
    private readonly geometry = new Map<string, LocalGeometry>()
    private knownNodes = new Set<string>()
    private readonly expandedAgents = new Set<string>()
    private readonly expandedWork = new Set<string>()
    private graph: AgentsGraph = {
        nodes: [],
        edges: [],
    }
    private canvas?: AgentCanvas
    private scene?: AgentsScene
    private signature = ''
    private topology = ''
    private revision = 0
    private cameraPlaced = false
    private canvasFailed = false
    private destroyed = false
    private configuration?: WorkspaceAgentConfigurationState
    private configurationBusy = false
    private configurationMessage = ''
    private inventory: AgentHarnessInventoryEntry[] = []
    private inventoryUnavailable = false
    private inventoryLoaded = false
    private inventoryRequest = 0
    private frame?: number
    private motion?: { target: AgentsScene }

    constructor(
        document: Document,
        private readonly options: WorkspaceAgentsCanvasOptions,
    ) {
        const html = createDocumentHtml(document)
        this.status = html`
            <p
                class=${options.overview ? 'workspace-agents-announcement' : 'workspace-agents-status'}
                role="status"
            ></p>
        ` as HTMLElement
        this.overviewStatus = html`
            <p
                class="workspace-agents-status workspace-agents-overview-status"
                role="status"
                hidden
            ></p>
        ` as HTMLElement
        this.renderRoot = html`<div class="workspace-canvas-media-layer workspace-agents-render-root"></div>` as HTMLElement
        this.viewport = html`<div class="workspace-viewport-mount"></div>` as HTMLElement
        this.pane = html`
            <div
                class="workspace-pane"
                aria-label=${options.overview ? 'System agents' : 'Agent activity graph'}
            >
                ${this.renderRoot}
                ${this.viewport}
                ${this.status}
                ${options.overview ? this.overviewStatus : null}
            </div>
        ` as HTMLElement
        this.element = html`<div class="workspace-canvas">${this.pane}</div>` as HTMLElement

        if (
            !options.overview
            && options.readNativeActivity
        )
            this.nativeActivity = new WorkspaceNativeAgentActivity(this.element, options.readNativeActivity)

        this.baseAppearance = options.appearance ?? createLixpiCanvasSettings()
        this.appearance = this.baseAppearance
        applyWorkspaceCanvasTheme(this.pane, this.appearance)

        if (options.theme)
            this.releaseTheme = bindCanvasTheme(
                this.element,
                options.theme,
                this.updateTheme,
            )
    }

    updateConfiguration(
        configuration?: WorkspaceAgentConfigurationState,
        busy = false,
        message = '',
    ): void {
        this.configuration = configuration
        this.configurationBusy = busy
        this.configurationMessage = message
        this.presentOverview()
    }

    updateInventory(harnesses: AgentHarnessInventoryEntry[] | null): void {
        this.inventory = harnesses ?? []
        this.inventoryUnavailable = !harnesses
        this.inventoryLoaded = true
        this.presentOverview()
    }

    async refreshInventory(): Promise<void> {
        if (
            !this.options.readInventory
            || this.destroyed
        )
            return

        const request = ++this.inventoryRequest
        let inventory: AgentHarnessInventoryEntry[] | null = null

        try {
            inventory = await this.options.readInventory()
        } catch {
            // A failed read leaves connected account status unavailable until the next entry.
        }

        if (
            !this.destroyed
            && this.inventoryRequest === request
        )
            this.updateInventory(inventory)
    }

    private presentOverview(): void {
        if (
            this.destroyed
            || this.canvasFailed
        )
            return

        const sceneKey = this.options.workspaceId ?? 'workspace-agents-inventory'
        const sameScene = this.scene?.sceneKey === sceneKey
        this.setOverviewMessage(this.configurationMessage)
        const next = systemOverview(
            sceneKey,
            this.inventory,
            Boolean(this.options.readInventory) && !this.inventoryLoaded,
            this.inventoryUnavailable,
            this.configuration,
            this.configurationBusy,
        )
        const signature = JSON.stringify(next)

        if (this.signature === signature)
            return

        this.signature = signature

        if (!sameScene)
            this.cameraPlaced = false

        this.transitionOverview(next)

        if (
            !this.cameraPlaced
            && next.nodes.length
        )
            this.cameraPlaced = this.canvas?.fitToContent?.() ?? false
    }

    private setOverviewMessage(message: string): void {
        if (this.overviewStatus.textContent === message)
            return

        this.overviewStatus.textContent = message
        this.overviewStatus.hidden = !message
    }

    private transitionOverview(next: AgentsScene): void {
        const window = this.element.ownerDocument.defaultView
        const previous = this.scene
        const target = this.motion?.target
        const reduceMotion = window?.matchMedia('(prefers-reduced-motion: reduce)').matches

        if (
            this.motion
            && target?.sceneKey === next.sceneKey
            && !reduceMotion
            && target.nodes.length === next.nodes.length
            && target.nodes.every((node, index) => {
                const candidate = next.nodes[index]!

                return node.nodeId === candidate.nodeId && node.position.x === candidate.position.x && node.position.y === candidate.position.y
            })
        ) {
            this.motion.target = next

            return
        }

        this.cancelFrame()

        try {
            const lead = next.nodes.find(node => node.data.lead)?.nodeId
            const hadLead = previous?.nodes.some(node => node.data.lead)
            const positions = new Map(previous?.nodes.map(node => [node.nodeId, node.position]))
            const moving = next.nodes.some(node => {
                const current = positions.get(node.nodeId)

                return current && (node.position.x !== current.x || node.position.y !== current.y)
            })

            if (
                !window
                || reduceMotion
                || previous?.sceneKey !== next.sceneKey
                || !lead
                || !hadLead
                || !moving
            ) {
                this.renderOverview(next)

                return
            }

            const motion = { target: next }
            this.motion = motion
            let start: number | undefined
            const animate = (time: number): void => {
                if (this.motion !== motion)
                    return

                this.frame = undefined
                start ??= time
                const elapsed = Math.min((time - start) / leadTransitionMs, 1)
                const fraction = 1 - (1 - elapsed) ** 3
                const scene = motion.target

                try {
                    this.renderOverview(
                        elapsed === 1 ? scene : {
                            ...scene,
                            nodes: scene.nodes.map(node => {
                                const from = positions.get(node.nodeId)

                                return from ? {
                                    ...node,
                                    position: {
                                        x: from.x + (node.position.x - from.x) * fraction,
                                        y: from.y + (node.position.y - from.y) * fraction,
                                    },
                                } : node
                            }),
                        },
                    )

                    if (
                        elapsed < 1
                        && this.motion === motion
                    )
                        this.frame = window.requestAnimationFrame(animate)
                    else if (this.motion === motion)
                        this.motion = undefined
                } catch {
                    this.failCanvas()
                }
            }

            this.frame = window.requestAnimationFrame(animate)
        } catch {
            this.failCanvas()
        }
    }

    private renderOverview(scene: AgentsScene): void {
        this.scene = {
            ...scene,
            revision: String(++this.revision),
        }

        if (this.canvas)
            this.canvas.setScene(this.scene)
        else if (scene.nodes.length)
            this.mountCanvas(this.scene)
    }

    private cancelFrame(): void {
        this.motion = undefined

        if (this.frame !== undefined)
            this.element.ownerDocument.defaultView?.cancelAnimationFrame(this.frame)

        this.frame = undefined
    }

    update(state: WorkspaceAgentMonitorState): void {
        if (this.destroyed)
            return

        this.status.textContent = state.error ?? (state.loading ? 'Loading agent activity' : '')

        if (
            !state.loading
            && !state.sessions.length
            && !this.status.textContent
        )
            this.status.textContent = 'No agent activity yet.'

        if (this.canvasFailed) {
            this.status.textContent = canvasUnavailable

            return
        }

        this.graph = projectWorkspaceAgentsGraph(state)
        this.nativeActivity?.reconcile(this.graph.nodes)

        if (this.options.expandWorkflow) {
            const present = new Set(
                this.graph.nodes.map(node => node.id),
            )

            for (const id of this.knownNodes)
                if (!present.has(id)) {
                    this.expandedAgents.delete(id)
                    this.expandedWork.delete(id)
                }

            for (const node of this.graph.nodes)
                if (
                    !this.knownNodes.has(node.id)
                    && (node.kind === 'agent' || workspaceAgentGraphCanExpand(node))
                )
                    this.expansions(node).add(node.id)

            this.knownNodes = present
        }

        this.present()

        if (
            !state.loading
            && !this.cameraPlaced
            && this.scene?.nodes.length
        )
            this.cameraPlaced = this.canvas?.fitToContent?.() ?? false
    }

    private present(): void {
        const graph = visibleWorkspaceAgentsGraph(
            this.graph,
            this.expandedAgents,
            this.expandedWork,
        )
        const source = sceneFrom(
            graph,
            String(this.revision + 1),
            node => this.expansions(node).has(node.id),
        )
        const signature = JSON.stringify([graph, source.nodes.map(node => node.data.expanded)])

        if (signature === this.signature)
            return

        this.signature = signature
        this.revision++

        try {
            const topology = JSON.stringify([graph.nodes.map(node => node.id), graph.edges])

            if (
                this.scene
                && this.topology === topology
            ) {
                const nodes = new Map(
                    source.nodes.map(node => [node.nodeId, node.data]),
                )
                this.scene = {
                    ...this.scene,
                    revision: source.revision,
                    nodes: this.scene.nodes.map(
                        node => ({
                            ...node,
                            data: nodes.get(node.nodeId) ?? node.data,
                        }),
                    ),
                }
            } else {
                this.scene = this.placeNewNodes(
                    arrange(source),
                )
                this.topology = topology
            }

            if (this.canvas)
                this.canvas.setScene(this.scene)
            else
                this.mountCanvas(this.scene)
        } catch {
            this.failCanvas()
        }
    }

    private expansions(node: AgentsGraphNode): Set<string> {
        return node.kind === 'agent'
            || node.kind === 'harness'
            ? this.expandedAgents
            : this.expandedWork
    }

    private readonly selectNode = (id: string): void => {
        const node = this.scene?.nodes.find(item => item.nodeId === id)?.data

        if (node?.nativeObservation) {
            this.nativeActivity?.open(node)

            return
        }

        if (
            !node
            || !workspaceAgentGraphCanExpand(node)
        )
            return

        const expanded = this.expansions(node)

        if (!expanded.delete(id))
            expanded.add(id)

        this.present()
    }

    private readonly updateTheme = (theme: CanvasTheme): void => {
        this.appearance = resolveLixpiCanvasTheme(theme, this.baseAppearance)
        applyWorkspaceCanvasTheme(this.pane, this.appearance)
        this.canvas?.setConnectionSettings(this.appearance.connector)
    }

    private mountCanvas(scene: AgentsScene): void {
        const connector = this.appearance.connector
        const canvasOptions: CanvasOptions = {
            root: this.pane,
            renderRoot: this.renderRoot,
            overlayRoot: this.viewport,
            scene,
            registry: registry(this.selectNode, this.options),
            locked: this.options.overview,
            viewport: {
                x: 0,
                y: 0,
                zoom: 1,
            },
            fit: {
                padding: 64,
                maxZoom: 1,
            },
            visibilityMargin: 1200,
            prefetchBatchSize: 20,
            interaction: {
                viewport: workspaceCanvasViewportOptions(this.pane),
                marquee: {
                    borderColor: 'var(--selection-marquee-border-color)',
                    backgroundColor: 'var(--selection-marquee-background-color)',
                    radius: 8,
                },
            },
            connectors: {
                settings: connector,
                renderer: {
                    marker: createArrowRightMarker(),
                    zoomScaling: connector.scaling.zoomScaling,
                },
                markerBodyLengthFraction: arrowRightMarkerBodyLengthFraction,
                policy: { isNodeTarget: () => false },
            },
            scrollCapture: workspaceCanvasScrollCapture,
            onNodeClick: this.selectNode,
            onIntent: this.onIntent,
            onError: this.failCanvas,
        }
        const canvas = this.options.createCanvas?.(canvasOptions) ?? new CanvasController(canvasOptions)

        if (this.canvasFailed) {
            canvas.destroy()

            return
        }

        canvas.scene?.worldElement.classList.add('workspace-viewport')
        this.canvas = canvas
        void this.checkCanvas(canvas)
    }

    private placeNewNodes(scene: AgentsScene): AgentsScene {
        const planned = new Map(
            scene.nodes.map(node => [node.nodeId, node]),
        )
        const parents = new Map(
            scene.edges.filter(edge => edge.data.lineage).map(edge => [edge.target.nodeId, edge.source.nodeId]),
        )
        const occupied = scene.nodes.flatMap(node => {
            const geometry = this.geometry.get(node.nodeId)

            return geometry ? [{
                ...geometry.position,
                ...geometry.dimensions,
            }] : []
        })

        for (const node of [...scene.nodes].sort((left, right) => left.position.x - right.position.x)) {
            if (this.geometry.has(node.nodeId))
                continue

            const parentId = parents.get(node.nodeId)
            const parent = parentId ? this.geometry.get(parentId) : undefined
            const layoutParent = parentId ? planned.get(parentId) : undefined
            const position = parent
                && layoutParent
                ? {
                    x: parent.position.x + node.position.x - layoutParent.position.x,
                    y: parent.position.y + node.position.y - layoutParent.position.y,
                }
                : { ...node.position }

            while (occupied.some(
                bounds =>
                        rectanglesOverlap(
                            bounds,
                            {
                                ...position,
                                ...node.dimensions,
                            },
                        ),
            ))
                position.y += node.dimensions.height + 32

            this.geometry.set(
                node.nodeId,
                {
                    position,
                    dimensions: node.dimensions,
                },
            )
            occupied.push({
                ...position,
                ...node.dimensions,
            })
        }

        return this.withLocalGeometry(scene)
    }

    private async checkCanvas(canvas: AgentCanvas): Promise<void> {
        try {
            const ready = await canvas.ready

            if (
                !ready
                && this.canvas === canvas
            )
                this.failCanvas()
        } catch {
            if (this.canvas === canvas)
                this.failCanvas()
        }
    }

    private withLocalGeometry(scene: AgentsScene): AgentsScene {
        return {
            ...scene,
            nodes: scene.nodes.map(node => {
                const change = this.geometry.get(node.nodeId)

                return change ? {
                    ...node,
                    ...change,
                    ports: nodePorts(node.data, change.dimensions),
                } : node
            }),
        }
    }

    private readonly onIntent = (intent: CanvasIntent): void => {
        if (intent.kind === 'viewport')
            this.cameraPlaced = true

        if (
            intent.kind !== 'geometry'
            || !this.scene
            || intent.sceneKey !== this.scene.sceneKey
        )
            return

        for (const {
            nodeId,
            position,
            dimensions,
        } of intent.changes)
            this.geometry.set(
                nodeId,
                {
                    position,
                    dimensions,
                },
            )

        this.scene = this.withLocalGeometry({
            ...this.scene,
            revision: String(++this.revision),
        })
        this.canvas?.setScene(this.scene)
    }

    private readonly failCanvas = (): void => {
        if (
            this.canvasFailed
            || this.destroyed
        )
            return

        this.canvasFailed = true
        this.nativeActivity?.close()
        this.cancelFrame()
        const canvas = this.canvas
        this.canvas = undefined

        if (this.options.overview)
            this.setOverviewMessage(canvasUnavailable)
        else
            this.status.textContent = canvasUnavailable

        canvas?.destroy()
    }

    destroy(): void {
        this.destroyed = true
        this.cancelFrame()
        this.releaseTheme?.()
        this.nativeActivity?.close()
        this.canvas?.destroy()
        this.canvas = undefined
        this.element.remove()
    }
}
