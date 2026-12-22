import {
    type ExternalOperationContract,
    type MeasuredInterval,
    type ResolvedImage,
    type RevisionPin,
    type RuntimeAction,
    type RuntimePayer,
    type RuntimePrincipal,
    type RuntimeProposal,
    type RuntimeQuote,
    type RuntimeResourceRef,
    type RuntimeResources,
    type RuntimeRevision,
    type RuntimeScope,
    type RuntimeTarget,
    type RuntimeTargetKind,
    type UsageReceipt,
    type WorkloadDescriptor,
    type WorkloadMount,
    type WorkloadOutput,
    type WorkloadRecord,
} from './runtime-contracts.ts'

// Every port reports "not allowed" and "not known" through its return value. A
// thrown error always means the outcome is unknown, and callers never read it
// as permission, absence or an empty balance.

export type RuntimeClock = { now: () => number }

export type RuntimeGrant = {
    grantId: string
    expiresAt: number
}

export type RuntimeAuthorization = {
    // Checks one permission against current access. Holding one permission
    // never implies another, and an absent result is a denial.
    authorize: (request: {
        principal: RuntimePrincipal
        action: RuntimeAction
        resource: Record<string, unknown>
    }) => Promise<RuntimeGrant | undefined>
}

export type RuntimeApprovals = {
    // Applies the workspace approval mode to an agent action. The host picks
    // the reviewer and owns the mode. The returned digest names the proposal
    // that was actually decided.
    decide: (request: {
        proposal: RuntimeProposal
        proposalDigest: string
    }) => Promise<{
        state: 'approved' | 'pending' | 'denied'
        proposalDigest: string
        expiresAt: number
    }>
}

export type RuntimeRevisions = {
    // Returns nothing for a deleted, unpublished or unreadable pin. It never
    // substitutes another revision.
    read: (request: {
        principal: RuntimePrincipal
        pin: RevisionPin
    }) => Promise<RuntimeRevision | undefined>
}

export type RuntimeCompatibility = {
    check: (request: {
        runtimeId: string
        scope: RuntimeScope
        from: RevisionPin
        to: RevisionPin
    }) => Promise<{
        state: 'compatible' | 'incompatible' | 'unverified'
        affectedNodeIds: string[]
        evidenceDigest: string
        canvasRevision?: number
    }>
}

export type WorkloadStore = {
    read: (
        scope: RuntimeScope,
        runtimeId: string,
    ) => Promise<WorkloadRecord | undefined>
    // Creates the record in the same transaction that checks the pinned
    // revision has no deletion marker. An existing record is returned as is.
    create: (record: WorkloadRecord) => Promise<{
        record: WorkloadRecord
        created: boolean
    }>
    // Same deletion fence as create when the pin changes. False means the
    // saved version is no longer the expected one.
    replace: (
        record: WorkloadRecord,
        expectedVersion: number,
        canvasRevision?: number,
    ) => Promise<boolean>
    // Every record that is not released or still has a data destruction to
    // finish. Services that run normally are included, for monitoring.
    listUnfinished: () => AsyncIterable<WorkloadRecord>
    listByPayer: (payer: RuntimePayer) => AsyncIterable<WorkloadRecord>
}

export type WorkloadArtifacts = {
    // For an image, verifies that the exact digest is retained. For a source,
    // builds the pinned commit in a dedicated VM or microVM that never sees
    // runtime credentials. Repeating a build ID returns the same build.
    resolve: (request: {
        buildId: string
        runtimeId: string
        targetId: string
        identityGeneration: string
        scope: RuntimeScope
        pin: RevisionPin
        descriptor: WorkloadDescriptor
    }) => Promise<
        | { state: 'pending' }
        | {
            state: 'failed'
            code: string
        }
        | {
            state: 'ready'
            image: ResolvedImage
            build?: {
                repository: string
                commit: string
                recipePath: string
                lockfileDigest: string
                boundary: string
            }
        }
    >
}

export type RuntimeTargets = {
    read: (
        scope: RuntimeScope,
        targetId: string,
    ) => Promise<RuntimeTarget | undefined>
    // Both calls are idempotent by reservation ID.
    reserve: (request: {
        reservationId: string
        targetId: string
        resources: RuntimeResources
    }) => Promise<'reserved' | 'unavailable'>
    release: (request: {
        reservationId: string
        targetId: string
    }) => Promise<void>
}

export type WorkloadCredentials = {
    // The handle holds no secret. The target exchanges it for short-lived
    // credentials, and the broker checks the runtime and epoch each time.
    issue: (request: {
        scope: RuntimeScope
        runtimeId: string
        epoch: number
        targetId: string
        identityGeneration: string
        secretRefs: string[]
    }) => Promise<string>
    revoke: (request: {
        runtimeId: string
        epoch: number
    }) => Promise<void>
}

export type WorkloadRunRef = RuntimeScope & {
    runtimeId: string
    epoch: number
    targetId: string
    identityGeneration: string
}

export type WorkloadStartCommand = WorkloadRunRef & {
    commandId: string
    lifecycle: 'job' | 'service'
    image: ResolvedImage
    entryPoint: string[]
    resources: RuntimeResources
    health?: WorkloadDescriptor['health']
    network: WorkloadDescriptor['network']
    secrets: WorkloadDescriptor['secrets']
    mounts: Array<WorkloadMount & { volumeId: string }>
    credentialHandle: string
}

export type WorkloadObservation = {
    runtimeId: string
    epoch: number
    identityGeneration: string
    observedAt: number
    // "absent" means the target knows of no run for this epoch. A target that
    // cannot answer throws instead.
    state: 'absent' | 'starting' | 'running' | 'ready' | 'succeeded' | 'failed' | 'stopped'
    failureCode?: string
    outputs: WorkloadOutput[]
    usage: MeasuredInterval[]
    // True once no later interval can be measured for this epoch.
    usageComplete: boolean
}

export type WorkloadDispatcher = {
    // Repeating a command ID never starts a second run. "rejected" promises
    // that this epoch has not started and never will.
    start: (command: WorkloadStartCommand) => Promise<
        | { outcome: 'accepted' }
        | {
            outcome: 'rejected'
            code: string
        }
    >
    // Resolving means the epoch is fenced: a start command that arrives later
    // is refused. It does not mean the process has exited. Persistent volumes
    // are always kept.
    stop: (command: WorkloadRunRef & {
        commandId: string
        graceMs: number
    }) => Promise<void>
    // Intervals after the given sequence stay available until a later call
    // passes a higher one, so an interval survives a lost response.
    observe: (request: WorkloadRunRef & { afterUsageSequence: number }) => Promise<WorkloadObservation>
    observeStorage?: (request: WorkloadRunRef & { afterUsageSequence: number }) => Promise<MeasuredInterval[]>
    destroyVolumes: (command: WorkloadRunRef & {
        commandId: string
        volumeIds: string[]
    }) => Promise<void>
}

export type WorkloadDispatchers = Record<RuntimeTargetKind, WorkloadDispatcher>

export type RuntimeBalance = {
    availableMicros: number
    // Increases with each change to the balance, so an older reading can be
    // recognized when two controllers race.
    sequence: number
}

export type RuntimeBilling = {
    quote: (request: {
        scope: RuntimeScope
        targetId: string
        resources: RuntimeResources
        lifecycle: 'job' | 'service'
    }) => Promise<RuntimeQuote>
    // Undefined means billing cannot confirm a balance.
    readBalance: (payer: RuntimePayer) => Promise<RuntimeBalance | undefined>
    // Each envelope permits spending up to its limit until it expires.
    // Repeating an ID returns the original result.
    authorizeEnvelope: (request: RuntimePayer & {
        envelopeId: string
        runtimeId: string
        rateId: string
        limitMicros: number
    }) => Promise<
        | {
            state: 'authorized'
            expiresAt: number
        }
        | {
            state: 'denied'
            reason: 'balance' | 'limit'
        }
    >
    closeEnvelope: (envelopeId: string) => Promise<void>
    // Charges once per receipt ID, including when the first acknowledgment
    // was lost.
    settle: (receipt: UsageReceipt) => Promise<{
        receiptId: string
        chargedMicros: number
    }>
}

export type UsageJournal = {
    lastSequence: (streamId: string) => Promise<number>
    // Durable before it resolves. An existing receipt is returned unchanged.
    append: (receipt: UsageReceipt) => Promise<UsageReceipt>
    listUnsettled: (
        payer: RuntimePayer,
        limit: number,
    ) => Promise<UsageReceipt[]>
    markSettled: (
        receiptId: string,
        chargedMicros: number,
    ) => Promise<void>
    summarize: (runtimeId: string) => Promise<{
        settledMicros: number
        unsettledReceipts: number
    }>
}

export type PaidComputeNotice = {
    noticeId: string
    kind: 'balance-low' | 'balance-exhausted'
    suspendAt?: number
}

export type PayerAccount = RuntimePayer & {
    settlement: 'available' | 'unavailable'
    confirmed?: RuntimeBalance
    lowSince?: number
    exhaustion?: {
        confirmedAt: number
        deadline: number
    }
    pendingNotice?: PaidComputeNotice
    version: number
}

export type PayerAccounts = {
    read: (payer: RuntimePayer) => Promise<PayerAccount | undefined>
    // An expected version of 0 creates the record.
    replace: (
        account: PayerAccount,
        expectedVersion: number,
    ) => Promise<boolean>
}

export type PaidComputeNotices = {
    // Delivers at least once. The notice ID identifies a repeat.
    send: (notice: PaidComputeNotice & RuntimePayer & { runtimeIds: string[] }) => Promise<void>
}

export type RuntimeOperationReply =
    | {
        outcome: 'completed'
        output: unknown
    }
    | {
        outcome: 'rejected'
        code: string
    }

export type WorkloadOperations = {
    invoke: (request: WorkloadRunRef & {
        operationId: string
        idempotencyKey: string
        input: unknown
        signal: AbortSignal
    }) => Promise<RuntimeOperationReply>
}

export type ExternalConnection = {
    connectionId: string
    tenantId: string
    workspaceIds: string[]
    allowedOrigins: string[]
}

export type ExternalOperations = {
    readConnection: (
        scope: RuntimeScope,
        connectionId: string,
    ) => Promise<ExternalConnection | undefined>
    // The broker adds the credential. It never follows a redirect to another
    // origin and never returns the credential.
    invoke: (request: {
        connectionId: string
        endpoint: ExternalOperationContract['endpoint']
        idempotencyKey?: string
        input: unknown
        signal: AbortSignal
    }) => Promise<RuntimeOperationReply>
}

export type OperationReceipt = RuntimeScope & {
    receiptId: string
    requestDigest: string
    principalId: string
    operationId: string
    // "dispatched" has no known outcome. "uncertain" was sent and lost.
    state: 'prepared' | 'dispatched' | 'succeeded' | 'failed' | 'withheld' | 'uncertain'
    inputDigest: string
    outputDigest?: string
    outputBytes?: number
    // Bounded JSON output retained so the same authorized invocation can
    // return its receipt without replaying a non-idempotent effect.
    output?: unknown
    code?: string
    updatedAt: number
    version: number
}

export type TransferDestination =
    | { kind: 'workspace' }
    | {
        kind: 'target'
        targetId: string
    }
    | {
        kind: 'external'
        connectionId: string
    }

export type TransferSubset =
    | { kind: 'whole' }
    | {
        kind: 'paths'
        paths: string[]
    }

export type TransferReceipt = RuntimeScope & {
    receiptId: string
    requestDigest: string
    requestedBy: RuntimePrincipal
    source: RuntimeResourceRef
    subset: TransferSubset
    destination: TransferDestination
    purpose: string
    bytes: number
    digest: string
    state: 'authorized' | 'moving' | 'completed' | 'failed' | 'revoked'
    code?: string
    accessExpiresAt: number
    updatedAt: number
    version: number
}

export type RuntimeReceipts<TReceipt> = {
    read: (
        scope: RuntimeScope,
        receiptId: string,
    ) => Promise<TReceipt | undefined>
    create: (receipt: TReceipt) => Promise<{
        receipt: TReceipt
        created: boolean
    }>
    replace: (
        receipt: TReceipt,
        expectedVersion: number,
    ) => Promise<boolean>
}

export type DataSources = {
    // Describes exactly the selected subset without reading it.
    describe: (request: {
        scope: RuntimeScope
        source: RuntimeResourceRef
        subset: TransferSubset
    }) => Promise<(RuntimeScope & {
        bytes: number
        digest: string
    }) | undefined>
}

export type DataMover = {
    // Issues access bound to this transfer, destination, digest and size.
    // Repeating an ID continues the same transfer.
    move: (request: {
        transferId: string
        scope: RuntimeScope
        purpose: string
        destinationIdentity: Record<string, unknown>
        source: RuntimeResourceRef
        subset: TransferSubset
        destination: TransferDestination
        maximumBytes: number
        digest: string
        accessExpiresAt: number
    }) => Promise<{
        bytes: number
        digest: string
    }>
    observe: (transferId: string) => Promise<
        | { state: 'absent' | 'moving' }
        | {
            state: 'completed'
            bytes: number
            digest: string
        }
    >
    // Ends access and discards an incomplete or rejected copy.
    revoke: (transferId: string) => Promise<void>
}
