import {
    compositionManifestVersion,
    compositionPinKey,
    compositionPrimitives,
    validateCompositionConfiguration,
    validateCompositionManifest,
    type CompositionField,
    type CompositionFields,
    type CompositionManifest,
    type CompositionPort,
} from './compositions.ts'

// A host publishes the contracts it can execute with each release.
export type CompositionHost = {
    manifestVersions: readonly number[]
    primitives: readonly string[]
    sdkVersions: readonly number[]
    capabilities: readonly string[]
}

export type CompositionCompatibilityIssue = {
    severity: 'incompatible' | 'unverified' | 'review'
    path: string
    message: string
}

export type CompositionCompatibility = {
    status: 'compatible' | 'incompatible' | 'unverified'
    // Compatible schemas can still need approval for wider access or a new default.
    requiresReview: boolean
    issues: CompositionCompatibilityIssue[]
}

export const createCompositionHost = (options: Pick<CompositionHost, 'sdkVersions' | 'capabilities'>): CompositionHost => ({
    manifestVersions: [compositionManifestVersion],
    primitives: compositionPrimitives,
    ...options,
})

const report = (issues: CompositionCompatibilityIssue[]): CompositionCompatibility => {
    const has = (severity: CompositionCompatibilityIssue['severity']) => issues.some(issue => issue.severity === severity)

    return {
        status: has('incompatible')
            ? 'incompatible'
            : has('unverified')
                ? 'unverified'
                : 'compatible',
        requiresReview: has('review'),
        issues,
    }
}

const asRecord = (value: unknown): Record<string, unknown> => typeof value === 'object'
    && value !== null
    && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {}

const strings = (value: unknown): string[] => (Array.isArray(value) ? value.filter(item => typeof item === 'string') : [])

// Read version requirements before parsing the rest, so a newer contract is
// reported as unsupported rather than as a collection of malformed fields.
export const checkCompositionHost = (
    value: unknown,
    host: CompositionHost,
    evidence: {
        availableDigests?: ReadonlySet<string>
        architectures?: readonly string[]
    } = {},
): CompositionCompatibility => {
    const issues: CompositionCompatibilityIssue[] = []
    const candidate = asRecord(value)
    const requires = asRecord(candidate.requires)
    const reject = (
        path: string,
        message: string,
    ) =>
        issues.push({
            severity: 'incompatible',
            path,
            message,
        })

    if (!host.manifestVersions.includes(candidate.schemaVersion as number))
        reject('$.schemaVersion', 'The host cannot read this manifest version')

    for (const primitive of strings(requires.primitives))
        if (!host.primitives.includes(primitive))
            reject('$.requires.primitives', `The host does not support ${primitive}`)

    if (
        requires.sdk !== undefined
        && !host.sdkVersions.includes(requires.sdk as number)
    )
        reject('$.requires.sdk', 'The host does not support this SDK version')

    for (const capability of strings(requires.capabilities))
        if (!host.capabilities.includes(capability))
            reject('$.requires.capabilities', `The host does not provide ${capability}`)

    if (issues.length)
        return report(issues)

    const invalid = validateCompositionManifest(value)

    if (invalid.length)
        return report(
            invalid.map(
                issue => ({
                    severity: 'incompatible',
                    ...issue,
                }),
            ),
        )

    const manifest = value as CompositionManifest

    if (
        manifest.artifacts?.length
        && !evidence.availableDigests
    )
        issues.push({
            severity: 'unverified',
            path: '$.artifacts',
            message: 'Artifact availability has not been checked',
        })

    for (const artifact of manifest.artifacts ?? [])
        if (
            evidence.availableDigests
            && !evidence.availableDigests.has(artifact.sha256)
        )
            reject('$.artifacts', `Artifact ${artifact.path} is unavailable`)

    if (
        manifest.workloads?.length
        && !evidence.architectures
    )
        issues.push({
            severity: 'unverified',
            path: '$.workloads',
            message: 'Target architectures have not been checked',
        })

    for (const workload of manifest.workloads ?? [])
        if (
            evidence.architectures
            && !workload.architectures.some(architecture => evidence.architectures!.includes(architecture))
        )
            reject('$.workloads', `No target supports workload ${workload.id}`)

    return report(issues)
}

export const checkCompositionGraphHost = (
    graph: { manifests: ReadonlyMap<string, CompositionManifest> },
    host: CompositionHost,
    evidence?: Parameters<typeof checkCompositionHost>[2],
): CompositionCompatibility =>
    report(
        [...graph.manifests].flatMap(
            ([key, manifest]) =>
                checkCompositionHost(
                    manifest,
                    host,
                    evidence,
                ).issues.map(
                    issue => ({
                        ...issue,
                        path: `${key}${issue.path.slice(1)}`,
                    }),
                ),
        ),
    )

// Checks that every value a producer can emit is accepted by its consumer.
const compareField = (
    producer: CompositionField,
    consumer: CompositionField,
    path: string,
    extraFields: 'incompatible' | 'unverified',
): CompositionCompatibilityIssue[] => {
    if (
        producer.type !== consumer.type
        && !(consumer.type === 'number' && producer.type === 'integer')
        && !(consumer.type === 'text' && producer.type === 'string')
    )
        return [{
            severity: 'incompatible',
            path,
            message: `Type changed between ${producer.type} and ${consumer.type}`,
        }]

    const issues: CompositionCompatibilityIssue[] = []
    const narrower = (message: string) =>
        issues.push({
            severity: 'incompatible',
            path,
            message,
        })

    if (
        consumer.enum
        && (!producer.enum || producer.enum.some(value => !consumer.enum!.includes(value)))
    )
        narrower('Allowed values are narrower')

    if (
        consumer.minimum !== undefined
        && (producer.minimum ?? -Infinity) < consumer.minimum
    )
        narrower('Minimum is higher')

    if (
        consumer.maximum !== undefined
        && (producer.maximum ?? Infinity) > consumer.maximum
    )
        narrower('Maximum is lower')

    if (
        consumer.maxLength !== undefined
        && (producer.maxLength ?? Infinity) > consumer.maxLength
    )
        narrower('Maximum length is lower')

    if (
        consumer.items
        && producer.items
    )
        issues.push(...compareField(
            producer.items,
            consumer.items,
            `${path}.items`,
            extraFields,
        ))
    else if (consumer.items)
        issues.push({
            severity: 'unverified',
            path,
            message: 'Array items have no matching schema',
        })

    if (
        consumer.properties
        && producer.properties
    )
        issues.push(...compareFields(
            producer.properties,
            consumer.properties,
            path,
            extraFields,
        ))
    else if (consumer.properties)
        issues.push({
            severity: 'unverified',
            path,
            message: 'Object properties have no matching schema',
        })

    return issues
}

const compareFields = (
    producer: CompositionFields,
    consumer: CompositionFields,
    path: string,
    extraFields: 'incompatible' | 'unverified',
): CompositionCompatibilityIssue[] => {
    const issues: CompositionCompatibilityIssue[] = []

    for (const [key, field] of Object.entries(producer))
        if (Object.hasOwn(consumer, key))
            issues.push(...compareField(
                field,
                consumer[key],
                `${path}.${key}`,
                extraFields,
            ))
        else
            issues.push({
                severity: extraFields,
                path: `${path}.${key}`,
                message: 'Field is unknown to the consumer',
            })

    for (const [key, field] of Object.entries(consumer))
        if (
            field.required
            && field.default === undefined
            && !(Object.hasOwn(producer, key) && producer[key].required)
        )
            issues.push({
                severity: 'incompatible',
                path: `${path}.${key}`,
                message: 'Required field can be missing',
            })

    return issues
}

export const checkCompositionPortPayload = (options: {
    sourceManifest: CompositionManifest
    source: CompositionPort
    targetManifest: CompositionManifest
    target: CompositionPort
}): CompositionCompatibility => {
    const {
        sourceManifest,
        source,
        targetManifest,
        target,
    } = options
    const producer = sourceManifest.dataTypes?.[source.dataType]
    const consumer = targetManifest.dataTypes?.[target.dataType]

    if (
        !producer
        && !consumer
    )
        return report([])

    if (
        !producer
        || !consumer
    )
        return report([{
            severity: 'unverified',
            path: '$.target.payload',
            message: 'Both payload schemas are required to verify this binding',
        }])

    return report(
        compareField(
            producer,
            consumer,
            '$.target.payload',
            'incompatible',
        ),
    )
}

const same = (
    left: unknown,
    right: unknown,
): boolean => JSON.stringify(left) === JSON.stringify(right)

// This compares contracts for one consumer. Changed programs remain unverified
// because their schemas cannot establish how the new code behaves.
export const compareCompositionRevisions = (options: {
    current: CompositionManifest
    candidate: CompositionManifest
    configuration: Record<string, unknown>
    // Number of saved connections keyed by port ID.
    connections: Readonly<Record<string, number>>
}): CompositionCompatibility => {
    const {
        current,
        candidate,
        configuration,
        connections,
    } = options
    const issues: CompositionCompatibilityIssue[] = []
    const add = (
        severity: CompositionCompatibilityIssue['severity'],
        path: string,
        message: string,
    ) =>
        issues.push({
            severity,
            path,
            message,
        })
    const connected = (id: string) => (Object.hasOwn(connections, id) ? connections[id] : 0)

    if (current.pin.entryId !== candidate.pin.entryId)
        add(
            'incompatible',
            '$.pin',
            'The candidate belongs to another entry',
        )

    for (const issue of validateCompositionConfiguration(candidate.configuration, configuration))
        issues.push({
            severity: 'incompatible',
            ...issue,
        })

    for (const [key, field] of Object.entries(candidate.configuration))
        if (
            !Object.hasOwn(configuration, key)
            && !same(current.configuration[key]?.default, field.default)
        )
            add(
                'review',
                `$.configuration.${key}`,
                'A default used by this instance changed',
            )

    for (const id of candidate.requiredInputs ?? [])
        if (
            !current.requiredInputs?.includes(id)
            && !connected(id)
        )
            add(
                'incompatible',
                `$.ports.${id}`,
                'A new required input is not connected',
            )

    for (const port of current.ports) {
        const next = candidate.ports.find(entry => entry.id === port.id)
        const path = `$.ports.${port.id}`

        if (
            !next
            || next.direction !== port.direction
            || next.dataType !== port.dataType
        ) {
            add(
                connected(port.id) ? 'incompatible' : 'review',
                path,
                next ? 'Port contract changed' : 'Port was removed',
            )

            continue
        }

        if (
            port.multiple
            && !next.multiple
        )
            add(
                connected(port.id) > 1 ? 'incompatible' : 'review',
                path,
                'Port accepts fewer connections',
            )

        if (!connected(port.id))
            continue

        const before = current.dataTypes?.[port.dataType]
        const after = candidate.dataTypes?.[port.dataType]

        if (
            before
            && after
        )
            issues.push(
                ...(port.direction === 'input'
                    ? compareField(
                        before,
                        after,
                        path,
                        'incompatible',
                    )
                    : compareField(
                        after,
                        before,
                        path,
                        'unverified',
                    )),
            )
        else if (
            before
            || after
        )
            add(
                'unverified',
                path,
                'Payload schemas cannot be compared',
            )
    }

    for (const operation of current.operations ?? []) {
        const next = candidate.operations?.find(entry => entry.id === operation.id)
        const path = `$.operations.${operation.id}`

        if (!next) {
            add(
                'incompatible',
                path,
                'Operation was removed',
            )

            continue
        }

        issues.push(
            ...compareFields(
                operation.input,
                next.input,
                `${path}.input`,
                'incompatible',
            ),
            ...compareFields(
                next.output,
                operation.output,
                `${path}.output`,
                'unverified',
            ),
        )

        if (next.permissions.some(permission => !operation.permissions.includes(permission)))
            add(
                'review',
                path,
                'Operation requests more permissions',
            )

        if (next.errors.some(error => !operation.errors.includes(error)))
            add(
                'review',
                path,
                'Operation can return new errors',
            )
    }

    if (candidate.requires.capabilities.some(capability => !current.requires.capabilities.includes(capability)))
        add(
            'review',
            '$.requires.capabilities',
            'The candidate requests more capabilities',
        )

    if (!same(
        current.dependencies.map(compositionPinKey).sort(),
        candidate.dependencies.map(compositionPinKey).sort(),
    ))
        add(
            'review',
            '$.dependencies',
            'Nested composition pins changed',
        )

    if (current.requires.sdk !== candidate.requires.sdk)
        add(
            'unverified',
            '$.requires.sdk',
            'The SDK contract changed',
        )

    // Artifact order has no meaning, but an interface can load any pinned bundle file.
    const artifacts = (manifest: CompositionManifest) => (manifest.artifacts ?? []).map(artifact => `${artifact.path}:${artifact.sha256}`).sort()

    if (
        !same(current.interfaces ?? [], candidate.interfaces ?? [])
        || (candidate.interfaces?.length && !same(
            artifacts(current),
            artifacts(candidate),
        ))
    )
        add(
            'unverified',
            '$.interfaces',
            'Custom interface code changed',
        )

    if (!same(current.workloads ?? [], candidate.workloads ?? []))
        add(
            'unverified',
            '$.workloads',
            'Workloads changed and require a separate rollout',
        )

    return report(issues)
}
