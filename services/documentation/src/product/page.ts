import { html } from '@lixpi/ui-primitives/dom'
import { ProductDiagramView } from './diagram.ts'
import {
    parseProductDiagram,
    renderProductDocument,
} from './document.ts'
import { mountProductDocument } from './view.ts'
import {
    type DocumentEditorHandle,
} from '@lixpi/prosemirror/frontend/document-editor'
import {
    type ProductPageSource,
} from './catalog.ts'

export class ProductPage {
    readonly frames = []
    private readonly root: HTMLElement
    private readonly editor: DocumentEditorHandle

    constructor(
        host: HTMLElement,
        page: ProductPageSource,
    ) {
        const compiled = renderProductDocument(page.markdown)
        const article = html`<article aria-label=${page.title}></article>` as HTMLElement
        this.root = html`
            <div className="documentation-product-page">
                ${article}
            </div>
        ` as HTMLElement
        host.append(this.root)

        try {
            this.editor = mountProductDocument(
                article,
                compiled.document,
                {
                    canvas: (host, data) => new ProductDiagramView(
                        host,
                        parseProductDiagram(
                            JSON.stringify(data),
                        ),
                    ),
                },
            )

            article.addEventListener('click', this.navigateAnchor)
            const fragment = window.location.hash.slice(1)

            if (/^[a-z0-9-]+$/i.test(fragment))
                article.querySelector(`[id="${fragment}"]`)?.scrollIntoView({ block: 'start' })
        } catch (error) {
            this.destroy()

            throw error
        }
    }

    private navigateAnchor = (event: MouseEvent): void => {
        const link = event.target instanceof Element ? event.target.closest<HTMLAnchorElement>('a[href^="#"]') : null

        if (!link)
            return

        const id = link.getAttribute('href')!.slice(1)
        const target = this.root.querySelector<HTMLElement>(`[id="${id}"]`)

        if (target) {
            event.preventDefault()
            target.scrollIntoView({ block: 'start' })
        }
    }

    destroy(): void {
        this.root.querySelector('article')?.removeEventListener('click', this.navigateAnchor)

        this.editor?.destroy()
        this.root.remove()
    }
}
