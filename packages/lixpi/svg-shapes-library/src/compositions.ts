// The manifest contract is versioned separately from the revision assigned to an entry.
export const compositionManifestVersion = 1

export const compositionPrimitives = [
    'stack',
    'text',
    'artwork',
    'facts',
    'status',
    'progress',
    'chart',
    'action',
    'composition',
    'frame',
] as const

export const compositionLimits = {
    manifestBytes: 256 * 1024,
    configurationBytes: 128 * 1024,
    jsonDepth: 32,
    jsonValues: 20_000,
    layoutNodes: 512,
    layoutDepth: 24,
    fields: 128,
    ports: 64,
    dependencies: 64,
    examples: 32,
    graphEntries: 128,
    graphDepth: 16,
    expandedNodes: 4096,
} as const

export type CompositionPrimitive = typeof compositionPrimitives[number]

export type CompositionPin = {
    entryId: string
    revision: number
}

export type CompositionInstance = {
    pin: CompositionPin
    configuration: Record<string, unknown>
    // Several visual instances can name one deployment. The pin never implies one.
    deploymentId?: string
}

export type CompositionPort = {
    id: string
    direction: 'input' | 'output'
    dataType: string
    // Without this flag, the port accepts one connection.
    multiple?: boolean
}

export type CompositionTextValue = string | (string | { strong: string })[]

export type CompositionArtworkValue = (
    | { shapeId: string }
    | { url: string }
    | { svg: string }
) & {
    label?: string
}

export type CompositionFact = {
    label: string
    value: string
}

export type CompositionSeriesPoint = {
    label: string
    value: number
}

export type CompositionAppearance = {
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

export type CompositionField = {
    type:
        | 'string'
        | 'number'
        | 'integer'
        | 'boolean'
        | 'array'
        | 'object'
        | 'text'
        | 'artwork'
        | 'facts'
        | 'series'
        | 'appearance'
    title?: string
    description?: string
    required?: boolean
    default?: unknown
    enum?: (string | number)[]
    minimum?: number
    maximum?: number
    maxLength?: number
    items?: CompositionField
    properties?: CompositionFields
}

export type CompositionFields = Record<string, CompositionField>

export type CompositionBinding = {
    bind: 'configuration' | 'input'
    // A configuration field name or an input port ID.
    name: string
    path?: string[]
}

export type CompositionValue = CompositionBinding | string | number | boolean | unknown[] | Record<string, unknown>

export type CompositionLayout =
    | {
        type: 'stack'
        direction?: 'row' | 'column'
        gap?: number
        surface?: 'card' | 'header' | 'heading' | 'body'
        label?: CompositionValue
        description?: CompositionValue
        appearance?: CompositionValue
        children: CompositionLayout[]
    }
    | {
        type: 'text'
        role: 'title' | 'subtitle' | 'body' | 'caption' | 'value'
        value: CompositionValue
    }
    | {
        type: 'artwork'
        value: CompositionValue
        label?: CompositionValue
    }
    | {
        type: 'facts'
        value: CompositionValue
    }
    | {
        type: 'status'
        value: CompositionValue
        tone?: 'neutral' | 'positive' | 'warning' | 'negative'
    }
    | {
        type: 'progress'
        value: CompositionValue
        maximum: number
        label: CompositionValue
    }
    | {
        type: 'chart'
        kind: 'bar' | 'line'
        value: CompositionValue
        label: CompositionValue
    }
    | {
        type: 'action'
        operation: string
        label: CompositionValue
        input?: Record<string, CompositionValue>
    }
    | {
        type: 'composition'
        pin: CompositionPin
        configuration: Record<string, CompositionValue>
        inputs?: Record<string, CompositionValue>
    }
    | {
        type: 'frame'
        interfaceId: string
        height: number
        label: string
    }

export type CompositionOperation = {
    id: string
    description: string
    input: CompositionFields
    output: CompositionFields
    errors: string[]
    permissions: string[]
}

export type CompositionArtifact = {
    path: string
    mediaType: string
    sha256: string
    bytes: number
    origin: string
    rights: string
}

export type CompositionInterface = {
    id: string
    // Names a pinned artifact, never a mutable or remote URL.
    entry: string
    capabilities: string[]
}

export type CompositionWorkload = {
    id: string
    lifecycle: 'job' | 'service'
    source:
        | {
            kind: 'image'
            repository: string
            digest: string
        }
        | {
            kind: 'repository'
            url: string
            commit: string
            buildFile: string
        }
    architectures: ('amd64' | 'arm64')[]
    operations: string[]
}

export type CompositionExample = {
    id: string
    name: string
    description?: string
    configuration: Record<string, unknown>
    // Synthetic payloads keyed by input port ID.
    inputs?: Record<string, unknown>
}

export type CompositionManifest = {
    schemaVersion: 1
    pin: CompositionPin
    name: string
    description: string
    tags?: string[]
    requires: {
        sdk?: number
        primitives: CompositionPrimitive[]
        capabilities: string[]
    }
    configuration: CompositionFields
    ports: CompositionPort[]
    requiredInputs?: string[]
    // Payload contracts keyed by the data types used by this composition's ports.
    dataTypes?: CompositionFields
    operations?: CompositionOperation[]
    dependencies: CompositionPin[]
    layout: CompositionLayout
    interfaces?: CompositionInterface[]
    workloads?: CompositionWorkload[]
    artifacts?: CompositionArtifact[]
    examples: CompositionExample[]
    provenance?: {
        publisher: string
        license: string
        source?: string
    }
}

export type CompositionSummary = {
    pin: CompositionPin
    name: string
    description: string
    tags: string[]
    ports: CompositionPort[]
    operations: string[]
    capabilities: string[]
    lifecycles: CompositionWorkload['lifecycle'][]
}

export type CompositionIndex = {
    schemaVersion: 1
    revision: string
    count: number
    pages: string[]
}

export type CompositionPage = {
    schemaVersion: 1
    entries: CompositionSummary[]
}

export type CompositionHistory = {
    schemaVersion: 1
    entryId: string
    revisions: {
        revision: number
        // Added by the publisher and checked when the exact revision is read.
        sha256?: string
    }[]
}

export type CompositionIssue = {
    path: string
    message: string
}

export class CompositionError extends Error {
    readonly code: 'invalid' | 'unsupported' | 'unavailable' | 'integrity' | 'cycle' | 'limit'
    readonly pin?: CompositionPin
    readonly issues: CompositionIssue[]

    // Explicit fields keep this module compatible with Node's type stripping.
    constructor(
        code: CompositionError['code'],
        message: string,
        pin?: CompositionPin,
        issues: CompositionIssue[] = [],
    ) {
        super(message)
        this.name = 'CompositionError'
        this.code = code
        this.pin = pin
        this.issues = issues
    }
}

const identifier = /^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/
const dataTypePattern = /^[a-z0-9][a-z0-9._+-]*(?:\/[a-z0-9][a-z0-9._+-]*)+$/
const capabilityPattern = /^[a-z][a-z0-9._:-]{0,127}$/
const digestPattern = /^[a-f0-9]{64}$/
const artifactPattern = /^(?:[a-zA-Z0-9][a-zA-Z0-9._-]*\/)*[a-zA-Z0-9][a-zA-Z0-9._-]*$/
const shapePattern = /^(?:[a-z0-9][a-z0-9._-]*\/){3,}[a-z0-9][a-z0-9._-]*$/
const fieldTypes = [
    'string',
    'number',
    'integer',
    'boolean',
    'array',
    'object',
    'text',
    'artwork',
    'facts',
    'series',
    'appearance',
]
const appearanceSizes = ['iconSize', 'titleSize', 'bodySize', 'metadataSize']
const appearanceColors = [
    'textColor',
    'mutedColor',
    'iconColor',
    'background',
    'headerBackground',
    'metadataBackground',
    'dividerColor',
]

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value)

const isText = (
    value: unknown,
    maximum = 2000,
): value is string => typeof value === 'string' && value.trim().length > 0 && value.length <= maximum

const hasOnly = (
    value: Record<string, unknown>,
    keys: readonly string[],
): boolean => Object.keys(value).every(key => keys.includes(key))

const own = (
    value: Record<string, unknown>,
    key: string,
): unknown => (Object.hasOwn(value, key) ? value[key] : undefined)

export const isCompositionEntryId = (value: unknown): value is string =>
    typeof value === 'string' && value.length <= 200 && /^[a-z0-9][a-z0-9._-]*\/[a-z0-9][a-z0-9._-]*$/.test(value)

export const isCompositionPin = (value: unknown): value is CompositionPin => isObject(value)
    && hasOnly(value, ['entryId', 'revision'])
    && isCompositionEntryId(value.entryId)
    && Number.isSafeInteger(value.revision)
    && (value.revision as number) > 0

export const compositionPinKey = (pin: CompositionPin): string => `${pin.entryId}@${pin.revision}`

export const isCompositionBinding = (value: unknown): value is CompositionBinding =>
    isObject(value)
        && hasOnly(value, ['bind', 'name', 'path'])
        && (value.bind === 'configuration' || value.bind === 'input')
        && typeof value.name === 'string'
        && identifier.test(value.name)
        && (
        value.path === undefined
        || (Array.isArray(value.path)
            && value.path.length > 0
            && value.path.length <= 8
            && value.path.every(part => typeof part === 'string' && identifier.test(part)))
    )

// The value budget also stops cyclic in-memory objects before serialization.
const isBoundedJson = (
    value: unknown,
    maximumBytes: number,
): boolean => {
    let remaining: number = compositionLimits.jsonValues
    const visit = (
        current: unknown,
        depth: number,
    ): boolean => {
        remaining--

        if (
            remaining < 0
            || depth > compositionLimits.jsonDepth
        )
            return false

        if (
            current === null
            || typeof current === 'string'
            || typeof current === 'boolean'
        )
            return true

        if (typeof current === 'number')
            return Number.isFinite(current)

        if (Array.isArray(current))
            return current.every(item => visit(item, depth + 1))

        return isObject(current) && Object.values(current).every(item => visit(item, depth + 1))
    }

    return visit(value, 0) && new TextEncoder().encode(
        JSON.stringify(value),
    ).length <= maximumBytes
}

const isArtwork = (value: unknown): boolean => {
    if (
        !isObject(value)
        || !hasOnly(value, ['shapeId', 'url', 'svg', 'label'])
    )
        return false

    if (
        value.label !== undefined
        && !isText(value.label, 200)
    )
        return false

    const sources = ['shapeId', 'url', 'svg'].filter(key => Object.hasOwn(value, key))

    if (sources.length !== 1)
        return false

    if (typeof value.shapeId === 'string')
        return value.shapeId.length <= 512 && shapePattern.test(value.shapeId)

    if (typeof value.url === 'string') {
        if (
            value.url.length > 2048
            || /[\s\\]/.test(value.url)
        )
            return false

        return /^\/(?!\/)/.test(value.url) || /^https?:\/\/[^/]/i.test(value.url)
    }

    return typeof value.svg === 'string' && value.svg.length <= 65_536 && /^\s*<svg[\s>]/.test(value.svg)
}

const isAppearance = (value: unknown): boolean =>
    isObject(value)
        && hasOnly(value, [...appearanceSizes, ...appearanceColors])
        && Object.entries(value).every(
            ([key, entry]) =>
            appearanceSizes.includes(key)
                ? typeof entry === 'number' && Number.isFinite(entry) && entry > 0 && entry <= 512
                : typeof entry === 'string' && entry.length <= 200 && /^[#a-zA-Z0-9 (),.%/_-]+$/.test(entry) && !/url\s*\(/i.test(entry),
        )

const semanticValue = (
    type: CompositionField['type'],
    value: unknown,
): boolean => {
    switch (type) {
        case 'string':
            return typeof value === 'string'
        case 'number':
            return typeof value === 'number' && Number.isFinite(value)
        case 'integer':
            return Number.isSafeInteger(value)
        case 'boolean':
            return typeof value === 'boolean'
        case 'array':
            return Array.isArray(value)
        case 'object':
            return isObject(value)
        case 'text':
            return typeof value === 'string' || (Array.isArray(value) && value.every(
                part => typeof part === 'string' || (isObject(part) && hasOnly(part, ['strong']) && typeof part.strong === 'string'),
            ))
        case 'artwork':
            return isArtwork(value)
        case 'facts':
            return Array.isArray(value) && value.every(
                fact => isObject(fact) && hasOnly(fact, ['label', 'value']) && isText(fact.label, 200) && typeof fact.value === 'string',
            )
        case 'series':
            return Array.isArray(value) && value.length <= 1000 && value.every(
                point =>
                    isObject(point)
                    && hasOnly(point, ['label', 'value'])
                    && isText(point.label, 200)
                    && typeof point.value === 'number'
                    && Number.isFinite(point.value),
            )
        case 'appearance':
            return isAppearance(value)
        default:
            return false
    }
}

export const validateCompositionValue = (
    field: CompositionField,
    value: unknown,
    path = '$',
): CompositionIssue[] => {
    if (!semanticValue(field.type, value))
        return [{
            path,
            message: `Expected ${field.type}`,
        }]

    const issues: CompositionIssue[] = []

    if (
        field.enum
        && !field.enum.includes(value as string | number)
    )
        issues.push({
            path,
            message: 'Value is not in the allowed set',
        })

    if (typeof value === 'number') {
        if (
            field.minimum !== undefined
            && value < field.minimum
        )
            issues.push({
                path,
                message: `Value is below ${field.minimum}`,
            })

        if (
            field.maximum !== undefined
            && value > field.maximum
        )
            issues.push({
                path,
                message: `Value is above ${field.maximum}`,
            })
    }

    if (
        field.maxLength !== undefined
        && (typeof value === 'string' || Array.isArray(value))
        && value.length > field.maxLength
    )
        issues.push({
            path,
            message: `Value is longer than ${field.maxLength}`,
        })

    if (
        field.type === 'array'
        && field.items
    ) for (const [index, item] of (value as unknown[]).entries())
        issues.push(...validateCompositionValue(
            field.items,
            item,
            `${path}[${index}]`,
        ))

    if (
        field.type === 'object'
        && field.properties
    )
        issues.push(...validateCompositionConfiguration(
            field.properties,
            value,
            path,
        ))

    return issues
}

// An absent field is valid when its schema can supply a default.
export const validateCompositionConfiguration = (
    fields: CompositionFields,
    value: unknown,
    path = '$.configuration',
): CompositionIssue[] => {
    if (!isObject(value))
        return [{
            path,
            message: 'Expected object',
        }]

    const issues: CompositionIssue[] = []

    for (const key of Object.keys(value))
        if (!Object.hasOwn(fields, key))
            issues.push({
                path: `${path}.${key}`,
                message: 'Unknown field',
            })

    for (const [key, field] of Object.entries(fields)) {
        if (Object.hasOwn(value, key))
            issues.push(...validateCompositionValue(
                field,
                value[key],
                `${path}.${key}`,
            ))
        else if (
            field.required
            && field.default === undefined
        )
            issues.push({
                path: `${path}.${key}`,
                message: 'Required field is missing',
            })
    }

    return issues
}

export const resolveCompositionConfiguration = (
    manifest: CompositionManifest,
    configuration: Record<string, unknown>,
): Record<string, unknown> => {
    const issues = validateCompositionConfiguration(manifest.configuration, configuration)

    if (!isBoundedJson(configuration, compositionLimits.configurationBytes))
        issues.push({
            path: '$.configuration',
            message: 'Configuration exceeds the supported size or is not JSON',
        })

    if (issues.length)
        throw new CompositionError(
            'invalid',
            'Invalid composition configuration',
            manifest.pin,
            issues,
        )

    const defaults = Object
        .entries(manifest.configuration)
        .filter(([, field]) => field.default !== undefined)
        .map(([key, field]) => [key, field.default])

    return structuredClone({
        ...Object.fromEntries(defaults),
        ...configuration,
    })
}

const fieldKeys = [
    'type',
    'title',
    'description',
    'required',
    'default',
    'enum',
    'minimum',
    'maximum',
    'maxLength',
    'items',
    'properties',
]

const layoutKeys: Record<CompositionPrimitive, string[]> = {
    stack: ['type', 'direction', 'gap', 'surface', 'label', 'description', 'appearance', 'children'],
    text: ['type', 'role', 'value'],
    artwork: ['type', 'value', 'label'],
    facts: ['type', 'value'],
    status: ['type', 'value', 'tone'],
    progress: ['type', 'value', 'maximum', 'label'],
    chart: ['type', 'kind', 'value', 'label'],
    action: ['type', 'operation', 'label', 'input'],
    composition: ['type', 'pin', 'configuration', 'inputs'],
    frame: ['type', 'interfaceId', 'height', 'label'],
}

// Numbers and strings can fill a text slot; other values must keep their semantic type.
export const compositionFieldAccepts = (
    target: CompositionField['type'],
    source: CompositionField['type'],
): boolean => target === source
    || (target === 'number' && source === 'integer')
    || (target === 'text' && ['string', 'number', 'integer'].includes(source))

export const compositionBindingField = (
    manifest: Pick<CompositionManifest, 'configuration' | 'ports' | 'dataTypes'>,
    binding: CompositionBinding,
): CompositionField | undefined => {
    let field: CompositionField | undefined

    if (binding.bind === 'configuration')
        field = own(manifest.configuration, binding.name) as CompositionField | undefined
    else {
        const port = manifest.ports.find(candidate => candidate.id === binding.name && candidate.direction === 'input')
        field = port && (own(manifest.dataTypes ?? {}, port.dataType) as CompositionField | undefined)
    }

    for (const part of binding.path ?? [])
        field = field?.type === 'object'
            ? own(field.properties ?? {}, part) as CompositionField | undefined
            : undefined

    return field
}

// Collect all independent errors so an author can correct a manifest in one pass.
class ManifestValidator {
    readonly issues: CompositionIssue[] = []
    private nodes = 0
    private readonly primitives = new Set<string>()
    private readonly value: Record<string, unknown>
    private readonly manifest: CompositionManifest

    constructor(value: Record<string, unknown>) {
        this.value = value
        this.manifest = value as CompositionManifest
    }

    private check(
        valid: boolean,
        path: string,
        message: string,
    ): boolean {
        if (!valid)
            this.issues.push({
                path,
                message,
            })

        return valid
    }

    private list(
        value: unknown,
        path: string,
        maximum: number,
        optional = false,
    ): unknown[] {
        if (
            value === undefined
            && optional
        )
            return []

        return this.check(
            Array.isArray(value) && value.length <= maximum,
            path,
            `Expected an array with at most ${maximum} items`,
        ) ? value as unknown[] : []
    }

    private unique(
        values: unknown[],
        path: string,
    ): void {
        this.check(
            new Set(values).size === values.length,
            path,
            'Values must be unique',
        )
    }

    private names(
        value: unknown,
        path: string,
        pattern: RegExp,
        optional = false,
    ): string[] {
        const values = this.list(
            value,
            path,
            128,
            optional,
        )
        this.check(
            values.every(item => typeof item === 'string' && pattern.test(item)),
            path,
            'Contains an invalid name',
        )
        this.unique(values, path)

        return values as string[]
    }

    private objects(
        value: unknown,
        path: string,
        maximum: number,
        keys: string[],
        optional = false,
    ): Record<string, unknown>[] {
        const result = this.list(
            value,
            path,
            maximum,
            optional,
        ).filter(
            (item, index) =>
                this.check(
                    isObject(item) && hasOnly(item, keys),
                    `${path}[${index}]`,
                    'Expected a supported object',
                ),
        ) as Record<string, unknown>[]

        if (keys.includes('id')) {
            this.check(
                result.every(item => typeof item.id === 'string' && identifier.test(item.id)),
                path,
                'Contains an invalid ID',
            )
            this.unique(
                result.map(item => item.id),
                path,
            )
        }

        return result
    }

    private fields(
        value: unknown,
        path: string,
        pattern = identifier,
    ): boolean {
        if (!this.check(
            isObject(value),
            path,
            'Expected field definitions',
        ))
            return false

        const entries = Object.entries(value as Record<string, unknown>)
        let valid = this.check(
            entries.length <= compositionLimits.fields,
            path,
            'Too many fields',
        )

        for (const [key, field] of entries) {
            valid = this.check(
                pattern.test(key),
                `${path}.${key}`,
                'Invalid field name',
            ) && valid
            valid = this.field(field, `${path}.${key}`) && valid
        }

        return valid
    }

    private field(
        value: unknown,
        path: string,
    ): boolean {
        if (!this.check(
            isObject(value) && hasOnly(value, fieldKeys) && fieldTypes.includes(value.type as string),
            path,
            'Unsupported field definition',
        ))
            return false

        const field = value as CompositionField
        const numeric = field.type === 'number' || field.type === 'integer'
        const bounds = [field.minimum, field.maximum].filter(bound => bound !== undefined)
        let valid = this.check(
            (bounds.length === 0 || numeric)
            && bounds.every(bound => typeof bound === 'number' && Number.isFinite(bound))
            && (bounds.length < 2 || field.minimum! <= field.maximum!),
            path,
            'Invalid numeric bounds',
        )
        valid = this.check(
            (field.title === undefined || isText(field.title, 200))
            && (field.description === undefined || isText(field.description))
            && (field.required === undefined || typeof field.required === 'boolean')
            && (field.maxLength === undefined || (Number.isSafeInteger(field.maxLength) && field.maxLength >= 0)),
            path,
            'Invalid field metadata',
        ) && valid
        valid = this.check(
            field.enum === undefined
            || ((numeric || field.type === 'string')
                && Array.isArray(field.enum)
                && field.enum.length > 0
                && new Set(field.enum).size === field.enum.length
                && field.enum.every(item => semanticValue(field.type, item))),
            path,
            'Invalid allowed values',
        ) && valid

        if (field.items !== undefined)
            valid = this.check(
                field.type === 'array',
                path,
                'Only arrays can define items',
            )
                && this.field(field.items, `${path}.items`)
                && valid

        if (field.properties !== undefined)
            valid = this.check(
                field.type === 'object',
                path,
                'Only objects can define properties',
            )
                && this.fields(field.properties, `${path}.properties`)
                && valid

        if (
            valid
            && Object.hasOwn(field, 'default')
        ) {
            const issues = validateCompositionValue(
                field,
                field.default,
                `${path}.default`,
            )
            this.issues.push(...issues)
            valid = issues.length === 0
        }

        return valid
    }

    private slot(
        value: unknown,
        type: CompositionField['type'],
        path: string,
    ): void {
        if (
            isObject(value)
            && Object.hasOwn(value, 'bind')
        ) {
            if (!this.check(
                isCompositionBinding(value),
                path,
                'Invalid binding',
            ))
                return

            const field = compositionBindingField(this.manifest, value as CompositionBinding)

            if (this.check(
                field !== undefined,
                path,
                'Unknown binding',
            ))
                this.check(
                    compositionFieldAccepts(type, field!.type),
                    path,
                    `Expected a ${type} binding`,
                )

            return
        }

        this.issues.push(...validateCompositionValue(
            { type },
            value,
            path,
        ))
    }

    // Child schemas are checked during graph resolution. Local references are checked here.
    private references(
        value: unknown,
        path: string,
    ): void {
        if (!this.check(
            isObject(value),
            path,
            'Expected an object',
        ))
            return

        for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
            this.check(
                identifier.test(key),
                `${path}.${key}`,
                'Invalid name',
            )

            if (
                isObject(entry)
                && Object.hasOwn(entry, 'bind')
            )
                this.check(
                    isCompositionBinding(entry) && compositionBindingField(this.manifest, entry) !== undefined,
                    `${path}.${key}`,
                    'Unknown binding',
                )
        }
    }

    private layout(
        value: unknown,
        path: string,
        depth: number,
    ): void {
        this.nodes++

        if (!this.check(
            depth <= compositionLimits.layoutDepth && this.nodes <= compositionLimits.layoutNodes,
            path,
            'Layout exceeds the supported size',
        ))
            return

        if (!this.check(
            isObject(value) && compositionPrimitives.includes(value.type as CompositionPrimitive),
            path,
            'Unsupported primitive',
        ))
            return

        const node = value as CompositionLayout
        this.primitives.add(node.type)
        this.check(
            hasOnly(value as Record<string, unknown>, layoutKeys[node.type]),
            path,
            'Unknown layout property',
        )

        switch (node.type) {
            case 'stack':
                this.check(
                    (node.direction === undefined || ['row', 'column'].includes(node.direction))
                    && (node.surface === undefined || ['card', 'header', 'heading', 'body'].includes(node.surface))
                    && (node.gap === undefined || (Number.isFinite(node.gap) && node.gap >= 0 && node.gap <= 256)),
                    path,
                    'Invalid stack settings',
                )

                if (node.label !== undefined)
                    this.slot(
                        node.label,
                        'text',
                        `${path}.label`,
                    )

                if (node.description !== undefined)
                    this.slot(
                        node.description,
                        'text',
                        `${path}.description`,
                    )

                if (node.appearance !== undefined)
                    this.slot(
                        node.appearance,
                        'appearance',
                        `${path}.appearance`,
                    )

                for (const [index, child] of this.list(
                    node.children,
                    `${path}.children`,
                    compositionLimits.layoutNodes,
                ).entries())
                    this.layout(
                        child,
                        `${path}.children[${index}]`,
                        depth + 1,
                    )

                break
            case 'text':
                this.check(
                    ['title', 'subtitle', 'body', 'caption', 'value'].includes(node.role),
                    path,
                    'Invalid text role',
                )
                this.slot(
                    node.value,
                    'text',
                    `${path}.value`,
                )

                break
            case 'artwork':
                this.slot(
                    node.value,
                    'artwork',
                    `${path}.value`,
                )

                if (node.label !== undefined)
                    this.slot(
                        node.label,
                        'text',
                        `${path}.label`,
                    )

                break
            case 'facts':
                this.slot(
                    node.value,
                    'facts',
                    `${path}.value`,
                )

                break
            case 'status':
                this.slot(
                    node.value,
                    'text',
                    `${path}.value`,
                )
                this.check(
                    node.tone === undefined || ['neutral', 'positive', 'warning', 'negative'].includes(node.tone),
                    path,
                    'Invalid status tone',
                )

                break
            case 'progress':
                this.slot(
                    node.value,
                    'number',
                    `${path}.value`,
                )
                this.slot(
                    node.label,
                    'text',
                    `${path}.label`,
                )
                this.check(
                    Number.isFinite(node.maximum) && node.maximum > 0,
                    path,
                    'Invalid progress maximum',
                )

                break
            case 'chart':
                this.slot(
                    node.value,
                    'series',
                    `${path}.value`,
                )
                this.slot(
                    node.label,
                    'text',
                    `${path}.label`,
                )
                this.check(
                    ['bar', 'line'].includes(node.kind),
                    path,
                    'Invalid chart kind',
                )

                break
            case 'action':
                this.action(node, path)

                break
            case 'composition': {
                const dependencies = Array.isArray(this.value.dependencies) ? this.value.dependencies : []

                if (this.check(
                    isCompositionPin(node.pin),
                    path,
                    'Nested compositions require an exact pin',
                ))
                    this.check(
                        dependencies.some(pin => isCompositionPin(pin) && compositionPinKey(pin) === compositionPinKey(node.pin)),
                        path,
                        'Nested composition is not a declared dependency',
                    )

                this.references(node.configuration, `${path}.configuration`)

                if (node.inputs !== undefined)
                    this.references(node.inputs, `${path}.inputs`)

                break
            }
            case 'frame':
                this.check(
                    Array.isArray(this.value.interfaces)
                    && this.value.interfaces.some(entry => isObject(entry) && entry.id === node.interfaceId),
                    path,
                    'Unknown custom interface',
                )
                this.check(
                    Number.isFinite(node.height) && node.height > 0 && node.height <= 4096,
                    path,
                    'Invalid frame height',
                )
                this.check(
                    isText(node.label, 200),
                    path,
                    'Frame label is required',
                )
        }
    }

    private action(
        node: Extract<CompositionLayout, { type: 'action' }>,
        path: string,
    ): void {
        this.slot(
            node.label,
            'text',
            `${path}.label`,
        )
        const operation = Array.isArray(this.value.operations)
            ? this.value.operations.find(entry => isObject(entry) && entry.id === node.operation) as CompositionOperation | undefined
            : undefined

        if (!this.check(
            operation !== undefined && isObject(operation.input),
            path,
            'Unknown operation',
        ))
            return

        const input = node.input ?? {}
        this.references(input, `${path}.input`)

        if (!isObject(input))
            return

        for (const [key, value] of Object.entries(input)) {
            const field = own(operation!.input, key) as CompositionField | undefined

            if (this.check(
                field !== undefined,
                `${path}.input.${key}`,
                'Unknown operation input',
            ))
                this.nested(
                    value,
                    field!,
                    `${path}.input.${key}`,
                )
        }

        for (const [key, field] of Object.entries(operation!.input))
            this.check(
                Object.hasOwn(input, key) || !field.required || field.default !== undefined,
                `${path}.input.${key}`,
                'Required operation input is missing',
            )
    }

    private nested(
        value: unknown,
        target: CompositionField,
        path: string,
    ): void {
        if (isCompositionBinding(value)) {
            const field = compositionBindingField(this.manifest, value)

            if (field)
                this.check(
                    compositionFieldAccepts(target.type, field.type),
                    path,
                    `Expected a ${target.type} binding`,
                )
        } else
            this.issues.push(...validateCompositionValue(
                target,
                value,
                path,
            ))
    }

    private contracts(): boolean {
        const { value } = this
        let valid = this.fields(value.configuration, '$.configuration')
        const ports = this.objects(
            value.ports,
            '$.ports',
            compositionLimits.ports,
            ['id', 'direction', 'dataType', 'multiple'],
        )
        valid = this.check(
            Array.isArray(value.ports)
            && ports.length === value.ports.length
            && ports.every(
                port =>
                    ['input', 'output'].includes(port.direction as string)
                    && typeof port.dataType === 'string'
                    && dataTypePattern.test(port.dataType)
                    && (port.multiple === undefined || typeof port.multiple === 'boolean'),
            ),
            '$.ports',
            'Contains an invalid port',
        ) && valid

        if (value.dataTypes !== undefined)
            valid = this.fields(
                value.dataTypes,
                '$.dataTypes',
                dataTypePattern,
            ) && valid

        for (const id of this.names(
            value.requiredInputs,
            '$.requiredInputs',
            identifier,
            true,
        ))
            this.check(
                ports.some(port => port.id === id && port.direction === 'input'),
                '$.requiredInputs',
                `Unknown input port ${id}`,
            )

        for (const [index, operation] of this.objects(
            value.operations,
            '$.operations',
            64,
            ['id', 'description', 'input', 'output', 'errors', 'permissions'],
            true,
        ).entries()) {
            const path = `$.operations[${index}]`
            this.check(
                isText(operation.description),
                path,
                'Operation description is required',
            )
            valid = this.fields(operation.input, `${path}.input`) && valid
            valid = this.fields(operation.output, `${path}.output`) && valid
            this.names(
                operation.errors,
                `${path}.errors`,
                identifier,
            )
            this.names(
                operation.permissions,
                `${path}.permissions`,
                capabilityPattern,
            )
        }

        return valid
    }

    private delivery(): void {
        const { value } = this
        const artifacts = this.objects(
            value.artifacts,
            '$.artifacts',
            256,
            ['path', 'mediaType', 'sha256', 'bytes', 'origin', 'rights'],
            true,
        )
        this.unique(
            artifacts.map(artifact => artifact.path),
            '$.artifacts',
        )

        for (const [index, artifact] of artifacts.entries())
            this.check(
                typeof artifact.path === 'string'
                && artifact.path.length <= 1024
                && artifactPattern.test(artifact.path)
                && isText(artifact.mediaType, 200)
                && typeof artifact.sha256 === 'string'
                && digestPattern.test(artifact.sha256)
                && Number.isSafeInteger(artifact.bytes)
                && (artifact.bytes as number) > 0
                && isText(artifact.origin)
                && isText(artifact.rights),
                `$.artifacts[${index}]`,
                'Invalid artifact identity',
            )

        for (const [index, entry] of this.objects(
            value.interfaces,
            '$.interfaces',
            16,
            ['id', 'entry', 'capabilities'],
            true,
        ).entries()) {
            this.check(
                artifacts.some(artifact => artifact.path === entry.entry),
                `$.interfaces[${index}]`,
                'Interface entry is not pinned',
            )
            this.names(
                entry.capabilities,
                `$.interfaces[${index}].capabilities`,
                capabilityPattern,
            )
        }

        for (const [index, workload] of this.objects(
            value.workloads,
            '$.workloads',
            32,
            ['id', 'lifecycle', 'source', 'architectures', 'operations'],
            true,
        ).entries())
            this.workload(workload, `$.workloads[${index}]`)

        const shapes = new Set<string>()
        const collect = (current: unknown): void => {
            if (Array.isArray(current))
                current.forEach(collect)
            else if (isObject(current)) {
                if (typeof current.shapeId === 'string')
                    shapes.add(current.shapeId)

                Object.values(current).forEach(collect)
            }
        }
        collect([value.configuration, value.layout, value.examples])

        for (const shape of shapes)
            this.check(
                artifacts.some(artifact => artifact.path === `assets/${shape}.svg`),
                '$.artifacts',
                `Shape ${shape} is not pinned`,
            )
    }

    private workload(
        workload: Record<string, unknown>,
        path: string,
    ): void {
        const source = isObject(workload.source) ? workload.source : {}
        const image = source.kind === 'image'
            && hasOnly(source, ['kind', 'repository', 'digest'])
            && isText(source.repository, 512)
            && /^[a-z0-9][a-z0-9._:/-]*$/.test(source.repository)
            && typeof source.digest === 'string'
            && /^sha256:[a-f0-9]{64}$/.test(source.digest)
        const repository = source.kind === 'repository'
            && hasOnly(source, ['kind', 'url', 'commit', 'buildFile'])
            && typeof source.url === 'string'
            // Credentials belong to the connection, never to the manifest.
            && /^https:\/\/[^\s@/]+\/[^\s@]+$/.test(source.url)
            && typeof source.commit === 'string'
            && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(source.commit)
            && typeof source.buildFile === 'string'
            && artifactPattern.test(source.buildFile)
        this.check(
            image || repository,
            `${path}.source`,
            'Workloads require an image digest or source commit',
        )
        this.check(
            ['job', 'service'].includes(workload.lifecycle as string),
            path,
            'Invalid workload lifecycle',
        )
        const architectures = this.names(
            workload.architectures,
            `${path}.architectures`,
            /^(?:amd64|arm64)$/,
        )
        this.check(
            architectures.length > 0,
            path,
            'A workload architecture is required',
        )

        for (const id of this.names(
            workload.operations,
            `${path}.operations`,
            identifier,
        ))
            this.check(
                Array.isArray(this.value.operations) && this.value.operations.some(operation => isObject(operation) && operation.id === id),
                `${path}.operations`,
                `Unknown operation ${id}`,
            )
    }

    private examples(): void {
        for (const [index, example] of this.objects(
            this.value.examples,
            '$.examples',
            compositionLimits.examples,
            ['id', 'name', 'description', 'configuration', 'inputs'],
        ).entries()) {
            const path = `$.examples[${index}]`
            this.check(
                isText(example.name, 120) && (example.description === undefined || isText(example.description)),
                path,
                'Invalid example metadata',
            )
            this.issues.push(...validateCompositionConfiguration(
                this.manifest.configuration,
                example.configuration,
                `${path}.configuration`,
            ))
            this.issues.push(...validateCompositionInputs(
                this.manifest,
                example.inputs ?? {},
                `${path}.inputs`,
            ))
        }
    }

    run(): CompositionIssue[] {
        const { value } = this
        this.check(
            hasOnly(
                value,
                [
                    'schemaVersion',
                    'pin',
                    'name',
                    'description',
                    'tags',
                    'requires',
                    'configuration',
                    'ports',
                    'requiredInputs',
                    'dataTypes',
                    'operations',
                    'dependencies',
                    'layout',
                    'interfaces',
                    'workloads',
                    'artifacts',
                    'examples',
                    'provenance',
                ],
            ),
            '$',
            'Unknown manifest property',
        )
        this.check(
            value.schemaVersion === compositionManifestVersion,
            '$.schemaVersion',
            'Unsupported manifest version',
        )
        this.check(
            isCompositionPin(value.pin),
            '$.pin',
            'Invalid composition pin',
        )
        this.check(
            isText(value.name, 120),
            '$.name',
            'Name is required',
        )
        this.check(
            isText(value.description),
            '$.description',
            'Description is required',
        )
        this.names(
            value.tags,
            '$.tags',
            /^[a-z0-9][a-z0-9-]{0,63}$/,
            true,
        )

        const dependencies = this.list(
            value.dependencies,
            '$.dependencies',
            compositionLimits.dependencies,
        )
        this.check(
            dependencies.every(isCompositionPin),
            '$.dependencies',
            'Dependencies require exact pins',
        )
        const dependencyKeys = dependencies.filter(isCompositionPin).map(compositionPinKey)
        this.unique(dependencyKeys, '$.dependencies')

        if (isCompositionPin(value.pin))
            this.check(
                !dependencyKeys.includes(
                    compositionPinKey(value.pin),
                ),
                '$.dependencies',
                'A composition cannot depend on itself',
            )

        if (value.provenance !== undefined)
            this.check(
                isObject(value.provenance)
                && hasOnly(value.provenance, ['publisher', 'license', 'source'])
                && isText(value.provenance.publisher, 200)
                && isText(value.provenance.license, 200)
                && (value.provenance.source === undefined || isText(value.provenance.source)),
                '$.provenance',
                'Invalid provenance',
            )

        this.delivery()

        // Binding and example checks need valid schemas; otherwise they would obscure the cause.
        if (this.contracts()) {
            this.layout(
                value.layout,
                '$.layout',
                0,
            )
            this.examples()
        }

        this.requirements()

        return this.issues
    }

    private requirements(): void {
        const { requires } = this.value

        if (!this.check(
            isObject(requires) && hasOnly(requires, ['sdk', 'primitives', 'capabilities']),
            '$.requires',
            'Contract requirements are missing',
        ))
            return

        const contract = requires as Record<string, unknown>
        const primitives = this.names(
            contract.primitives,
            '$.requires.primitives',
            /^[a-z][a-z-]*$/,
        )
        const capabilities = this.names(
            contract.capabilities,
            '$.requires.capabilities',
            capabilityPattern,
        )

        for (const primitive of this.primitives)
            this.check(
                primitives.includes(primitive),
                '$.requires.primitives',
                `Undeclared primitive ${primitive}`,
            )

        const interfaces = Array.isArray(this.value.interfaces) ? this.value.interfaces.filter(isObject) : []
        this.check(
            contract.sdk === undefined ? interfaces.length === 0 : Number.isSafeInteger(contract.sdk) && (contract.sdk as number) > 0,
            '$.requires.sdk',
            'Custom interfaces require an SDK version',
        )

        for (const entry of interfaces)
            if (Array.isArray(entry.capabilities))
                this.check(
                    entry.capabilities.every(capability => capabilities.includes(capability as string)),
                    '$.requires.capabilities',
                    `Interface ${String(entry.id)} has an undeclared capability`,
                )
    }
}

// Payload schemas are optional because a port can carry an opaque domain value.
export const validateCompositionInputs = (
    manifest: Pick<CompositionManifest, 'ports' | 'dataTypes'>,
    inputs: unknown,
    path = '$.inputs',
): CompositionIssue[] => {
    if (!isObject(inputs))
        return [{
            path,
            message: 'Expected object',
        }]

    const issues: CompositionIssue[] = []

    for (const [id, value] of Object.entries(inputs)) {
        const port = manifest.ports.find(candidate => candidate.id === id && candidate.direction === 'input')

        if (!port) {
            issues.push({
                path: `${path}.${id}`,
                message: 'Unknown input port',
            })

            continue
        }

        const field = own(manifest.dataTypes ?? {}, port.dataType) as CompositionField | undefined

        if (field)
            issues.push(...validateCompositionValue(
                field,
                value,
                `${path}.${id}`,
            ))
    }

    return issues
}

export const validateCompositionManifest = (value: unknown): CompositionIssue[] => {
    if (!isObject(value))
        return [{
            path: '$',
            message: 'Expected a composition manifest',
        }]

    if (!isBoundedJson(value, compositionLimits.manifestBytes))
        return [{
            path: '$',
            message: 'Manifest exceeds the supported size or is not JSON',
        }]

    return new ManifestValidator(value).run()
}

export const parseCompositionManifest = (value: unknown): CompositionManifest => {
    const pin = isObject(value)
        && isCompositionPin(value.pin)
        ? value.pin
        : undefined

    if (
        isObject(value)
        && Number.isSafeInteger(value.schemaVersion)
        && value.schemaVersion !== compositionManifestVersion
    )
        throw new CompositionError(
            'unsupported',
            'Unsupported composition manifest version',
            pin,
        )

    const issues = validateCompositionManifest(value)

    if (issues.length)
        throw new CompositionError(
            'invalid',
            'Invalid composition manifest',
            pin,
            issues,
        )

    return value as CompositionManifest
}

export const parseCompositionInstance = (value: unknown): CompositionInstance => {
    if (
        !isObject(value)
        || !hasOnly(value, ['pin', 'configuration', 'deploymentId'])
        || !isCompositionPin(value.pin)
        || !isObject(value.configuration)
        || !isBoundedJson(value.configuration, compositionLimits.configurationBytes)
        || (value.deploymentId !== undefined && !isText(value.deploymentId, 256))
    )
        throw new CompositionError('invalid', 'Invalid composition instance')

    return value as CompositionInstance
}

export const isCompositionPort = (value: unknown): value is CompositionPort =>
    isObject(value)
        && hasOnly(value, ['id', 'direction', 'dataType', 'multiple'])
        && typeof value.id === 'string'
        && identifier.test(value.id)
        && ['input', 'output'].includes(value.direction as string)
        && typeof value.dataType === 'string'
        && dataTypePattern.test(value.dataType)
        && (value.multiple === undefined || typeof value.multiple === 'boolean')

// Counts exclude the proposed connection. Matching types never grant data access.
export const validateCompositionConnection = (options: {
    source: CompositionPort
    target: CompositionPort
    sourceConnections: number
    targetConnections: number
}): CompositionIssue[] => {
    const issues: CompositionIssue[] = []

    if (options.source.direction !== 'output')
        issues.push({
            path: '$.source',
            message: 'A connection must start at an output port',
        })

    if (options.target.direction !== 'input')
        issues.push({
            path: '$.target',
            message: 'A connection must end at an input port',
        })

    if (options.source.dataType !== options.target.dataType)
        issues.push({
            path: '$.target',
            message: `Expected ${options.target.dataType}, received ${options.source.dataType}`,
        })

    if (
        !options.source.multiple
        && options.sourceConnections > 0
    )
        issues.push({
            path: '$.source',
            message: 'The output port already has a connection',
        })

    if (
        !options.target.multiple
        && options.targetConnections > 0
    )
        issues.push({
            path: '$.target',
            message: 'The input port already has a connection',
        })

    return issues
}

export const isCompositionSummary = (value: unknown): value is CompositionSummary =>
    isObject(value)
        && isCompositionPin(value.pin)
        && isText(value.name, 120)
        && isText(value.description)
        && ['tags', 'operations', 'capabilities', 'lifecycles'].every(
            key => Array.isArray(value[key]) && (value[key] as unknown[]).every(item => typeof item === 'string'),
        )
        && Array.isArray(value.ports)
        && value.ports.every(isCompositionPort)

export const isCompositionIndex = (value: unknown): value is CompositionIndex =>
    isObject(value)
        && value.schemaVersion === 1
        && isText(value.revision, 128)
        && Number.isSafeInteger(value.count)
        && (value.count as number) >= 0
        && Array.isArray(value.pages)
        && value.pages.every((path, index) => path === `compositions/pages/page-${index + 1}.json`)

export const isCompositionPage = (value: unknown): value is CompositionPage => isObject(value)
    && value.schemaVersion === 1
    && Array.isArray(value.entries)
    && value.entries.length <= 64
    && value.entries.every(isCompositionSummary)

export const isCompositionHistory = (value: unknown): value is CompositionHistory =>
    isObject(value)
        && value.schemaVersion === 1
        && isCompositionEntryId(value.entryId)
        && Array.isArray(value.revisions)
        && value.revisions.length > 0
        && value.revisions.every(
            (
                entry,
                index,
                revisions,
            ) =>
            isObject(entry)
            && Number.isSafeInteger(entry.revision)
            && (entry.revision as number) > (index ? revisions[index - 1].revision : 0)
            && (entry.sha256 === undefined || (typeof entry.sha256 === 'string' && digestPattern.test(entry.sha256))),
        )

export const summarizeComposition = (manifest: CompositionManifest): CompositionSummary => ({
    pin: manifest.pin,
    name: manifest.name,
    description: manifest.description,
    tags: manifest.tags ?? [],
    ports: manifest.ports,
    operations: (manifest.operations ?? []).map(operation => operation.id),
    capabilities: manifest.requires.capabilities,
    lifecycles: [...new Set(
        (manifest.workloads ?? []).map(workload => workload.lifecycle),
    )],
})
