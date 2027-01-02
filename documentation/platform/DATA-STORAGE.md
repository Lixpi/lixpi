---
title: Data Storage
description: The revision-2 Asset and Blob storage model: DynamoDB tables, content-addressed organization Object Stores, references, leases, projections, and maintenance.
---

# Data Storage

Lixpi stores every user-created document, standalone conversation, upload, generated media result, and Capability Artifact as an **Asset**. Immutable media bytes, Capability manifests and resources, and ProseMirror snapshots are content-addressed **Blobs**. Workspaces store local geometry and panel state; they never own media bytes or duplicate global Asset metadata.

The active runtime has no document table, chat-thread table, media-library table, workspace file registry, or workspace-specific Object Store bucket.

## Ownership boundaries

| Record | Owns | Does not own |
|---|---|---|
| `Workspace` | Conversations, artifact catalog, canvas graphs and panel state | Media bytes, document snapshots |
| `Asset` | Stable identity, global title, scope, owner, optional media/document/lineage components, states, revision, edit lease | Binary bytes and large JSON documents |
| `Asset-Meta` | Compact list projection ordered by `updatedAt` | ACLs, references, full documents, rendition maps |
| `Asset-Search` | Thin scope/category/normalized-title autocomplete projection | Authorization, full Assets, conversation rows |
| `Asset-Access-List` | Per-principal grants | Workspace membership |
| `Asset-References` | Catalog membership and workspace placements/surfaces | Blob ownership |
| `Blob` | Organization-scoped hash, object address, MIME, byte size, status, reference count | Product semantics |
| `Blob-References` | Asset or Capability ownership of a Blob | Product scope or ACL |
| `Capability` package | Kind, scope, owners, status, module membership/exposure, and current manifest hash | Manifest and resource bytes or top-level module presentation metadata |
| `Prompt-Reference-Recent` | Per-user reference identity and last accepted-use timestamp | Authorization or display metadata |
| `Capability Run` | Sealed manifest hashes, owner, origin, state, steps, and output Asset IDs | Event payload bytes |
| `Agent Conversation` | Accepted commands, transcript/event projections, settings, queue, owner fences, operation receipts, and checkpoints | Provider credentials or mutable media bytes |

## DynamoDB tables

The Asset/Blob tables and their prompt-reference projections are defined in [`DynamoDB-tables.ts`](../../infrastructure/pulumi/src/resources/db/DynamoDB-tables.ts).

| Table | Partition key | Sort key | Indexes |
|---|---|---|---|
| `Assets` | `assetId` | — | none |
| `Assets-Meta` | `scopeAndOwner` | `assetId` | LSI `updatedAt` only |
| `Assets-Search` | `scopeAndOwner` | `searchKey` | none |
| `Assets-Access-List` | `assetId` | `principalId` | none |
| `Asset-References` | `assetId` | `referenceKey` | none |
| `Blobs` | `blobKey = organizationId#sha256` | — | none |
| `Blob-References` | `blobKey` | `referenceKey` | none |
| `Prompt-Reference-Recents` | `userId` | `referenceKey` | LSI `updatedAt` |
| `Media-Generation-Requests` | `generationRequestId` | `workspaceId` | none |
| `Media-Generation-Requests-Meta` | `workspaceId` | `generationRequestId` | LSI `updatedAt`, LSI `statusUpdatedAt` |
| `Media-Generation-Requests-Access-List` | `generationRequestId` | `principalId` | none |
| `Asset-Subject-Identity-Attestations` | `assetId` | `attestationId` | none |
| `Agent-Conversations` | `pk` | `sk` | none; TTL on `expiresAt` |
| `Account-Model-Profiles` | `userId` | `recordKey` | LSI `createdAt` |

There are no GSIs on these tables. Listing queries bounded `Assets-Meta` partitions. Prompt autocomplete queries authorized `Assets-Search` partitions by media-category or `capabilityArtifact#<artifactTypeId>` prefixes, merges and deduplicates thin rows, and still point-authorizes the selected Asset before use. Conversation Assets are not projected into search. Authorization and ordinary maintenance use point reads or one Asset/Blob partition. Maintenance-only orphan collection scans staging Blob rows and organization IDs; request paths do not.

Capability-package storage uses `Capabilities`, `Capabilities-Meta`, `Capabilities-Access-List`, and `Capability-Runs` alongside the Asset/Blob tables. Source-registered top-level Capability modules remain authoritative in the module registry; their contained packages carry `parentModuleId` plus `catalogExposure: 'module-internal'`. Workspaces include `organizationId`; every Asset or organization-owned Capability package created from a workspace uses that organization rather than selecting an arbitrary organization from the user account.

## Account model profiles

A model profile decides how an account's agents pick models: which class each model belongs to, the complexity range each class covers, the model an enrolled custom runner uses, and the ordered routing rules. An account can keep any number of profiles, so each one is its own record rather than part of the orchestration preference row, which has a size limit. `Account-Model-Profiles` holds one partition per user with three record shapes:

| Record | Sort key | Value |
|---|---|---|
| Default pointer | `DEFAULT` | `profileId`, `revision`, `catalogRevision`, `updatedAt` |
| Profile | `PROFILE#<profileId>` | `profile`, `revision`, `createdAt`, `updatedAt` |
| Name reservation | `NAME#<lower-case name>` | `profileId` |

The list request queries the `PROFILE#` sort-key prefix and returns an opaque cursor for the same account. Earlier creation-order cursors restart from the first page. Each profile has an item size limit, and the table has no profile count cap. Profile and task complexities can be positive, negative, or fractional within the numeric range supported by DynamoDB and its document client.

Every write is a conditional transaction. An update compares the profile revision and, when the name changes, releases the old name reservation and claims the new one in the same transaction. A deletion requires the expected revision and a default pointer that names a different profile. A default change requires the pointer revision and an existing target profile. Creating, editing, or deleting a profile advances the catalog revision in the same transaction, so clients can discard outdated pages.

An account starts without a partition. Until the first model profile request, readers use the profiles embedded in its orchestration preferences or, when there are none, the built-in default profile, which puts the Luna, Terra, Sol and Astra models in four classes covering complexity 1, 2, 3 and 4. That first request imports those profiles under their existing IDs and writes the default pointer last. The embedded copy is then removed from `Users`, unless some embedded profile failed validation, in which case it is kept and the import logs a warning.

## Workspace tree

Each organization retains a canonical ProseMirror navigation document. Workspace parentage is derived from the nearest enclosing workspace item; ordinary groups remain visual content. [Workspace Tree](../canvas/WORKSPACE-TREE.md) describes editing, authorization and projection rules.

| Table | Partition key | Sort key | Indexes |
|---|---|---|---|
| `Workspace-Tree` | `pk`, layouts below | `sk`, layouts below | none |
| `Workspace-Tree-Locks` | `organizationId` | none | none |
| `Workspaces-Access-List` | `userId` | `workspaceId` | LSI `createdAt`, LSI `updatedAt`, GSI `workspaceId-userId` (projection ALL) |

`Workspace-Tree` stores navigation data and workspace artifacts.

| Record | Partition | Sort key | Value |
|---|---|---|---|
| Actual-child index | `ORG#<org>#PARENT#<parent or ROOT>` | `<position>#<entryId>` | Workspace or heading projection |
| Canonical head | `ORG#<org>#NAVIGATION` | `HEAD` | `revision`, `revisionId`, `schemaVersion: 1` |
| Mutation receipt | `ORG#<org>#NAVIGATION` | `MUTATION#<mutationId>` | Published revision reference, user id and SHA-256 request hash |
| Authenticated navigation write admission | `USER#<userId>#NAVIGATION` | `WRITE_ADMISSION` | Next-admission timestamp, shared across organizations and API replicas |
| Immutable document chunk | `ORG#<org>#NAVIGATION#REVISION#<revisionId>` | Eight-digit chunk ordinal | Total chunk count and text |
| Artifact catalog | `WORKSPACE_ARTIFACTS#<workspaceId>` | `<id>` | Kind, title, timestamps, optional originating conversation and deletion state |
| Content canvas | `ARTIFACTS#<workspaceId>` | `canvas#<canvasId>` | Workspace and organization IDs, graph and conditional revision |
| Canvas room | `CANVAS#<workspaceId>` | `COLLABORATION#<canvasId>` | Participant presence, views and edit coordination |

Document JSON is split into 32,000 UTF-16-character chunks, keeping even a worst-case UTF-8 chunk below the DynamoDB item limit. The repository writes chunks in batches of sixteen. A head points only to a complete revision. Historical revisions and unreferenced staged chunks are retained; automatic garbage collection is not implemented.

Each workspace's `Workspaces-Meta` row stores `parentWorkspaceId`, `ancestorIds`, `position`, `note`, `tagIds` and, during deletion, `deletingAt`. These are materialized domain records used for hierarchy queries, access resolution and agent write conditions. `Workspaces-Access-List` is the only grant store. Its reverse index finds users with a grant on a workspace or an ancestor for conversation event delivery.

The first authorized navigation read or domain mutation initializes an empty revision zero under the organization lock. The `initializeNavigation` operation records an identified empty paragraph before a new domain mutation writes workspace rows. A missing head with existing root hierarchy rows raises `WORKSPACE_NAVIGATION_REVISION_MISSING`; it does not convert or backfill data. This implementation has no existing-data migration path.

The organization lock records document saves, domain mutations, initialization, moves, heading-section moves, rebalances and deletes. A save records its base and target revision references, request hash and exact created/deleted workspace ids. It stages immutable chunks before applying hierarchy changes, then publishes the head and idempotency receipt last. Existing domain APIs update the canonical document through the same locked path. An unchanged document without identity actions records only its mutation receipt, atomically checking the head and absence of an organization lock; it does not create another revision. Receipt retries reauthorize current access and return the current authorized projection, rather than replaying a historical document.

Readers check the head before and after reading domain records and refuse a held organization lock. This prevents a partially applied move from becoming an authorized mixed ancestor chain. The lock holder renews while working; an expired operation is resumed by the next request or startup sweep. Cleanup remains idempotent so a resumed explicit deletion can finish after an interruption.

Navigation write admission reuses one bounded record per authenticated user. Conditional account-fenced writes apply the API-configured burst and replenishment interval across replicas, with bounded contention retries. The record refills after inactivity without TTL cleanup. This uses the existing table and requires no schema migration. Request bounds and admission defaults are documented in the [API README](../../services/api/README.md).

## Conversation and media execution state

`Agent-Conversations` uses organization-scoped conversation, workspace, Artifact, render, and source-probe partitions. Conversation membership lists do not scan the table. Accepted messages, idempotency receipts, event sequence allocation, and dispatch intent commit together. The conversation Asset holds the projected rich transcript; execution rows remain authoritative for accepted commands and recovery.

Checkpoint serialization, scratch files, immutable Artifact revisions, and large operation results use retained Blob payloads. Each stored payload has an exact ownership key so replacing or deleting a row releases its reference once. Sequence revisions retain their frozen input Blobs. Render jobs retain the selected revision and inputs through finalization. Deletion fences an execution partition before releasing its rows and source pins; staged historical imports receive the same cleanup.

Dispatch queries sixteen due-work shards and publishes to a durable work queue. Renewable conversation epochs fence every commit, and atomic per-user slots admit at most two graph invocations. TTL expires empty conversation reservations, unused admission slots, and source-probe cache entries. It does not expire accepted conversations, operation receipts, or output provenance.

## Asset aggregate

`Asset` is component-based rather than type-discriminated:

```ts
type Asset = {
  assetId: string
  organizationId: string
  title: string
  scope: 'workspace' | 'user' | 'organization'
  scopeOwnerId: string
  originWorkspaceId: string
  ownerUserId: string
  documents: Partial<Record<'content' | 'conversation' | 'capabilityArtifact' | 'provenance', AssetDocumentPointer>>
  media?: AssetMedia
  artifact?: { artifactTypeId: string; schemaVersion: string }
  lineage?: AssetLineage
  descriptor?: ContentDescriptor
  depictionMedium: DepictionMedium
  subjectIdentity: AssetSubjectIdentity
  states: AssetStates
  referenceCount: number
  revision: number
  editLease?: AssetEditLease
  createdAt: number
  updatedAt: number
}
```

`primaryCategory` is computed in `Asset-Meta`: media kind wins; otherwise conversation, Capability Artifact, then content determine the category. Artifact Meta/Search rows include `artifactTypeId` and schema version. Invalid component combinations are rejected by the model.

All global mutations use the integer `revision` as their concurrency token. Timestamps are display/order data, not compare-and-swap tokens.

## Scope, ACL, and list projections

`scopeAndOwner` is one of:

- `workspace#<workspaceId>`
- `user#<userId>`
- `organization#<organizationId>`
- `principal#<principalId>` for explicit-grant projections

The list API queries every scope partition available to the requester plus the requester’s principal partition, merges by `updatedAt`, removes duplicates, filters deleting rows, and returns an opaque multipart cursor.

Changing scope validates every workspace reference before moving the catalog and Meta projection. A scope cannot be narrowed when an existing reference would become inaccessible. Blob keys never change when scope changes.

Asset create, title update, scope change, grant/revoke, repair, and deletion maintain `Assets-Meta` and `Assets-Search` together. Grant/revoke operations update the ACL row, principal Meta/search projections, base/other projections, and Asset revision in one conditional transaction. They cannot overwrite the owner's permanent `owner` row or race a metadata update into a stale principal projection.
The model caps total Asset projection scopes at 32 so the authority mutation plus Meta and search writes remain below DynamoDB's 100-operation transaction limit; a grant beyond that bound is rejected before writing.

`Prompt-Reference-Recents` stores at most 100 stable identities per user. Accepted authoritative submissions upsert recents; empty picker queries reauthorize the newest five in the active category against the active workspace, user, organization, and principal scope boundary, remove stale or out-of-scope rows, then fill from current catalog results. Recents never grant access and never carry a reference across workspace scope boundaries.

## References and deletion

Reference keys are typed:

- `catalog#<scope>#<scopeOwnerId>` keeps an Asset in a catalog.
- `workspace#<workspaceId>` stores `nodeIds[]` and `surfaceIds[]` for that workspace. Canvas references use `<canvasId>#<nodeId>` in storage. Standalone documents use the surface `document#<assetId>`.

Document and conversation surfaces use their existing typed IDs. A Capability Artifact uses `capabilityArtifact#<hostAssetId>` on every embedded Asset. Settlement reconciles these surfaces from the registered Artifact document; host deletion sweeps only that exact prefix. Maintenance treats the surface as live only while the host Artifact Asset remains live.

One workspace row counts once regardless of how many canvas nodes or document/panel surfaces it contains. Attach/detach transactions update the Workspace canvas and Asset reference row together when a canvas node is involved. A normal full canvas save must preserve the exact `(assetId, nodeId)` membership signature; it may change geometry, edges, viewport, and panel metadata only.

When the last reference is removed, the same transaction sets lifecycle `deleting`. The durable maintenance worker then:

1. verifies that the Asset is still deleting with zero references;
2. purges its Asset-document subjects;
3. removes its Blob references idempotently;
4. deletes zero-reference Blob objects;
5. deletes Asset ACL, Meta, and aggregate rows under revision conditions.

Blob deletion claims expire and can be taken over after the configured worker timeout. A worker releases its own claim when Object Store deletion or DB finalization fails, and the JetStream consumer delays the message while a zero-reference Blob still has an active claim. Object Store tombstones count as deleted, so retrying finalization does not issue another object deletion.

Workspace deletion removes every workspace reference and every catalog owned by that workspace before removing the Workspace triad. Only a Workspace owner can delete it.

## Content-addressed Blobs

Each organization owns one bucket:

```text
blobs-<organizationId>-files
```

Object keys are deterministic:

```text
sha256/<first-two-hex>/<64-character-sha256>
```

`BlobModel.store()` hashes the bytes, verifies any existing object at that key, creates a staging row if necessary, and returns the row. Product records activate Blobs by transactionally inserting a unique `Blob-References` row and incrementing the Blob counter. Duplicate bytes reuse one object and one Blob row.

Object Store writes cannot participate in DynamoDB transactions. Recovery therefore uses:

- immutable hash keys;
- `staging → active → deleting` states;
- conditional reference counts;
- a periodic collector for old zero-reference staging rows;
- a daily sweep that removes aged hash-addressed objects with no Blob registry row, covering an Object Store success followed by a DynamoDB failure;
- idempotent object and row deletion.

Capability package references use `capability#<capabilityId>#manifest` and `capability#<capabilityId>#resource#<resourceId>`. Asset document and rendition references use `asset#<assetId>#document#<role>` and `asset#<assetId>#rendition#<name>`.

Media-generation checkpoints use `mediaGenerationRequest#<generationRequestId>#checkpoint`. They are immutable canonical JSON containing the structured prompt, stable selected references, and request configuration—never media bytes, biometric material, provider secrets, or callback tokens. Completed requests release the reference after terminal durable state settles. Failed/action-required requests retain it until explicit dismissal/cancellation or Workspace deletion; no TTL cancels a waiting request.

Capability manifests and resources use the system Blob bucket for deployment-owned global entries and the owning organization bucket for user or organization entries. Catalog edits store and verify new resources first, store canonical manifest JSON, then conditionally swap the catalog pointer. A sealed run keeps its captured hashes, so superseded Blob references remain readable through the retirement grace period. See [Capability Storage and Operations](../library/CAPABILITY-STORAGE.md).

## Renditions

The API owns Asset state and Blob registration. NEX owns only heavy byte transformation. Jobs contain organization/Asset/Blob coordinates and request a versioned rendition set.

| Kind | Required rendition parity |
|---|---|
| image | original, preview, thumbnail; canonical when needed |
| video | original, preview, poster, thumbnail, representative frame; canonical when needed |
| audio | original; canonical when needed |
| document | original, poster, thumbnail; canonical PDF when needed |

NEX writes immutable hash-addressed output objects and returns hashes, MIME types, sizes, dimensions, duration, page count, and per-rendition failures. It never writes Asset tables. The API reads and hashes returned objects before registering them and transactionally replacing rendition references.

An Asset is `ready` only when required renditions are ready. It is `degraded` when a playable/model-safe source exists but a derived rendition failed. Bounded durable retries repair degraded Assets; repeated failure remains visible with stable error codes.

Provenance rebuild failures use self-renewing durable maintenance messages with exponential backoff capped at five minutes. Rebuilds read the persisted conversation snapshot and fall back to a minimal terminal projection after bounded retries, so the response-specific pipeline subject can be purged immediately after the final conversation and canvas writes settle.

## Asset documents and leases

Asset document roles are `content`, `conversation`, `capabilityArtifact`, and `provenance`. Each pointer references an immutable JSON Blob and records ProseMirror version/schema metadata. Titles exist only on the Asset.

Live steps use the organization stream `ASSET_STEPS_<organizationId>` and subjects:

```text
asset.document.steps.<organizationId>.<assetId>.<role>
```

Client editing requires a 30-second workspace lease renewed every 10 seconds. Active holder records let multiple editors and API writers in the lease-owning workspace share it; releasing the last holder removes it immediately. Other workspaces mount read-only. Settlement replays accepted steps onto the latest snapshot, stores a new JSON Blob, and swaps the pointer/reference under both Asset revision and lease-token conditions. Provenance rejects client steps and is written only by the provenance materializer. Capability Artifact settlement resolves the schema from `Asset.artifact`, rejects structural mutations through the module definition, and reconciles embedded Asset surfaces.

## HTTP byte routes

Authorized bytes are served from:

```text
GET /api/assets/:assetId/renditions/:renditionName
```

Audio/video responses support HTTP Range requests. `download=true` adds a content-disposition filename. Upload and public-URL import use:

```text
POST /api/assets/workspaces/:workspaceId
POST /api/assets/workspaces/:workspaceId/import-url
```

The API validates workspace access, uses the workspace’s organization, sniffs bytes, stores the original Blob, creates the Asset, and starts rendition processing. The browser attaches the resulting `assetId` to a distinct canvas `nodeId` through the Asset attach transaction.

## Revision-2 portability

Workspace archives contain `manifest.json` plus `blobs/<sha256>`. The manifest includes workspace state, recursively referenced Assets, target-workspace references, lineage, document pointers, rendition maps, and one entry per unique Blob hash. The required `workspace.artifacts` array carries the workspace catalog and each named canvas graph. Standalone documents use their Asset IDs.

Import validates the entire graph, every byte size, and every SHA-256 before writes. It generates new Asset IDs, remaps canvas/panel/lineage identities, rewrites and rehashes every ProseMirror snapshot containing Asset identities, assigns target-workspace ownership/scope, creates fresh owner ACL/catalog/reference rows, then replaces canvas state. Exported ACLs and external catalog grants are never imported.

The only version-1 boundary is the offline converter documented in [Workspace Export & Import](../library/WORKSPACE-EXPORT-IMPORT.md).

## Durable media requests and identity attestations

Media generation adds the standard primary/meta/access triad `Media-Generation-Requests`, `Media-Generation-Requests-Meta`, and `Media-Generation-Requests-Access-List`. The primary record is the CAS authority for request status, safe bindings, ambiguity resolutions, per-model runs, provider-verification sessions, stable media-run/Asset/operation-node/output-node IDs, and the checkpoint Blob pointer. Meta supports bounded Workspace recovery; access rows contain owner and Workspace principals.

`Asset-Subject-Identity-Attestations` is an append-only child table authorized through its parent Asset. Each event records actor, organization, Asset revision, classification, server-owned statement version, supersession, and time. `Asset.subjectIdentity` is the current projection; `Asset.depictionMedium` remains a separate automatically derived fact. See [Media Reference Identity and Provider Moderation](../media-generation/MEDIA-REFERENCE-IDENTITY-AND-MODERATION.md).
