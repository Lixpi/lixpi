import { validateJsonSchemaValue } from '../../../../shared/capability-json-schema.ts'
import {
    RuntimeError,
    runtimeDigest,
    samePin,
    type ExternalOperationContract,
    type ResolvedImage,
    type RevisionPin,
    type RuntimeRevision,
    type RuntimeScope,
    type RuntimeTarget,
    type WorkloadDescriptor,
} from './runtime-contracts.ts'
import {
    type WorkloadArtifacts,
} from './runtime-ports.ts'

const identifier = {
    type: 'string',
    pattern: '^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$',
}
const nonEmptyText = {
    type: 'string',
    minLength: 1,
    maxLength: 2048,
}
const positiveInteger = {
    type: 'integer',
    minimum: 1,
}
const nonNegativeInteger = {
    type: 'integer',
    minimum: 0,
}
const port = {
    type: 'integer',
    minimum: 1,
    maximum: 65535,
}
const sha256Digest = {
    type: 'string',
    pattern: '^sha256:[a-f0-9]{64}$',
}
const absolutePath = {
    type: 'string',
    pattern: '^/[^\\s?#]*$',
    maxLength: 1024,
}

const closedObject = (
    required: Record<string, unknown>,
    optional: Record<string, unknown> = {},
): Record<string, unknown> => ({
    type: 'object',
    additionalProperties: false,
    required: Object.keys(required),
    properties: {
        ...required,
        ...optional,
    },
})

const operationProperties = {
    operationId: identifier,
    inputSchema: { type: 'object' },
    outputSchema: { type: 'object' },
    errorCodes: {
        type: 'array',
        uniqueItems: true,
        items: identifier,
    },
    permissions: {
        type: 'array',
        uniqueItems: true,
        items: identifier,
    },
    effect: { enum: ['read', 'write'] },
    idempotency: { enum: ['supported', 'unsupported'] },
    timeoutMs: positiveInteger,
    maximumInputBytes: positiveInteger,
    maximumOutputBytes: positiveInteger,
}

export const workloadDescriptorSchema = closedObject(
    {
        workloadId: identifier,
        lifecycle: { enum: ['job', 'service'] },
        artifact: {
            oneOf: [
                closedObject({
                    kind: { const: 'image' },
                    repository: nonEmptyText,
                    digest: sha256Digest,
                }),
                closedObject({
                    kind: { const: 'source' },
                    repository: {
                        type: 'string',
                        pattern: '^https://[^\\s@?#]+$',
                    },
                    commit: {
                        type: 'string',
                        pattern: '^([a-f0-9]{40}|[a-f0-9]{64})$',
                    },
                    recipePath: nonEmptyText,
                    lockfileDigest: sha256Digest,
                }),
            ],
        },
        entryPoint: {
            type: 'array',
            minItems: 1,
            items: nonEmptyText,
        },
        architectures: {
            type: 'array',
            minItems: 1,
            uniqueItems: true,
            items: { enum: ['amd64', 'arm64'] },
        },
        resources: closedObject(
            {
                cpuMillis: positiveInteger,
                memoryBytes: positiveInteger,
                ephemeralBytes: nonNegativeInteger,
            },
            {
                gpu: closedObject({
                    model: identifier,
                    count: positiveInteger,
                }),
            },
        ),
        operations: {
            type: 'array',
            items: closedObject(operationProperties),
        },
        cancellation: closedObject({ graceMs: nonNegativeInteger }),
        restartLimit: nonNegativeInteger,
        mounts: {
            type: 'array',
            items: closedObject({
                mountId: identifier,
                path: absolutePath,
                access: { enum: ['read-only', 'read-write'] },
                persistent: { type: 'boolean' },
            }),
        },
        network: {
            type: 'array',
            items: closedObject({
                // Exact names only. A wildcard would permit destinations that
                // nobody reviewed.
                host: {
                    type: 'string',
                    pattern: '^[a-z0-9]([a-z0-9.-]{0,251}[a-z0-9])?$',
                },
                port,
            }),
        },
        secrets: {
            type: 'array',
            items: closedObject({
                secretRef: identifier,
                environmentName: {
                    type: 'string',
                    pattern: '^[A-Z][A-Z0-9_]{0,127}$',
                },
            }),
        },
    },
    {
        health: closedObject({
            port,
            path: absolutePath,
            intervalMs: positiveInteger,
            timeoutMs: positiveInteger,
        }),
    },
)

export const externalOperationSchema = closedObject({
    ...operationProperties,
    endpoint: closedObject({
        origin: {
            type: 'string',
            pattern: '^https://[a-z0-9.-]+(:[0-9]{1,5})?$',
        },
        path: absolutePath,
        method: { enum: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'] },
    }),
    externalCharges: { enum: ['none', 'possible', 'unknown'] },
})

const findDuplicate = (values: string[]): string | undefined => values.find((value, index) => values.indexOf(value) !== index)

const rejectDescriptor = (errors: string[]): never => {
    throw new RuntimeError(
        'RUNTIME_DESCRIPTOR_INVALID',
        'The pinned definition does not satisfy the runtime contract.',
        { errors },
    )
}

const assertSchema = (
    schema: unknown,
    value: unknown,
): void => {
    const result = validateJsonSchemaValue(schema, value)

    if (!result.valid)
        rejectDescriptor(result.errors)
}

export const assertWorkloadDescriptor = (descriptor: WorkloadDescriptor): void => {
    assertSchema(workloadDescriptorSchema, descriptor)

    const errors: string[] = []

    for (const [label, values] of [
        ['operation ID', descriptor.operations.map(operation => operation.operationId)],
        ['mount ID', descriptor.mounts.map(mount => mount.mountId)],
        ['mount path', descriptor.mounts.map(mount => mount.path)],
        ['secret environment name', descriptor.secrets.map(secret => secret.environmentName)],
    ] as Array<[string, string[]]>) {
        const duplicate = findDuplicate(values)

        if (duplicate !== undefined)
            errors.push(`Duplicate ${label}: ${duplicate}`)
    }

    if (descriptor.mounts.some(mount => mount.path === '/' || mount.path.split('/').includes('..')))
        errors.push('A mount path cannot be the root or contain a parent segment.')

    if (
        descriptor.lifecycle === 'service'
        && !descriptor.health
    )
        errors.push('A service needs a health contract.')

    if (
        descriptor.lifecycle === 'job'
        && descriptor.operations.length > 0
    )
        errors.push('A job cannot serve operations.')

    if (errors.length > 0)
        rejectDescriptor(errors)
}

export const selectWorkload = (
    revision: RuntimeRevision | undefined,
    pin: RevisionPin,
    workloadId: string,
): WorkloadDescriptor => {
    const matches = revision
        && samePin(revision.pin, pin)
        ? revision.workloads.filter(workload => workload.workloadId === workloadId)
        : []

    if (matches.length !== 1)
        throw new RuntimeError('RUNTIME_NOT_FOUND', 'The pinned workload is unavailable.')

    assertWorkloadDescriptor(matches[0])

    return matches[0]
}

export const selectExternalOperation = (
    revision: RuntimeRevision | undefined,
    pin: RevisionPin,
    operationId: string,
): ExternalOperationContract => {
    const matches = revision
        && samePin(revision.pin, pin)
        ? revision.externalOperations.filter(operation => operation.operationId === operationId)
        : []

    if (matches.length !== 1)
        throw new RuntimeError('RUNTIME_NOT_FOUND', 'The pinned operation is unavailable.')

    assertSchema(externalOperationSchema, matches[0])

    return matches[0]
}

// A target of another tenant looks the same as a target that does not exist.
export const assertTargetAccess = (
    target: RuntimeTarget | undefined,
    scope: RuntimeScope,
    now: number,
): RuntimeTarget => {
    if (
        !target
        || target.tenantId !== scope.tenantId
        || !target.workspaceIds.includes(scope.workspaceId)
        || target.identity.expiresAt <= now
    )
        throw new RuntimeError('RUNTIME_NOT_FOUND', 'The target is unavailable to this workspace.')

    return target
}

export const assertTargetEligible = (
    target: RuntimeTarget,
    descriptor: WorkloadDescriptor,
): void => {
    const { isolation } = target

    if (
        !['vm', 'microvm'].includes(isolation.boundary)
        || !isolation.dedicatedToWorkload
        || !isolation.defaultDenyNetwork
        || !isolation.freshWritableState
        || !isolation.evidenceId
    )
        throw new RuntimeError('RUNTIME_TARGET_ISOLATION_UNVERIFIED', 'The target has no verified dedicated VM or microVM isolation.')

    const { resources } = descriptor
    const reasons: string[] = []

    if (!descriptor.architectures.some(architecture => target.architectures.includes(architecture)))
        reasons.push('architecture')

    if (resources.cpuMillis > target.limits.cpuMillis)
        reasons.push('cpu')

    if (resources.memoryBytes > target.limits.memoryBytes)
        reasons.push('memory')

    if (resources.ephemeralBytes > target.limits.ephemeralBytes)
        reasons.push('ephemeral storage')

    if (
        resources.gpu
        && !target.gpus.some(gpu => gpu.model === resources.gpu?.model && gpu.count >= resources.gpu.count)
    )
        reasons.push('gpu')

    if (reasons.length > 0)
        throw new RuntimeError(
            'RUNTIME_TARGET_INELIGIBLE',
            'The target cannot run this workload.',
            { reasons },
        )
}

export const assertResolvedImage = (
    descriptor: WorkloadDescriptor,
    target: RuntimeTarget,
    resolved: Extract<Awaited<ReturnType<WorkloadArtifacts['resolve']>>, { state: 'ready' }>,
): ResolvedImage => {
    const { artifact } = descriptor
    const {
        build,
        image,
    } = resolved
    const matchesArtifact = artifact.kind === 'image'
        ? image.repository === artifact.repository && image.digest === artifact.digest
        : build !== undefined
            && ['vm', 'microvm'].includes(build.boundary)
            && runtimeDigest([
                build.repository,
                build.commit,
                build.recipePath,
                build.lockfileDigest,
            ]) === runtimeDigest([
                artifact.repository,
                artifact.commit,
                artifact.recipePath,
                artifact.lockfileDigest,
            ])
    const runsOnTarget = image.architectures.some(
        architecture => descriptor.architectures.includes(architecture) && target.architectures.includes(architecture),
    )

    if (
        !matchesArtifact
        || !runsOnTarget
        || !/^sha256:[a-f0-9]{64}$/u.test(image.digest)
    )
        throw new RuntimeError('RUNTIME_ARTIFACT_MISMATCH', 'The resolved image does not match the pinned artifact.')

    return image
}
