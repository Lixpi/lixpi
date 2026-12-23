import {
    createButton,
    type ButtonInstance,
} from '@lixpi/ui-kit/components/button'
import { html } from '@lixpi/ui-primitives/dom'

export type OpenedChartView = {
    readonly element: HTMLElement
    destroy: () => void
}

export type OpenedChartConfig = {
    name: string
    // Requests the definition and returns a function that builds its view, so a
    // response that arrives after the reader left builds nothing.
    load: () => Promise<() => OpenedChartView>
    onBack: () => void
}

// The scroller over the gallery that holds one opened chart. Its way back is
// there from the start, so a slow or failed request never traps the reader.
export class OpenedChart {
    readonly element: HTMLElement
    private readonly back: ButtonInstance
    private readonly retry: ButtonInstance
    private readonly status = html`
        <p
            className="chart-gallery-note chart-opened-status"
            role="status"
        ></p>
    ` as HTMLElement
    private view: OpenedChartView | null = null
    private closed = false

    constructor(private readonly config: OpenedChartConfig) {
        this.back = createButton({
            label: 'Back to charts',
            size: 'x-small',
            onClick: config.onBack,
        })
        this.retry = createButton({
            label: 'Retry',
            size: 'x-small',
            onClick: this.retryLoad,
        })
        this.element = html`
            <div className="chart-gallery chart-gallery-opened">
                ${this.back.element}
                ${this.status}
                ${this.retry.element}
            </div>
        ` as HTMLElement
        void this.load()
    }

    focus(): void {
        this.back.element.focus({ preventScroll: true })
    }

    // The retry button disappears while loading, so it hands over the focus.
    private retryLoad = (): void => {
        this.focus()
        void this.load()
    }

    private async load(): Promise<void> {
        this.retry.element.hidden = true
        this.status.textContent = `Loading ${this.config.name}...`

        try {
            const build = await this.config.load()

            if (this.closed)
                return

            this.view = build()
            this.status.textContent = ''
            this.element.append(this.view.element)
        } catch {
            if (this.closed)
                return

            this.status.textContent = `${this.config.name} could not be loaded.`
            this.retry.element.hidden = false
        }
    }

    destroy(): void {
        this.closed = true
        this.view?.destroy()
        this.view = null
        this.back.destroy()
        this.retry.destroy()
        this.element.remove()
    }
}
