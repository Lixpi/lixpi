import {
    nodes,
    marks,
} from '@lixpi/prosemirror/shared/base-schema'
import {
    DocumentKindRegistry,
    createFilledDocument,
    type DocumentKindDefinition,
    type SchemaBundle,
} from '@lixpi/prosemirror/shared/document-kind'

export const PRODUCT_DOCUMENT_KIND = 'productDocumentation'

// Product guides reuse the editor's ordinary text nodes and marks. Embedded
// blocks carry data, while view features supply their interactive rendering.
const productBlocks: SchemaBundle = {
    id: 'product-document-blocks',
    nodes: {
        paragraph: nodes.paragraph,
        text: nodes.text,
        hard_break: nodes.hard_break,
        blockquote: nodes.blockquote,
        horizontal_rule: nodes.horizontal_rule,
        code_block: nodes.code_block,
        heading: {
            ...nodes.heading,
            attrs: {
                level: { default: 1 },
                id: { default: null },
            },
            toDOM: node => [`h${node.attrs.level}`, { id: node.attrs.id }, 0],
        },
        bullet_list: {
            group: 'block',
            content: 'list_item+',
            toDOM: () => ['ul', 0],
        },
        ordered_list: {
            group: 'block',
            content: 'list_item+',
            attrs: { start: { default: 1 } },
            toDOM: node => ['ol', { start: node.attrs.start }, 0],
        },
        list_item: {
            content: 'paragraph block*',
            toDOM: () => ['li', 0],
        },
        table: {
            group: 'block',
            content: 'table_row+',
            toDOM: () => ['table', ['tbody', 0]],
        },
        table_row: {
            content: '(table_header | table_cell)+',
            toDOM: () => ['tr', 0],
        },
        table_header: {
            content: 'inline*',
            toDOM: () => ['th', 0],
        },
        table_cell: {
            content: 'inline*',
            toDOM: () => ['td', 0],
        },
        embedded_content: {
            group: 'block',
            atom: true,
            isolating: true,
            selectable: false,
            attrs: {
                kind: {},
                data: {},
            },
            toDOM: node => ['div', {
                'data-product-embed': node.attrs.kind,
                contenteditable: 'false',
            }],
        },
    },
    marks,
}

export const productDocumentKind: DocumentKindDefinition = {
    id: PRODUCT_DOCUMENT_KIND,
    schemaVersion: 'product-documentation-v1',
    bundles: [productBlocks],
    topNode: { content: 'block+' },
    createEmptyDocument: createFilledDocument,
}

export const productDocumentRegistry = new DocumentKindRegistry([productDocumentKind])
