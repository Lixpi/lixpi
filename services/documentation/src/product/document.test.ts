import {
    describe,
    expect,
    it,
} from 'vitest'
import {
    parseProductDiagram,
    renderProductDocument,
} from './document.ts'
import { productPages } from './catalog.ts'
import { arrangeProductDiagramScene } from './scene.ts'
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
        const result = renderProductDocument('[Architecture](./system-architecture.md#the-shared-work-record)')
        expect(result.document.content?.[0].content?.[0].marks).toEqual([{
            type: 'link',
            attrs: { href: '/product/system-architecture#the-shared-work-record' },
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
                sourceOffset: 2,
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
    it('has an architecture page and unique stable routes', () => {
        expect(productPages.some(page => page.slug === 'system-architecture')).toBe(true)
        expect(new Set(productPages.map(page => page.id)).size).toBe(productPages.length)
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
                expect(result.bounds.width).toBeGreaterThan(0)
                expect(result.bounds.height).toBeGreaterThan(0)
                expect(result.bounds.width).toBeLessThanOrEqual(1200)

                if (definition.nodes[0].position) {
                    const boxes = scene.nodes.map(node => ({
                        ...node.position,
                        ...node.dimensions,
                    }))

                    for (const [index, box] of boxes.entries()) {
                        for (const other of boxes.slice(index + 1))
                            expect(rectanglesOverlap(box, other)).toBe(false)

                        for (const { label } of definition.edges)
                            if (label)
                                expect(rectanglesOverlap(box, {
                                    ...label,
                                    height: 46,
                                }), `${definition.title}: ${label.text} overlaps node at ${box.x}, ${box.y}`).toBe(false)
                    }
                }
            }
        })
    }
})
