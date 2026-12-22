import { createHash } from 'node:crypto'

export type RevisionPin = {
    entryId: string
    revision: number
}

export type RuntimeScope = {
    tenantId: string
    workspaceId: string
}

// The host derives the principal from the authenticated request. Tool input
// never supplies any of these fields.
export type RuntimePrincipal = RuntimeScope & {
    principalId: string
    kind: 'user' | 'agent'
}

export type RuntimeArchitecture = 'amd64' | 'arm64'

export type RuntimeResources = {
    cpuMillis: number
    memoryBytes: number
    ephemeralBytes: number
    gpu?: {
        model: string
        count: number
    }
}

export type RuntimeOperationContract = {
    operationId: string
    inputSchema: Record<string, unknown>
    outputSchema: Record<string, unknown>
    errorCodes: string[]
    permissions: string[]
    effect: 'read' | 'write'
    // Only an operation that deduplicates by request ID may be sent again
    // after an uncertain outcome.
    idempotency: 'supported' | 'unsupported'
    timeoutMs: number
    maximumInputBytes: number
    maximumOutputBytes: number
}

export type ExternalOperationContract = RuntimeOperationContract & {
    endpoint: {
        origin: string
        path: string
        method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE'
    }
    externalCharges: 'none' | 'possible' | 'unknown'
}

export type WorkloadArtifact =
    | {
        kind: 'image'
        repository: string
        digest: string
    }
    | {
        kind: 'source'
        repository: string
        commit: string
        recipePath: string
        lockfileDigest: string
    }

export type WorkloadMount = {
    mountId: string
    path: string
    access: 'read-only' | 'read-write'
    persistent: boolean
}

export type WorkloadDescriptor = {
    workloadId: string
    lifecycle: 'job' | 'service'
    artifact: WorkloadArtifact
    entryPoint: string[]
    architectures: RuntimeArchitecture[]
    resources: RuntimeResources
    operations: RuntimeOperationContract[]
    // A service without a health contract can never become ready.
    health?: {
        port: number
        path: string
        intervalMs: number
        timeoutMs: number
    }
    cancellation: { graceMs: number }
    restartLimit: number
    mounts: WorkloadMount[]
    network: Array<{
        host: string
        port: number
    }>
    // References only. A manifest that carries a secret value has no field to
    // put it in and fails validation.
    secrets: Array<{
        secretRef: string
        environmentName: string
    }>
}

export type RuntimeRevision = {
    pin: RevisionPin
    workloads: WorkloadDescriptor[]
    externalOperations: ExternalOperationContract[]
}

export type ResolvedImage = {
    repository: string
    digest: string
    architectures: RuntimeArchitecture[]
}

export type RuntimeTargetKind = 'cloud' | 'customer'

export type RuntimeTarget = {
    targetId: string
    kind: RuntimeTargetKind
    tenantId: string
    workspaceIds: string[]
    connected: boolean
    identity: {
        generation: string
        expiresAt: number
    }
    // The host fills this from an isolation check of the target, never from
    // the target's own claim. A missing evidence ID means it is unverified.
    isolation: {
        boundary: 'vm' | 'microvm' | 'container' | 'none'
        dedicatedToWorkload: boolean
        defaultDenyNetwork: boolean
        freshWritableState: boolean
        evidenceId?: string
    }
    architectures: RuntimeArchitecture[]
    limits: Omit<RuntimeResources, 'gpu'>
    gpus: Array<{
        model: string
        count: number
    }>
}

export type RuntimeQuote = {
    payerId: string
    currency: string
    rateId: string
    // Null means the amount is unknown and must be shown as unknown.
    estimatedRunMicros: number | null
    recurringMicrosPerHour: number | null
    storageMicrosPerGibMonth: number | null
    transferCharges: 'none' | 'possible' | 'unknown'
}

export type RuntimeResourceRef = {
    resourceId: string
    revision: string
}

export type WorkloadOutput = RuntimeResourceRef & {
    portId: string
    bytes: number
    digest: string
}

export type WorkloadPhase =
    | 'queued'
    | 'starting'
    | 'running'
    | 'ready'
    | 'stopping'
    | 'stopped'
    | 'suspended'
    | 'cancelled'
    | 'succeeded'
    | 'failed'

export type WorkloadWaitReason =
    | 'artifact'
    | 'capacity'
    | 'target'
    | 'balance'
    | 'settlement'
    | 'usage'
    | 'cleanup'

export type WorkloadPayment = {
    payerId: string
    currency: string
    rateId: string
    spendingLimitMicros: number
    envelope?: {
        envelopeId: string
        sequence: number
        expiresAt: number
    }
}

export type WorkloadRecord = RuntimeScope & {
    runtimeId: string
    requestId: string
    requestDigest: string
    requestedBy: RuntimePrincipal
    pin: RevisionPin
    previousPin?: RevisionPin
    descriptor: WorkloadDescriptor
    descriptorDigest: string
    // A workload never changes target. Moving it means launching another one.
    target: {
        targetId: string
        kind: RuntimeTargetKind
        identityGeneration: string
    }
    // Every start gets its own epoch. Commands, receipts and credentials of an
    // earlier epoch have no effect on a later one.
    epoch: number
    desired: 'running' | 'stopped' | 'suspended'
    phase: WorkloadPhase
    waitingFor?: WorkloadWaitReason
    reachable: boolean
    lastObservedAt?: number
    image?: ResolvedImage
    // Saved before the start command is sent, so a crash in between is treated
    // as a start that may have happened.
    startPrepared: boolean
    startAcknowledged: boolean
    stopAcknowledged: boolean
    restarts: number
    restartEligible: boolean
    outputs: WorkloadOutput[]
    failureCode?: string
    payment?: WorkloadPayment
    resourcesReleased: boolean
    retainedMountIds: string[]
    dataDestruction?: {
        commandId: string
        mountIds: string[]
    }
    createdAt: number
    updatedAt: number
    version: number
}

export type MeasuredInterval = {
    // Starts at 1 in each metering stream and never skips a number.
    sequence: number
    resource: 'cpu-millis' | 'memory-bytes' | 'gpu' | 'storage-bytes'
    quantity: number
    startedAt: number
    endedAt: number
}

export type RuntimePayer = {
    tenantId: string
    payerId: string
}

export type UsageReceipt = MeasuredInterval & RuntimePayer & {
    settlementWorkspaceId?: string
    receiptId: string
    streamId: string
    runtimeId: string
    rateId: string
}

export type RuntimeAction =
    | 'workload.launch'
    | 'workload.read'
    | 'workload.stop'
    | 'workload.rollout'
    | 'workload.destroy-data'
    | 'compute.spend'
    | 'operation.invoke'
    | 'data.export'
    | 'data.import'

export type RuntimeProposal = {
    action: RuntimeAction
    principal: RuntimePrincipal
    subject: Record<string, unknown>
}

export type RuntimeErrorCode =
    | 'RUNTIME_INPUT_INVALID'
    | 'RUNTIME_NOT_FOUND'
    | 'RUNTIME_ACCESS_DENIED'
    | 'RUNTIME_CONFIRMATION_REQUIRED'
    | 'RUNTIME_APPROVAL_PENDING'
    | 'RUNTIME_APPROVAL_DENIED'
    | 'RUNTIME_REQUEST_CONFLICT'
    | 'RUNTIME_STATE_CHANGED'
    | 'RUNTIME_STATE_INVALID'
    | 'RUNTIME_DESCRIPTOR_INVALID'
    | 'RUNTIME_ARTIFACT_MISMATCH'
    | 'RUNTIME_TARGET_UNAVAILABLE'
    | 'RUNTIME_TARGET_INELIGIBLE'
    | 'RUNTIME_TARGET_ISOLATION_UNVERIFIED'
    | 'RUNTIME_SPENDING_LIMIT_REQUIRED'
    | 'RUNTIME_BALANCE_EXHAUSTED'
    | 'RUNTIME_SETTLEMENT_UNAVAILABLE'
    | 'RUNTIME_COMPATIBILITY_UNPROVEN'
    | 'RUNTIME_OBSERVATION_MISMATCH'
    | 'RUNTIME_METERING_CONFLICT'
    | 'RUNTIME_OPERATION_UNAVAILABLE'

export class RuntimeError extends Error {
    constructor(
        readonly code: RuntimeErrorCode,
        message: string,
        readonly details: Record<string, unknown> = {},
    ) {
        super(message)
        this.name = 'RuntimeError'
    }
}

export const isTerminalPhase = (phase: WorkloadPhase): boolean => [
    'stopped',
    'suspended',
    'cancelled',
    'succeeded',
    'failed',
].includes(phase)

export const readScope = (value: RuntimeScope): RuntimeScope => ({
    tenantId: value.tenantId,
    workspaceId: value.workspaceId,
})

const canonicalize = (value: unknown): unknown => {
    if (Array.isArray(value))
        return value.map(canonicalize)

    if (
        value === null
        || typeof value !== 'object'
    )
        return value

    const record = value as Record<string, unknown>

    return Object.fromEntries(
        Object.keys(record)
            .sort().map(key => [key, canonicalize(record[key])]),
    )
}

// Property order does not affect the result, so equal content always has an
// equal digest.
export const runtimeDigest = (value: unknown): string =>
    createHash('sha256')
        .update(
            JSON.stringify(
                canonicalize(value),
            ) ?? 'undefined',
        )
        .digest('hex')

export const assertRuntimeId = (
    value: unknown,
    label: string,
): void => {
    if (
        typeof value !== 'string'
        || !/^[A-Za-z0-9][A-Za-z0-9._:/@-]{0,255}$/u.test(value)
    )
        throw new RuntimeError('RUNTIME_INPUT_INVALID', `${label} is not a valid identifier.`)
}

export const assertRevisionPin = (pin: RevisionPin): void => {
    assertRuntimeId(pin?.entryId, 'The entry ID')

    if (
        !Number.isSafeInteger(pin.revision)
        || pin.revision < 1
    )
        throw new RuntimeError('RUNTIME_INPUT_INVALID', 'The revision must be a positive integer.')
}

export const samePin = (
    left: RevisionPin,
    right: RevisionPin,
): boolean => left.entryId === right.entryId && left.revision === right.revision
