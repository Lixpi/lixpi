import {
    compositionPinKey,
    parseCompositionManifest,
    type CompositionManifest,
    type CompositionPin,
} from './compositions.ts'
import { resolveCompositionGraph } from './composition-graph.ts'
import {
    checkCompositionGraphHost,
    type CompositionCompatibilityIssue,
    type CompositionHost,
} from './composition-compatibility.ts'

// Identity identifies the durable store, independently of its endpoint or its
// container. Every assertion comes from an inventory of the actual stores.
export type CompositionStoreIdentity = {
    deployment: string
    database: string
    blobs: string
    images: string
    workloadStorage: string
}

export type CompositionInventory = {
    identities: CompositionStoreIdentity
    recoveryPoint: string
    revisions: Array<{
        pin: CompositionPin
        digest: string
        manifest: CompositionManifest
    }>
    deletionMarkers: CompositionPin[]
    // These records contain identifiers and hashes, never credentials or data.
    blobs: Array<{
        digest: string
        references: string[]
    }>
    images: Array<{
        digest: string
        architectures: string[]
    }>
    permissions: Array<{
        id: string
        digest: string
    }>
    views: Array<{
        id: string
        pin: CompositionPin
        digest: string
    }>
    deployments: Array<{
        id: string
        pin: CompositionPin
        volumeDigest: string
        architecture: string
    }>
}

export type CompositionReleaseReport = {
    ready: boolean
    integrityIssues: string[]
    pins: Array<{
        pin: CompositionPin
        active: boolean
        status: 'compatible' | 'incompatible' | 'unverified'
        issues: CompositionCompatibilityIssue[]
    }>
}

const compareRecords = <RecordType>(
    label: string,
    expected: RecordType[],
    observed: RecordType[],
    key: (record: RecordType) => string,
): string[] => {
    const actual = new Map(
        observed.map(record => [key(record), record]),
    )
    const wanted = new Map(
        expected.map(record => [key(record), record]),
    )
    const issues: string[] = []

    if (
        actual.size !== observed.length
        || wanted.size !== expected.length
    )
        issues.push(`${label} inventory contains duplicate identities`)

    for (const [id, value] of wanted)
        if (JSON.stringify(
            actual.get(id),
        ) !== JSON.stringify(value))
            issues.push(`${label} ${id} is missing or differs from the recovery inventory`)

    for (const id of actual.keys())
        if (!wanted.has(id))
            issues.push(`${label} ${id} is unexpected`)

    return issues
}

// A release may use the same durable stores or a verified restore set. Restore
// identities are supplied from the approved target inventory; data must still
// match the recorded recovery point exactly.
export const evaluateCompositionRelease = async (options: {
    expected: CompositionInventory
    observed: CompositionInventory
    host: CompositionHost
    targetArchitectures?: readonly string[]
    restoreIdentities?: CompositionStoreIdentity
    knownDeletions?: CompositionPin[]
}): Promise<CompositionReleaseReport> => {
    const {
        expected,
        observed,
        host,
    } = options
    const identity = options.restoreIdentities ?? expected.identities
    const integrityIssues = Object.entries(identity).flatMap(
        ([key, value]) =>
            value
                && observed.identities[key as keyof CompositionStoreIdentity] === value
                ? []
                : [`Unexpected ${key} store identity`],
    )

    if (
        !expected.recoveryPoint
        || observed.recoveryPoint !== expected.recoveryPoint
    )
        integrityIssues.push('Stores do not share the expected recovery point')

    const revisions = observed.revisions
    integrityIssues.push(
        ...compareRecords(
            'Revision',
            expected.revisions,
            revisions,
            record => compositionPinKey(record.pin),
        ),
        ...compareRecords(
            'Deletion marker',
            expected.deletionMarkers,
            observed.deletionMarkers,
            compositionPinKey,
        ),
        ...compareRecords(
            'Blob',
            expected.blobs.map(
                record => ({
                    ...record,
                    references: [...record.references].sort(),
                }),
            ),
            observed.blobs.map(
                record => ({
                    ...record,
                    references: [...record.references].sort(),
                }),
            ),
            record => record.digest,
        ),
        ...compareRecords(
            'Image',
            expected.images.map(
                record => ({
                    ...record,
                    architectures: [...record.architectures].sort(),
                }),
            ),
            observed.images.map(
                record => ({
                    ...record,
                    architectures: [...record.architectures].sort(),
                }),
            ),
            record => record.digest,
        ),
        ...compareRecords(
            'Permission',
            expected.permissions,
            observed.permissions,
            record => record.id,
        ),
        ...compareRecords(
            'View',
            expected.views,
            observed.views,
            record => record.id,
        ),
        ...compareRecords(
            'Deployment',
            expected.deployments,
            observed.deployments,
            record => record.id,
        ),
    )

    const deleted = new Set(
        [...expected.deletionMarkers, ...(options.knownDeletions ?? [])].map(compositionPinKey),
    )
    const markers = new Set(
        observed.deletionMarkers.map(compositionPinKey),
    )
    const byPin = new Map(
        observed.revisions.map(record => [compositionPinKey(record.pin), record]),
    )

    for (const key of deleted) {
        if (!markers.has(key))
            integrityIssues.push(`Deletion marker ${key} is absent`)

        if (byPin.has(key))
            integrityIssues.push(`Deleted revision ${key} was restored`)
    }

    const activePins = [...observed.views, ...observed.deployments].map(record => record.pin)
    const allPins = new Map(
        [...observed.revisions.map(record => record.pin), ...activePins].map(pin => [compositionPinKey(pin), pin]),
    )
    const availableDigests = new Set(
        [...observed.blobs, ...observed.images].map(record => record.digest),
    )
    const pins: CompositionReleaseReport['pins'] = []

    for (const [key, pin] of allPins) {
        const active = activePins.some(candidate => compositionPinKey(candidate) === key)

        try {
            const graph = await resolveCompositionGraph(pin, async candidate => {
                const candidateKey = compositionPinKey(candidate)
                const record = byPin.get(candidateKey)

                if (
                    !record
                    || deleted.has(candidateKey)
                )
                    throw new Error(`Pinned revision ${candidateKey} unavailable`)

                return parseCompositionManifest(record.manifest)
            })
            const result = checkCompositionGraphHost(
                graph,
                host,
                {
                    availableDigests,
                    architectures: options.targetArchitectures,
                },
            )

            for (const manifest of graph.manifests.values()) {
                for (const workload of manifest.workloads ?? []) {
                    const source = workload.source

                    if (
                        source.kind === 'image'
                        && !observed.images.some(
                            image => image.digest === source.digest && workload.architectures.every(
                                architecture => image.architectures.includes(architecture),
                            ),
                        )
                    )
                        result.issues.push({
                            severity: 'incompatible',
                            path: `${compositionPinKey(manifest.pin)}.workloads`,
                            message: 'Pinned image layers are unavailable',
                        })
                }
            }

            for (const deployment of observed.deployments.filter(record => compositionPinKey(record.pin) === key)) {
                for (const manifest of graph.manifests.values()) {
                    for (const workload of manifest.workloads ?? []) {
                        if (!workload.architectures.includes(deployment.architecture as 'amd64' | 'arm64'))
                            result.issues.push({
                                severity: 'incompatible',
                                path: `${compositionPinKey(manifest.pin)}.workloads`,
                                message: `Unsupported deployment architecture ${deployment.architecture}`,
                            })

                        const source = workload.source

                        if (
                            source.kind === 'image'
                            && !observed.images.find(image => image.digest === source.digest && image.architectures.includes(deployment.architecture))
                        )
                            result.issues.push({
                                severity: 'incompatible',
                                path: `${compositionPinKey(manifest.pin)}.workloads`,
                                message: `Image unavailable for ${deployment.architecture}`,
                            })
                    }
                }
            }

            pins.push({
                pin,
                active,
                status: result.issues.some(issue => issue.severity === 'incompatible') ? 'incompatible' : result.status,
                issues: result.issues,
            })
        } catch (error) {
            pins.push({
                pin,
                active,
                status: 'incompatible',
                issues: [{
                    severity: 'incompatible',
                    path: key,
                    message: error instanceof Error ? error.message : 'Composition unavailable',
                }],
            })
        }
    }

    return {
        ready: integrityIssues.length === 0 && pins.every(result => !result.active || result.status === 'compatible'),
        integrityIssues,
        pins,
    }
}
