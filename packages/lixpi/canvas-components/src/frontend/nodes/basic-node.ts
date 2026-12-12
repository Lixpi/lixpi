import {
    applyStyle,
    createDocumentHtml,
} from '@lixpi/ui-primitives/dom'
import {
    Lifetime,
    type ComponentContext,
    type NodeRegistration,
    type NodeView,
} from '@lixpi/canvas-engine/frontend/runtime'
import {
    type CanvasEngineRect,
    type CanvasViewport,
    type EngineNode,
    type NodeGeometryPolicy,
} from '@lixpi/canvas-engine/shared'

export type CanvasBasicNodeShape = 'rectangle' | 'ellipse'

export type CanvasBasicNodeBorder = {
    width: number
    style?: 'solid' | 'dashed' | 'dotted'
    color: string
}

export type CanvasBasicNodeShadow = {
    offsetX: number
    offsetY: number
    blur: number
    spread: number
    color: string
}

// An absent field leaves that part to the canvas theme and the host's
// stylesheet. Null removes it: no fill, no border or no shadow.
export type CanvasBasicNodeAppearance = {
    shape?: CanvasBasicNodeShape
    radius?: number
    fill?: string | null
    border?: CanvasBasicNodeBorder | null
    // A CSS shadow value lets a host pass a theme shadow unchanged.
    shadow?: CanvasBasicNodeShadow | string | null
    textColor?: string
}

export type CanvasBasicNodeOptions = {
    // Creates a new frame element in this document.
    document?: Document
    // Turns an element the host already owns, such as a node shell, into the
    // frame. Destroying the basic node restores that element.
    element?: HTMLElement
    className?: string
    appearance?: CanvasBasicNodeAppearance
    content?: readonly Node[]
}

const properties = {
    radius: '--canvas-basic-node-radius',
    fill: '--canvas-basic-node-fill',
    borderWidth: '--canvas-basic-node-border-width',
    borderStyle: '--canvas-basic-node-border-style',
    borderColor: '--canvas-basic-node-border-color',
    shadow: '--canvas-basic-node-shadow',
    textColor: '--canvas-basic-node-text-color',
} as const

const shadowValue = (shadow: CanvasBasicNodeShadow | string): string => typeof shadow === 'string'
    ? shadow
    : `${shadow.offsetX}px ${shadow.offsetY}px ${shadow.blur}px ${shadow.spread}px ${shadow.color}`

const assertAppearanceNumber = (
    name: string,
    value: number | undefined,
    nonnegative = false,
): void => {
    if (
        value !== undefined
        && (!Number.isFinite(value) || (nonnegative && value < 0))
    )
        throw new Error(`${name} must be a finite ${nonnegative ? 'nonnegative ' : ''}number`)
}

// Resolves an appearance to the custom properties the basic node stylesheet
// reads. A property missing from the result falls back to the theme.
export const getCanvasBasicNodeProperties = (appearance: CanvasBasicNodeAppearance): Partial<Record<keyof typeof properties, string>> => {
    assertAppearanceNumber(
        'Radius',
        appearance.radius,
        true,
    )
    assertAppearanceNumber(
        'Border width',
        appearance.border?.width,
        true,
    )

    if (
        appearance.shadow
        && typeof appearance.shadow !== 'string'
    ) {
        assertAppearanceNumber('Shadow horizontal offset', appearance.shadow.offsetX)
        assertAppearanceNumber('Shadow vertical offset', appearance.shadow.offsetY)
        assertAppearanceNumber(
            'Shadow blur',
            appearance.shadow.blur,
            true,
        )
        assertAppearanceNumber('Shadow spread', appearance.shadow.spread)
    }

    const resolved: Partial<Record<keyof typeof properties, string>> = {}

    if (appearance.shape === 'ellipse')
        resolved.radius = '50%'
    else if (appearance.radius !== undefined)
        resolved.radius = `${appearance.radius}px`

    if (appearance.fill !== undefined)
        resolved.fill = appearance.fill ?? 'transparent'

    if (appearance.border === null)
        resolved.borderWidth = '0px'
    else if (appearance.border) {
        resolved.borderWidth = `${appearance.border.width}px`
        resolved.borderStyle = appearance.border.style ?? 'solid'
        resolved.borderColor = appearance.border.color
    }

    if (appearance.shadow !== undefined)
        resolved.shadow = appearance.shadow === null ? 'none' : shadowValue(appearance.shadow)

    if (appearance.textColor !== undefined)
        resolved.textColor = appearance.textColor

    return resolved
}

// The frame every canvas node is drawn in: radius, optional fill, border and
// shadow around whatever content the host places inside. Appearance lives in
// custom properties on the frame, so a stylesheet can supply theme values and
// stored configuration can replace them per node.
export class CanvasBasicNode {
    readonly element: HTMLElement
    private readonly lifetime = new Lifetime()
    private content: readonly Node[] = []

    constructor(options: CanvasBasicNodeOptions) {
        getCanvasBasicNodeProperties(options.appearance ?? {})

        const originallySelected = options.element?.classList.contains('is-selected') ?? false

        if (options.element) {
            this.element = options.element

            // Only classes added here are removed again on destroy.
            const requested = [
                'canvas-basic-node',
                ...options.className?.split(/\s+/).filter(Boolean) ?? [],
            ]
            const classes = requested.filter(name => !this.element.classList.contains(name))
            this.element.classList.add(...classes)
            this.lifetime.own(() => this.element.classList.remove(...classes))
        } else {
            const html = createDocumentHtml(options.document ?? document)
            this.element = html`<div className=${`canvas-basic-node ${options.className ?? ''}`.trim()}></div>` as HTMLElement
            this.lifetime.own(() => this.element.remove())
        }

        const originalProperties = Object.values(properties).map(
            property => ({
                property,
                value: this.element.style.getPropertyValue(property),
                priority: this.element.style.getPropertyPriority(property),
            }),
        )
        const originalShape = this.element.dataset.basicNodeShape
        this.lifetime.own(() => {
            for (const {
                property,
                value,
                priority,
            } of originalProperties)
                if (value)
                    this.element.style.setProperty(
                        property,
                        value,
                        priority,
                    )
                else
                    this.element.style.removeProperty(property)

            if (originalShape === undefined)
                delete this.element.dataset.basicNodeShape
            else
                this.element.dataset.basicNodeShape = originalShape

            this.element.classList.toggle('is-selected', originallySelected)
        })
        this.lifetime.own(() => this.setContent([]))
        this.setAppearance(options.appearance ?? {})
        this.setContent(options.content ?? [])
    }

    setAppearance(appearance: CanvasBasicNodeAppearance): void {
        if (this.lifetime.signal.aborted)
            return

        const resolved = getCanvasBasicNodeProperties(appearance)

        for (const [key, property] of Object.entries(properties) as Array<[keyof typeof properties, string]>) {
            const value = resolved[key]

            if (value === undefined)
                this.element.style.removeProperty(property)
            else
                this.element.style.setProperty(property, value)
        }

        this.element.dataset.basicNodeShape = appearance.shape ?? 'rectangle'
    }

    // Replaces the content this frame was given. Elements the host appended
    // itself, such as shell handles, stay in place.
    setContent(content: readonly Node[]): void {
        for (const node of this.content)
            if (node.parentNode === this.element)
                node.parentNode.removeChild(node)

        this.content = this.lifetime.signal.aborted ? [] : [...content]

        if (this.content.length)
            this.element.append(...this.content)
    }

    setSelected(selected: boolean): void {
        if (!this.lifetime.signal.aborted)
            this.element.classList.toggle('is-selected', selected)
    }

    destroy(): void {
        this.lifetime.destroy()
    }
}

export type CanvasBasicNodeContent<Data> = (
    host: HTMLElement,
    node: EngineNode<Data>,
    context: ComponentContext,
) => {
    update?: (node: EngineNode<Data>) => void
    destroy: () => void
}

export type CanvasBasicNodeRegistrationOptions<Data> = {
    type: string
    geometry: NodeGeometryPolicy<Data>
    getAppearance: (node: EngineNode<Data>) => CanvasBasicNodeAppearance
    className?: string
    content?: CanvasBasicNodeContent<Data>
}

class CanvasBasicNodeView<Data> implements NodeView<Data> {
    private readonly lifetime = new Lifetime()
    private readonly frame: CanvasBasicNode
    private readonly content: ReturnType<CanvasBasicNodeContent<Data>> | undefined

    constructor(
        node: EngineNode<Data>,
        context: ComponentContext,
        private readonly options: CanvasBasicNodeRegistrationOptions<Data>,
    ) {
        this.frame = new CanvasBasicNode({
            document: context.contentRoot.ownerDocument,
            className: options.className,
            appearance: options.getAppearance(node),
        })
        this.lifetime.own(() => this.frame.destroy())

        try {
            applyStyle(
                this.frame.element,
                {
                    position: 'absolute',
                    left: '0px',
                    top: '0px',
                },
            )
            context.contentRoot.append(this.frame.element)

            if (options.content) {
                this.content = options.content(
                    this.frame.element,
                    node,
                    context,
                )
                this.lifetime.own(() => this.content?.destroy())
            }
        } catch (error) {
            this.lifetime.destroy()

            throw error
        }
    }

    update(node: EngineNode<Data>): void {
        if (this.lifetime.signal.aborted)
            return

        this.frame.setAppearance(
            this.options.getAppearance(node),
        )
        this.content?.update?.(node)
    }

    setGeometry(
        bounds: CanvasEngineRect,
        _viewport: CanvasViewport,
    ): void {
        if (!this.lifetime.signal.aborted)
            applyStyle(
                this.frame.element,
                {
                    width: `${bounds.width}px`,
                    height: `${bounds.height}px`,
                },
            )
    }

    setSelected(selected: boolean): void {
        this.frame.setSelected(selected)
    }

    setVisible(visible: boolean): void {
        if (!this.lifetime.signal.aborted)
            this.frame.element.hidden = !visible
    }

    destroy = (): void => void this.lifetime.destroy()
}

// Registers a node type drawn as a basic node frame. The host supplies the
// geometry policy, the appearance for each node and optional content.
export const createBasicNodeRegistration = <Data>(options: CanvasBasicNodeRegistrationOptions<Data>): NodeRegistration<Data> => ({
    type: options.type,
    geometry: options.geometry,
    mount: (node, context) => new CanvasBasicNodeView(
        node,
        context,
        options,
    ),
})
