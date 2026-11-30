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
    visibleWorkspaceAgentsGraph,
    workspaceAgentGraphCanExpand,
} from './workspace-agents-graph-view.ts'

type AgentTraceNode = AgentsGraphNode & {
    relations: string[]
    expanded?: boolean
}
type AgentsScene = SceneSnapshot<AgentTraceNode, AgentsGraphEdge>
type AgentCanvas = Pick<CanvasController, 'ready' | 'setScene' | 'setConnectionSettings' | 'destroy'> & Partial<Pick<CanvasController, 'scene' | 'fitToContent'>>
type LocalGeometry = {
    position: CanvasEnginePoint
    dimensions: CanvasEngineSize
}

type WorkspaceAgentsCanvasOptions = {
    listModelProfiles?: (
        workspaceId: string,
        conversationAssetId: string,
        generation: number,
        cursor: string,
    ) => Promise<NonNullable<AgentTraceNode['modelConfiguration']>>
    selectModelConfiguration?: (
        workspaceId: string,
        conversationAssetId: string,
        generation: number,
        profileId?: string,
    ) => Promise<void>
    expandWorkflow?: boolean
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
const metrics = (node: AgentsGraphNode) => nodeMetrics[node.kind === 'harness'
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
}
const glyphFor = (node: AgentsGraphNode): string => node.kind === 'harness'
    || node.kind === 'agent'
    ? harnessGlyphs[node.harness ?? 'custom']
    : traceGlyphs[node.kind]

const nodePorts = (
    node: AgentsGraphNode,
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
    private previewAssetId?: string
    private releasePreview?: () => void
    private profileSelect?: HTMLSelectElement
    private profileFeedback?: HTMLElement
    private profileOptions = ''
    private profilePage?: {
        firstCursor: string
        catalogRevision?: number
        next?: string
        profiles: {
            id: string
            name: string
        }[]
    }
    private changingProfile = false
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
        this.element.addEventListener('keydown', event => {
            if (
                this.element.hasAttribute('aria-expanded')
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

    private renderProfile(data: AgentTraceNode): void {
        const config = data.modelConfiguration

        if (
            !config
            || !this.options.selectModelConfiguration
        ) {
            this.profileSelect?.remove()
            this.profileFeedback?.remove()
            this.profileSelect = undefined
            this.profileFeedback = undefined
            this.profileOptions = ''
            this.profilePage = undefined

            return
        }

        const document = this.element.ownerDocument

        if (!this.profileSelect) {
            const html = createDocumentHtml(document)
            this.profileSelect = html`
                <select
                    class="workspace-agents-model-profile"
                    aria-label="Model configuration profile"
                ></select>
            ` as HTMLSelectElement
            this.profileFeedback = html`<span role="status"></span>` as HTMLElement

            for (const name of ['pointerdown', 'click', 'keydown'])
                this.profileSelect.addEventListener(name, event => event.stopPropagation())

            this.profileSelect.addEventListener('change', this.changeProfile)
            this.element.append(this.profileSelect, this.profileFeedback)
        }

        if (
            !config.canSelect
            || this.profilePage?.firstCursor !== config.cursor
            || this.profilePage?.catalogRevision !== config.catalogRevision
        )
            this.profilePage = undefined

        const profiles = new Map(
            config.profiles.map(profile => [profile.id, profile]),
        )

        for (const profile of this.profilePage?.profiles ?? [])
            if (!profiles.has(profile.id))
                profiles.set(profile.id, profile)

        const next = this.profilePage ? this.profilePage.next : config.cursor
        const options = JSON.stringify([[...profiles.values()], config.activeProfileId, config.selectedProfileId, next])

        if (options !== this.profileOptions) {
            this.profileOptions = options
            const active = config.profiles.find(profile => profile.id === config.activeProfileId)
            const defaultName = !config.selectedProfileId
                && active
                ? `Account default (${  active.name  })`
                : 'Account default'
            const choices = [{
                id: '',
                name: defaultName,
            }, ...profiles.values()]

            if (
                next
                && this.options.listModelProfiles
            )
                choices.push({
                    id: '/more',
                    name: 'Load more profiles…',
                })

            this.profileSelect.replaceChildren(
                ...choices.map(profile => {
                    const option = document.createElement('option')
                    option.value = profile.id
                    option.textContent = profile.name

                    return option
                }),
            )
        }

        if (!this.changingProfile)
            this.profileSelect.value = config.selectedProfileId ?? ''

        this.profileSelect.disabled = this.changingProfile || !config.canSelect
    }

    private changeProfile = async (): Promise<void> => {
        const data = this.data
        const select = this.profileSelect
        const feedback = this.profileFeedback

        if (
            !data?.workspaceId
            || !data.conversationAssetId
            || data.sessionGeneration === undefined
            || !data.modelConfiguration?.canSelect
            || !select
            || !feedback
            || this.changingProfile
            || !this.options.selectModelConfiguration
        )
            return

        this.changingProfile = true
        select.disabled = true
        feedback.textContent = ''

        try {
            if (select.value === '/more') {
                const firstCursor = data.modelConfiguration.cursor
                const cursor = this.profilePage ? this.profilePage.next : firstCursor

                if (
                    firstCursor
                    && cursor
                    && this.options.listModelProfiles
                ) {
                    const page = await this.options.listModelProfiles(
                        data.workspaceId,
                        data.conversationAssetId,
                        data.sessionGeneration,
                        cursor,
                    )

                    if (
                        this.data?.workspaceId === data.workspaceId
                        && this.data.conversationAssetId === data.conversationAssetId
                        && this.data.sessionGeneration === data.sessionGeneration
                        && this.data.modelConfiguration?.canSelect
                        && this.data.modelConfiguration.cursor === firstCursor
                    ) {
                        const currentRevision = this.data.modelConfiguration.catalogRevision
                        this.profilePage = page.catalogRevision === currentRevision
                            ? {
                                firstCursor,
                                catalogRevision: currentRevision,
                                next: page.cursor,
                                profiles: [...(this.profilePage?.profiles ?? []), ...page.profiles],
                            }
                            : undefined
                    }
                }
            } else
                await this.options.selectModelConfiguration(
                    data.workspaceId,
                    data.conversationAssetId,
                    data.sessionGeneration,
                    select.value || undefined,
                )
        } catch (error) {
            feedback.textContent = error instanceof Error ? error.message : 'The model profile could not be changed.'
        } finally {
            this.changingProfile = false

            if (this.data)
                this.renderProfile(this.data)
        }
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
        const state = data.kind === 'harness'
            && data.harness !== 'lixpi'
            && data.connected
            && data.state === 'idle'
            ? 'Connected · Idle'
            : agentsGraphStateLabel(data.state ?? data.kind)
        this.label.textContent = data.label
        this.state.textContent = state
        this.detail.textContent = isActor ? '' : (data.detail ?? '')
        this.detail.hidden = !this.detail.textContent
        const description = [data.detail, ...(data.history ?? []), ...data.relations].filter(Boolean).join(' · ')
        this.element.title = [data.label, state, description].filter(Boolean).join('\n')
        this.element.setAttribute('aria-label', `${data.label}, ${state}`)
        this.element.setAttribute('aria-description', description)
        this.element.style.setProperty('--workspace-agent-symbol-size', `${metrics(data).symbol}px`)
        this.element.dataset.kind = data.kind
        this.element.dataset.harness = data.harness ?? ''
        this.element.dataset.state = data.state ?? ''

        if (data.expanded !== undefined) {
            this.element.setAttribute('role', 'button')
            this.element.tabIndex = 0
            this.element.setAttribute(
                'aria-expanded',
                String(data.expanded),
            )
        } else {
            this.element.removeAttribute('role')
            this.element.removeAttribute('tabindex')
            this.element.removeAttribute('aria-expanded')
        }
    }

    setGeometry = (): void => {}
    setSelected = (selected: boolean): void => void this.element.classList.toggle('workspace-agents-node-selected', selected)
    setVisible = (visible: boolean): void => void (this.element.hidden = !visible)
    destroy = (): void => {
        this.data = undefined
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

export class WorkspaceAgentsCanvas {
    readonly element: HTMLElement
    private readonly pane: HTMLElement
    private readonly renderRoot: HTMLElement
    private readonly viewport: HTMLElement
    private readonly status: HTMLElement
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

    constructor(
        document: Document,
        private readonly options: WorkspaceAgentsCanvasOptions,
    ) {
        const html = createDocumentHtml(document)
        this.status = html`
            <p
                class="workspace-agents-announcement"
                role="status"
            ></p>
        ` as HTMLElement
        this.renderRoot = html`<div class="workspace-canvas-media-layer workspace-agents-render-root"></div>` as HTMLElement
        this.viewport = html`<div class="workspace-viewport-mount"></div>` as HTMLElement
        this.pane = html`
            <div
                class="workspace-pane"
                aria-label="Agent activity graph"
            >
                ${this.renderRoot}
                ${this.viewport}
                ${this.status}
            </div>
        ` as HTMLElement
        this.element = html`<div class="workspace-canvas">${this.pane}</div>` as HTMLElement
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

    update(state: WorkspaceAgentMonitorState): void {
        if (this.destroyed)
            return

        this.status.textContent = this.canvasFailed ? canvasUnavailable : (state.error ?? (state.loading ? 'Loading agent activity' : ''))

        if (this.canvasFailed)
            return

        this.graph = projectWorkspaceAgentsGraph(state)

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
        const canvas = this.canvas
        this.canvas = undefined
        this.status.textContent = canvasUnavailable
        canvas?.destroy()
    }

    destroy(): void {
        this.destroyed = true
        this.releaseTheme?.()
        this.canvas?.destroy()
        this.canvas = undefined
        this.element.remove()
    }
}
