import {
    CanvasController,
    Lifetime,
    NodeRegistry,
} from '@lixpi/canvas-engine/frontend/runtime'
import {
    applyNodeGeometry,
    createCanvasSidePorts,
    type CanvasIntent,
    type EngineNode,
    type SceneSnapshot,
} from '@lixpi/canvas-engine/shared'
import {
    createServiceNodeRegistration,
    serviceNodeDimensions,
    type ServiceCardData,
    type ServiceCardAppearance,
} from '@lixpi/canvas-components/nodes/service'
import { canvasThemeConnectorSettings } from '@lixpi/canvas-components/theme'
import {
    createArrowRightMarker,
    arrowRightMarkerBodyLengthFraction,
} from '@lixpi/ui-kit/svg'
import { ExampleFrame } from './example-frame.ts'

export class ServiceNodeExample {
    private readonly lifetime = new Lifetime()
    readonly frame: ExampleFrame
    readonly canvas: CanvasController
    private nodes: EngineNode<ServiceCardData>[]
    private revision = 0
    private radius = 12
    private border = true
    private showMetadata = false
    private appearance: ServiceCardAppearance = {}

    constructor(host: HTMLElement) {
        try {
            this.frame = new ExampleFrame(
                host,
                'Drag or resize either service. The connector follows the visible frame. You can adjust the type and artwork or show additional metadata beneath the explanation.',
            )
            this.lifetime.own(() => this.frame.destroy())
            const runtime = window as Window & { LIXPI_SHAPES_BASE_URL?: string }
            const endpoint = new URL(runtime.LIXPI_SHAPES_BASE_URL ?? '/shape-library/', window.location.href)

            if (!endpoint.pathname.endsWith('/'))
                endpoint.pathname += '/'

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
            this.nodes = data.map(
                (content, index) => ({
                    nodeId: `service-${index}`,
                    type: 'service-node',
                    data: content,
                    position: {
                        x: 80 + index * 440,
                        y: 100,
                    },
                    dimensions: { ...serviceNodeDimensions },
                    ports: createCanvasSidePorts(serviceNodeDimensions),
                }),
            )
            this.canvas = new CanvasController({
                root: this.frame.stage,
                registry: new NodeRegistry().register(
                    createServiceNodeRegistration<ServiceCardData>({
                        getContent: node => ({
                            ...node.data,
                            metadata: this.showMetadata ? node.data.metadata : [],
                        }),
                        getContentAppearance: () => this.appearance,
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
                ['iconSize', 'Artwork size', 40],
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
                    "import { createServiceNodeRegistration } from '@lixpi/canvas-components/nodes/service'",
                    "import '@lixpi/canvas-components/styles/basic-node'",
                    "import '@lixpi/canvas-components/styles/service-node'",
                    '',
                    'const registration = createServiceNodeRegistration({',
                    '    getContent: node => node.data,',
                    `    getContentAppearance: () => (${JSON.stringify(this.appearance)}),`,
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

            return {
                ...updated,
                ports: createCanvasSidePorts(updated.dimensions),
            }
        })
        this.refresh()
    }

    destroy(): void {
        this.lifetime.destroy()
    }
}
