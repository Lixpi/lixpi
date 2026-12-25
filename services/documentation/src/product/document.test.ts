import {
    describe,
    expect,
    it,
} from 'vitest'
import {
    parseProductDiagram,
    renderProductDocument,
    serviceDescription,
} from './document.ts'
import { productPages } from './catalog.ts'
import { arrangeProductDiagramScene } from './scene.ts'
import {
    serviceCardDimensions,
    serviceCardGap,
    serviceCardPosition,
} from './service-layout.ts'
import {
    PRODUCT_DOCUMENT_KIND,
    productDocumentRegistry,
} from './schema.ts'
import {
    validateScene,
    rectanglesOverlap,
} from '@lixpi/canvas-engine/shared'

const diagram = {
    title: 'A request',
    description: 'From intent to admitted work.',
    nodes: [
        {
            id: 'request',
            title: 'Request',
            summary: 'Intent',
            detail: 'The person asks for work.',
        },
        {
            id: 'api',
            title: 'API',
            summary: 'Authority',
            detail: 'The API authorizes that work.',
        },
    ],
    edges: [{
        source: 'request',
        target: 'api',
        kind: 'forward',
    }],
    columns: [['request'], ['api']],
}

// =============================================================================
// Markdown and diagram authoring contracts
// =============================================================================

describe('Product Markdown', () => {
    it('allows service explanations with inline emphasis and no metadata rows', () => {
        const summary = 'An **embedded verifier** admits clients. **JetStream** stores the data.'
        const definition = parseProductDiagram(JSON.stringify({
            ...diagram,
            nodes: [{
                ...diagram.nodes[0],
                summary,
                service: { provider: 'NATS' },
            }, diagram.nodes[1]],
        }))
        expect(serviceDescription(definition.nodes[0].summary)).toEqual([
            'An ', { strong: 'embedded verifier' }, ' admits clients. ', { strong: 'JetStream' }, ' stores the data.',
        ])
        const literal = '<b>text</b> and [a link](https://example.com)'
        expect(serviceDescription(literal).join('')).toBe(literal)
    })

    it('renders ordinary Markdown around an embedded native canvas', () => {
        const result = renderProductDocument(`# Guide\n\nA **shared** record.\n\n\`\`\`lixpi-canvas\n${JSON.stringify(diagram)}\n\`\`\`\n\n## Read the result\n\n- Inspect\n- Continue`)
        expect(result.document.content?.[1].content).toContainEqual({
            type: 'text',
            text: 'shared',
            marks: [{ type: 'strong' }],
        })
        expect(result.document.content?.[2]).toEqual({
            type: 'embedded_content',
            attrs: {
                kind: 'canvas',
                data: diagram,
            },
        })
        const parsed = productDocumentRegistry.parse(PRODUCT_DOCUMENT_KIND, result.document)
        expect(parsed.textContent).toContain('Continue')
        expect(result.diagrams).toEqual([diagram])
        expect(result.headings).toEqual([{
            id: 'read-the-result',
            title: 'Read the result',
        }])
    })

    it('keeps ordinary code fences and disambiguates repeated headings', () => {
        const result = renderProductDocument('## State\n\n```ts\nconst x = 1\n```\n\n## State')
        expect(result.document.content?.[1]).toEqual({
            type: 'code_block',
            content: [{
                type: 'text',
                text: 'const x = 1',
            }],
        })
        expect(result.headings.map(heading => heading.id)).toEqual(['state', 'state-2'])
        expect(result.diagrams).toEqual([])
    })

    it('routes sibling Markdown links and retains section anchors', () => {
        const result = renderProductDocument('[Architecture](./system-architecture.md#the-service-network)')
        expect(result.document.content?.[0].content?.[0].marks).toEqual([{
            type: 'link',
            attrs: { href: '/product/system-architecture#the-service-network' },
        }])
    })

    it('does not execute raw HTML or unsafe Markdown links', () => {
        const result = renderProductDocument('<script>alert(1)</script>\n\n[bad](javascript:alert)\n\n[good](https://example.com)\n\n![image](https://example.com/x.png)')
        const parsed = productDocumentRegistry.parse(PRODUCT_DOCUMENT_KIND, result.document)
        const links: string[] = []
        parsed.descendants(node => {
            expect(node.type.name).not.toBe('image')

            for (const mark of node.marks)
                if (mark.type.name === 'link')
                    links.push(mark.attrs.href)
        })
        expect(parsed.textContent).toContain('<script>alert(1)</script>')
        expect(links).toEqual(['https://example.com'])
    })

    it.each([
        {
            ...diagram,
            nodes: [{
                ...diagram.nodes[0],
                service: {
                    provider: 'Service',
                    metadata: 'invalid',
                },
            }, diagram.nodes[1]],
        },
        {
            ...diagram,
            nodes: [{
                ...diagram.nodes[0],
                service: {
                    provider: 'AWS',
                    metadata: [{
                        label: 'Placement',
                        value: '',
                    }],
                },
            }, diagram.nodes[1]],
        },
        {
            ...diagram,
            nodes: [{
                ...diagram.nodes[0],
                icon: 'invented-fallback',
            }, diagram.nodes[1]],
        },
        {
            ...diagram,
            nodes: [...diagram.nodes, diagram.nodes[0]],
        },
        {
            ...diagram,
            columns: [['request']],
        },
        {
            ...diagram,
            columns: [['request'], ['request', 'api']],
        },
        {
            ...diagram,
            edges: [{
                source: 'request',
                target: 'missing',
                kind: 'forward',
            }],
        },
        {
            ...diagram,
            edges: [{
                source: 'request',
                target: 'api',
                kind: 'forward',
                label: {
                    text: 'Request',
                    x: 20,
                    y: 40,
                    width: 80,
                },
            }],
        },
        {
            ...diagram,
            edges: [{
                source: 'request',
                target: 'api',
                kind: 'unknown',
            }],
        },
        {
            ...diagram,
            edges: [{
                source: 'request',
                target: 'api',
                kind: 'forward',
                bendPoints: [{
                    x: 20,
                    y: 'invalid',
                }],
            }],
        },
    ])('rejects malformed graph identities or layout membership', invalid => void expect(() => parseProductDiagram(JSON.stringify(invalid))).toThrow())
})

// =============================================================================
// All authored pages use the real native graph layout and scene validator
// =============================================================================

describe('Product content', () => {
    it('opens with system architecture and exposes each domain on its own route', () => {
        expect(productPages[0].slug).toBe('system-architecture')
        expect(productPages.map(page => page.slug)).toEqual(expect.arrayContaining([
            'prosemirror-transactions',
            'agent-orchestration',
            'agent-harnesses',
            'agent-swarms',
            'capabilities',
        ]))
        expect(new Set(productPages.map(page => page.id)).size).toBe(productPages.length)
    })

    it('fits wrapped content and repositions neighboring rows and ports when a card shrinks', () => {
        const page = productPages.find(item => item.slug === 'prosemirror-transactions')!
        const { diagrams } = renderProductDocument(page.markdown)
        const projection = diagrams.find(item => item.nodes.some(node => node.id === 'project'))!
        const layout = (height: number) => {
            const heights = new Map(projection.nodes.map(node => [node.id, node.id === 'project' ? height : 102]))
            const {
                scene,
                bounds,
            } = arrangeProductDiagramScene(projection, page.id, undefined, heights)
            const engine = scene.nodes.find(node => node.nodeId === 'project')!
            const neighbor = scene.nodes.find(node => node.nodeId === 'output')!
            const next = scene.nodes.find(node => node.nodeId === 'commit')!

            expect(engine.dimensions.height).toBe(height)
            expect(neighbor.dimensions.height).toBe(102)
            expect(engine.position.y + height / 2).toBe(neighbor.position.y + neighbor.dimensions.height / 2)
            expect(next.position.y - engine.position.y - height).toBe(serviceCardGap.row)
            expect(engine.ports.find(port => port.id === 'bottom')?.anchor).toMatchObject({ y: height })
            expect(() => validateScene(scene)).not.toThrow()

            return bounds.height
        }

        expect(layout(169) - layout(107)).toBe(62)
    })

    it('routes the three reviews into separate sides of the swarm synthesis task', () => {
        const page = productPages.find(item => item.slug === 'agent-swarms')!
        const { diagrams } = renderProductDocument(page.markdown)
        const investigation = diagrams.find(item => item.nodes.some(node => node.id === 'reports'))!
        const { scene } = arrangeProductDiagramScene(investigation, page.id)
        const reports = scene.edges.filter(edge => edge.target.nodeId === 'reports')

        expect(Object.fromEntries(reports.map(edge => [
            edge.source.nodeId,
            edge.target.portId,
        ]))).toEqual({
            lixpi: 'top',
            claude: 'left',
            codex: 'bottom',
        })
    })

    it('resolves links to product pages and headings in the rendered documents', () => {
        const destinations = new Set<string>()
        const links = new Map<string, string>()

        for (const page of productPages) {
            const path = `/product/${page.slug}`
            destinations.add(path)
            const { document } = renderProductDocument(page.markdown)
            const parsed = productDocumentRegistry.parse(PRODUCT_DOCUMENT_KIND, document)
            parsed.descendants(node => {
                if (node.type.name === 'heading')
                    destinations.add(`${path}#${node.attrs.id}`)

                for (const mark of node.marks) {
                    if (mark.type.name !== 'link')
                        continue

                    const href: string = mark.attrs.href

                    if (
                        href.startsWith('/product/')
                        || href.startsWith('#')
                    )
                        links.set(href.startsWith('#') ? `${path}${href}` : href, path)
                }
            })
        }

        for (const [href, source] of links)
            expect(destinations.has(href), `${source} links to missing destination ${href}`).toBe(true)
    })

    for (const page of productPages) {
        it(`renders and lays out every diagram in ${page.title}`, () => {
            const document = renderProductDocument(page.markdown)
            expect(document.headings.length).toBeGreaterThan(0)

            for (const definition of document.diagrams) {
                const result = arrangeProductDiagramScene(definition, page.id)
                const { scene } = result
                expect(() => validateScene(result.scene)).not.toThrow()
                expect(result.scene.nodes).toHaveLength(definition.nodes.length)
                expect(result.scene.edges).toHaveLength(definition.edges.length)
                expect(result.scene.edges.every(edge => edge.path === 'orthogonal')).toBe(true)
                expect(scene.edges.map(edge => edge.label)).toEqual(definition.edges.map(edge => edge.label))
                expect(result.bounds.width).toBeGreaterThan(0)
                expect(result.bounds.height).toBeGreaterThan(0)
                expect(result.bounds.width).toBeLessThanOrEqual(1200)

                for (const node of scene.nodes) {
                    if (!node.data.service)
                        continue

                    expect(node.data.dimensions).toBeUndefined()
                    expect(node.dimensions).toEqual(serviceCardDimensions)
                    expect(node.position).toEqual(serviceCardPosition(node.data.grid!))
                }

                if (
                    definition.nodes[0].position
                    || definition.nodes[0].grid
                ) {
                    const boxes = scene.nodes.map(node => ({
                        ...node.position,
                        ...node.dimensions,
                    }))

                    for (const [index, box] of boxes.entries()) {
                        for (const other of boxes.slice(index + 1))
                            expect(rectanglesOverlap(box, other)).toBe(false)
                    }
                }
            }
        })
    }
})
