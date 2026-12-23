import {
    parseChartSpec,
    type ChartSpec,
    type ChartTemplateDefinition,
} from '@lixpi/constants'
import {
    createButton,
    type ButtonInstance,
} from '@lixpi/ui-kit/components/button'
import { mountChart } from '@lixpi/ui-kit/components/chart'
import {
    createTextArea,
    type TextAreaInstance,
} from '@lixpi/ui-kit/components/text-input'
import { html } from '@lixpi/ui-primitives/dom'
import { ChartGuide } from './guide.ts'
import { pinnedSample } from './previews.ts'

const formatSpec = (spec: ChartSpec): string => JSON.stringify(
    spec,
    null,
    2,
)

// One template opened for editing: a live preview beside its data. The text
// field owns the data, including the pinned definition; the preview and the
// table keep the last valid version.
export class ChartEditor {
    readonly element: HTMLElement
    private readonly preview = html`<div className="chart-editor-preview"></div>` as HTMLElement
    private readonly feedback = html`
        <p
            className="chart-editor-feedback"
            role="status"
        ></p>
    ` as HTMLElement
    private readonly field: TextAreaInstance
    private readonly update: ButtonInstance
    private readonly copy: ButtonInstance
    private readonly guide: ChartGuide
    private chart: ReturnType<typeof mountChart> | null = null

    constructor(private readonly template: ChartTemplateDefinition) {
        this.guide = new ChartGuide(template)
        this.field = createTextArea({
            ariaLabel: 'Chart data',
            className: 'chart-editor-data',
            value: formatSpec(
                pinnedSample(template),
            ),
            rows: 14,
            spellcheck: false,
        })
        this.update = createButton({
            label: 'Update preview',
            variant: 'primary',
            size: 'x-medium',
            onClick: this.applyData,
        })
        this.copy = createButton({
            label: 'Copy for document',
            size: 'x-medium',
            onClick: () => void this.copyForDocument(),
        })
        this.element = html`
            <article className="chart-editor">
                <header className="chart-editor-header">
                    <h1 className="chart-gallery-title">${template.name}</h1>
                    <p className="chart-gallery-note">Editable template</p>
                    <p className="chart-guide-text">${template.description}</p>
                </header>
                <div className="chart-editor-layout">
                    <div className="chart-editor-pane">
                        ${this.preview}
                        <p className="chart-gallery-note">Drawn with <a
                                href="https://echarts.apache.org/"
                                target="_blank"
                                rel="noopener noreferrer"
                            >Apache ECharts</a></p>
                    </div>
                    <div className="chart-editor-pane">
                        <h2 className="chart-section-title">Edit data</h2>
                        <p className="chart-gallery-note">${template.data}</p>
                        ${this.field.element}
                        <div className="chart-editor-actions">${this.update.element}${this.copy.element}</div>
                        ${this.feedback}
                    </div>
                    ${this.guide.data}
                    ${this.guide.text}
                </div>
            </article>
        ` as HTMLElement
        this.drawPreview()
    }

    private readSpec(): ChartSpec {
        const spec = parseChartSpec(
            JSON.parse(
                this.field.getValue(),
            ),
        )

        // A definition styles one kind, so a pinned chart cannot switch to another.
        if (
            spec.definition?.id === this.template.id
            && spec.kind !== this.template.kind
        )
            throw new Error(`The ${this.template.name} template draws the chart kind "${this.template.kind}".`)

        return spec
    }

    private drawPreview(): void {
        const spec = this.readSpec()

        if (spec.source)
            throw new Error('Use a saved snapshot for the documentation preview.')

        this.chart?.destroy()
        this.chart = mountChart(this.preview, spec)
        this.guide.setData(spec.columns, spec.rows)
    }

    private applyData = (): void => {
        try {
            this.drawPreview()
            this.field.setInvalid(false)
            this.feedback.textContent = 'Preview updated'
        } catch (error) {
            this.field.setInvalid(true)
            this.feedback.textContent = error instanceof Error ? error.message : 'Check the chart data.'
        }
    }

    private async copyForDocument(): Promise<void> {
        try {
            const block = ['```chart', formatSpec(
                this.readSpec(),
            ), '```'].join('\n')
            await navigator.clipboard.writeText(block)
            this.feedback.textContent = 'Paste into a Lixpi document to insert the chart.'
        } catch {
            this.feedback.textContent = 'Could not copy. Check the chart data and clipboard permission.'
        }
    }

    destroy(): void {
        this.chart?.destroy()
        this.chart = null
        this.guide.destroy()
        this.field.destroy()
        this.update.destroy()
        this.copy.destroy()
        this.element.remove()
    }
}
