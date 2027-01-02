# Lixpi Constants

TypeScript dependency declarations are generated from [the version registry](../../../dev-tools/versions-registry/README.md). Edit the central entry and synchronize before reinstalling dependencies.

Shared runtime contracts for TypeScript services and the browser.

`WorkspaceArtifact`, `WorkspaceArtifactRequest` and `WorkspaceArtifactResult` describe named canvases and standalone documents. A conversation turn may identify the canvas or document that was open at submission. Canvas collaboration and geometry updates carry their target canvas ID.

Applications load chart templates and examples from the registry when they need them, so the collection can grow without a new build. `ChartRegistryClient` takes the base URL of the shape library. `index()` returns short summaries and checks for new publications on every call. `template(id, revision)` and `example(id, revision)` return one full definition. The client keeps loaded revisions, shares requests already in progress and forgets failures so the next call can try again. Failed requests throw `ChartRegistryError`, with `status` set when the registry answered with an HTTP error. In a browser, `browserChartRegistry()` returns the page's shared client. It uses `window.LIXPI_SHAPES_BASE_URL`, or `/shape-library/` when that is absent. A page without network access, such as the canvas renderer, calls `preload(definitions)` with template definitions loaded elsewhere. They are validated like a response and then returned without a request. `chartDefinitionPin(spec)` returns the definition a chart uses, which is revision 1 of the template named after its kind when the chart has no pin.

Search the index with `matchesChartSearch(chartSearchText(entry), query)`, as the documentation gallery and the agent tool do. Every word of the query must appear in the summary or its optional `keywords`, in any order, and common words such as "of" are ignored when the query has other words. The publisher creates the keywords with `chartSearchKeywords`. An index without them can still be searched by its summaries.

`parseChartSpec` validates up to 32 columns, 5,000 rows and 64 KiB of UTF-8 JSON per chart. `chartKinds` lists the kinds the renderer can draw. A template with its own ID can restyle one of those kinds, and a chart records the template it uses in the optional `definition` field as an ID and revision. The parser checks the form of that reference without contacting the registry. `resolveCanvasChart` follows live references only within the authorized canvas supplied by the caller.

Tests and the registry generator use the seed data. Import `chartCatalog` and `chartExamples` from `@lixpi/constants/chart-catalog` and `chartExampleDetails` from `@lixpi/constants/chart-example-details` in tests. Application code must not import their values, because that would put the whole collection back into its bundle. Lixpi writes the example text and its illustrative samples in `ts/chart-example-details/`, grouped by family. The instructions say whether a supported chart kind accepts the sample table as written and what that chart leaves out, or how to reshape the data when none does. A refreshed Apache index needs an entry for every added ID and the removal of entries for dropped ones. The package test checks that both lists match and parses each table with the chart kind its instructions name. After changing this data, [publish it to the registry](../svg-shapes-library/docs/LIBRARY.md#chart-templates-and-examples). See also [Charts](../../../services/documentation/documentation/DOCUMENTATION.md#charts).

Account agent orchestration preferences resolve each configured field from a participant override, its enrolled runner profile, or the account default in that order. A participant override and helper launch grant include the organization, workspace, conversation and session generation. A helper grant also identifies its parent participant, placement profile, purpose and launch limit. Preference updates carry the base revision so the server can reject stale authorizations.

`User.conversationLocalModels` contains the public `AgentLocalModelDescriptor` entries returned on request to the authenticated workspace composer. The conversation stores the selected canonical model ID. Endpoint configuration stays in runner storage.

`WorkspaceNavigationSnapshot` carries one organization's canonical nested-list document, its revision and schema version, and the authorized workspace tree. `SaveWorkspaceNavigationRequest` submits that document with `baseRevision` and a stable `mutationId`. Its optional `createdWorkspaceIds` and `deletedWorkspaceIds` are the exact identities queued by explicit creation and deletion actions. An unlisted new or omitted workspace binding is invalid; clearing a workspace label saves an empty name. A stale save returns `WORKSPACE_NAVIGATION_STALE` and the authoritative snapshot. These contracts are served by `WORKSPACE_SUBJECTS.GET_USER_WORKSPACE_NAVIGATION` and `WORKSPACE_SUBJECTS.SAVE_WORKSPACE_NAVIGATION`.

`nats-subjects.json` owns subject names, wire values, portal templates, and NATS protocol permission patterns. `getNatsSubjectPath(subjects => subjects.ORGANIZATION_SUBJECTS.GET_MEMBERSHIP)` returns the typed identifier path `ORGANIZATION_SUBJECTS.GET_MEMBERSHIP` from that same tree. Contract declarations and handler maps use this helper instead of copying identifier strings. The selector preserves the chosen constant alias even when two names share a wire subject.

`getNatsUserSubjectToken(userId)` encodes UTF-8 bytes as hex for a single NATS subject token. `getNatsUserInboxPrefix(userId)` builds `_INBOX.<token>` and rejects an empty identity. The browser connection and server-issued permissions must use the same prefix. `ORGANIZATION_SUBJECTS.GET_MEMBERSHIP` names the service-only self-membership responder.

`PROTOCOL_SUBJECTS.JETSTREAM` also declares the server evacuation, membership removal and metadata leader-transfer subjects used by infrastructure. Pulumi injects those constants into the isolated scaling Lambda; it does not maintain its own subject-name table. `PROTOCOL_SUBJECTS.SCALING_PROBE` identifies the empty placement probe used to confirm a retiring node is excluded from new assignments.

Broker callout, peer coordination and registration subjects belong to `services/nats/internal/policy`. Application constants do not define the broker's internal protocol. The application subject registry signs its own grants for runtime registration.

The participant session contract in `ts/agent-session.ts` defines workspace-scoped commands, roster and activity records, and runner delivery references. A participant binding names an organization, workspace, conversation, session generation, participant and authenticated runner instance. The execution protocol returns an ownership epoch when the runner accepts work and requires that epoch for lease renewals, peer commands and completion. A replacement attempt has a new attempt ID and retains the original task ID. Lifecycle and recovery events expose when a session is closing, waiting for a replacement lead, or cleared. An addressed message completion can retain bounded assistant text with the replying participant's identity.

The canvas collaboration wire contract lives in `ts/types.ts`. `CanvasCollaborationRequest` covers session membership, sequenced presence, following, target ownership and revision-checked graph changes. `CanvasCollaborationMessage` carries room snapshots or a single actor's transient presence. Human actors share a `viewerId` by account within the workspace, and `actorId` identifies each session. `followingViewerId` records an account follow. The current device is selected by the latest meaningful `lastActiveAt` timestamp. The two revision fields distinguish changes to collaboration state from writes to the durable canvas. Camera and preview coordinates are in workspace units, and the camera position identifies the viewport center. A human client sends `mainCameraAt` with actual Main view movement. Main camera events carry the account viewer ID, source actor, sequence, input time and viewport. Devices viewing the same account camera apply the latest movement without publishing it again. Menu presence can include a control ID. Library presence carries the selected item ID and scroll position. Media playback presence carries the canvas node ID, playhead time in seconds, paused and muted flags, playback rates from 0.25 through 4, and volume from 0 through 1. Composer draft and selection events use a separate encrypted session inbox and sequence. Browser joins provide the receiving session's ephemeral public key. The API wraps drafts in an authenticated encryption envelope for that session. `getCanvasCollaborationEventSubject(userId)` returns the recipient's scoped event subject.

Canvas parenting uses parent-relative positions. The engine resolves world bounds and connector extents without changing persisted node geometry.

A `shape` node is a native rectangle or ellipse stored entirely in the canvas, with no Asset behind it. Its style holds an optional fill, corner radius, border and shadow, and it can carry plain text with its own color. An absent style field means the canvas theme supplies that part, and `null` removes it, so a shape can have no fill or no shadow at all. Colors are hex values, which keeps every stored color renderable the same way and keeps stored values out of CSS functions. `ts/canvas-shape.ts` lists every canvas node type in `CANVAS_NODE_TYPES` and validates shape configuration with `readCanvasShapeConfiguration`, which returns a normalized copy or throws `INVALID_CANVAS_SHAPE`. The API, the browser node registry and the agent node catalog all read that list and validator.

A `composition` node stores the exact registry pin, instance configuration and optional deployment ID. Its visual geometry follows the existing canvas node contract. An edge can carry `sourcePortId` and `targetPortId` for a logical typed binding in addition to its visual handles. A missing or inaccessible registry revision leaves the stored node and its edges intact.

## Storage contracts

`ts/account-admission.ts` defines the neutral durable admission record and signed claim. Identity keys concatenate UTF-8 byte lengths and the exact issuer/subject values; email is never an identity key. Both values must be nonempty, well-formed Unicode and together fit within 1800 UTF-8 bytes. The TypeScript and provisioner tests share wire examples to keep their encodings compatible. Hosted writers belong to the private account provisioner. The public local initializer supplies only the fixed LocalAuth0 development fixture.

Email proof distinguishes Passwordless email codes (`passwordless_otp`), database email codes (`database_otp`), Auth0's native Microsoft email challenge (`enterprise_otp`), trusted social verification (`provider`), and a consumed hosted challenge (`form_otp`). Passwordless proof requires the configured `email` connection and Auth0's verified mailbox. Enterprise proof requires the deployment to verify Auth0's tenant and connection policies; Microsoft's email field alone is not proof. The local fixture source is accepted only under mock admission policy.

`ts/asset-types.ts` defines Asset, Meta, ACL, typed references, edit leases, media/rendition states, Blob rows/references, and rendition job request/response types.

An asset edit-lease holder records the authenticated `userId` alongside its session `holderId`. Renewal preserves that identity. Account reconciliation removes the suspended users' holders while retaining other editors; older holders without a user ID must expire before migration can clear them safely.

`ts/types.ts` defines Asset-backed canvas nodes, media lineage plans/assignments, conversation stream payloads, Workspace state, Capability catalog/manifests/workflows/runs, and shared UI/runtime contracts. Media prompt segments distinguish fuzzy-matchable text, typed non-media references, and bound media references so Capability labels cannot enter media-identity matching. Each image/video node can retain its own durable media-run progress independently of branch markers, including the selected media model/provider and pending lineage assignment needed before the Asset catalog or final `generatedBy` record is available, and each media-generation operation can point directly to its stable `outputNodeId`. Capability module metadata includes the required description-sheet contract. Every `AiModel` carries `inferenceCapabilities`, which describes temperature support, thinking configuration, system prompts, structured schemas, and accepted input kinds. Image-generation models also carry `imageReferenceCapabilities`, which declares reference budgets, conditioning modes, fidelity behavior, supported controls, output pixel limits, and aspect ratios. Shared media-generation control keys and toggle help text keep synchronized model metadata and the browser matrix aligned for controls such as generated audio, watermarking, output format, and returned last frames. The same file defines the privacy-safe Character fidelity request/response contracts; responses can contain detections and scalar similarity, never embeddings. Canvas media/document nodes use `assetId` only; Object Store keys and rendition URLs are not canvas state.

`MediaGenerationRequest.placementCanvasId` records an optional canvas selected for placement. Media requests without that field store their result in the conversation. Canvas geometry events carry the target `canvasId` so clients can match them to the graph they have open.

`ts/media-generation-progress.ts` builds the generic durable image/video operation timeline used when a Capability, Skill, or Tool does not publish its own nested progress items. Progress items distinguish clean completion from an `attention` result that finished but still requires user review; actual execution failures remain `failed`. Its terminal settlement helper recursively closes every still-pending or running descendant for completed, failed, and cancelled runs, including recovery paths that have no prior progress snapshot.

`ts/media-generation-layout-settings.ts` owns the API/WebUI branch-layout and collision metrics. Preflight branch markers use the normal canvas-world marker dimensions and `nodeGap`; there is no separate composer-relative stack or handoff animation timing. Resolved media collision envelopes reserve the title above the pixels and the action/model strip below them at the bounded zoom curve's maximum world-space footprint; compact pre-frame circles intentionally reserve neither strip until the first frame resolves.

Capability data contracts remain in `ts/types.ts`. Manifest, workflow, resource, and dependency-graph validation lives in [`@lixpi/capability-system`](../capability-system/README.md), because validation is executable Capability behavior rather than a constant.

`ts/account-model-profiles.ts` holds the wire contract for account model profiles: the record, page, default pointer and request shapes behind the `user.modelProfiles.*` subjects, the page size limits, and the error codes a client may show. The profile shape itself comes from `ts/agent-model-configuration.ts`.

`ts/workspace-agent-configuration.ts` defines the workspace lead, model-routing policy and per-harness native subagent permissions. Its request and response types carry a revision, pending change and activity snapshot so editors can schedule a change or authorize an interrupt against the work they reviewed.

`ts/agent-session.ts` defines the runner ID format and encodes each signed runner's graph subject. `ts/agent-local-model.ts` defines the local model metadata that an enrolled runner can advertise without sharing its endpoint or credentials.

`ts/aws-resources.ts` contains only active DynamoDB resource names, including the six revision-2 tables. `nats-subjects.json` contains active Asset/Blob processing and maintenance subjects, Capability subjects, and the internal Character panel fidelity subject.

`AiModel` carries browser-safe model metadata. Provider tariff helpers and the neutral authorization and usage-record types live in [`@lixpi/usage-reporter`](../usage-reporter/README.md). `METRICS_SUBJECTS` declares their paired NATS subjects.

## Main files

```text
packages/lixpi/constants/
├── nats-subjects.json
└── ts/
    ├── account-model-profiles.ts
    ├── asset-types.ts
    ├── aws-resources.ts
    ├── canvas-shape.ts
    ├── chart.ts
    ├── chart-example-details/
    ├── media-generation-layout-settings.ts
    ├── media-generation-progress.ts
    ├── workspace-persistence-settings.ts
    ├── types.ts
    └── index.ts
```

## TypeScript usage

```ts
import {
  NATS_SUBJECTS,
  STREAM_STATUS,
  type Asset,
  type CanvasNode,
  type GenerateRenditionsRequest,
} from '@lixpi/constants'

const createAssetSubject = NATS_SUBJECTS.ASSET_SUBJECTS.CREATE
const renditionSubject = NATS_SUBJECTS.BLOB_PROCESSING_SUBJECTS.GENERATE_RENDITIONS
```

Edit `nats-subjects.json` once; TypeScript wrappers consume it directly. The preserved Python wrapper is for non-runtime legacy tooling and future service splits, not an alternate active storage contract.
