---
title: Lixpi Documentation
description: Map of the Lixpi documentation for the product, platform, canvas, AI chat, media generation, and Capability library.
---

# Lixpi Documentation

Lixpi combines a visual canvas, independent AI conversations, generation pipelines, and agent-driven media sequence editing and export. Start with the [Product Overview](PRODUCT-OVERVIEW.md), then choose the relevant domain below. Search the documentation tree when a page is not listed here.

These docs are maintained as Markdown and read directly in GitHub or an editor. The static documentation site has been set aside pending its redesign.

## Start here

| Page | What it covers |
|------|----------------|
| [Product Overview](PRODUCT-OVERVIEW.md) | The product thesis: canvas primitives, artifact piping, character consistency, the image/video pipelines, multi-model support |
| [System architecture in the product guide](../services/documentation/src/product/content/system-architecture.md) | Interactive service and storage maps, with guides to [authentication and permissions](../services/documentation/src/product/content/authentication-and-permissions.md), [distributed architecture and scaling](../services/documentation/src/product/content/distributed-architecture.md) and [certificate management](../services/documentation/src/product/content/certificate-management.md) |
| [ProseMirror transactions](../services/documentation/src/product/content/prosemirror-transactions.md) | Headless edits, distributed updates, JetStream replay, Object Store snapshots and DynamoDB references |
| [Agent orchestration](../services/documentation/src/product/content/agent-orchestration.md) | How sessions coordinate work across agents. [Harness](../services/documentation/src/product/content/agent-harnesses.md) covers execution and isolation. [Swarms](../services/documentation/src/product/content/agent-swarms.md) covers delegation, dependencies, reports and handoff. |
| [Capabilities](../services/documentation/src/product/content/capabilities.md) | How Tools, Skills, domain experts and Artifacts work together under the caller's permissions |
| [System Architecture](platform/SYSTEM-ARCHITECTURE.md) | Services, the NATS backbone, Capability ownership boundaries, subject naming, key design decisions, horizontal scaling |
| [SVG shapes library](../packages/lixpi/svg-shapes-library/docs/LIBRARY.md) | Runtime shape lookup, hierarchical collections, source imports and independent asset delivery |
| [Runtime compositions](platform/RUNTIME-COMPOSITIONS.md) | Pinned applications, authoring, workspace approval, qualification of Linux compute targets, storage and recovery |
| [Development](platform/DEVELOPMENT.md) | Local dev quick start: env wizard, infrastructure init, running services |
| [AI Model Registry](../services/ai-model-registry/documentation/AI-MODEL-REGISTRY.md) | Required synchronization between provider documentation, registry data, model sync, provider requests, configuration controls, tests, and developer docs |
| [Implementation Plans](${LIXPI_REPOSITORY_PATH}/skills/implementation-plans/references/writing-implementation-plans.md) | How one file under `documentation/memory/` carries task decisions, implementation state, evidence, and the next action across sessions |
| [Spike Reports](${LIXPI_REPOSITORY_PATH}/skills/implementation-plans/references/spike-report-guidelines.md) | How to investigate code and non-code questions, maintain an evidence-backed report, and continue the same file into implementation |
| [Code Quality Runners](../dev-tools/code-quality/README.md) | Shared Docker runner services, repository mount adapters, cache isolation, and cross-repository extension contracts |
| [TypeScript Linting and Formatting](../dev-tools/code-quality/typescript-quality-runner/README.md) | AST-based formatting and linting rules plus Docker-only per-service and per-package commands |
| [Go Testing and Tooling](code-quality/testing/GO.md) | Docker-only Go builds, race tests, formatter/linter autofix, module maintenance and isolated broker acceptance |
| [Rust Testing and Tooling](code-quality/testing/RUST.md) | Docker-only Rust tests, rustfmt, clippy and source-convention checks, lockfile maintenance and the Rust CI jobs |
| [Rust Coding Style](code-quality/coding-style/RUST.md) | Crate structure, errors, process exit, output, suppressions, unsafe code and layout for Lixpi's Rust crates |
| [Nano Stores](platform/NANOSTORES.md) | Frontend store conventions for `nanostores` and `@nanostores/persistent` |
| [Maintaining Documentation](MAINTAINING-DOCUMENTATION.md) | How to discover, move, link, render, and verify docs as the architecture changes |

## Finding the Right Guide

Do not rely on tiny routing files or stale folder names. To find the right guidance:

1. Before writing or revising documentation, read `${LIXPI_REPOSITORY_PATH}/skills/talk-like-a-human/SKILL.md`. If it cannot be read, stop, report the failure, and wait for the user's instructions.
2. Use this index for the main product and platform entry points.
3. Search the documentation tree for the complete current file list.
4. Search by the concept you are changing, then read nearby pages before editing.
5. At the start of every implementation iteration, resolve and read the [`code-quality` skill](${LIXPI_REPOSITORY_PATH}/skills/code-quality/SKILL.md). It selects the coding style and testing guides that match the files being touched and reads the test and linter modes from `env.lixpi`.

When the architecture changes, update this map and the affected domain pages together. Avoid creating new "using this folder" stubs; add useful guidance to a real page instead.

## Repository directories

| Directory | Contents |
|-----------|----------|
| `services/` | Application services, including the TypeScript web UI and API plus the Go NATS and Caddy services |
| `packages/lixpi/` | Shared TypeScript libraries, contracts, UI packages, and constants |
| `dev-tools/` | Configuration and dependency utilities, the dev console, the code-quality runner toolchain, and the shared skill utility runner |
| `gui/` | Native app shells. `gui/tauri` is the macOS desktop app that runs web-ui |
| `infrastructure/` | Pulumi infrastructure code |
| `documentation/` | Product, architecture, platform, code-quality, and development workflow documentation |
| `documentation/memory/` | Active implementation plans, spike reports, and task continuity files |

## Platform

The cross-cutting spine. Every feature references these instead of re-explaining them.

| Page | What it covers |
|------|----------------|
| [System Architecture](platform/SYSTEM-ARCHITECTURE.md) | Service responsibilities, NATS as the backbone, subject conventions, design decisions, scaling |
| [AI Generation Pipeline](platform/AI-GENERATION-PIPELINE.md) | Authoritative context, Capability preflight, selected reasoning/media axes, media strategies, lineage, settlement, cancellation, and cleanup |
| [Streaming & Events](platform/STREAMING-AND-EVENTS.md) | Live AI pipeline subjects, JetStream replay logs, ProseMirror step streams, and the stream-event catalog |
| [Data Storage](platform/DATA-STORAGE.md) | Asset/Blob tables, typed references, scope projections, organization Object Store layout, deletion/repair, and revision-2 portability |
| [Document Kinds and Editors](platform/DOCUMENT-EDITORS.md) | ProseMirror document kinds, schema bundles, view features, the document authority, package layers and the ports hosts implement |
| [Authentication](platform/AUTHENTICATION.md) | Embedded Go admission, shared permission contracts, API request authorization, service identities, LocalAuth0 |
| [NATS Service](../services/nats/README.md) | Embedded broker architecture, peer admission, runtime configuration, certificates, health, maintenance commands and Docker development |
| [Caddy Certificate Service](../services/caddy/README.md) | Embedded certificate issuance, local CA trust, public renewal, durable ACME state and serving-secret publication |
| [NATS Subject Registry](../packages/lixpi/nats-subject-registry/README.md) | Subject ownership, endpoint permissions, service allowlists, subscription creation, validation, and release identity |
| [Desktop App](platform/DESKTOP-APP.md) | The native macOS app that runs web-ui, its Docker-only cross-compiled build, and how it handles sign-in, links and downloads |
| [Dev Console](../dev-tools/dev-console/README.md) | The `./run.sh` menu, its environment picker, service tree and actions, and how its plan reaches the host |
| [Agent Runner](../services/harness/runner/README.md) | Enrolled Lixpi runners, native workloads, capacity, file grants, and local configuration |
| [Lixpi Agent](../services/harness/agents/lixpi/README.md) | Built-in graph execution, shared and dedicated environments, and runner authorization |
| [Claude Code](../services/harness/agents/claude-code/README.md) | Claude Code workload image, terminal, and account profiles |
| [Codex](../services/harness/agents/codex/README.md) | Codex workload image, device sign-in, and managed account storage |
| [Agent Sandbox Base](../services/harness/sandbox-base/README.md) | Common container image and build dependencies for the three agent environments |
| [Dependency Version Registry](../dev-tools/versions-registry/README.md) | Central versions, generated native declarations, release discovery, and update commands |
| [Usage Reporting](../packages/lixpi/usage-reporter/README.md) | Provider request authorization, measured usage, and provider tariff metadata |
| [Nano Stores](platform/NANOSTORES.md) | Browser-side store conventions for `nanostores`, persistent stores, and framework-agnostic TypeScript consumers |
| [Infrastructure Overview](platform/deployment/INFRASTRUCTURE-OVERVIEW.md) | Pulumi, AWS topology, network, ECS `api`, web-ui delivery, DynamoDB |
| [NATS Cluster](platform/deployment/NATS-CLUSTER.md) | ECS EC2 broker scaling, EBS JetStream storage, discovery, TLS, authentication, backup, and restore |
| [NEX Execution Engine](platform/deployment/NEX-EXECUTION-ENGINE.md) | The background-workload node — AI-models sync, file conversion/frame extraction, the NEX account and credentials, local and AWS deployment |
| [Scaling & Operations](platform/deployment/SCALING-AND-OPERATIONS.md) | Scaling profile, capacity ceilings, failure modes, environments, observability |

## Canvas

Product behavior and persistence stay in the central workspace guides. Rendering, reusable components and Lixpi canvas composition are documented with their packages.

| Page | What it covers |
|------|----------------|
| [Workspace Model](canvas/WORKSPACE-MODEL.md) | Core concepts, the `CanvasState`/`CanvasNode`/`WorkspaceEdge` data model, stores, NATS subjects, HTTP endpoints, persistence, media lifecycle, storage durability, lazy loading |
| [User Flows](canvas/USER-FLOWS.md) | Opening a workspace, creating documents, uploading/converting/saving/deleting/moving/editing media |
| [Workspace Tree](canvas/WORKSPACE-TREE.md) | Nested workspaces, navigation headings and tags, inherited access, tree subjects and locks, and sidebar editing |
| [Documentation Service](../services/documentation/documentation/DOCUMENTATION.md) | Live examples of every canvas and UI package: canvas interactions, nodes and workspace composition, themes, UI kit components, UI primitives, ProseMirror editors and the web client runtime |
| [Canvas Engine](../packages/lixpi/canvas-engine/README.md) | Rendering, scene contracts, node registration, input, connectors, collisions and resource ownership |
| [Canvas Components](../packages/lixpi/canvas-components/README.md) | Reusable media surfaces, glass, outlines, loading effects and examples |
| [Lixpi Canvas Components](../packages/lixpi/canvas-components/docs/workspace/README.md) | Workspace composition, product nodes, media events, host ports and persistence |
| [UI Primitives](../packages/lixpi/ui-primitives/README.md) | Shared DOM templates, SVG utilities, colors, gradients and easing |
| [UI Kit](../packages/lixpi/ui-kit/README.md) | Panels, menus, tooltips, controls, previews and icon artwork |
| [Application Themes](../packages/lixpi/ui-kit/README.md#application-themes) | Standalone TypeScript theme definitions, preset registry, generated Sass and adapters |
| [Gentelella UI Kit](../packages/lixpi/ui-kit-gentelella/README.md) | Gentelella theme styles, typed runtime facades, class contracts and composable DOM components |
| [Auth Client](../packages/lixpi/auth-client/README.md) | Shared browser authentication, auth/user Nano Stores, and current-user loading |
| [Web Client Service Factory](../packages/lixpi/web-client-service-factory/README.md) | Dependency-neutral browser startup, routing, base Nano Stores, route views, Vite, and Sass setup |

## AI Chat & Context

| Page | What it covers |
|------|----------------|
| [Workspace Composer & Generated Output Details](ai-chat/CHAT-PANEL-AND-SESSIONS.md) | Conversation Assets, detached streaming authority, the canvas composer, and the persisted unified generated-output details panel |
| [Agent Reasoning and Execution](../services/api/src/llm/README.md#agent-reasoning-and-execution) | Main-agent decisions, unified Tool/Skill/expert discovery, controlled domain workflows, clarification and execution permissions |
| [Agent Runner](../services/harness/runner/README.md) | Built-in Lixpi execution, Claude Code and Codex environments, and runner setup |
| [Workspace Context](ai-chat/CONTEXT-RELEVANCE.md) | Explicit, Discovery, and Mixed conversation context; prompt references, source authorization, and direct-generation media candidates |
| [Media & Content Descriptors](ai-chat/MEDIA-DESCRIPTORS.md) | The `ContentDescriptor` shape, sourcing paths, self-heal, the canvas indicator |
| [Markdown Rendering](ai-chat/MARKDOWN-RENDERING.md) | The one-parser rule and the editable and non-editable rendering paths |

## Media Generation

| Page | What it covers |
|------|----------------|
| [Image Generation](media-generation/IMAGE-GENERATION.md) | The `generate_image` tool, provider paths (Image API / Responses API / Gemini native), sizes, image events |
| [Video Generation](media-generation/VIDEO-GENERATION.md) | VEO submit/poll, the `generate_video` tool, the VEO provider, storage/durability, video events, the video node, model sync, usage, extension |
| [Branch Lineage & Provenance](media-generation/BRANCH-LINEAGE.md) | The structured VLM resolver, candidate snapshot, persisted metadata, placement rules, branch-root provenance, balanced branch-tree layout, references-vs-lineage |
| [Media Reference Identity and Provider Moderation](media-generation/MEDIA-REFERENCE-IDENTITY-AND-MODERATION.md) | Provider-safe aliases, local ambiguity resolution, durable requests, Asset identity attestations, native verification, provider policy profiles, and recoverable operation nodes |
| [Video Player Controls](../packages/lixpi/ui-kit/docs/VIDEO-PLAYER-CONTROLS.md) | The shared SVG control bar, two mount points, scrubbing, accessibility |

## Library

| Page | What it covers |
|------|----------------|
| [Tools and Skills](library/TOOLS-AND-SKILLS.md) | Self-contained Capability modules, typed host ports, description sheets, standalone packages, sealed execution, scopes, and progress |
| [Capability Storage and Operations](library/CAPABILITY-STORAGE.md) | Catalog tables, Blob-backed packages, run logs, limits, backup, restore, repair, and garbage collection |
| [Character Creator](library/CHARACTER-CREATOR.md) | Retained, disabled implementation: panel graph, source evidence, fidelity assessment and deterministic composition |
| [Style Extraction Tool](library/STYLE-EXTRACTION-TOOL.md) | Retained, disabled implementation: Tool DAG, specialist actions and visual-style output |
| [Style Extraction Pipeline](library/STYLE-EXTRACTION-PIPELINE.md) | Router, parallel axis specialists, crops, synthesis, samples, validation, and visual-style persistence |
| [Style Reference Isolation](library/ANTI-LEAKAGE.md) | Source evidence, neutral probes, provider-neutral references, traceability, and isolation limits |
| [Media Library](library/MEDIA-LIBRARY.md) | The saved-media panel, saved images/videos, scopes, ownership, URL import, data model, service surface |
| [Workspace Export & Import](library/WORKSPACE-EXPORT-IMPORT.md) | ZIP export and the validate-wipe-replace import |

## Conventions & deep dives

Shared browser building blocks are documented in [UI Primitives](../packages/lixpi/ui-primitives/README.md): DOM templates, SVG utilities, gradients, animation timing and transition helpers. The [UI Kit](../packages/lixpi/ui-kit/README.md) owns shared controls and icon artwork.

| Page | What it covers |
|------|----------------|
| [Maintaining Documentation](MAINTAINING-DOCUMENTATION.md) | Documentation discovery, page moves, Markdoc compatibility, link hygiene, and verification |
| [Agent Skill Organization](development-workflow/AGENT-SKILLS.md) | Discovering project skills under `${LIXPI_REPOSITORY_PATH}/skills/` and optionally installing harness links |
| [Skill Execution Guide](development-workflow/SKILL-EXECUTION-GUIDE.md) | Running a skill script inside the `lixpi-utils` container, and adding a script to a skill |
| [AI Model Registry](../services/ai-model-registry/documentation/AI-MODEL-REGISTRY.md) | Container-only registry maintenance and the required code/data synchronization contract |
| [Code Quality Runners](../dev-tools/code-quality/README.md) | Shared runner images, reusable Compose services, per-repository mount adapters, and isolated dependency caches |
| [TypeScript Linting and Formatting](../dev-tools/code-quality/typescript-quality-runner/README.md) | AST-based Oxfmt, Oxc, parse5, dprint, Oxlint, and Stylelint rules, checks, fixes, cache behavior, and import formatting |
| [Code Quality Skill](${LIXPI_REPOSITORY_PATH}/skills/code-quality/SKILL.md) | Selects coding and testing guides and applies the test and linter modes from `env.lixpi` |
| [Go Coding Style](code-quality/coding-style/GO.md) | Repository-wide Go package structure, service boundaries, APIs, startup, errors, logging, data access, concurrency, and tooling rules |
| [TypeScript Coding Style](code-quality/coding-style/TYPESCRIPT.md) | TypeScript imports, type definitions, class-first ownership, DOM templating, and modern JavaScript rules; mandatory for all TypeScript in the repo |
| [UI Components Coding Style](code-quality/coding-style/UI-COMPONENTS.md) | TypeScript DOM, D3/SVG, canvas controls, component ownership, layout, and event rules |
| [API-Owned Media Lineage Planning](knowledge/API-OWNED-MEDIA-LINEAGE-PLANNING.md) | API/browser ownership boundary for media branch topology, lineage plans, marker provenance, and canvas application |
| [Rendering Architecture for a Media-Heavy Canvas](knowledge/RENDERING-ARCHITECTURE-FOR-MEDIA-HEAVY-CANVAS.md) | Why the DOM/PIXI split; what the leading canvases use |
| [Why Model Combinations Produce Different Styles](knowledge/WHY-DIFFERENT-MODEL-COMBINATIONS-PRODUCE-DIFFERENT-STYLES.md) | Model chaining and visual signatures |
| [Internal Service NATS Auth Pattern](knowledge/INTERNAL-SERVICE-NATS-AUTH-PATTERN.md) | NKey-signed service auth recipe |
| [NATS NEX Execution Engine — How It Works](knowledge/NATS-NEX-EXECUTION-ENGINE-EXPLAINED.md) | Nodes/nexlets/workloads, the Nexfile, every way to run NEX, and the real container/Docker story |
