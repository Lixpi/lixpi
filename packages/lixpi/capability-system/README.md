# Capability System

Dependency versions in `package.json` are generated from [the version registry](../../../dev-tools/versions-registry/README.md). Edit the central entry and synchronize before rebuilding a consuming service.

`@lixpi/capability-system` contains the reusable contracts and runtime for Lixpi Capabilities. A Capability is a first-class source-registered module with one owned entry package, explicit Tool/Skill package membership, and a required description sheet. A Skill package contributes instruction resources. A Tool package contributes an executable workflow whose steps call registered application actions. Standalone Tool and Skill packages are stored without module membership and remain independently selectable.

The package is split by runtime boundary:

```text
src/
  shared/      Manifest validation, JSON Schema validation, limits, and errors.
  backend/     Resolution, action registration, workflow execution, dispatch, module composition, and model-tool adapters.
  frontend/    Browser-safe catalog client, cache, ranking, manifest parsing, and shared validation.
  capabilities/
    character-creator/  Shared/backend module, Skills, Tools, schemas, resources, and tests.
    style-extraction/   Shared/backend module, Skills, Tools, schemas, resources, and tests.
    media-pipeline/     Operation planning, execution, Tools, Skills, and domain expert.
    media-sequence/     Retained, disabled sequence Artifact, editing and render implementation.
    workspace-canvas/  Canvas tools, workspace interaction ports, and Canvas Skill.
```

Use the public subpaths. Do not import files below `src` from an application:

```typescript
import { CapabilityDispatcher, CapabilityModuleCatalog } from '@lixpi/capability-system/backend'
import { validateCapabilityManifest } from '@lixpi/capability-system/shared'
```

## Agent registry

`CapabilityModuleCatalog.createAgentRegistry()` produces the invocation-scoped registry used by the conversation runtime. Module-owned `agentEntries` and host-provided conversation tools share its keyed index. Native Skills are derived from their package installers' `agentSkill` declarations. The same view supplies Tool definitions, Skill discovery and expert discovery; a service must not maintain an independent list with different authorization rules.

`CapabilityAgentRegistration` distinguishes ordinary Tools, native Skills and domain experts. A reasoning expert declares its instructions, tool names, Skill IDs and operation families. A workflow expert names its owned Capability entry, input schema and execution integration. The host binds separate start and recovery operations; an expert without that binding is unavailable for discovery. These are agent-facing declarations; stored manifests still use the existing Tool and Skill package kinds.

The host constructs expert execution with an isolated checkpoint and private scratch, the selected reasoning model, current source admission, and an allowance narrowed from its caller. Generic host code owns persistence, cancellation, pending-operation recovery and provider-usage integration. The Capability module owns domain reasoning instructions, tool selection and controlled workflow behavior. See [Tools, Skills, and Capability Modules](../../../documentation/library/TOOLS-AND-SKILLS.md#agent-discovery-and-domain-experts) for the registration contract and [agent execution](../../../services/api/src/llm/README.md#agent-reasoning-and-execution) for the main loop.

The Workspace Canvas module gives a conversation agent typed access to the active workspace graph and live participant state. Its Skill and placement Tool tell the agent to deliver requested content in the conversation reply and to change the shared canvas only when the person asks for a canvas result, is working with existing canvas objects, or the active workflow needs a placement. Layout and connections use the shared canvas revision and target leases. Placement membership, names and rich text use the Asset APIs. A turn's inherited Asset allowlist governs these writes, including Assets affected by managed removal. Agent operations use the current conversation owner, and a human can take a canvas target while other agents are waiting for it. Composer Tools use the existing workspace conversation commands to read history, choose models and settings, manage the queue, and send to another conversation. The receiving conversation records the source agent as the author, and the existing delegation runtime accounts for the receiving turn's execution.

Canvas inspection lists one viewer per human account and identifies the currently active device for each viewer. The actor list includes individual devices and agents for presence and ownership. Following a human viewer tracks their most recently active device.

An agent can follow a connection from its starting selection with `inspect_canvas` and use `read_canvas_document` on the discovered node within its workspace permissions. The optional `passage` selects top-level blocks by zero-based start and count. Use the returned version as `expectedVersion` when reading the next passage.

Canvas agents can resolve a missing Asset reference and resume the existing generation request. Regenerating variants reuses the retained prompt, model, parameters and source references. Generating a fresh prompt also needs the original instruction and an identifiable reasoning model. If the required history is missing, the tool reports which input is unavailable. Media downloads and workspace ZIP exports use the signed-in requester’s download control.

## Runtime boundaries

### `src/shared`

Shared code must be safe in browsers, API services, workers, and tests. It can depend on cross-runtime data contracts from `@lixpi/constants`, but it must not import Node-only APIs, NATS, DynamoDB, application models, or provider SDKs.

Shared Artifact definitions own their document kind, initial and editable-mutation validation, embedded-reference collection, complete model serialization, and catalog metadata. The generic registry selects them by `artifactTypeId`; core services do not switch on a concrete Artifact type.

An Artifact's `documentKind` is a [document kind](../../../documentation/platform/DOCUMENT-EDITORS.md) named `capabilityArtifact:<artifactTypeId>`, built with `defineCapabilityArtifactDocumentKind` from the shared schema bundles plus the module's own nodes. Modules that embed prompt references use the shared `prompt-reference` bundle instead of declaring those nodes again. Each composition root registers the installed Artifact kinds in its own registry with `registerCapabilityArtifactDocumentKinds`, which is how the API validates and the browser edits the same schema.

### `src/backend`

Backend code owns the reusable Capability engine:

- manifest and dependency resolution into a sealed plan;
- action registration and allow-list enforcement;
- workflow input, output, condition, retry, and binding handling;
- dependency validation and deterministic ready-node scheduling through `CapabilityDagRunner`;
- required and optional media-output bindings through `CapabilityMediaDagRunner`, including module-defined binding metadata, declared-output-only delivery, parallel release of ready consumers, and blocked-node settlement when a required producer has no output;
- run dispatch and cancellation;
- per-step execution traces: the runner hands each action a recorder through its execution context, so a step records the model calls it makes, the params each was called with, the Assets and Capabilities passed to each one, its reasoning, and resulting facts while it runs. The trace is emitted on that step's run events, including failure and cancellation events, so an aborted step still explains what it had already done. Actions may also declare `collectInputHandles` and `collectOutputHandles` so a step names what it was handed before it produces anything. Durable handles carry an entity id and a readable fallback, never a copied title, so a sealed trace does not drift. Recorded params report what a provider was actually called with rather than what was requested: a media request carries only a size preference, so the platform adapter reports the size it resolved against the model's supported sizes and the trace records that;
- first-class Capability-module registration and Tool/Skill package installation;
- provider-neutral model-tool definitions and provider payload conversion.

Provider payload conversion projects the sealed canonical Tool input schema to each provider's accepted JSON Schema subset. OpenAI projections omit unsupported annotations and constraints such as `$schema` and `uniqueItems`; the Capability dispatcher still validates model arguments against the complete sealed schema before execution.

Model-facing Skill text, Tool descriptions, schemas, and runtime prompts use content-neutral structural language. They contain no illustrative semantic or aesthetic examples and no stock negative lists. Required schema literals and Capability-domain contracts remain explicit; run-specific details come only from the authoritative request, authorized evidence, or resources with a declared role.

Tool execution policy is explicit: `required` runs in server preflight, `model-required` is exposed as a direct Tool that each selected reasoning provider must call once before continuing its response, and `model-choice` remains optional. The backend definition records policy and Capability identity; provider adapters own their native forced-tool payload shape.

The backend accepts storage, search, event, and persistence adapters through constructors or function arguments. It must not import a service implementation.

Concrete module backend code also lives in this package. Each module accepts typed service ports for application persistence, provider calls, Asset materialization, and events. Module code never imports `services/api`.

Character Creator, Style Extraction and Media Sequence are retained source modules but are not installed in the application. Character Creator keeps its backend runtime beside its Tool, Skills, shared plan, and resources. Its module definition registers the media strategy that receives the complete shared Capability media state, reauthorizes source Assets through an injected port, analyzes explicit request changes and baseline evidence, prepares lossless identity crops, attaches sibling Capability references plus dedicated text-free neutral-mannequin pose images, schedules and assesses a configurable 3-to-10-shot graph with one paid attempt per shot, normalizes every provider-generated panel to PNG, and publishes terminal shots that pass the categorical single-panel and target-view contract. Template and framing scores remain review metadata while deterministic composition normalizes crop, scale, margins, and cell placement. Provider partials stream immediately into presentation-only sheet previews, but never satisfy a generated-output binding or release a dependent shot. Every accepted terminal shot is stored as an isolated panel, progressively composed into the deterministic text-free 3840x2560 PNG, returned as a durable media-composition component beside the flattened sheet, traced, and cleared from transient work. A provider or categorical failure preserves its latest usable pixels as a `character-sheet-panel-review-only` component and completes a partial durable sheet whenever any panel pixels exist; review-only components never release dependent shots and are excluded from future generated-anchor resolution. The strategy fails without an output only when no accepted, terminal, or streamed panel pixels exist. Structured evidence declares full-sheet or selected-panel regeneration and the complete affected panel-ID set; unaffected durable panels enter the DAG only for a strict selected-panel scope, while missing components are always regenerated. The original source Assets remain separate composition provenance, while stored accepted panel components satisfy generated-reference bindings without another provider call. The generic media context identifies the resolver-selected edit target without importing the Character strategy into the host and preserves every provider-safe `REFERENCE_n` alias through evidence analysis and provider filenames. Every modern or legacy Character Creator sheet reference is resolved into its isolated accepted components; each provider request receives only the component matching its panel, never a flattened multi-panel sheet. Evidence analyzes original references and editable prior panels as separate input classes and classifies the prior sheet as `preserve-panel`, `identity-only`, `discard`, or `not-present`. A preserved matching panel is materialized as `edit-target`; identity-only approval sends only a cropped `edit-target-identity` face reference to the head shot and sends no rejected panel pixels to body shots. Portrait shots never receive body/outfit or carried-element crops. When an approved edit-target identity crop exists, a portrait also excludes full-body original sources and unrelated inferred face crops unless the request explicitly assigns face-region evidence from that source; otherwise a lossless face crop replaces its redundant full source for the portrait call. Original evidence remains `original-source`, including facts named by requested changes when the request assigns the corrected target to that original; request-assigned evidence outranks supporting or unassigned evidence for the same feature. These reference relationships are carried through the API's LangGraph image-reference state and provider adapters only serialize them. The shared state's provider-safe raw user prompt is authoritative; reasoning-model prompt expansions cannot replace it. The same state carries source subject-identity classifications and every sibling Capability contribution. Runtime prompt construction contains no named transformation or style branches: it applies only the authoritative request, extracted directives, shared Capability state, observed source medium, and panel contract. Each provider prompt scopes the complete request to one panel and forbids rendering other shots mentioned by the sheet-level request. Source depiction medium is preserved unless the request or a sibling Capability explicitly changes it. The configured barrier chain generates the neutral-front portrait, front full-body outfit view, and back full-body outfit view sequentially. The front-body request binds the categorically accepted portrait as `generated-identity-anchor`; the back-body request binds the accepted portrait and front-body output; every optional shot binds all three accepted anchors through `generated-identity-anchor`, `generated-outfit-anchor`, and `generated-back-outfit-anchor`. The three terminal images are materialized through plan-owned reference roles and filenames, while unrelated completed shots are not attached. After all three barriers settle, optional shots may run concurrently. The authoritative prompt and sibling Capability instructions always outrank source facts and generated anchors. A missing, multi-shot, or wrong-view terminal anchor blocks dependent provider calls, and omission of any required generated reference fails the affected provider result. Long source, VLM, provider, assessment, and composition calls publish five-second elapsed-time heartbeats through one ordered reporting chain. Valid categorical assessment failures reject the terminal candidate from anchor release while retaining its pixels for review. A malformed or unavailable comparison remains a review flag and never converts completed generation into a structural failure or blocks dependent shots. Non-categorical fidelity, template, and framing findings remain review flags with exact diagnostics. NEX face scoring runs independently from structured dimension scoring. It does not import API code, choose a hidden model, retry a failed shot, render typography into the sheet, or persist an output Asset.

When exactly one authorized original Asset exists, Character Creator deterministically reattaches an observed evidence fact with a missing source identifier to that Asset before validation. Ambiguous multi-source observations still fail validation instead of inventing a relationship.

### `src/frontend`

Document-scoped DOM templates come from `createDocumentHtml` in [UI Primitives](../ui-primitives/README.md). Capability-specific views remain inside their Capability modules.

Frontend code owns the transport-injected catalog client, cache, deterministic empty-query ranking, manifest JSON parsing, catalog management calls, and run replay/subscription filtering. Authorized module metadata includes the description sheet used by application-owned hover and focus cards. Nano Stores state, editor components, authentication, and the concrete NATS client stay in `services/web-ui` and call this package.

Media Pipeline and Media Sequence canvas cards inherit the host's `--canvas-*` color, type, and radius tokens. Their existing local styles remain fallbacks for hosts without a canvas theme. Capability modules own this presentation and do not import an application theme.

Concrete module frontend definitions live beside their shared/backend definitions. They provide canvas, editor view (`documentView`), optional prompt-control, generated-output info/replay, prompt-reference, and library factories through generic browser host ports. Module code never imports `services/web-ui`.

An Artifact's `documentView` lists only the module's own editor features. The host mounts it through `CapabilityArtifactCanvasHost.mountEditor`, which receives the container, the document and that view definition, and wraps it in its own editing session: document sync, focus, prompt-reference node views, history and the `@` picker. Web-ui does that with `capabilityArtifactEditorView` from `@lixpi/prosemirror/frontend/editor`.

The retained, disabled `media-sequence` module owns the `media-sequence-v1` Artifact, integer ticks with rational time bases, immutable source bindings, patch validation, revision history, timeline evaluation, canvas card, Tool, Skill, and render compiler. Its retained integration supports conversational creation and editing with a read-only canvas summary card. These entry points are not installed in the application. New sequences use 240000 ticks per second and default to 1920 by 1080 pixels at 30 frames per second. Operation schemas publish these defaults; requested output dimensions require a `set-properties` patch, and source metadata never changes sequence timing or dimensions. Modules publish operation-family meanings and operation-key mappings; Artifact definitions can expose frozen operation keys as domain metadata. The generic runtime supplies only admitted, validated Artifact metadata, and those descriptions never grant execution authority. `MediaSequenceService` uses injected authorization, immutable revision reads, source resolution, and atomic compare-and-swap commit ports. A sequence accepts at most 24 source bindings so its source authorization fences and Blob references fit the atomic revision transaction. Excess sources produce `MEDIA_SEQUENCE_SOURCE_LIMIT`; the agent can remove unused bindings through the same patch API. A commit records the inverse and mutation receipt with the new document; Undo and Redo create new revisions. Disjoint changes can rebase, while conflicting objects and locked tracks require reconciliation. Direct ProseMirror edits cannot bypass the typed patch API. Unknown future sequence formats remain read-only.

`createMediaSequenceModule` publishes the service and render compiler through module extensions. Supplying pipeline ports also installs `sequence.create` and `sequence.revise` handlers; an injected export executor installs `sequence.export`. A pipeline node can bind completed image, video, or audio inputs by source ID; the injected source resolver verifies their immutable metadata before the handler submits the shared patch. Worker composition can register the compiler without supplying editing infrastructure.

The render compiler pads clips with scale keyframes to a fixed transparent frame before applying rotation and opacity. Rotated clips stay centered on their scaled bounds as those bounds change.

The conversational `resolve_sequence_source` tool reads source metadata during inspection or planning. An omitted rendition selects `original`; an explicit rendition is resolved exactly. Invalid or unavailable source selections return a recoverable tool result, while context and ownership failures still stop execution. Resolving a source does not create a sequence or start an export.

Pipeline draft creation uses `baseRevision: 0` without a `pipelineId`; the server assigns that identity. The optional `patch.name` supplies the Artifact title independently of its requested outcome. Revisions require the exact saved ID and current revision, and still check target authority. Draft saves never execute their sequence or media nodes.

Matrix draft expansion binds supplied image sources to the optional `reference-1` and `reference-2` ports on each image node, preserving their order and immutable source metadata. A matrix accepts at most two image sources. These bindings describe dependencies; execution still requires an installed model route that supports the input kinds. The installed Stability executor supports Bedrock text-to-image requests and rejects image inputs before provider authorization. Images bound to another branch do not become inputs or provenance for a node without image inputs. Existing source bindings and constraints survive matrix revisions unless explicitly replaced.

Direct conversational create/patch results publish idempotent output summaries through an injected reporting port.

The sequence's required ProseMirror atom has a nullable schema default so the schema can compile. Artifact validation still requires a complete typed sequence; an automatically generated empty atom cannot be persisted.

## Service integration

An API service supplies adapters for catalog storage, resource loading, run persistence, event streams, model inputs, media providers, authorized Assets, transient storage, Artifact persistence, and chat event mirroring. It imports module factories from this package and binds those ports in its composition root. A module can publish owned media strategies through `CapabilityModuleDefinition.mediaStrategies`; `CapabilityModuleCatalog.registerMediaStrategies()` installs them into the host registry without the API importing the concrete strategy. Registry validation requires a complete description sheet, unique module IDs, unique package ownership, and exactly one owned entry package with the declared kind.

`CapabilityDispatcherOptions.runDetached` lets the host retain an authenticated execution scope for the whole detached workflow. Its signal combines with the run's stop controller. The optional persistence `cancelRun` port records terminal cancellation when normal user writes have been revoked. The API binds that operation to an already-created run and owner, preserves existing output IDs, and permits only the cancellation event through cleanup.

`CapabilityDispatcherOptions.runInContext` wraps execution with infrastructure scoped to the authorized requester. The API uses it to carry organization, user and Workspace identity into auxiliary provider accounting, including detached runs. Capability modules do not implement responder or delivery policy.

A consuming service must not contain a capability runtime. Capability-specific prompts, policy, orchestration, scheduling, retry, assessment, composition, tracing, and cleanup belong in `capabilities/<module-id>/`. Service adapters are limited to implementing package-owned ports with application infrastructure.

A module-owned instruction Skill uses `createInstructionSkillPackage()` with an injected storage adapter. The module catalog supplies its `parentModuleId` and `catalogExposure: 'module-internal'` during seeding. Standalone package saves use `catalogExposure: 'standalone'` with no parent module. This keeps file parsing and manifest construction in the package while the API controls Blob persistence and catalog seeding.

Skills exposed to the conversational agent declare `agentSkill: {name, files}` on their installer, where `files` maps every sealed resource ID to a relative path under one Skill root. The instruction helper accepts `agentSkillName` and supplies its single `SKILL.md` mapping. Native Skill instructions require YAML `name` and `description` frontmatter, with the same name as the declared root. Companion text resources share that root so relative links resolve. The API freezes the complete path and byte map per turn and authorizes it by Capability ID; it rejects missing maps, unsafe paths, unsupported resource types, and duplicate native names.

## Adding code

- Put cross-runtime validation and data transforms in `shared`.
- Put reusable server-side orchestration in `backend`.
- Put browser-safe orchestration in `frontend`.
- Put each concrete cross-runtime module in `capabilities/<module-id>` and colocate its shared, backend, frontend, Skills, Tools, schemas, resources, and tests.
- Keep concrete DynamoDB, NATS, LangGraph state, provider SDK clients, and application module registration in the consuming service. Expose them to modules only through package-owned typed ports.
- Add new public modules through the relevant `index.ts` file.

Provider-request authorization identity in the media execution context is opaque. A strategy must authorize each separately invoked provider request; it cannot reuse a parent request\'s authorization for additional calls.
