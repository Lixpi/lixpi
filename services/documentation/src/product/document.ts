import {
    Marked,
    type Token,
} from 'marked'
import {
    PRODUCT_DOCUMENT_KIND,
    productDocumentRegistry,
} from './schema.ts'

export type ProductDiagramNode = {
    id: string
    title: string
    summary: string
    shapeId?: string
    icon?: 'lixpi' | 'code'
    service?: {
        provider: string
        metadata: {
            label: string
            value: string
        }[]
    }
    detail: string
    position?: {
        x: number
        y: number
    }
    dimensions?: {
        width: number
        height: number
    }
}

export type ProductDiagram = {
    title: string
    description: string
    nodes: ProductDiagramNode[]
    edges: {
        source: string
        target: string
        kind: 'forward' | 'relation' | 'feedback'
        sourcePort?: 'left' | 'right' | 'top' | 'bottom'
        targetPort?: 'left' | 'right' | 'top' | 'bottom'
        sourceOffset?: number
        targetOffset?: number
        bidirectional?: boolean
        bendPoints?: {
            x: number
            y: number
        }[]
        label?: {
            text: string
            x: number
            y: number
            width: number
        }
    }[]
    columns: string[][]
}

type ProductContentNode = {
    type: string
    text?: string
    attrs?: Record<string, unknown>
    content?: ProductContentNode[]
    marks?: {
        type: string
        attrs?: Record<string, unknown>
    }[]
}

export type ProductDocument = {
    document: ProductContentNode
    diagrams: ProductDiagram[]
    headings: {
        id: string
        title: string
    }[]
}

const record = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value)

const text = (value: unknown): value is string => typeof value === 'string' && value.trim().length > 0

const point = (value: unknown): value is Record<string, unknown> & {
    x: number
    y: number
} => record(value) && Number.isFinite(value.x) && Number.isFinite(value.y)

const size = (value: unknown): boolean =>
    record(value) && Number.isFinite(value.width) && Number(value.width) > 0 && Number.isFinite(value.height) && Number(value.height) > 0

// Fences contain data only. Validate identities and complete layout membership
// before handing any scene to the canvas engine.
export const parseProductDiagram = (source: string): ProductDiagram => {
    const value: unknown = JSON.parse(source)

    if (
        !record(value)
        || !text(value.title)
        || !text(value.description)
    )
        throw new Error('A lixpi-canvas block needs a title and description')

    if (
        !Array.isArray(value.nodes)
        || !value.nodes.length
    )
        throw new Error(`${value.title}: nodes must be a nonempty array`)

    const ids = new Set<string>()

    for (const node of value.nodes) {
        if (
            !record(node)
            || !text(node.id)
            || !text(node.title)
            || (node.shapeId !== undefined && (typeof node.shapeId !== 'string' || !/^(?:[a-z0-9][a-z0-9._-]*\/){3,}[a-z0-9][a-z0-9._-]*$/.test(node.shapeId)))
            || !text(node.summary)
            || !text(node.detail)
            || (node.icon !== undefined && !['lixpi', 'code'].includes(
                String(node.icon),
            ))
            || (node.service !== undefined && (!record(node.service) || !text(node.service.provider) || !Array.isArray(node.service.metadata) || !node.service.metadata
                .every(fact => record(fact) && text(fact.label) && text(fact.value))))
            || (node.position !== undefined && !point(node.position))
            || (node.dimensions !== undefined && !size(node.dimensions))
        )
            throw new Error(`${value.title}: each node needs id, title, summary and detail`)

        if (ids.has(node.id))
            throw new Error(`${value.title}: duplicate node ${node.id}`)

        ids.add(node.id)
    }

    if (
        value.nodes.some(node => node.position !== undefined)
        && !value.nodes.every(node => point(node.position))
    )
        throw new Error(`${value.title}: a positioned diagram needs a position for every node`)

    if (!Array.isArray(value.edges))
        throw new Error(`${value.title}: edges must be an array`)

    for (const edge of value.edges) {
        if (
            !record(edge)
            || !text(edge.source)
            || !text(edge.target)
            || !ids.has(edge.source)
            || !ids.has(edge.target)
        )
            throw new Error(`${value.title}: an edge references an unknown node`)

        if (!['forward', 'relation', 'feedback'].includes(
            String(edge.kind),
        ))
            throw new Error(`${value.title}: an edge needs a forward, relation or feedback kind`)

        for (const port of [edge.sourcePort, edge.targetPort])
            if (
                port !== undefined
                && !['left', 'right', 'top', 'bottom'].includes(
                    String(port),
                )
            )
                throw new Error(`${value.title}: invalid connection port`)

        for (const offset of [edge.sourceOffset, edge.targetOffset])
            if (
                offset !== undefined
                && (typeof offset !== 'number' || !Number.isFinite(offset) || offset < 0 || offset > 1)
            )
                throw new Error(`${value.title}: connection offsets must be between zero and one`)

        if (
            edge.bidirectional !== undefined
            && typeof edge.bidirectional !== 'boolean'
        )
            throw new Error(`${value.title}: bidirectional must be a boolean`)

        if (
            edge.bendPoints !== undefined
            && (!Array.isArray(edge.bendPoints) || !edge.bendPoints.every(point))
        )
            throw new Error(`${value.title}: invalid connection bend points`)

        if (
            edge.label !== undefined
            && (!point(edge.label) || !record(edge.label) || !text(edge.label.text) || !Number.isFinite(edge.label.width) || Number(edge.label.width) <= 0)
        )
            throw new Error(`${value.title}: invalid connection label`)
    }

    if (
        !Array.isArray(value.columns)
        || !value.columns.length
    )
        throw new Error(`${value.title}: columns must be a nonempty array`)

    const placed = new Set<string>()

    for (const column of value.columns) {
        if (
            !Array.isArray(column)
            || !column.length
        )
            throw new Error(`${value.title}: columns cannot be empty`)

        for (const id of column) {
            if (
                !text(id)
                || !ids.has(id)
                || placed.has(id)
            )
                throw new Error(`${value.title}: every node must appear in exactly one column`)

            placed.add(id)
        }
    }

    if (placed.size !== ids.size)
        throw new Error(`${value.title}: a node is missing from columns`)

    return value as ProductDiagram
}

const productHref = (authored: string): string | undefined => {
    const source = authored.trim()
    const sibling = /^(?:\.\/)?([a-z0-9-]+)\.md(#[a-z0-9-]+)?$/i.exec(source)
    const href = sibling ? `/product/${sibling[1]}${sibling[2] ?? ''}` : source

    return /^(https?:\/\/|\/product\/[a-z0-9-]+(?:#[a-z0-9-]+)?$|#[a-z0-9-]+$)/i.test(href) ? href : undefined
}

const textNodes = (value: string): ProductContentNode[] =>
    value ? [{
        type: 'text',
        text: value,
    }] : []

// Markdown is an authoring format. Compilation produces schema-validated
// ProseMirror content directly; no HTML string is mounted into the page.
class ProductDocumentCompiler {
    private readonly parser = new Marked({ gfm: true })
    private readonly diagrams: ProductDiagram[] = []
    private readonly headings: ProductDocument['headings'] = []
    private readonly usedIds = new Set<string>()

    compile(source: string): ProductDocument {
        const content = this.blocks(
            this.parser.lexer(source),
        )
        const document: ProductContentNode = {
            type: 'doc',
            content: content.length ? content : [{ type: 'paragraph' }],
        }
        productDocumentRegistry.parse(PRODUCT_DOCUMENT_KIND, document)

        return {
            document,
            diagrams: this.diagrams,
            headings: this.headings,
        }
    }

    private inline(tokens: Token[]): ProductContentNode[] {
        return tokens.flatMap(token => {
            if (token.type === 'br')
                return [{ type: 'hard_break' }]

            if (['strong', 'em', 'del', 'codespan', 'link'].includes(token.type)) {
                const href = token.type === 'link' ? productHref(token.href) : undefined
                const type = token.type === 'codespan'
                    ? 'code'
                    : token.type === 'del'
                        ? 'strikethrough'
                        : token.type
                const children = token.type === 'codespan' ? textNodes(token.text) : this.inline(token.tokens)

                if (
                    token.type === 'link'
                    && !href
                )
                    return children

                const mark = {
                    type,
                    ...(href ? { attrs: { href } } : {}),
                }

                return children.map(
                    child => ({
                        ...child,
                        marks: [...(child.marks ?? []), mark],
                    }),
                )
            }

            if (
                token.type === 'text'
                && token.tokens
            )
                return this.inline(token.tokens)

            // Raw HTML and image syntax are text, never executable markup or
            // arbitrary remote embeds. Rich blocks need a registered kind.
            return textNodes(token.type === 'image' ? token.raw : token.text ?? token.raw)
        })
    }

    private blocks(tokens: Token[]): ProductContentNode[] {
        return tokens.flatMap(token => {
            switch (token.type) {
                case 'space':
                    return []
                case 'heading': {
                    const base = token.text.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'section'
                    let id = base
                    let suffix = 1

                    while (this.usedIds.has(id))
                        id = `${base}-${++suffix}`

                    this.usedIds.add(id)

                    if (token.depth === 2)
                        this.headings.push({
                            id,
                            title: token.text,
                        })

                    return [{
                        type: 'heading',
                        attrs: {
                            level: token.depth,
                            id,
                        },
                        content: this.inline(token.tokens),
                    }]
                }
                case 'paragraph':
                case 'text':
                    return [{
                        type: 'paragraph',
                        content: token.tokens ? this.inline(token.tokens) : textNodes(token.text),
                    }]
                case 'blockquote':
                    return [{
                        type: 'blockquote',
                        content: this.blocks(token.tokens),
                    }]
                case 'hr':
                    return [{ type: 'horizontal_rule' }]
                case 'code': {
                    if (token.lang !== 'lixpi-canvas')
                        return [{
                            type: 'code_block',
                            content: textNodes(token.text),
                        }]

                    const data = parseProductDiagram(token.text)
                    this.diagrams.push(data)

                    return [{
                        type: 'embedded_content',
                        attrs: {
                            kind: 'canvas',
                            data,
                        },
                    }]
                }
                case 'list':
                    return [{
                        type: token.ordered ? 'ordered_list' : 'bullet_list',
                        ...(token.ordered ? { attrs: { start: token.start } } : {}),
                        content: token.items.map(
                            item => ({
                                type: 'list_item',
                                content: this.blocks(item.tokens),
                            }),
                        ),
                    }]
                case 'table':
                    return [{
                        type: 'table',
                        content: [
                            {
                                type: 'table_row',
                                content: token.header.map(
                                    cell => ({
                                        type: 'table_header',
                                        content: this.inline(cell.tokens),
                                    }),
                                ),
                            },
                            ...token.rows.map(
                                row => ({
                                    type: 'table_row',
                                    content: row.map(
                                        cell => ({
                                            type: 'table_cell',
                                            content: this.inline(cell.tokens),
                                        }),
                                    ),
                                }),
                            ),
                        ],
                    }]
                default:
                    return [{
                        type: 'paragraph',
                        content: textNodes(token.raw),
                    }]
            }
        })
    }
}

export const renderProductDocument = (source: string): ProductDocument => new ProductDocumentCompiler().compile(source)
