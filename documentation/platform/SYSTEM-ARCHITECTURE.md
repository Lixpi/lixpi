---
title: System Architecture
description: The conceptual overview of Lixpi's NATS-first, message-driven service architecture — services, design decisions, subjects, scaling, HTTP media routes, and shared packages.
---

# System Architecture

Lixpi is a message-driven system built around [NATS](https://nats.io/). The browser uses NATS over WebSocket for normal app commands, Workspace and Asset CRUD, canvas-state saves, live AI pipeline events, and Asset-role ProseMirror step streams. The API authenticates requests, authorizes application operations, persists domain records, and dispatches AI execution to the agent runner. JetStream stores replay logs and maintenance queues; native Object Store holds permanent content-addressed Blobs in organization buckets.

There are still HTTP routes where HTTP is the right tool: Asset upload/import and authenticated rendition download, Range-capable audio/video playback, authenticated Capability resource reads, health checks, and Workspace export/import archives. Those routes move browser-friendly bytes or ZIP files; they are not the primary app command path.

This page maps how the running system fits together: which services exist, how they talk, the design decisions that shaped them, and how the system scales.

{% callout type="note" %}
Application services use Fargate. Each NATS broker embeds its admission worker on EC2; the cluster starts with three hosts and can scale within configured bounds. Retained EBS preserves JetStream events, work queues, Object Store bytes and NEX state. See [NATS Service](../../services/nats/README.md), [NATS Cluster](deployment/NATS-CLUSTER.md), and [Infrastructure Overview](deployment/INFRASTRUCTURE-OVERVIEW.md).
{% /callout %}

## Services

Lixpi runs as a small set of containerized services plus a managed datastore. Shared TypeScript packages live in `packages/lixpi/`; Infrastructure-as-Code lives in `infrastructure/pulumi/`.

| Service | Language | Path | Role |
|---------|----------|------|------|
| **web-ui** | TypeScript | `services/web-ui/` | Browser SPA — canvas rendering, ProseMirror editors, AI chat UI, and client-side context extraction. Vanilla TypeScript DOM components with Nano Stores for state |
| **web-ui-user-portal** | TypeScript | `services/web-ui-user-portal/` | User account SPA at `user-portal.<domain>` with Gentelella components backed by shared browser auth, routing, and user state |
| **api** | Node.js / TypeScript | `services/api/` | Authentication, application authorization, CRUD, persistence, runner dispatch, provider usage receipts, and authorized event projection |
| **agent-runner** | Node.js / TypeScript | `services/harness/runner/` | Built-in Lixpi agent and AI workflow execution, provider clients, local inference adapters, and supervision of isolated Claude Code and Codex workloads. Each replica is a container of this same service. |
| **nats** | Go (initially 3 nodes) | [services/nats](../../services/nats/README.md) | Embedded broker and admission, pub/sub, request/reply, JetStream replay and work queues, organization Blob Object Stores and NEX control state |
| **localauth0** | Rust (vendored) | `services/localauth0/` | Mock Auth0 for zero-config offline development — RS256 JWT signing, JWKS, same OAuth flows as production |
| **nex** | Node.js / TypeScript | `services/nex/` | NATS NEX execution-engine node — runs background workloads on the bus: the hourly AI-models catalog sync and heavy file conversion/frame extraction. See [NEX Execution Engine](deployment/NEX-EXECUTION-ENGINE.md) |
| **DynamoDB** | AWS (local via Docker) | — | Asset/Blob metadata and references, Workspaces, Capabilities, Capability Runs, users, and AI model metadata |

The [AI Model Registry](../../services/ai-model-registry/documentation/AI-MODEL-REGISTRY.md) owns the model catalog and generation parameter registry. Provider adapters, model synchronization, and the web configuration matrix must agree with its records.

The runner uses the existing signed enrollment and NATS authorization boundary. The standalone graph and model workers are not deployment services; their execution responsibilities belong to the agent runner.

### High-Level Architecture

The browser connects to NATS over WebSocket. The API admits work and selects an enrolled runner with the required route and available capacity. The runner executes the graph and provider requests; scoped callbacks let the API authorize application access, persist receipts and checkpoints, and publish browser events. Provider endpoints can be hosted services or explicitly configured local model servers. The public stack defaults to standalone operation, with account admission and provider usage reporting independently disabled. Deployments that explicitly enable either integration must supply its dependencies; failures do not silently switch the integration off. See [Authentication](AUTHENTICATION.md) and [Usage Reporting](../../packages/lixpi/usage-reporter/README.md).

```mermaid
%%{init: {'theme': 'base', 'themeVariables': { 'primaryColor': '#F6C7B3', 'primaryTextColor': '#5a3a2a', 'primaryBorderColor': '#d4956a', 'secondaryColor': '#C3DEDD', 'secondaryTextColor': '#1a3a47', 'secondaryBorderColor': '#4a8a9d', 'tertiaryColor': '#DCECE9', 'tertiaryTextColor': '#1a3a47', 'tertiaryBorderColor': '#82B2C0', 'lineColor': '#d4956a', 'textColor': '#5a3a2a'}}}%%
graph TB
    subgraph Client["Client Tier"]
        UI["Web UI<br/>TypeScript SPA · Canvas Engine · ProseMirror"]
        Portal["User Portal<br/>TypeScript SPA · Gentelella"]
    end

    subgraph Broker["Message Broker"]
        NATS[("NATS Cluster<br/>Pub/Sub · Request/Reply · Native JetStream")]
    end

    subgraph Backend["Application services, separate containers"]
        API["api service<br/>Auth · CRUD · NATS Bridge"]
        Runner["agent-runner service<br/>Built-in agent · AI workflows · provider clients<br/>One container per replica"]
    end
    Native["On-demand sandbox containers<br/>Claude Code · Codex"]

    subgraph Workers["NEX Workloads"]
        NEX["services/nex<br/>file conversion · model sync"]
    end

    Admission["Embedded Go admission<br/>One worker per broker"]
    NATS <-.->|Encrypted callout| Admission
    Admission -.->|JWKS| Auth

    subgraph Identity["Identity Providers"]
        Auth["Auth0 / LocalAuth0<br/>RS256 JWKS"]
    end

    subgraph Storage["Storage & Providers"]
        DDB[("DynamoDB<br/>Assets · Blobs · Workspaces · Capabilities · Users")]
        Provider(("AI inference endpoints<br/>Hosted providers or local model servers"))
    end

    UI <-->|WebSocket app commands + live/replayable AI events| NATS
    UI -->|HTTPS media bytes + workspace export/import| API
    Portal <-->|WebSocket user requests| NATS
    NATS <-->|Publish / Subscribe| API
    NATS <-->|Signed dispatch and scoped callbacks| Runner
    API --> DDB
    API <-->|Object Store and JetStream storage| NATS
    NEX <-->|NATS request/reply + Object Store| NATS
    Runner <-->|Inference requests and responses| Provider
    Runner <-->|Launch, grants, output and cleanup| Native
    Native <-->|Native harness inference| Provider
    API -.->|JWT verify| Auth
```

| Tier | Component | Responsibility |
|------|-----------|----------------|
| Client | Web UI | Renders the canvas, hosts ProseMirror editors, extracts context from the node graph, and connects to NATS over WebSocket |
| Client | User Portal | Displays account-management pages and connects to NATS over WebSocket with the same identity-provider session as the main UI |
| Broker | NATS Cluster | Carries commands, auth callouts, live events and rendition requests; stores permanent Blob bytes, event replay logs, document steps, maintenance work and NEX state |
| Application | api service | Authenticates requests, authorizes application callbacks, persists domain state and receipts, and publishes authorized events |
| Application | agent-runner service | Executes the built-in graph and AI workflows, calls providers, and supervises native harnesses. Replicas share code, not execution identities. |
| Workload | Native sandbox container | Runs Claude Code or Codex with its own scoped credentials, filesystem grants, and lease |
| Workers | NEX workloads | Run long-lived background services on NATS, including file conversion/probing and AI-model catalog synchronization |
| Identity | Auth0 / LocalAuth0 | Issues RS256 user JWTs and exposes a JWKS endpoint for verification |
| Storage | DynamoDB | Persists domain metadata, references and current pointers, with AWS point-in-time recovery |
| Inference | Model endpoints | Hosted provider APIs or local inference servers reached by the runner or native harness |

## NATS as the Backbone

Most application behavior in Lixpi flows through NATS. This decision shapes the system:

- **End-to-end messaging** — Browser ↔ NATS ↔ backend services. The same bus carries browser requests and inter-service traffic.
- **Real-time streaming** — AI pipeline events stream directly to clients on per-thread subjects, with no intermediate HTTP streaming layer.
- **Durable replay**: Native JetStream streams retain pipeline and document events so an authorized client can replay missed generation state.
- **Centralized auth** — The NATS `auth_callout` delegates "can this connection happen, and what may it do?" to its embedded Go dispatcher and bounded workers. API request authorization stays in handlers and middleware. See [Authentication](AUTHENTICATION.md).
- **Queue groups** — Multiple instances of a service subscribe under a shared queue-group name, and NATS load-balances messages across them automatically. No external load balancer required.

HTTP remains in the system for payloads that are better served as HTTP responses:

| HTTP route family | Why it is HTTP |
|-------------------|----------------|
| `/api/assets/*` | Browser Asset upload/import, authenticated rendition download, audio/video Range requests, and media playback need ordinary HTTP semantics. Permanent Blob bytes use organization-scoped NATS Object Store buckets; rendition work is handed off over NATS. |
| `/api/workspaces/:workspaceId/export` and `/api/workspaces/:workspaceId/import` | Workspace portability uses ZIP archives and multipart uploads. Normal workspace reads, writes, canvas-state updates, and deletion are still NATS subjects. |
| `/api/capabilities/*` | Authenticated Capability resource reads use HTTP byte responses; catalog commands and invalidations flow over NATS subjects. |
| `/health-check` | ECS needs a simple health endpoint. |

For the AI event path from provider output to rendered DOM, and the catalog of stream event types, see [Streaming & Events](STREAMING-AND-EVENTS.md).

### Subject Naming Convention

Subjects follow a consistent hierarchical pattern so that domain, entity, and action are always legible from the subject string alone:

```
domain.entity.action[.qualifier]
```

| Example subject | Pattern | Meaning |
|-----------------|---------|---------|
| `user.get` | `domain.action` | Request: get user data |
| `asset.create` | `domain.action` | Request: create an Asset with a content or conversation role |
| `ai.interaction.chat.sendMessage` | `domain.entity.action.action` | Publish: browser → API |
| `ai.interaction.chat.receiveMessage.{scopeId}.{pipelineId}` | `…action.qualifier.qualifier` | Internal canonical live pipeline output; not browser-subscribable |
| `ai.interaction.chat.receiveMessage.{userIdToken}.{scopeId}.{pipelineId}` | `…action.qualifier.qualifier.qualifier` | Authorized API relay → one browser identity |
| `ai.interaction.chat.pipelineEvents.{workspaceId}.{pipelineId}` | `…action.qualifier.qualifier` | JetStream subject: durable replay of chat pipeline side events |
| `asset.document.steps.{organizationId}.{assetId}.{role}` | `domain.entity.action.qualifier.qualifier.qualifier` | Internal JetStream subject: durable Asset-role ProseMirror control/step events |
| `asset.document.events.{userIdToken}.{organizationId}.{assetId}.{role}` | `domain.entity.action.qualifier.qualifier.qualifier.qualifier` | Authorized live Asset-role relay for one browser identity |

The trailing qualifiers scope live subscriptions and JetStream replay subjects to one user, workspace/organization scope, pipeline, or Asset document role. Canonical live and JetStream subjects remain API-internal; tokenized relays reach only the browser identity authorized by the corresponding resume/start request.

{% callout type="important" %}
Subjects are **not** ad-hoc strings scattered across the codebase. They are defined in `packages/lixpi/constants/nats-subjects.json` and consumed by both the browser and the API through `@lixpi/constants`. Adding or renaming a subject means editing that file, which keeps every producer and consumer in sync.
{% /callout %}

## Key Design Decisions

These decisions define the shape of the system and keep subsystem changes from spreading across service boundaries.

### NATS-First

App commands, auth callouts, Workspace and Asset mutations, canvas-state saves, live AI events and Asset-role ProseMirror transport use NATS. The browser connects through WebSocket. Native JetStream provides durable event publication, authorized replay and maintenance work queues. Permanent Blob reads and writes use native Object Store. Replication, retained broker volumes and verified snapshots protect this data.

The exception is byte transport: media upload/download, video range reads, authenticated previews, and workspace import/export use HTTP because browsers and archives already speak HTTP well.

### Framework-Agnostic Canvas

The canvas engine (`WorkspaceCanvas.ts`) is pure vanilla TypeScript with zero framework imports. It receives DOM elements and callbacks; the surrounding UI is also vanilla TypeScript DOM, with state held in Nano Stores. This insulates the canvas logic from framework changes and is why the rendering engine can stand on its own. See [Rendering Engine](../../packages/lixpi/canvas-engine/docs/RENDERING-ENGINE.md).

### Self-Contained Capability Modules

Each concrete Capability lives under `packages/lixpi/capability-system/src/capabilities/<module-id>/`. Its directory contains the capability-specific contracts, orchestration, prompts, policies, Tool and Skill packages, schemas, resources, and tests. Generic Capability infrastructure can execute and install a module, but it does not import concrete module behavior.

Application services provide infrastructure through typed ports defined by the module. Those adapters can authorize and load Assets, access storage, call selected providers, publish events, or send NATS requests. They do not own capability-specific prompts, scheduling, retry rules, assessment, composition, tracing, or cleanup. A module that needs deep media integration publishes its strategy through `CapabilityModuleDefinition.mediaStrategies`, and `CapabilityModuleCatalog` installs it without the API importing the strategy. See [Tools and Skills](../library/TOOLS-AND-SKILLS.md).

### Provider-Agnostic AI

Provider calls and agent execution belong to the runner. Shared execution code lives in `@lixpi/agent-runtime`; provider-neutral Capability behavior remains owned by its Capability module. API adapters supply authorized application access through typed ports. Conversation model snapshots and durable receipts pin each admitted request, and uncertain paid requests are not automatically repeated. Local model profiles use explicit runner configuration and separate identities, with no fallback to a hosted paid model. See [AI Generation Pipeline](AI-GENERATION-PIPELINE.md) and [Agent Runner](../../services/harness/runner/README.md).

### Explicit Context Extraction

When a user sends a message, the canvas integration builds a workspace snapshot from the nodes explicitly attached to the composer. The API also extracts typed prompt references from the authoritative user message. It filters media candidates against the explicit allowlist, authorizes each Asset, resolves selected renditions, and assembles provider inputs while preserving canvas node IDs separately from Asset IDs. See [Explicit Workspace Context](../ai-chat/CONTEXT-RELEVANCE.md).

## Scalability & Load Balancing

API replicas share durable application state and use NATS queue groups for incoming commands. Runner replicas scale independently. Each runner needs its own signed enrollment and advertises its supported routes and available capacity. Adding an API subscriber follows this flow:

1. **Service registration** — A new instance connects to NATS and subscribes to its relevant subjects using a queue-group name (for example, `aiInteraction`).
2. **Automatic discovery** — NATS immediately recognizes the new subscriber as part of the group.
3. **Load distribution** — NATS delivers each message to **one** group member, chosen at random.
4. **Fault tolerance** — If an instance crashes, NATS detects the disconnection and reroutes traffic to the remaining healthy instances.

Queue groups distribute new requests. Recovery of an existing agent execution additionally requires its persisted owner lease, checkpoint, and execution identity; broker reconnection alone does not make replay safe.

### NATS Queue Groups

Instead of a traditional external load balancer (Nginx, AWS ALB), Lixpi leverages NATS **Queue Groups**. When multiple instances of a service subscribe to the same subject under the same queue-group name, NATS distributes messages among them. The load balancer *is* the message bus.

```mermaid
%%{init: {'theme': 'base', 'themeVariables': { 'primaryColor': '#F6C7B3', 'primaryTextColor': '#5a3a2a', 'primaryBorderColor': '#d4956a', 'secondaryColor': '#C3DEDD', 'secondaryTextColor': '#1a3a47', 'secondaryBorderColor': '#4a8a9d', 'tertiaryColor': '#DCECE9', 'tertiaryTextColor': '#1a3a47', 'tertiaryBorderColor': '#82B2C0', 'lineColor': '#d4956a', 'textColor': '#5a3a2a'}}}%%
flowchart LR
    Client["Web UI / Client"] -->|Request| NATS["NATS Cluster"]

    subgraph API_Group["Queue Group: 'aiInteraction'"]
        API1["api Instance 1"]
        API2["api Instance 2"]
        API3["api Instance 3"]
    end

    NATS -.->|Randomly distributed| API1
    NATS -.->|Randomly distributed| API2
    NATS -.->|Randomly distributed| API3
```

### Runner execution and recovery

The API records the assigned runner and admits one execution nonce for each invocation. The runner stops work when the owner's heartbeat expires, drains provider calls, and waits for terminal receipt acknowledgements before confirming exit. A successor resumes the durable checkpoint only after the prior execution is fenced and its exit is established. An unacknowledged settlement prevents automatic replay of a possibly completed provider request. The API does not execute the graph as a fallback when runners are unavailable. See the [conversation boundary](../../services/api/src/llm/README.md#conversational-workspace).

## Shared Infrastructure Packages

Shared packages in `packages/lixpi/` keep service contracts in sync so that the browser and the API can never drift on subjects, types, or auth logic.

| Package | Purpose |
|---------|---------|
| `@lixpi/constants` | Shared NATS subjects, shared types, AI model metadata with pricing |
| `@lixpi/agent-runtime` | Runner execution, graph and inference adapters, and typed dispatch/callback contracts |
| `@lixpi/capability-system` | Self-contained concrete Capability modules plus cross-runtime validation, backend resolution, action registration, workflow execution, dispatch, module composition, and provider-neutral model Tool definitions |
| `@lixpi/canvas-engine` | Shared canvas geometry, collision, lineage layout, connector, animation, and rendering modules split by runtime boundary |
| `@lixpi/nats-service` | TypeScript NATS client, JetStream stream/direct-message helpers, JetStream Object Store helpers, NKey auth |
| `@lixpi/auth-service` | JWT verification (Auth0 RS256 + NKey Ed25519) used by both the API and the NATS Auth Callout |
| `@lixpi/prosemirror` | Shared ProseMirror schema, headless engine, stream assembly helpers, lineage projection helpers, and document-step transport types used by API and web-ui |
| Canvas Engine | Native viewport input, graph/port geometry and connector paths |

## Where to Go Next

- [Authentication](AUTHENTICATION.md) — the dual auth model, the NATS auth callout, and the two auth modes.
- [AI Generation Pipeline](AI-GENERATION-PIPELINE.md) — the LangGraph workflow, providers, and tool-call routing.
- [Streaming & Events](STREAMING-AND-EVENTS.md) — live AI events, durable replay logs, ProseMirror step streams, and the event catalog.
- [Rendering Engine](../../packages/lixpi/canvas-engine/docs/RENDERING-ENGINE.md) — the framework-agnostic canvas.
- [Explicit Workspace Context](../ai-chat/CONTEXT-RELEVANCE.md): how prompt references and composer chips become multimodal context.
- [Infrastructure Overview](deployment/INFRASTRUCTURE-OVERVIEW.md) and [Scaling & Operations](deployment/SCALING-AND-OPERATIONS.md) — the AWS topology, Pulumi, and production scaling.
