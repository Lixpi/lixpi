import { createDocumentHtml } from '@lixpi/ui-primitives/dom'

export type GradientSeparatorConfig = {
    document?: Document
    direction?: 'horizontal' | 'vertical'
    length?: string
    thickness?: string
    color?: string
    startColor?: string
    endColor?: string
    background?: string
    className?: string
}

export class GradientSeparator {
    readonly element: HTMLDivElement

    constructor(config: GradientSeparatorConfig = {}) {
        const html = createDocumentHtml(config.document ?? document)
        this.element = html`
            <div
                className=${`gradient-separator ${config.className ?? ''}`}
                data-direction=${config.direction ?? 'horizontal'}
                aria-hidden="true"
            ></div>
        ` as HTMLDivElement

        const properties = {
            length: config.length,
            thickness: config.thickness,
            color: config.color,
            'start-color': config.startColor,
            'end-color': config.endColor,
            background: config.background,
        }

        for (const [name, value] of Object.entries(properties))
            if (value !== undefined)
                this.element.style.setProperty(`--gradient-separator-${name}`, value)
    }

    destroy = (): void => void this.element.remove()
}

export const createGradientSeparator = (config: GradientSeparatorConfig = {}): GradientSeparator => new GradientSeparator(config)
