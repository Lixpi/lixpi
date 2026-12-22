import {
    CompositionError,
    compositionBindingField,
    compositionFieldAccepts,
    compositionLimits,
    compositionPinKey,
    isCompositionBinding,
    isCompositionPin,
    parseCompositionInstance,
    parseCompositionManifest,
    resolveCompositionConfiguration,
    validateCompositionInputs,
    validateCompositionValue,
    type CompositionAppearance,
    type CompositionArtworkValue,
    type CompositionFact,
    type CompositionField,
    type CompositionInstance,
    type CompositionIssue,
    type CompositionLayout,
    type CompositionManifest,
    type CompositionPin,
    type CompositionSeriesPoint,
    type CompositionTextValue,
    type CompositionValue,
} from './compositions.ts'

export type CompositionLoader = (
    pin: CompositionPin,
    signal?: AbortSignal,
) => Promise<unknown>

export type CompositionGraph = {
    root: CompositionPin
    // Dependencies precede the compositions that use them.
    manifests: ReadonlyMap<string, CompositionManifest>
}

type CompositionNode = Extract<CompositionLayout, { type: 'composition' }>

const nestedCompositions = (layout: CompositionLayout): CompositionNode[] => {
    if (layout.type === 'composition')
        return [layout]

    return layout.type === 'stack' ? layout.children.flatMap(nestedCompositions) : []
}

const layoutSize = (
    layout: CompositionLayout,
    nested: (pin: CompositionPin) => number,
): number => {
    if (layout.type === 'composition')
        return nested(layout.pin)

    return layout.type === 'stack'
        ? layout.children.reduce((total, child) => total + layoutSize(child, nested), 1)
        : 1
}

const validateSlot = (
    parent: CompositionManifest,
    target: CompositionField,
    value: CompositionValue,
    required: boolean,
    path: string,
): CompositionIssue[] => {
    if (!isCompositionBinding(value))
        return validateCompositionValue(
            target,
            value,
            path,
        )

    const source = compositionBindingField(parent, value)

    if (
        !source
        || !compositionFieldAccepts(target.type, source.type)
    )
        return [{
            path,
            message: `Expected a ${target.type} binding`,
        }]

    // Input payloads arrive at runtime, so they cannot satisfy required configuration.
    const available = value.bind === 'configuration'
        && !value.path
        && (source.required || source.default !== undefined)

    return required
        && !available
        ? [{
            path,
            message: 'A required field is bound to a value that can be missing',
        }]
        : []
}

const validateNesting = (
    parent: CompositionManifest,
    child: CompositionManifest,
    node: CompositionNode,
): CompositionIssue[] => {
    const path = `$.layout[${compositionPinKey(child.pin)}]`
    const issues: CompositionIssue[] = []

    for (const key of Object.keys(node.configuration))
        if (!Object.hasOwn(child.configuration, key))
            issues.push({
                path: `${path}.configuration.${key}`,
                message: 'Unknown field',
            })

    for (const [key, field] of Object.entries(child.configuration)) {
        const required = Boolean(field.required) && field.default === undefined

        if (Object.hasOwn(node.configuration, key))
            issues.push(...validateSlot(
                parent,
                field,
                node.configuration[key],
                required,
                `${path}.configuration.${key}`,
            ))
        else if (required)
            issues.push({
                path: `${path}.configuration.${key}`,
                message: 'Required field is missing',
            })
    }

    const inputs = node.inputs ?? {}

    for (const [id, value] of Object.entries(inputs)) {
        const inputPath = `${path}.inputs.${id}`
        const port = child.ports.find(candidate => candidate.id === id && candidate.direction === 'input')

        if (!port) {
            issues.push({
                path: inputPath,
                message: 'Unknown input port',
            })

            continue
        }

        if (
            isCompositionBinding(value)
            && value.bind === 'input'
            && !value.path
        ) {
            const source = parent.ports.find(candidate => candidate.id === value.name && candidate.direction === 'input')

            if (source?.dataType !== port.dataType)
                issues.push({
                    path: inputPath,
                    message: `Expected ${port.dataType}`,
                })
        }

        const schema = Object.hasOwn(child.dataTypes ?? {}, port.dataType) ? child.dataTypes![port.dataType] : undefined

        if (schema)
            issues.push(...validateSlot(
                parent,
                schema,
                value,
                false,
                inputPath,
            ))
    }

    for (const id of child.requiredInputs ?? [])
        if (!Object.hasOwn(inputs, id))
            issues.push({
                path: `${path}.inputs.${id}`,
                message: 'Required input is missing',
            })

    return issues
}

class CompositionGraphResolver {
    private readonly load: CompositionLoader
    private readonly signal?: AbortSignal
    private readonly manifests = new Map<string, CompositionManifest>()
    private readonly heights = new Map<string, number>()
    private readonly sizes = new Map<string, number>()
    private readonly active = new Set<string>()

    constructor(
        load: CompositionLoader,
        signal?: AbortSignal,
    ) {
        this.load = load
        this.signal = signal
    }

    private async visit(pin: CompositionPin): Promise<void> {
        const key = compositionPinKey(pin)

        if (this.active.has(key))
            throw new CompositionError(
                'cycle',
                'Composition dependencies contain a cycle',
                pin,
            )

        if (this.manifests.has(key))
            return

        if (
            this.active.size >= compositionLimits.graphDepth
            || this.active.size + this.manifests.size >= compositionLimits.graphEntries
        )
            throw new CompositionError(
                'limit',
                'Composition dependencies exceed the supported size',
                pin,
            )

        this.signal?.throwIfAborted()
        this.active.add(key)
        const manifest = parseCompositionManifest(await this.load(pin, this.signal))
        this.signal?.throwIfAborted()

        // An alias or newest revision must never replace a saved pin.
        if (compositionPinKey(manifest.pin) !== key)
            throw new CompositionError(
                'integrity',
                'The registry returned another composition revision',
                pin,
            )

        for (const dependency of manifest.dependencies)
            await this.visit(dependency)

        const height = 1 + Math.max(0, ...manifest.dependencies.map(
            dependency => this.heights.get(
                compositionPinKey(dependency),
            )!,
        ))
        const size = layoutSize(
            manifest.layout,
            dependency => this.sizes.get(
                compositionPinKey(dependency),
            )!,
        )

        // Shared dependencies load once but can still expand many times.
        if (
            height > compositionLimits.graphDepth
            || size > compositionLimits.expandedNodes
        )
            throw new CompositionError(
                'limit',
                'Expanded composition exceeds the supported size',
                pin,
            )

        const issues = nestedCompositions(manifest.layout).flatMap(
            node =>
                validateNesting(
                    manifest,
                    this.manifests.get(
                        compositionPinKey(node.pin),
                    )!,
                    node,
                ),
        )

        if (issues.length)
            throw new CompositionError(
                'invalid',
                'Invalid nested composition',
                pin,
                issues,
            )

        this.heights.set(key, height)
        this.sizes.set(key, size)
        this.active.delete(key)
        this.manifests.set(key, manifest)
    }

    async resolve(root: CompositionPin): Promise<CompositionGraph> {
        await this.visit(root)

        return {
            root,
            manifests: this.manifests,
        }
    }
}

export const resolveCompositionGraph = async (
    root: CompositionPin,
    load: CompositionLoader,
    signal?: AbortSignal,
): Promise<CompositionGraph> => {
    if (!isCompositionPin(root))
        throw new CompositionError('invalid', 'Invalid composition pin')

    return new CompositionGraphResolver(load, signal).resolve(root)
}

// Rendering receives concrete values. Actions and frames retain their owning pin
// because operation and interface IDs are local to a manifest.
export type CompositionElement =
    | {
        type: 'stack'
        direction: 'row' | 'column'
        gap?: number
        surface?: 'card' | 'header' | 'heading' | 'body'
        label?: CompositionTextValue
        description?: CompositionTextValue
        appearance?: CompositionAppearance
        children: CompositionElement[]
    }
    | {
        type: 'text'
        role: 'title' | 'subtitle' | 'body' | 'caption' | 'value'
        value: CompositionTextValue
    }
    | {
        type: 'artwork'
        value: CompositionArtworkValue
        label?: CompositionTextValue
    }
    | {
        type: 'facts'
        value: CompositionFact[]
    }
    | {
        type: 'status'
        value: CompositionTextValue
        tone: 'neutral' | 'positive' | 'warning' | 'negative'
    }
    | {
        type: 'progress'
        value: number
        maximum: number
        label: CompositionTextValue
    }
    | {
        type: 'chart'
        kind: 'bar' | 'line'
        value: CompositionSeriesPoint[]
        label: CompositionTextValue
    }
    | {
        type: 'action'
        pin: CompositionPin
        operation: string
        label: CompositionTextValue
        input: Record<string, unknown>
    }
    | {
        type: 'frame'
        pin: CompositionPin
        interfaceId: string
        height: number
        label: string
        configuration: Record<string, unknown>
        inputs: Record<string, unknown>
    }

type CompositionScope = {
    manifest: CompositionManifest
    configuration: Record<string, unknown>
    inputs: Record<string, unknown>
}

const readValue = (
    scope: CompositionScope,
    value: CompositionValue | undefined,
): unknown => {
    if (!isCompositionBinding(value))
        return value

    let current: unknown = value.bind === 'configuration' ? scope.configuration : scope.inputs

    for (const key of [value.name, ...(value.path ?? [])]) {
        if (
            typeof current !== 'object'
            || current === null
            || !Object.hasOwn(current, key)
        )
            return undefined

        current = (current as Record<string, unknown>)[key]
    }

    return current
}

const readText = (
    scope: CompositionScope,
    value: CompositionValue | undefined,
): CompositionTextValue | undefined => {
    const text = readValue(scope, value)

    if (typeof text === 'number')
        return String(text)

    return (text as CompositionTextValue | undefined)?.length ? (text as CompositionTextValue) : undefined
}

const readEntries = (
    scope: CompositionScope,
    values: Record<string, CompositionValue>,
): Record<string, unknown> =>
    Object.fromEntries(
        Object
            .entries(values)
            .map(([key, value]) => [key, readValue(scope, value)])
            .filter(([, value]) => value !== undefined),
    )

const createScope = (
    manifest: CompositionManifest,
    configuration: Record<string, unknown>,
    inputs: Record<string, unknown>,
): CompositionScope => {
    const issues = validateCompositionInputs(manifest, inputs)

    if (issues.length)
        throw new CompositionError(
            'invalid',
            'Invalid composition input',
            manifest.pin,
            issues,
        )

    return {
        manifest,
        configuration: resolveCompositionConfiguration(manifest, configuration),
        inputs,
    }
}

const materialize = (
    graph: CompositionGraph,
    scope: CompositionScope,
    layout: CompositionLayout,
): CompositionElement | undefined => {
    const { manifest } = scope

    switch (layout.type) {
        case 'stack': {
            const children = layout.children.flatMap(
                child => materialize(
                    graph,
                    scope,
                    child,
                ) ?? [],
            )

            // An empty body or header should not leave padding behind.
            if (
                !children.length
                && layout.surface !== 'card'
            )
                return undefined

            return {
                type: 'stack',
                direction: layout.direction ?? 'column',
                gap: layout.gap,
                surface: layout.surface,
                label: readText(scope, layout.label),
                description: readText(scope, layout.description),
                appearance: readValue(scope, layout.appearance) as CompositionAppearance | undefined,
                children,
            }
        }
        case 'text': {
            const value = readText(scope, layout.value)

            return (
                value && {
                    type: 'text',
                    role: layout.role,
                    value,
                }
            )
        }
        case 'artwork': {
            const value = readValue(scope, layout.value) as CompositionArtworkValue | undefined

            return (
                value && {
                    type: 'artwork',
                    value,
                    label: readText(scope, layout.label),
                }
            )
        }
        case 'facts': {
            const value = readValue(scope, layout.value) as CompositionFact[] | undefined

            return value?.length ? {
                type: 'facts',
                value,
            } : undefined
        }
        case 'status': {
            const value = readText(scope, layout.value)

            return (
                value && {
                    type: 'status',
                    value,
                    tone: layout.tone ?? 'neutral',
                }
            )
        }
        case 'progress': {
            const value = readValue(scope, layout.value) as number | undefined

            return value === undefined ? undefined : {
                type: 'progress',
                value: Math.min(
                    layout.maximum,
                    Math.max(0, value),
                ),
                maximum: layout.maximum,
                label: readText(scope, layout.label) ?? manifest.name,
            }
        }
        case 'chart': {
            const value = readValue(scope, layout.value) as CompositionSeriesPoint[] | undefined

            return value?.length ? {
                type: 'chart',
                kind: layout.kind,
                value,
                label: readText(scope, layout.label) ?? manifest.name,
            } : undefined
        }
        case 'action':
            return {
                type: 'action',
                pin: manifest.pin,
                operation: layout.operation,
                label: readText(scope, layout.label) ?? layout.operation,
                input: readEntries(scope, layout.input ?? {}),
            }
        case 'frame':
            return {
                type: 'frame',
                pin: manifest.pin,
                interfaceId: layout.interfaceId,
                height: layout.height,
                label: layout.label,
                configuration: scope.configuration,
                inputs: scope.inputs,
            }
        case 'composition': {
            const child = graph.manifests.get(
                compositionPinKey(layout.pin),
            )

            if (!child)
                throw new CompositionError(
                    'unavailable',
                    'Composition is unavailable',
                    layout.pin,
                )

            const configuration = Object.fromEntries(
                Object.entries(
                    readEntries(scope, layout.configuration),
                ).map(
                    ([key, value]) => [
                        key,
                        child.configuration[key]?.type === 'text'
                            && typeof value === 'number'
                            ? String(value)
                            : value,
                    ],
                ),
            )

            return materialize(
                graph,
                createScope(
                    child,
                    configuration,
                    readEntries(scope, layout.inputs ?? {}),
                ),
                child.layout,
            )
        }
    }
}

export const materializeComposition = (
    graph: CompositionGraph,
    instance: CompositionInstance,
    inputs: Record<string, unknown> = {},
): CompositionElement | undefined => {
    const {
        pin,
        configuration,
    } = parseCompositionInstance(instance)
    const manifest = graph.manifests.get(
        compositionPinKey(pin),
    )

    if (
        !manifest
        || compositionPinKey(graph.root) !== compositionPinKey(pin)
    )
        throw new CompositionError(
            'unavailable',
            'Composition is unavailable',
            pin,
        )

    return materialize(
        graph,
        createScope(
            manifest,
            configuration,
            inputs,
        ),
        manifest.layout,
    )
}
