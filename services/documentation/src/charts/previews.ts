import {
    type ChartExampleSummary,
    type ChartSpec,
    type ChartTemplateDefinition,
} from '@lixpi/constants'
import { mountChart } from '@lixpi/ui-kit/components/chart'
import { html } from '@lixpi/ui-primitives/dom'
import { whenNearViewport } from './near-viewport.ts'
import {
    mountSamplePreview,
    samplePreviewIds,
} from './sample-preview.ts'

const sampleIds = new Set(samplePreviewIds)

const missingPreview = (): HTMLElement => html`<span className="chart-image-missing">Preview not available</span>` as HTMLElement

// Apache publishes no thumbnail for these examples.
export const usesSamplePreview = (id: string): boolean => sampleIds.has(id)

// Fills a frame with the example's shipped image, or with its sample drawing
// when no image exists. An example published after this page was built has
// neither, so its image request fails and the frame says so.
export const mountExamplePreview = (
    host: HTMLElement,
    example: Pick<ChartExampleSummary, 'id'>,
    alt = '',
): (() => void) => {
    if (usesSamplePreview(example.id))
        return mountSamplePreview(host, example.id)

    const image = html`
        <img
            className="chart-image"
            alt=${alt}
            loading="lazy"
            decoding="async"
            src=${`/chart-examples/${example.id}.webp`}
        />
    ` as HTMLImageElement
    image.addEventListener(
        'error',
        () => image.replaceWith(
            missingPreview(),
        ),
        { once: true },
    )
    host.append(image)

    return () => host.replaceChildren()
}

// The chart component reads the template's style from this pin, and a copied
// chart keeps the exact revision it was made from.
export const pinnedSample = ({
    id,
    revision,
    sample,
}: ChartTemplateDefinition): ChartSpec => ({
    ...sample,
    definition: {
        id,
        revision,
    },
})

// Requests a template and draws its sample once the tile comes into view.
class TemplatePreview {
    private readonly stopWaiting: () => void
    private chart: ReturnType<typeof mountChart> | null = null
    private closed = false

    constructor(
        private readonly host: HTMLElement,
        private readonly load: () => Promise<ChartTemplateDefinition>,
    ) {
        this.stopWaiting = whenNearViewport(host, () => void this.draw())
    }

    private async draw(): Promise<void> {
        try {
            const template = await this.load()

            if (this.closed)
                return

            this.chart = mountChart(
                this.host,
                pinnedSample(template),
            )
        } catch {
            if (!this.closed)
                this.host.replaceChildren(
                    missingPreview(),
                )
        }
    }

    destroy = (): void => {
        this.closed = true
        this.stopWaiting()
        this.chart?.destroy()
        this.chart = null
    }
}

export const mountTemplatePreview = (
    host: HTMLElement,
    load: () => Promise<ChartTemplateDefinition>,
): (() => void) => new TemplatePreview(host, load).destroy
