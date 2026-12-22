import { svgToCssImageUrl } from '@lixpi/svg-primitives'
import {
    compositionLimits,
    compositionPinKey,
    isCompositionBinding,
    resolveCompositionConfiguration,
    validateCompositionConfiguration,
    validateCompositionInputs,
    type CompositionAppearance,
    type CompositionArtworkValue,
    type CompositionFact,
    type CompositionLayout,
    type CompositionManifest,
    type CompositionPin,
    type CompositionSeriesPoint,
    type CompositionTextValue,
} from '@lixpi/svg-shapes-library/compositions'
import { createButton } from '@lixpi/ui-kit/components/button'
import { createDocumentHtml } from '@lixpi/ui-primitives/dom'
import { drawCompositionChart } from './composition-chart.ts'
import {
    CompositionInterfaceView,
    type CompositionInterfaceHost,
} from './composition-interface.ts'

export type CompositionActionRequest = {
    pin: CompositionPin
    operation: string
    input: Record<string, unknown>
}

export type CompositionContent = {
    // The exact revision named by the saved pin. Leave it out when that
    // revision is unavailable; the view never substitutes another one.
    manifest?: CompositionManifest
    configuration: Record<string, unknown>
    // Payloads keyed by input port ID.
    inputs?: Readonly<Record<string, unknown>>
}

export type CompositionHost = {
    // Returns nested revisions the caller has already resolved and authorized.
    resolveComposition?: (pin: CompositionPin) => CompositionManifest | undefined
    resolveArtwork?: (
        shapeId: string,
        pin: CompositionPin,
    ) => string | undefined
    resolveArtworkUrl?: (url: string) => string | undefined
    // Operation IDs that native action buttons may call.
    operations?: readonly string[]
    onAction?: (request: CompositionActionRequest) => void | Promise<void>
    interfaces?: CompositionInterfaceHost
    onError?: (error: unknown) => void
}

export type CompositionViewOptions = CompositionContent & {
    document: Document
    host?: CompositionHost
}

type Scope = {
    manifest: CompositionManifest
    configuration: Record<string, unknown>
    inputs: Readonly<Record<string, unknown>>
}

type Budget = { remaining: number }

type MountContext = {
    document: Document
    host: CompositionHost
    budget: Budget
    ancestors: readonly string[]
}

// Every primitive keeps its element for the life of the view and reports
// whether it has anything to show. Updates never move a frame or steal focus.
type MountedLayout = {
    element: HTMLElement
    update: (scope: Scope) => boolean
    destroy: () => void
}

type LayoutOf<Type extends CompositionLayout['type']> = Extract<CompositionLayout, { type: Type }>

const unavailable = 'This content is unavailable.'

const own = (
    value: unknown,
    key: string,
): unknown => typeof value === 'object'
    && value !== null
    && Object.hasOwn(value, key)
    ? (value as Record<string, unknown>)[key]
    : undefined

export const resolveCompositionValue = (
    value: unknown,
    scope: Pick<Scope, 'configuration' | 'inputs'>,
): unknown => {
    if (!isCompositionBinding(value))
        return value

    let result = own(value.bind === 'configuration' ? scope.configuration : scope.inputs, value.name)

    for (const part of value.path ?? [])
        result = own(result, part)

    return result
}

const resolveValues = (
    values: Record<string, unknown>,
    scope: Scope,
): Record<string, unknown> =>
    Object.fromEntries(
        Object
            .entries(values)
            .map(([key, value]) => [key, resolveCompositionValue(value, scope)])
            .filter(([, value]) => value !== undefined),
    )

const textRuns = (value: unknown): readonly (string | { strong: string })[] => {
    if (
        typeof value === 'string'
        || typeof value === 'number'
    )
        return [String(value)]

    return Array.isArray(value) ? (value as Exclude<CompositionTextValue, string>) : []
}

const plainText = (value: unknown): string =>
    textRuns(value).map(run => (typeof run === 'string' ? run : run.strong))
        .join('')

const appearanceProperties = {
    iconSize: '--composition-icon-size',
    titleSize: '--composition-title-size',
    bodySize: '--composition-body-size',
    metadataSize: '--composition-metadata-size',
    textColor: '--composition-text',
    mutedColor: '--composition-muted',
    iconColor: '--composition-icon-color',
    background: '--composition-background',
    headerBackground: '--composition-header-background',
    metadataBackground: '--composition-metadata-background',
    dividerColor: '--composition-divider',
} as const

const applyAppearance = (
    element: HTMLElement,
    appearance: CompositionAppearance,
): void => {
    for (const [key, property] of Object.entries(appearanceProperties)) {
        const value = appearance[key as keyof CompositionAppearance]

        if (value === undefined)
            element.style.removeProperty(property)
        else
            element.style.setProperty(property, typeof value === 'number' ? `${value}px` : value)
    }
}

class CompositionLayoutMounter {
    private readonly html: ReturnType<typeof createDocumentHtml>

    constructor(private readonly context: MountContext) {
        this.html = createDocumentHtml(context.document)
    }

    mount(
        layout: CompositionLayout,
        scope: Scope,
    ): MountedLayout {
        if (this.context.budget.remaining-- <= 0)
            throw new Error('The composition is too large to display')

        switch (layout.type) {
            case 'stack':
                return this.stack(layout, scope)
            case 'text':
                return this.text(layout)
            case 'artwork':
                return this.artwork(layout)
            case 'facts':
                return this.facts(layout)
            case 'status':
                return this.status(layout)
            case 'progress':
                return this.progress(layout)
            case 'chart':
                return this.chart(layout)
            case 'action':
                return this.action(layout, scope)
            case 'composition':
                return this.composition(layout)
            case 'frame':
                return this.frame(layout, scope)
        }
    }

    private element(markup: unknown): HTMLElement {
        return markup as HTMLElement
    }

    private leaf(
        element: HTMLElement,
        update: (scope: Scope) => boolean,
    ): MountedLayout {
        return {
            element,
            update,
            destroy: () => element.remove(),
        }
    }

    private appendRuns(
        element: HTMLElement,
        value: unknown,
    ): boolean {
        // Runs are always text. Markup from a manifest never reaches the page.
        element.replaceChildren(
            ...textRuns(value).map(run => (typeof run === 'string' ? run : this.element(this.html`<strong>${run.strong}</strong>`))),
        )

        return Boolean(element.textContent)
    }

    private stack(
        layout: LayoutOf<'stack'>,
        scope: Scope,
    ): MountedLayout {
        const className = `ui-composition-stack${layout.surface ? ` ui-composition-${layout.surface}` : ''}`
        const element = this.element(
            layout.surface === 'card'
                ? this.html`<article className=${className}></article>`
                : layout.surface === 'header'
                    ? this.html`<header className=${className}></header>`
                    : this.html`<div className=${className}></div>`,
        )

        if (layout.direction)
            element.style.flexDirection = layout.direction

        if (layout.gap !== undefined)
            element.style.gap = `${layout.gap}px`

        const children: MountedLayout[] = []

        try {
            for (const child of layout.children)
                children.push(
                    this.mount(child, scope),
                )
        } catch (error) {
            for (const child of children)
                child.destroy()

            throw error
        }

        element.append(...children.map(child => child.element))

        return {
            element,
            update: next => {
                for (const [attribute, value] of [
                    ['aria-label', layout.label],
                    ['aria-description', layout.description],
                ] as const) {
                    const text = value === undefined ? '' : plainText(
                        resolveCompositionValue(value, next),
                    )

                    if (text)
                        element.setAttribute(attribute, text)
                    else
                        element.removeAttribute(attribute)
                }

                // A name on a plain element needs a role before readers announce it.
                if (
                    layout.surface !== 'card'
                    && element.hasAttribute('aria-label')
                )
                    element.setAttribute('role', 'group')
                else
                    element.removeAttribute('role')

                if (layout.appearance !== undefined)
                    applyAppearance(element, (resolveCompositionValue(layout.appearance, next) ?? {}) as CompositionAppearance)

                let visible = false

                for (const child of children) {
                    const shown = child.update(next)
                    child.element.hidden = !shown
                    visible ||= shown
                }

                return visible
            },
            destroy: () => {
                for (const child of children)
                    child.destroy()

                element.remove()
            },
        }
    }

    private text(layout: LayoutOf<'text'>): MountedLayout {
        const className = `ui-composition-text ui-composition-text-${layout.role}`
        const element = this.element(
            layout.role === 'title'
                ? this.html`<h4 className=${className}></h4>`
                : this.html`<p className=${className}></p>`,
        )

        return this.leaf(
            element,
            scope => this.appendRuns(
                element,
                resolveCompositionValue(layout.value, scope),
            ),
        )
    }

    private artwork(layout: LayoutOf<'artwork'>): MountedLayout {
        const element = this.element(this.html`
            <span
                className="ui-composition-artwork"
                role="img"
            ></span>
        `)
        let current = ''

        return this.leaf(element, scope => {
            const value = resolveCompositionValue(layout.value, scope) as CompositionArtworkValue | undefined

            if (!value) {
                current = ''
                element.replaceChildren()
                element.style.removeProperty('--composition-icon-mask')

                return false
            }

            const label = value.label ?? (layout.label === undefined ? '' : plainText(
                resolveCompositionValue(layout.label, scope),
            ))

            if (label) {
                element.setAttribute('aria-label', label)
                element.removeAttribute('aria-hidden')
            } else {
                element.removeAttribute('aria-label')
                element.setAttribute('aria-hidden', 'true')
            }

            const svg = 'svg' in value ? value.svg : undefined
            const url = 'shapeId' in value
                ? this.context.host.resolveArtwork?.(value.shapeId, scope.manifest.pin)
                : 'url' in value
                    ? this.context.host.resolveArtworkUrl?.(value.url)
                    : undefined
            const source = svg ?? url

            if (!source) {
                current = ''
                element.replaceChildren()
                element.style.removeProperty('--composition-icon-mask')

                return false
            }

            // Replacing an unchanged image would load it again.
            if (source === current)
                return true

            current = source
            element.replaceChildren()
            element.classList.toggle('ui-composition-artwork-monochrome', svg !== undefined)

            if (svg === undefined) {
                element.style.removeProperty('--composition-icon-mask')
                element.append(
                    this.element(this.html`
                        <img
                            alt=""
                            loading="lazy"
                            decoding="async"
                            referrerpolicy="no-referrer"
                            src=${source}
                        />
                    `),
                )
            } else
                element.style.setProperty(
                    '--composition-icon-mask',
                    svgToCssImageUrl(svg),
                )

            return true
        })
    }

    private facts(layout: LayoutOf<'facts'>): MountedLayout {
        const element = this.element(this.html`<dl className="ui-composition-facts"></dl>`)

        return this.leaf(element, scope => {
            const facts = (resolveCompositionValue(layout.value, scope) ?? []) as CompositionFact[]
            element.replaceChildren(
                ...facts.map(
                    fact => this.element(this.html`
                        <div className="ui-composition-fact">
                            <dt>${fact.label}</dt>
                            <dd>${fact.value}</dd>
                        </div>
                    `),
                ),
            )

            return facts.length > 0
        })
    }

    private status(layout: LayoutOf<'status'>): MountedLayout {
        const element = this.element(this.html`
            <p
                className="ui-composition-status"
                data-tone=${layout.tone ?? 'neutral'}
            ></p>
        `)

        return this.leaf(
            element,
            scope => this.appendRuns(
                element,
                resolveCompositionValue(layout.value, scope),
            ),
        )
    }

    private progress(layout: LayoutOf<'progress'>): MountedLayout {
        const label = this.element(this.html`<span></span>`)
        const bar = this.html`<progress max=${layout.maximum}></progress>` as HTMLProgressElement
        const element = this.element(this.html`<label className="ui-composition-progress">${label}${bar}</label>`)

        return this.leaf(element, scope => {
            const value = resolveCompositionValue(layout.value, scope)
            label.textContent = plainText(
                resolveCompositionValue(layout.label, scope),
            )

            if (typeof value !== 'number')
                return false

            bar.value = Math.min(
                Math.max(value, 0),
                layout.maximum,
            )

            return true
        })
    }

    private chart(layout: LayoutOf<'chart'>): MountedLayout {
        const element = this.element(this.html`<div className="ui-composition-chart"></div>`)

        return this.leaf(element, scope => {
            const points = (resolveCompositionValue(layout.value, scope) ?? []) as CompositionSeriesPoint[]
            drawCompositionChart(
                element,
                {
                    kind: layout.kind,
                    label: plainText(
                        resolveCompositionValue(layout.label, scope),
                    ),
                    points,
                },
            )

            return points.length > 0
        })
    }

    private action(
        layout: LayoutOf<'action'>,
        initial: Scope,
    ): MountedLayout {
        const {
            host,
            document,
        } = this.context
        const permitted = Boolean(host.onAction && host.operations?.includes(layout.operation))
        const message = this.element(this.html`<span role="status"></span>`)
        let scope = initial
        let destroyed = false
        const run = async (): Promise<void> => {
            button.setDisabled(true)
            message.textContent = ''

            try {
                const input = resolveValues(layout.input ?? {}, scope)
                const operation = scope.manifest.operations?.find(entry => entry.id === layout.operation)

                if (
                    !operation
                    || validateCompositionConfiguration(operation.input, input).length
                )
                    throw new Error('The action input does not match its contract')

                await host.onAction?.({
                    pin: scope.manifest.pin,
                    operation: layout.operation,
                    input,
                })
            } catch (error) {
                host.onError?.(error)

                if (!destroyed)
                    message.textContent = 'The action did not complete.'
            } finally {
                if (!destroyed)
                    button.setDisabled(!permitted)
            }
        }
        const button = createButton({
            document,
            label: '',
            disabled: !permitted,
            onClick: () => void run(),
        })
        const element = this.element(this.html`<div className="ui-composition-action">${button.element}${message}</div>`)

        return {
            element,
            update: next => {
                scope = next
                button.setLabel(
                    plainText(
                        resolveCompositionValue(layout.label, next),
                    ),
                )

                return true
            },
            destroy: () => {
                destroyed = true
                button.destroy()
                element.remove()
            },
        }
    }

    private composition(layout: LayoutOf<'composition'>): MountedLayout {
        const element = this.element(this.html`<div className="ui-composition-nested"></div>`)
        const manifest = this.context.host.resolveComposition?.(layout.pin)
        let view: CompositionTree | undefined

        return {
            element,
            update: scope => {
                const content = {
                    manifest: manifest
                        && compositionPinKey(manifest.pin) === compositionPinKey(layout.pin)
                        ? manifest
                        : undefined,
                    configuration: resolveValues(layout.configuration, scope),
                    inputs: resolveValues(layout.inputs ?? {}, scope),
                }

                if (view)
                    view.update(content)
                else {
                    view = new CompositionTree(this.context, content)
                    element.append(view.element)
                }

                return true
            },
            destroy: () => {
                view?.destroy()
                element.remove()
            },
        }
    }

    private frame(
        layout: LayoutOf<'frame'>,
        scope: Scope,
    ): MountedLayout {
        const view = new CompositionInterfaceView({
            document: this.context.document,
            manifest: scope.manifest,
            interfaceId: layout.interfaceId,
            height: layout.height,
            label: layout.label,
            host: this.context.host.interfaces,
            configuration: scope.configuration,
            inputs: scope.inputs,
        })

        return {
            element: view.element,
            update: next => {
                view.update(next.configuration, next.inputs)

                return true
            },
            destroy: () => view.destroy(),
        }
    }
}

// One revision and its nested revisions. A failure in a nested composition
// shows a placeholder there and leaves the rest of the view working.
class CompositionTree {
    readonly element: HTMLElement
    private mounted: MountedLayout | undefined
    private mountedKey = ''
    private usedBudget = 0

    constructor(
        private readonly context: MountContext,
        content: CompositionContent,
    ) {
        this.element = createDocumentHtml(context.document)`<div className="ui-composition"></div>` as HTMLElement
        this.update(content)
    }

    update(content: CompositionContent): void {
        const { manifest } = content

        try {
            if (!manifest) {
                this.showUnavailable()

                return
            }

            const inputs = content.inputs ?? {}
            const key = compositionPinKey(manifest.pin)

            if (
                this.context.ancestors.includes(key)
                || this.context.ancestors.length >= compositionLimits.graphDepth
            )
                throw new Error(`Composition ${key} is nested too deeply`)

            if (validateCompositionInputs(manifest, inputs).length)
                throw new Error(`Composition ${key} received an input it does not accept`)

            const scope = {
                manifest,
                configuration: resolveCompositionConfiguration(manifest, content.configuration),
                inputs,
            }

            if (key !== this.mountedKey) {
                this.release()
                const { budget } = this.context
                const available = budget.remaining

                try {
                    this.mounted = new CompositionLayoutMounter({
                        ...this.context,
                        ancestors: [...this.context.ancestors, key],
                    }).mount(manifest.layout, scope)
                } finally {
                    this.usedBudget = available - budget.remaining
                }

                this.mountedKey = key
                this.element.replaceChildren(this.mounted.element)
            }

            this.mounted!.element.hidden = !this.mounted!.update(scope)
        } catch (error) {
            this.context.host.onError?.(error)
            this.showUnavailable()
        }
    }

    private showUnavailable(): void {
        this.release()
        // The text stays the same for a deleted, private or unknown revision.
        this.element.replaceChildren(
            createDocumentHtml(this.context.document)`
                <p
                    className="ui-composition-unavailable"
                    role="status"
                >${unavailable}</p>
            ` as HTMLElement,
        )
    }

    private release(): void {
        this.mounted?.destroy()
        this.mounted = undefined
        this.mountedKey = ''
        this.context.budget.remaining += this.usedBudget
        this.usedBudget = 0
    }

    destroy(): void {
        this.release()
        this.element.replaceChildren()
        this.element.remove()
    }
}

// Renders one pinned composition from its manifest. The caller owns the frame
// around it, its position and the connections to other nodes.
export class CompositionView {
    private readonly tree: CompositionTree
    private destroyed = false

    constructor(options: CompositionViewOptions) {
        this.tree = new CompositionTree(
            {
                document: options.document,
                host: options.host ?? {},
                budget: { remaining: compositionLimits.expandedNodes },
                ancestors: [],
            },
            options,
        )
    }

    get element(): HTMLElement {
        return this.tree.element
    }

    update(content: CompositionContent): void {
        if (!this.destroyed)
            this.tree.update(content)
    }

    destroy(): void {
        this.destroyed = true
        this.tree.destroy()
    }
}
