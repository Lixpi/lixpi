import {
    type ChartSpec,
} from '@lixpi/constants'
import {
    createButton,
    type ButtonInstance,
} from '@lixpi/ui-kit/components/button'
import { html } from '@lixpi/ui-primitives/dom'

export type ChartGuideContent = {
    name: string
    interpretation: string
    useCases: readonly string[]
    instructions: string
}

// A chart accepts thousands of rows. The table shows the first ones and says so.
export const tableRowLimit = 200

const dataTable = (
    columns: readonly string[],
    rows: ChartSpec['rows'],
): HTMLElement => {
    // Numbers align with their heading when the whole column is numeric.
    const alignment = columns.map((_, i) => (rows.every(row => row[i] === null || typeof row[i] === 'number') ? ' chart-data-number' : ''))

    return html`
        <table className="chart-data-table">
            <thead>
                <tr>
                    ${columns.map(
                        (column, i) => html`
                            <th
                                scope="col"
                                className=${`chart-data-heading${alignment[i]}`}
                            >${column}</th>
                        `,
                    )}
                </tr>
            </thead>
            <tbody>
                ${rows.slice(0, tableRowLimit).map(
                    row => html`
                        <tr>
                            ${row.map(
                                (cell, i) => html`<td className=${`chart-data-cell${alignment[i]}`}>${cell === null ? 'No data' : String(cell)}</td>`,
                            )}
                        </tr>
                    `,
                )}
            </tbody>
        </table>
    ` as HTMLElement
}

// The written half of an opened chart: how to read it, when to use it, what to
// ask an agent and the data behind it. Templates and Apache examples share it.
export class ChartGuide {
    readonly text: HTMLElement
    readonly data: HTMLElement
    private readonly table: HTMLElement
    private readonly rowNote = html`<p className="chart-gallery-note"></p>` as HTMLElement
    private readonly feedback = html`
        <p
            className="chart-editor-feedback"
            role="status"
        ></p>
    ` as HTMLElement
    private readonly copy: ButtonInstance

    constructor(private readonly content: ChartGuideContent) {
        this.copy = createButton({
            label: 'Copy instructions',
            size: 'x-medium',
            onClick: () => void this.copyInstructions(),
        })
        this.table = html`
            <div
                className="chart-data"
                role="region"
                aria-label=${`Sample data for ${content.name}`}
                tabindex="0"
            ></div>
        ` as HTMLElement
        this.data = html`
            <section className="chart-guide-section">
                <h2 className="chart-section-title">Sample data</h2>
                ${this.table}
                ${this.rowNote}
            </section>
        ` as HTMLElement
        this.text = html`
            <div className="chart-guide">
                <section className="chart-guide-section">
                    <h2 className="chart-section-title">Interpretation</h2>
                    <p className="chart-guide-text">${content.interpretation}</p>
                </section>
                <section className="chart-guide-section">
                    <h2 className="chart-section-title">Use cases</h2>
                    <ul className="chart-guide-list">${content.useCases.map(useCase => html`<li>${useCase}</li>`)}</ul>
                </section>
                <section className="chart-guide-section">
                    <h2 className="chart-section-title">Agent instructions</h2>
                    <p className="chart-guide-text chart-guide-instructions">${content.instructions}</p>
                    <div className="chart-editor-actions">${this.copy.element}</div>
                    ${this.feedback}
                </section>
            </div>
        ` as HTMLElement
    }

    setData(
        columns: readonly string[],
        rows: ChartSpec['rows'],
    ): void {
        this.table.replaceChildren(
            dataTable(columns, rows),
        )
        this.rowNote.hidden = rows.length <= tableRowLimit
        this.rowNote.textContent = `Showing the first ${tableRowLimit} of ${rows.length} rows.`
    }

    private async copyInstructions(): Promise<void> {
        try {
            await navigator.clipboard.writeText(this.content.instructions)
            this.feedback.textContent = 'Instructions copied.'
        } catch {
            this.feedback.textContent = 'Could not copy. Select the text and copy it instead.'
        }
    }

    destroy(): void {
        this.copy.destroy()
        this.data.remove()
        this.text.remove()
    }
}
