import {
    type BlobRecord,
    type BlobReference,
} from '@lixpi/constants'
import {
    type TransactOperation,
} from '@lixpi/dynamodb-service'

export type CompositionJson =
    | null
    | boolean
    | number
    | string
    | CompositionJson[]
    | { [key: string]: CompositionJson }

export type CompositionPin = {
    entryId: string
    revision: number
}

export type CompositionAudience =
    | { kind: 'workspace' }
    | {
        kind: 'selected'
        workspaceIds: string[]
    }
    | { kind: 'organization' }
    | { kind: 'public' }

export type CompositionScope = {
    organizationId: string
    workspaceId: string
    userId: string
}

export type CompositionOrganizationScope = {
    organizationId: string
    userId: string
    workspaceId?: never
}

// A null scope is an anonymous reader and reaches public entries only.
export type CompositionReaderScope = CompositionScope | CompositionOrganizationScope | null

export const COMPOSITION_PERMISSIONS = [
    'review',
    'write',
    'publish',
    'changeAudience',
    'prune',
    'forcePrune',
    'managePermissions',
] as const

export type CompositionPermission = typeof COMPOSITION_PERMISSIONS[number]

// Direct and transitive pins are bounded so a publication or a runtime binding
// and all its revision fences fit in one DynamoDB transaction, with room for
// the account admission fence the database service adds.
export const COMPOSITION_LIMITS = {
    dependencyClosure: 40,
    selectedWorkspaces: 40,
    pruneRevisions: 90,
    contentBytes: 256 * 1024,
    pageSize: 50,
    impactRevisions: 200,
} as const

export const COMPOSITION_ERROR_CODES = [
    'COMPOSITION_NOT_FOUND',
    'COMPOSITION_FORBIDDEN',
    'COMPOSITION_INVALID_INPUT',
    'COMPOSITION_LIMIT_EXCEEDED',
    'COMPOSITION_ENTRY_ID_UNAVAILABLE',
    'COMPOSITION_REQUEST_ID_CONFLICT',
    'COMPOSITION_STALE_VERSION',
    'COMPOSITION_BASE_CHANGED',
    'COMPOSITION_DEPENDENCY_UNAVAILABLE',
    'COMPOSITION_DEPENDENCY_AUDIENCE',
    'COMPOSITION_FILE_HASH_MISMATCH',
    'COMPOSITION_IMAGE_UNVERIFIED',
    'COMPOSITION_REFERENCE_CONFLICT',
    'COMPOSITION_IMPACT_CHANGED',
    'COMPOSITION_REFERENCES_REMAIN',
    'COMPOSITION_DEPLOYMENT_CONFLICT',
    'COMPOSITION_RUNTIME_STATE_UNKNOWN',
] as const

export type CompositionErrorCode = typeof COMPOSITION_ERROR_CODES[number]

export class CompositionError extends Error {
    constructor(readonly code: CompositionErrorCode) {
        super(code)
        this.name = 'CompositionError'
    }
}

export type CompositionSummary = {
    name: string
    description: string
    tags: string[]
}

// Contract versions are independent of the entry revision, so a host can
// compare them with what it supports without reading the manifest.
export type CompositionContracts = {
    manifest: string
    sdk: string
    primitives: string[]
    capabilities: string[]
}

// The manifest and preview are opaque here. Schema validation belongs to the
// caller, before it writes a draft and again before it publishes one.
export type CompositionContent = {
    summary: CompositionSummary
    contracts: CompositionContracts
    manifest: CompositionJson
    preview: CompositionJson
    dependencies: CompositionPin[]
}

export type CompositionFile = {
    path: string
    mimeType: string
    byteSize: number
    sha256: string
}

export type CompositionImage = {
    repository: string
    digest: string
    byteSize: number
    architectures: string[]
}

export type CompositionEntry = {
    entryId: string
    publisherId: string
    organizationId: string
    workspaceId: string
    ownerUserId: string
    audience: CompositionAudience
    // Changes on every publication, audience change, permission change and prune.
    version: number
    // The newest retained revision, or 0 when nothing is published.
    latestRevision: number
    summary: CompositionSummary | null
    createdAt: number
    updatedAt: number
}

// What a reader who cannot manage the entry may see. The audience can name
// other workspaces, so it stays with the entry's managers.
export type CompositionListing = {
    entryId: string
    publisherId: string
    latestRevision: number
    summary: CompositionSummary
    updatedAt: number
}

export type CompositionDraft = {
    entryId: string
    draftId: string
    version: number
    baseRevision: number
    content: CompositionContent
    createdBy: string
    createdAt: number
    updatedAt: number
}

export type CompositionRevision = {
    pin: CompositionPin
    content: CompositionContent
    contentDigest: string
    // Every pin reachable through the dependencies, including the direct ones.
    dependencyClosure: CompositionPin[]
    files: CompositionFile[]
    images: CompositionImage[]
    baseRevision: number
    publishedBy: string
    publishedAt: number
}

export type CompositionRevisionSummary = {
    pin: CompositionPin
    summary: CompositionSummary
    contracts: CompositionContracts
    contentDigest: string
    baseRevision: number
    publishedAt: number
}

export type CompositionPublication = {
    pin: CompositionPin
    contentDigest: string
    entryVersion: number
}

export type CompositionPermissionGrant = {
    userId: string
    permissions: CompositionPermission[]
    updatedAt: number
}

export type CompositionConsumerKind = 'workspaceNode' | 'document' | 'workflow' | 'job' | 'deployment'

export type CompositionConsumer = {
    kind: CompositionConsumerKind
    // Unique among consumers of this kind in the workspace.
    id: string
}

export type CompositionReferenceChange = {
    operations: TransactOperation[]
    changed: boolean
}

export type CompositionPage<Item> = {
    items: Item[]
    cursor?: string
}

export type CompositionSelection =
    | {
        kind: 'revisions'
        revisions: number[]
    }
    | { kind: 'entry' }

export type CompositionImpactConsumer =
    | {
        kind: CompositionConsumerKind
        workspaceId: string
        id: string
        pin: CompositionPin
    }
    | {
        kind: 'composition'
        pin: CompositionPin
        dependsOn: CompositionPin
    }

export type CompositionRuntimeConflict = {
    kind: 'deployment' | 'job'
    workspaceId: string
    id: string
    pin: CompositionPin
}

export type CompositionImpactUnknown = 'storage' | 'traversalLimit' | 'undisclosedConsumers' | 'runtimeState' | 'externalCopies'

export type CompositionPruneImpact = {
    entryId: string
    revisions: number[]
    removesEntry: boolean
    logicalBytes: number
    // Bytes that no other owner references. Null when a Blob could not be read.
    reclaimableBytes: number | null
    images: CompositionImage[]
    direct: CompositionImpactConsumer[]
    indirect: CompositionImpactConsumer[]
    runtime: {
        status: 'clear' | 'conflict' | 'unknown'
        // Only consumers the caller may see. A conflict can have an empty list.
        conflicts: CompositionRuntimeConflict[]
    }
    unknowns: CompositionImpactUnknown[]
    hasReferences: boolean
    checkedAt: number
    // Binds an approval to this state. `prune` rejects any other state.
    digest: string
}

export type CompositionPruneResult = {
    entryId: string
    revisions: number[]
    removedEntry: boolean
}

export type CompositionAudienceImpact = {
    entryId: string
    entryVersion: number
    before: CompositionAudience
    after: CompositionAudience
    addedWorkspaceIds: string[]
    removedWorkspaceIds: string[]
    revisions: CompositionRevisionSummary[]
    // Pins in visible workspaces that the new audience no longer covers.
    losingAccess: CompositionImpactConsumer[]
    hasUndisclosedLosses: boolean
    blockedDependencies: Array<{
        pin: CompositionPin
        dependency: CompositionPin
    }>
    digest: string
}

export type CompositionBlobPort = {
    store: (request: {
        organizationId: string
        bytes: Uint8Array
        mimeType: string
    }) => Promise<BlobRecord>
    attach: (
        blob: BlobRecord,
        reference: BlobReference,
    ) => TransactOperation[]
    attachBatch?: (additions: Array<{
        blob: BlobRecord
        reference: BlobReference
    }>) => TransactOperation[]
    // Removes one reference and confirms that it is gone, or throws.
    release: (request: {
        organizationId: string
        blobHash: string
        referenceKey: string
    }) => Promise<void>
    read: (request: {
        organizationId: string
        blobHash: string
    }) => Promise<Uint8Array>
    referenceCount: (request: {
        organizationId: string
        blobHash: string
    }) => Promise<number | null>
}

// Resolves an image to what the deployment's registry actually retains. It
// must throw or return null unless the registry holds the manifest and every
// layer for the listed architectures and protects them from cleanup.
export type CompositionImagePort = {
    verifyRetained: (request: {
        organizationId: string
        repository: string
        digest: string
    }) => Promise<CompositionImage | null>
}

export type CompositionWorkspaceAccess = {
    organizationId: string
    canEdit: boolean
}

export type CompositionAccessPort = {
    resolve: (request: {
        userId: string
        workspaceId: string
    }) => Promise<CompositionWorkspaceAccess | null>
    isOrganizationMember?(
        userId: string,
        organizationId: string,
    ): Promise<boolean>
}

// Reads the authoritative deployment and job records, including stopped ones
// that still need a revision. A dependent counts when the pin it is bound to,
// or that revision's `dependencyClosure`, contains one of the given pins.
// Anything it cannot establish is 'unknown'.
export type CompositionRuntimePort = {
    findDependents: (pins: CompositionPin[]) => Promise<
        | {
            status: 'known'
            dependents: CompositionRuntimeConflict[]
        }
        | { status: 'unknown' }
    >
}

export type CompositionRegistryPorts = {
    blobs: CompositionBlobPort
    images: CompositionImagePort
    access: CompositionAccessPort
    runtime: CompositionRuntimePort
}
