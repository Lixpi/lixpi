import {
    type ChartExampleDefinition,
} from '@lixpi/constants'
import { html } from '@lixpi/ui-primitives/dom'
import {
    type ChartFamily,
} from './families.ts'
import { ChartGuide } from './guide.ts'
import {
    mountExamplePreview,
    usesSamplePreview,
} from './previews.ts'

// One Apache example opened inside the gallery. Everything here is local or
// comes from the chart registry, except the source link.
export class ChartExampleDetail {
    readonly element: HTMLElement
    private readonly guide: ChartGuide
    private readonly removePreview: () => void

    constructor(
        example: ChartExampleDefinition,
        family?: ChartFamily,
    ) {
        // The Apache editor loads GL examples only when the link says so.
        const source = family?.gl ? `${example.url}&gl=1` : example.url
        const preview = html`<div className="chart-editor-preview"></div>` as HTMLElement
        this.removePreview = mountExamplePreview(
            preview,
            example,
            `Preview of ${example.name}`,
        )
        this.guide = new ChartGuide(example)
        this.guide.setData(example.columns, example.rows)
        this.element = html`
            <article className="chart-editor">
                <header className="chart-editor-header">
                    <h1 className="chart-gallery-title">${example.name}</h1>
                    <p className="chart-gallery-note">${family?.title ?? example.category}</p>
                    <p className="chart-guide-text">${example.description}</p>
                </header>
                <div className="chart-editor-layout">
                    <div className="chart-editor-pane">
                        ${preview}
                        ${
                            usesSamplePreview(example.id) ? html`
                                <p className="chart-gallery-note">Illustrative sample drawn by Lixpi with invented data. Apache publishes no thumbnail for this example, so the original can look different.</p>
                            ` : null
                        }
                        <p className="chart-gallery-note">Source: <a
                                href=${source}
                                target="_blank"
                                rel="noopener noreferrer"
                            >Open the original on the Apache ECharts website</a> · Apache License 2.0</p>
                        ${this.guide.data}
                    </div>
                    ${this.guide.text}
                </div>
            </article>
        ` as HTMLElement
    }

    destroy(): void {
        this.removePreview()
        this.guide.destroy()
        this.element.remove()
    }
}
