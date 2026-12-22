import {
    CanvasController,
    Lifetime,
    NodeRegistry,
} from '@lixpi/canvas-engine/frontend/runtime'
import {
    applyNodeGeometry,
    type CanvasIntent,
    type EngineNode,
    type SceneSnapshot,
} from '@lixpi/canvas-engine/shared'
import {
    createCompositionNodeRegistration,
    layoutServiceNodes,
} from '@lixpi/canvas-components/nodes/service'
import {
    compositionPinKey,
    type CompositionAppearance,
    type CompositionArtworkValue,
    type CompositionFact,
    type CompositionTextValue,
} from '@lixpi/svg-shapes-library/compositions'
import {
    type CompositionGraph,
} from '@lixpi/svg-shapes-library/composition-graph'
import {
    documentationShapeClient,
    documentationCompositionHost,
    serviceCardPin,
} from '../shapes/compositions.ts'
import { canvasThemeConnectorSettings } from '@lixpi/canvas-components/theme'
import {
    createArrowRightMarker,
    arrowRightMarkerBodyLengthFraction,
} from '@lixpi/ui-kit/svg'
import { ExampleFrame } from './example-frame.ts'

type ServiceCardData = {
    title: string
    subtitle?: string
    description?: CompositionTextValue
    icon?: CompositionArtworkValue
    metadata?: CompositionFact[]
}

export class ServiceNodeExample {
    private readonly lifetime = new Lifetime()
    readonly frame: ExampleFrame
    readonly canvas: CanvasController
    private nodes: EngineNode<ServiceCardData>[]
    private revision = 0
    private heights: ReadonlyMap<string, number> = new Map()
    private readonly resizedHeights = new Map<string, number>()
    private radius = 12
    private border = true
    private showMetadata = false
    private appearance: CompositionAppearance = {}

    constructor(host: HTMLElement) {
        try {
            this.frame = new ExampleFrame(
                host,
                'Drag or resize either service. The connector follows the visible frame. You can adjust the type and artwork or show additional metadata beneath the explanation.',
            )
            this.lifetime.own(() => this.frame.destroy())
            const client = documentationShapeClient()
            const endpoint = client.baseUrl
            const request = new AbortController()
            this.lifetime.own(() => request.abort())
            let graph: CompositionGraph | undefined

            const data: ServiceCardData[] = [
                {
                    title: 'Application API',
                    subtitle: 'AWS · ECS / Fargate',
                    description: ['The API checks access ', { strong: 'for each operation' }, ' before saving changes.'],
                    icon: { url: new URL('assets/cloud/aws/architecture-service-icons/containers/arch_aws-fargate_64.svg', endpoint).href },
                    metadata: [{
                        label: 'Placement',
                        value: 'Private subnet',
                    }, {
                        label: 'Owns',
                        value: 'Records + checkpoints',
                    }],
                },
                {
                    title: 'DynamoDB',
                    subtitle: 'AWS · DynamoDB',
                    description: ['DynamoDB keeps application records and the model catalog in ', { strong: 'separate tables' }, '.'],
                    icon: { url: new URL('assets/cloud/aws/architecture-service-icons/database/arch_amazon-dynamodb_64.svg', endpoint).href },
                    metadata: [{
                        label: 'Data',
                        value: 'Metadata + references',
                    }, {
                        label: 'Writers',
                        value: 'API + model registry',
                    }],
                },
            ]
            const frames = layoutServiceNodes(
                data.map(
                    (_, column) => ({
                        id: `service-${column}`,
                        grid: {
                            column,
                            row: 0,
                        },
                    }),
                ),
            )
            this.nodes = data.map(
                (content, index) => ({
                    nodeId: `service-${index}`,
                    type: 'service-node',
                    data: content,
                    ...frames.get(`service-${index}`)!,
                }),
            )
            this.canvas = new CanvasController({
                root: this.frame.stage,
                registry: new NodeRegistry().register(
                    createCompositionNodeRegistration<ServiceCardData>({
                        type: 'service-node',
                        host: documentationCompositionHost(client, () => graph),
                        onHeightsChange: heights => {
                            this.heights = heights
                            this.refresh()
                        },
                        getContent: node => ({
                            manifest: graph?.manifests.get(
                                compositionPinKey(serviceCardPin),
                            ),
                            configuration: Object.fromEntries(
                                Object.entries({
                                    ...node.data,
                                    metadata: this.showMetadata ? node.data.metadata : [],
                                    appearance: this.appearance,
                                }).filter(([, value]) => value !== undefined),
                            ),
                        }),
                        getAppearance: () => ({
                            radius: this.radius,
                            ...(!this.border ? { border: null } : {}),
                        }),
                    }),
                ),
                scene: this.scene(),
                viewport: {
                    x: 0,
                    y: 0,
                    zoom: 1,
                },
                connectors: {
                    settings: canvasThemeConnectorSettings(this.frame.theme.value),
                    renderer: { marker: createArrowRightMarker() },
                    markerBodyLengthFraction: arrowRightMarkerBodyLengthFraction,
                },
                interaction: {},
                autoFit: true,
                onIntent: this.handleIntent,
                onError: this.frame.error,
            })
            this.lifetime.own(() => this.canvas.destroy())
            void (async () => {
                try {
                    graph = await client.resolveComposition(serviceCardPin, request.signal)

                    if (!request.signal.aborted)
                        this.refresh()
                } catch (error) {
                    if (!request.signal.aborted)
                        this.frame.error(error)
                }
            })()
            this.frame.attachCanvas(this.canvas)
            this.frame.onThemeChange(
                theme => this.canvas.setConnectionSettings(
                    canvasThemeConnectorSettings(theme),
                ),
            )
            this.frame.text(
                'Service title',
                data[0].title,
                title => {
                    this.nodes[0] = {
                        ...this.nodes[0],
                        data: {
                            ...this.nodes[0].data,
                            title,
                        },
                    }
                    this.refresh()
                },
            )

            const styles = getComputedStyle(this.frame.stage)

            for (const [key, label, initial] of [
                ['iconSize', 'Artwork size', 34],
                ['titleSize', 'Title size', Number.parseFloat(
                    styles.getPropertyValue('--web-client-font-heading'),
                )],
                ['bodySize', 'Description size', Number.parseFloat(
                    styles.getPropertyValue('--web-client-font-body'),
                )],
                ['metadataSize', 'Metadata size', Number.parseFloat(
                    styles.getPropertyValue('--web-client-font-small'),
                )],
            ] as const)
                this.frame.number(
                    label,
                    { value: initial },
                    value => {
                        if (
                            !Number.isFinite(value)
                            || value <= 0
                        )
                            throw new Error('Size must be positive')

                        this.appearance = {
                            ...this.appearance,
                            [key]: value,
                        }
                        this.refresh()
                    },
                )

            this.frame.number(
                'Corner radius',
                { value: this.radius },
                value => {
                    if (
                        !Number.isFinite(value)
                        || value < 0
                    )
                        throw new Error('Radius must be nonnegative')

                    this.radius = value
                    this.refresh()
                },
            )
            this.frame.toggle(
                'Border',
                this.border,
                value => {
                    this.border = value
                    this.refresh()
                },
            )
            this.frame.toggle(
                'Metadata',
                this.showMetadata,
                value => {
                    this.showMetadata = value
                    this.refresh()
                },
            )
            this.frame.code(
                () => [
                    "import { createCompositionNodeRegistration } from '@lixpi/canvas-components/nodes/service'",
                    "import '@lixpi/canvas-components/styles/basic-node'",
                    "import '@lixpi/canvas-components/styles/composition'",
                    '',
                    'const registration = createCompositionNodeRegistration({',
                    '    getContent: node => ({ manifest, configuration: node.data }),',
                    '    onHeightsChange: heights => refreshScene(heights),',
                    `    getAppearance: () => (${JSON.stringify({
                        radius: this.radius,
                        ...(!this.border ? { border: null } : {}),
                    })}),`,
                    '})',
                    '',
                    `const data = ${JSON.stringify(
                        {
                            ...this.nodes[0].data,
                            metadata: this.showMetadata ? this.nodes[0].data.metadata : [],
                        },
                        null,
                        4,
                    )}`,
                ].join('\n'),
            )
        } catch (error) {
            this.lifetime.destroy()

            throw error
        }
    }

    private scene(): SceneSnapshot {
        const frames = layoutServiceNodes(
            this.nodes.map(
                node => ({
                    id: node.nodeId,
                    position: node.position,
                    width: node.dimensions.width,
                    minimumHeight: this.resizedHeights.get(node.nodeId),
                }),
            ),
            this.heights,
        )
        this.nodes = this.nodes.map(
            node => ({
                ...node,
                ...frames.get(node.nodeId)!,
            }),
        )

        return {
            sceneKey: 'documentation-service-nodes',
            revision: String(++this.revision),
            nodes: this.nodes,
            edges: [{
                edgeId: 'records',
                source: {
                    nodeId: 'service-0',
                    portId: 'right',
                },
                target: {
                    nodeId: 'service-1',
                    portId: 'left',
                },
                path: 'orthogonal',
            }],
        }
    }

    private refresh(): void {
        this.canvas.setScene(
            this.scene(),
        )
        this.frame.refreshCode()
    }

    private handleIntent = (intent: CanvasIntent): void => {
        if (intent.kind !== 'geometry')
            return

        const changes = new Map(
            intent.changes.map(change => [change.nodeId, change]),
        )
        this.nodes = this.nodes.map(node => {
            const change = changes.get(node.nodeId)

            if (!change)
                return node

            const updated = applyNodeGeometry(node, change).node as EngineNode<ServiceCardData>

            if (updated.dimensions.height !== node.dimensions.height)
                this.resizedHeights.set(node.nodeId, updated.dimensions.height)

            return updated
        })
        this.refresh()
    }

    destroy(): void {
        this.lifetime.destroy()
    }
}
