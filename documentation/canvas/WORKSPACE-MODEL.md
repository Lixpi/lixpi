---
title: Workspace Model
description: Workspace persistence, Asset-backed canvas nodes, membership transactions, panel state, rendering coordinates, and deletion behavior.
---

# Workspace Model

A workspace owns conversations, content canvases and standalone documents. The Agent page shows chat on an empty background. A user can open one content canvas or standalone document alongside it. Other users and agents may edit the same canvas or different canvases at the same time. Assets own document content, media, metadata and lineage.

## Workspace record

```ts
type Workspace = {
  workspaceId: string
  organizationId: string
  name: string
  accessType: 'private' | 'public'
  accessList: Array<{ userId: string; accessLevel: AccessLevel }>
  canvasState: CanvasState
  createdAt: number
  canvasStateUpdatedAt: number
  updatedAt: number
}
```

The Main/Meta/Access-List triad remains transactional. `organizationId` is authoritative for Assets, Blobs, and organization-scoped Capabilities created from the workspace.

`GET_WORKSPACE` without a canvas ID returns the chat surface with empty nodes and edges. With a `canvasId` it returns that workspace’s named graph and revision. The browser lists metadata with `GET_WORKSPACE` and `artifact.action` set to `list`. `UPDATE_WORKSPACE` takes an `artifact` request to create, rename, request deletion, cancel deletion or delete. Each operation checks workspace access. Mutations require edit access and check the grant again at commit.

## Canvas state

```ts
type CanvasState = {
  viewport: { x: number; y: number; zoom: number }
  nodes: CanvasNode[]
  edges: WorkspaceEdge[]
  aiChatPanel?: CanvasAiChatPanelState
  lastActiveConversationAssetId?: string
}
```

The workspace browser switches between AI Threads and Artifacts. Selecting a conversation opens Chat. Selecting a canvas or standalone document opens or focuses its tab. The browser stays docked beside the active tab until you close it. Reopening the browser preserves the active tab. Closing a tab keeps the artifact in the catalog.

A standalone document uses its Asset ID as its catalog ID. A document placed on a canvas belongs to that canvas and has no standalone catalog entry. Each named canvas has its own graph, revision, collaboration room, view and membership references. Panel state and the last conversation can persist while the chat graph stays empty.

A submitted turn records its open canvas or standalone document. A named target in the request takes precedence. Agents can list and edit workspace artifacts without opening them for the user. Charts and media stay in the conversation by default. An explicit or implied request for a canvas can create one. Conversation-linked artifacts appear in chat without changing the active view.

## Participant views and shared edits

Each device keeps its own camera. The follow picker shows one entry per human account and one per agent. Following a person uses the world-space center and zoom of the device they most recently interacted with. An idle device’s heartbeat leaves the followed camera alone. A smaller viewport shows less of the surrounding canvas at the same scale. Followers also see the participant’s selection, open controls, text caret, and media playback. Choosing "My view" restores the local camera. Incoming graph revisions preserve the viewer’s own panel and active conversation. A node move, connection edit, or placement changes the shared workspace for everyone, regardless of whom they follow.

During a gesture the initiating browser draws locally and coalesces camera and pointer changes into updates spaced 50 milliseconds apart. The browser flushes pending changes at the end of a gesture. The API relays presence through NATS. Joining or reconnecting retrieves current participant and canvas state. Accepted graph edits carry a canvas revision so a delayed update cannot roll back a newer view of the graph.

The backend coordinates writers per target. Agents working on different targets can proceed independently. Agents requesting the same target wait in arrival order. A human can take control from an agent, and the backend checks the current lease when committing a guarded write. Asset-backed editors submit versioned ProseMirror steps through the document authority. It remaps pending local steps and selections when accepted remote edits arrive.

## Canvas node identity

Media and document nodes contain exactly one storage coordinate:

```ts
type ImageCanvasNode = {
  nodeId: string
  type: 'image'
  assetId: string
  position: Point
  dimensions: Dimensions
  generatedBy?: ImageGeneratedByMetadata
}
```

Video, audio, uploaded-document, and editable-document nodes use the same `assetId` pattern. Canvas nodes never persist Object Store keys, rendition URLs, descriptors, titles, or workspace byte coordinates.

Registered Capability Artifacts use one generic node contract:

```ts
type CapabilityArtifactCanvasNode = {
  nodeId: string
  type: 'capabilityArtifact'
  artifactTypeId: string
  assetId: string
  position: Point
  dimensions: Dimensions
  generatedBy?: CapabilityArtifactGeneratedByMetadata
}
```

`artifactTypeId` selects package-owned schema, editor, body, info, replay, reference, and library factories. The workspace renderer delegates those behaviors to the installed Capability module.

`nodeId` is a placement identity and is generated independently from `assetId`. It is used by edges, branch topology, selection, parent/child layout, and workspace references. Attaching one Asset twice creates two node IDs. Node IDs are never rewritten into Asset IDs during generation completion.

Branch markers contain canvas topology only. Their `conversationAssetId` points to the durable conversation Asset, while their node IDs remain branch topology IDs.

## Geometry and edges

Top-level node positions are workspace coordinates. Child positions are relative to `parentId`. `dimensions` are persisted so initial render does not depend on media download timing. Asset media metadata such as intrinsic width, height, aspect ratio, and duration lives on `Asset.media`.

Edges use node IDs:

```ts
type WorkspaceEdge = {
  edgeId: string
  sourceNodeId: string
  targetNodeId: string
  sourceHandle?: string
  targetHandle?: string
  sourceMessageId?: string
  pathType?: WorkspaceEdgePathType
}
```

Generated-media lineage has two independent layers:

- canvas topology: `parentMediaNodeId`, branch marker IDs, and connector edges;
- durable Asset lineage: `parentAssetId`, `sourceAssetIds`, and `sourceConversationAssetId` on the Asset.

## Asset resolution

On route load:

1. `WorkspaceService` loads the Workspace.
2. `AssetService` collects Asset IDs from canvas nodes, conversation tabs, the last-active conversation, and workspace-scoped document/conversation/Capability Artifact Meta pages.
3. Point-authorized Asset reads populate `assetsStore`.
4. `content` and `conversation` document roles resume from immutable snapshots plus step events.
5. The renderer resolves titles/descriptors from `assetsStore` and media URLs from `/api/assets/:assetId/renditions/:name`.

Contextual media and Capability libraries use paginated `Asset-Meta` directly. The workspace browser reads the artifact catalog separately, so these libraries do not populate its **Artifacts** list.

## Membership transactions

Canvas membership is `(assetId, nodeId)`. It can change only through Asset attach/detach operations.

Attach with a node performs one DynamoDB transaction that:

1. conditionally updates `Workspace.canvasState` using `canvasStateUpdatedAt`;
2. creates or updates `Asset-References(assetId, workspace#workspaceId)` and adds the node ID;
3. increments `Asset.referenceCount` only when the workspace reference row is new;
4. increments `Asset.revision` and updates Meta projections.

Detach removes only the requested node ID. The workspace reference row remains while another node or surface is present. Removing the row decrements the Asset counter once. Removing the last catalog/workspace reference changes lifecycle to `deleting` and queues maintenance.

Canvas deletion may remove one node or a marquee-selected set. Each Asset-backed node uses its own ordered detach transaction, so multiple placements of the same Asset keep one workspace reference until the last selected placement is gone. The deletion state also removes incident edges, orphaned branch markers, and context-chip references to removed node IDs. A membership rebase carries the complete removed-node set so concurrent state reconciliation cannot restore a pruned marker.

Rejecting a generated candidate is stronger than removing an ordinary placement. The API marks the candidate superseded, removes its generation conversation surface and catalog reference, then detaches its canvas node. Another node or surface reference still protects the Asset. If none remains, the node detach queues Asset maintenance.

Surface IDs cover non-node workspace membership, for example:

```text
document#<assetId>
conversation#<assetId>
conversation#<conversationAssetId>#media#<mediaRunId>
```

## Full canvas saves

`Workspace.updateCanvasState` is for geometry, viewport, edges, panel metadata, and transient-state pruning. The API rejects:

- any legacy storage field such as `fileId`, `src`, `referenceId`, or `aiChatThreadId`;
- a media/document node without `assetId`;
- any change to the sorted `(assetId, nodeId)` membership signature.

This prevents stale clients, drag saves, or full-state rewrites from bypassing reference counters.

Viewport-only writes merge the incoming viewport with the current authoritative nodes and edges. All writes use `canvasStateUpdatedAt` compare-and-swap semantics and return `STALE_CANVAS_STATE` when the caller is behind.

## Upload and attach

Uploads use `POST /api/assets/workspaces/:workspaceId`. The browser first inserts a transient upload placeholder. The API sniffs the bytes, stores the original Blob, creates an Asset, and returns `assetId`, media kind, and original rendition URL. The browser replaces the placeholder with a new independently generated node ID and calls Asset attach with the exact next canvas state.

Rendition completion updates the Asset and Meta projection; it does not rewrite the node. Images resolve preview/original, videos resolve poster/original, uploaded documents resolve poster, and audio resolves original.

Replacing media creates a new Asset, detaches the old `(assetId, nodeId)`, and attaches the same node ID to the new Asset in two explicit membership transactions. It never overwrites immutable Blob bytes in place.

## Generated output projection

Lineage planning persists API-owned branch marker nodes and edges. The browser may show transient media placeholders, but it does not persist membership for them.

On final media settlement the API:

1. stores and registers the original Blob;
2. projects a final image/video node using the stable pending node ID derived from the media-run assignment, not the Asset ID;
3. rebalances the branch forest with shared canvas-engine settings;
4. attaches the Asset and Workspace canvas in one reference transaction;
5. publishes `CanvasGeometryUpdate` snapshots and edges with the persisted layout revision.

Cancellation settlement publishes removals for every planned pending node and preserves completed siblings.

Capability Artifact outputs use the same reasoning-index branch placement, collision footprint, title, model badge, candidate review, accept/supersede, regeneration, and history surfaces. The API activates a newly persisted Artifact in the same attach transaction that adds its first node. Artifact body height is measured from complete rendered content and may grow or shrink through the shared rebalancing pipeline without changing a user-resized width. Non-media output Assets stay out of media lineage planning.

## Rendering ownership

The DOM owns editable documents, branch marker content, selection and other controls, and the conversation panel. PIXI owns media pixels, masks, placeholders, and high-volume visual effects. Both consume the same node geometry.

Asset rendition selection is centralized:

| Node | Visual source |
|---|---|
| image | `preview`, falling back to `original` where appropriate |
| video | `poster` for still state; `original` for playback |
| audio | `original` |
| uploaded document | `poster` |
| editable document | Asset `content` document role |
| Capability Artifact | Registered `capabilityArtifact` ProseMirror schema and frontend factory |

Authenticated API URLs are resolved at render time. Tokens are not persisted in Workspace state or Asset documents.

## Global versus local edits

Global changes mutate the Asset:

- title;
- descriptor;
- scope and ACL;
- document snapshots under a lease;
- rendition/lifecycle state.

Local changes mutate the Workspace:

- node position and dimensions;
- edges and handles;
- selection and grouping topology;
- panel tabs and context chips.

Changing an Asset title updates every placement after the Asset event/reload. Moving one node never changes another placement.

## Workspace deletion

The browser asks for confirmation before deleting a canvas and its contained documents or a standalone document. Agents can request deletion. A user can keep the item or confirm. The API marks the catalog entry and graph as deleting, removes the relevant Asset references and clears the graph, room and catalog entry. A retry can finish interrupted cleanup. Deleting the entire workspace requires owner access and removes all its artifact rows and workspace references.

Organization/user-scoped Assets attached elsewhere survive. Blob deletion is controlled exclusively by Blob reference counts.

## Related documentation

- [Data Storage](../platform/DATA-STORAGE.md)
- [Rendering Engine](../../packages/lixpi/canvas-engine/docs/RENDERING-ENGINE.md)
- [Edges & Connections](../../packages/lixpi/canvas-engine/docs/EDGES-AND-CONNECTIONS.md)
- [Branch Lineage](../media-generation/BRANCH-LINEAGE.md)
- [Chat Panel & Sessions](../ai-chat/CHAT-PANEL-AND-SESSIONS.md)
