import { createDocumentHtml } from '@lixpi/ui-primitives/dom'
import { svgToCssImageUrl } from '@lixpi/svg-primitives'

export type ServiceCardIcon = {
    url: string
    label?: string
} | {
    svg: string
    label?: string
}

export type ServiceCardData = {
    title: string
    subtitle?: string
    description?: string | readonly (string | { strong: string })[]
    detail?: string
    icon?: ServiceCardIcon
    metadata?: readonly {
        label: string
        value: string
    }[]
}

export type ServiceCardAppearance = {
    iconSize?: number
    titleSize?: number
    bodySize?: number
    metadataSize?: number
    textColor?: string
    mutedColor?: string
    iconColor?: string
    background?: string
    headerBackground?: string
    metadataBackground?: string
    dividerColor?: string
}

export type ServiceCardOptions = {
    document: Document
    data: ServiceCardData
    appearance?: ServiceCardAppearance
}

// CanvasBasicNode owns the frame. Callers supply text runs, never markup.
export class ServiceCard {
    readonly element: HTMLElement
    private destroyed = false

    constructor(private readonly options: ServiceCardOptions) {
        const html = createDocumentHtml(options.document)
        this.element = html`<article className="ui-service-card"></article>` as HTMLElement
        this.setAppearance(options.appearance ?? {})
        this.update(options.data)
    }

    update(data: ServiceCardData): void {
        if (this.destroyed)
            return

        const html = createDocumentHtml(this.options.document)
        const artwork = html`<span className="ui-service-card-icon"></span>` as HTMLElement
        artwork.hidden = !data.icon

        if (data.icon) {
            artwork.setAttribute('role', 'img')
            artwork.setAttribute('aria-label', data.icon.label ?? data.title)

            if ('url' in data.icon)
                artwork.append(html`
                    <img
                        alt=""
                        loading="lazy"
                        decoding="async"
                        src=${data.icon.url}
                    />
                ` as HTMLImageElement)
            else {
                artwork.classList.add('ui-service-card-icon-monochrome')
                artwork.style.setProperty(
                    '--service-card-icon-mask',
                    svgToCssImageUrl(data.icon.svg),
                )
            }
        }

        const subtitle = html`<p className="ui-service-card-subtitle">${data.subtitle ?? ''}</p>` as HTMLElement
        subtitle.hidden = !data.subtitle
        const description = html`<p className="ui-service-card-description"></p>` as HTMLElement
        const parts = typeof data.description === 'string' ? [data.description] : (data.description ?? [])

        for (const part of parts)
            description.append(typeof part === 'string' ? part : (html`<strong>${part.strong}</strong>` as HTMLElement))

        description.hidden = !description.textContent
        const metadata = html`<dl className="ui-service-card-metadata"></dl>` as HTMLElement
        metadata.hidden = !data.metadata?.length

        for (const fact of data.metadata ?? [])
            metadata.append(html`
                <div className="ui-service-card-fact">
                    <dt>${fact.label}</dt>
                    <dd>${fact.value}</dd>
                </div>
            ` as HTMLElement)

        const body = html`
            <div className="ui-service-card-body">
                ${description}
                ${metadata}
            </div>
        ` as HTMLElement
        body.hidden = description.hidden && metadata.hidden

        this.element.setAttribute('aria-label', data.title)

        if (data.detail)
            this.element.setAttribute('aria-description', data.detail)
        else
            this.element.removeAttribute('aria-description')

        this.element.replaceChildren(
            html`
                <header className="ui-service-card-header">
                    ${artwork}
                    <div className="ui-service-card-heading">
                        <h4 className="ui-service-card-title">${data.title}</h4>
                        ${subtitle}
                    </div>
                </header>
            ` as HTMLElement,
            body,
        )
    }

    setAppearance(appearance: ServiceCardAppearance): void {
        if (this.destroyed)
            return

        for (const value of [appearance.iconSize, appearance.titleSize, appearance.bodySize, appearance.metadataSize])
            if (
                value !== undefined
                && (!Number.isFinite(value) || value <= 0)
            )
                throw new Error('Service card sizes must be positive finite numbers')

        const properties = {
            '--service-card-icon-size': appearance.iconSize === undefined ? '' : `${appearance.iconSize}px`,
            '--service-card-title-size': appearance.titleSize === undefined ? '' : `${appearance.titleSize}px`,
            '--service-card-body-size': appearance.bodySize === undefined ? '' : `${appearance.bodySize}px`,
            '--service-card-metadata-size': appearance.metadataSize === undefined ? '' : `${appearance.metadataSize}px`,
            '--service-card-text': appearance.textColor ?? '',
            '--service-card-muted': appearance.mutedColor ?? '',
            '--service-card-icon-color': appearance.iconColor ?? '',
            '--service-card-background': appearance.background ?? '',
            '--service-card-header-background': appearance.headerBackground ?? '',
            '--service-card-metadata-background': appearance.metadataBackground ?? '',
            '--service-card-divider': appearance.dividerColor ?? '',
        }

        for (const [name, value] of Object.entries(properties))
            if (value)
                this.element.style.setProperty(name, value)
            else
                this.element.style.removeProperty(name)
    }

    destroy(): void {
        this.destroyed = true
        this.element.replaceChildren()
        this.element.remove()
    }
}
