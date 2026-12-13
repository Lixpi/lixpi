import {
    type Node as ProseMirrorNode,
} from 'prosemirror-model'
import { Plugin } from 'prosemirror-state'
import {
    type NodeView,
} from 'prosemirror-view'
import { codeBlockFeature } from '@lixpi/prosemirror/frontend/code-block'
import {
    documentEditableFeature,
    mountDocumentEditor,
    type DocumentEditorContext,
} from '@lixpi/prosemirror/frontend/document-editor'
import {
    DOCUMENT_REPLACE_META,
    type DocumentViewDefinition,
} from '@lixpi/prosemirror/frontend/document-view'
import { html } from '@lixpi/ui-primitives/dom'
import {
    PRODUCT_DOCUMENT_KIND,
    productDocumentRegistry,
} from './schema.ts'

export type ProductEmbedRenderer = (
    host: HTMLElement,
    data: unknown,
) => { destroy(): void }

type ProductViewContext = DocumentEditorContext & {
    embeds: Record<string, ProductEmbedRenderer>
}

// ProseMirror owns this block and its lifetime. The embedded component owns
// only the DOM below it, including canvas interaction and drawing resources.
class ProductEmbedNodeView implements NodeView {
    readonly dom: HTMLElement
    private readonly content: { destroy(): void }

    constructor(
        private readonly node: ProseMirrorNode,
        renderers: ProductViewContext['embeds'],
    ) {
        const render = renderers[node.attrs.kind]

        if (!render)
            throw new Error(`No product embed renderer registered for ${node.attrs.kind}`)

        this.dom = html`
            <div
                className="documentation-product-embed"
                contentEditable="false"
                data-product-embed=${node.attrs.kind}
            ></div>
        ` as HTMLElement
        this.content = render(this.dom, node.attrs.data)
    }

    update(node: ProseMirrorNode): boolean {
        return this.node.eq(node)
    }

    stopEvent(): boolean {
        return true
    }

    ignoreMutation(): boolean {
        return true
    }

    destroy(): void {
        this.content.destroy()
    }
}

const definition: DocumentViewDefinition<ProductViewContext> = {
    kindId: PRODUCT_DOCUMENT_KIND,
    features: [
        codeBlockFeature,
        documentEditableFeature,
        {
            id: 'product-read-only-content',
            create: ({ context }) => ({
                props: {
                    attributes: {
                        class: 'documentation-product-article',
                        role: 'document',
                        'aria-readonly': 'true',
                    },
                },
                plugins: [new Plugin({
                    filterTransaction: transaction => !transaction.docChanged || transaction.getMeta(DOCUMENT_REPLACE_META) === true,
                })],
                nodeViews: {
                    embedded_content: node => new ProductEmbedNodeView(node, context.embeds),
                },
            }),
        },
    ],
}

export const mountProductDocument = (
    container: HTMLElement,
    document: unknown,
    embeds: ProductViewContext['embeds'],
) =>
    mountDocumentEditor({
        registry: productDocumentRegistry,
        definition,
        container,
        document,
        readOnly: true,
        context: { embeds },
        onInvalidDocument: error => { throw error },
    })
