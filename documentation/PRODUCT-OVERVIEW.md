# Lixpi - Product Overview

Lixpi is a visual, node-based workflow engine engineered for building advanced AI image and video generation pipelines. Functionally, it sits at the intersection of an infinite spatial canvas (similar to Miro) and a visual logic execution pipeline (similar to n8n). Conceived and architected well before n8n's public release, Lixpi introduces a fundamental paradigm shift for generative AI tools: **spatial arrangement IS the workflow**.

Users combine canvas relationships with persistent conversations to plan, inspect and execute media work. Explicit source references and the selected context mode determine what the assistant may read. Capability modules validate executable media graphs and sequence edits before committing changes.

---

## 1. Core Concept & Capabilities

Lixpi solves the problem of "context collapse" and isolated text-generation loops found in traditional AI interfaces.

It is tailored specifically for complex multi-model setups, excelling at **AI image and video generation workflows**. The standout feature is its mechanical ability to enable complex scene creation and maintain strict character consistency without relying solely on fragile prompt engineering.

By treating all generated text, images, and video iterations as concrete "nodes" that exist statically on the canvas, engineers and creators can physically pipe these individual artifacts into subsequent generation threads. This visual piping ensures that any AI model downstream receives the exact generated output of an upstream model as direct, unambiguous context.

Workspaces nest. A campaign workspace can hold a workspace per channel, and each of those a workspace per asset; outline headings, short notes and organization tags arrange them in the sidebar like an outline of the plan. Access granted on a workspace reaches everything under it, so sharing the campaign shares its children. A workspace's agent can see its subtree and hand a task to a child workspace's agent, which runs as a visible conversation in that child under the parent's budget; [Workspace Tree](canvas/WORKSPACE-TREE.md) and [Chat Panel and Sessions](ai-chat/CHAT-PANEL-AND-SESSIONS.md#delegated-conversations) cover the details.

---

## 2. Canvas Primitives

The workspace canvas is an infinite, zoomable surface rendered in vanilla TypeScript using Canvas Engine for geometry and native viewport input. Text-bearing document nodes embed ProseMirror editors; media nodes use specialized canvas controls. The renderer draws documents, media, Capability Artifacts and branch lineage markers. In conversational workspaces, conversation Assets appear in a persistent transcript above the composer without requiring canvas nodes.

```mermaid
%%{init: {'theme': 'base', 'themeVariables': { 'primaryColor': '#F6C7B3', 'primaryTextColor': '#5a3a2a', 'primaryBorderColor': '#d4956a', 'secondaryColor': '#C3DEDD', 'secondaryTextColor': '#1a3a47', 'secondaryBorderColor': '#4a8a9d', 'tertiaryColor': '#DCECE9', 'tertiaryTextColor': '#1a3a47', 'tertiaryBorderColor': '#82B2C0', 'lineColor': '#d4956a', 'textColor': '#5a3a2a'}}}%%
graph TB
    subgraph "Canvas Node Types"
        Doc[Document Node<br/>ProseMirror editor<br/>documentType: 'assetContent']
        Img[Image Node<br/>Uploaded, imported, or AI-generated<br/>PIXI-rendered pixels]
        Vid[Video Node<br/>VEO-generated or library video<br/>DOM playback over PIXI poster]
        Branch[Branch Lineage Markers<br/>Origin · fork · line<br/>API-planned media topology]
    end

    subgraph "Workspace Conversation"
        Panel[Transcript and conversation picker<br/>above the composer]
        Chips[Explicit context chips<br/>plus permitted discovery]
        Composer[Composer<br/>documentType: 'aiPromptInput']
    end

    subgraph "Connections"
        Edge[Directional Edge<br/>Canvas context relationship]
        Prox[Proximity Connect<br/>Drag near a target → auto-wire]
    end

    subgraph "Interaction"
        Bubble[Bubble Menu<br/>Context actions on selection]
    end

    Doc -->|chip or edge context| Chips
    Img -->|chip or edge context| Chips
    Vid -->|chip or edge context| Chips
    Chips --> Panel
    Composer --> Panel
    Edge -.->|defines| Doc
    Prox -.->|creates| Edge
    Bubble -.->|adds context or media actions| Chips
```

| Node Type | Editor | Resize | Persistence |
|-----------|--------|--------|-------------|
| **Document** | ProseMirror Asset `content` role | Free | Asset snapshot Blob + workspace node geometry |
| **Image** | None (PIXI pixels + DOM controls) | Aspect-ratio locked | Asset media renditions + workspace node geometry |
| **Video** | None (PIXI poster + DOM `<video>` controls) | Aspect-ratio locked | Asset media renditions + workspace node geometry |
| **Audio** | DOM `<audio>` playback surface | Fixed strip | Asset original rendition + workspace node geometry |
| **Uploaded Document Media** | None (PDF/text/document preview) | Aspect-ratio locked | Asset document-media renditions + workspace node geometry |
| **Branch Origin / Fork / Line** | None | API-positioned topology markers | Workspace `canvasState`; conversation/output relationships use Asset IDs |
| **Conversation** | Transcript above the composer; server-projected ProseMirror `conversation` role | Panel-owned | Asset snapshot Blob, durable commands/events and workspace membership |
| **Media Sequence** | Read-only summary card; edits come from the conversation agent | Fixed card | Versioned Artifact snapshot, frozen source bindings and revision history |

**Edges** are directional connections stored in `canvasState.edges`. Each edge records a context relationship between canvas nodes. Edges can be created by explicit handle drag or by **Proximity Connect**, which previews and commits a connection when a node is dragged within range of a target.

**Workspace Composer** is a ProseMirror editor (`documentType: 'aiPromptInput'`) with rich text, reference mentions, model controls and Cmd/Ctrl+Enter submission. Conversational workspaces send ordinary messages to the conversation runtime. A model preference does not trigger generation, and the first accepted message creates the conversation Asset. The draft clears only after acceptance.

**Media Library** is the Asset catalog in the canvas-owned right-side panel. Reusing media attaches the same Asset under a fresh node ID; it never copies bytes. Scope/catalog/workspace references determine visibility and lifetime.

**Capabilities, Tools, and Skills** are reusable AI behavior in the adjacent library surface. A Capability is a source-registered top-level module with one entry package and explicitly contained Tool/Skill packages. A Skill contributes sealed instructions and resources; a Tool runs an allowlisted declarative workflow. `/` selects top-level Capability modules. The media-first `@` picker references authorized media by default and can switch to Capability modules or standalone Tools and Skills. Module-internal packages never appear as standalone rows. Prompt references persist as typed atoms in the conversation document and are reauthorized by the API; choosing a library Asset does not add it to the canvas. Tool progress is durable and renders through the same projection in chat and in the side panel. Style Extraction is a built-in Capability that saves reusable visual behavior as a standalone Tool without introducing a separate storage model.

**Conversations** provide persistent history, a workspace conversation picker, background run status, context settings, steering, queue controls and Stop. History opens at the latest messages and loads earlier pages without interrupting streaming. Drafts, active conversation, explicit context chips and scroll/read positions are private to the user and workspace. The right-side panel holds Asset details and libraries. The conversational path is enabled per workspace; the generation composer remains available outside that rollout. See [Workspace Conversations and Generated Output Details](ai-chat/CHAT-PANEL-AND-SESSIONS.md).

**Media Sequences** combine video, images, audio and text on multiple tracks. Manual edits and assistant edits share the same revisioned patch API, track locks and conflict checks. The editor provides synchronized preview, transforms, crop, keyframes, gain and pan, transitions, and undo/redo history. Export renders an exact immutable revision through the media worker and stores its result as an Asset.

---

## 3. Artifact Piping & Character Consistency

In typical AI generators, maintaining the exact same character across multiple different poses or scenes using text prompts alone is notoriously difficult. Lixpi solves this through **Artifact Piping**.

When an AI thread generates an image, that image becomes an independent artifact node on the canvas. You can then draw directional edges from this single image node into multiple separate AI threads to use as source material.

```mermaid
%%{init: {'theme': 'base', 'themeVariables': { 'primaryColor': '#F6C7B3', 'primaryTextColor': '#5a3a2a', 'primaryBorderColor': '#d4956a', 'secondaryColor': '#C3DEDD', 'secondaryTextColor': '#1a3a47', 'secondaryBorderColor': '#4a8a9d', 'tertiaryColor': '#DCECE9', 'tertiaryTextColor': '#1a3a47', 'tertiaryBorderColor': '#82B2C0', 'lineColor': '#d4956a', 'textColor': '#5a3a2a'}}}%%
graph TD
    subgraph "Thread A: Character Design"
        PromptCharA[Text Prompt: 'Cyberpunk Protagonist'] --> GenA[Generate]
        GenA --> ArtifactA[Image Node:<br/>Character A Artifact]
    end

    subgraph "Thread B: Portrait Pipeline"
        PromptB[Text Prompt: 'Close-up portrait']
        ArtifactA -->|Piped Edge Context| ThreadB_Gen[Generate]
        PromptB --> ThreadB_Gen
        ThreadB_Gen --> ArtifactB[Image Node:<br/>Portrait Artifact]
    end

    subgraph "Thread C: Action Scene Pipeline"
        PromptC[Text Prompt: 'Running in the rain']
        ArtifactA -->|Piped Edge Context| ThreadC_Gen[Generate]
        PromptC --> ThreadC_Gen
        ThreadC_Gen --> ArtifactC[Image Node:<br/>Action Scene Artifact]
    end
```

By piping the exact same reference artifact into different threads, consistency is guaranteed mechanically. This architecture extends to video generation: images can seed image-to-video, prior videos contribute a representative still for branch grounding, and explicit **Extend video in new thread** actions pass the MP4 to VEO's video-extension input.

---

## 4. Image Generation Pipeline

Image generation uses OpenAI GPT Image 2 through the Responses API, Google Gemini 3 image models through the Gen AI SDK, and Stability AI models through Stability's image API. The pipeline includes progressive streaming, canvas placement, and model-specific generation controls. Multi-turn editing remains outside the synchronized configuration path until its implementation review is complete.

```mermaid
%%{init: {'theme': 'base', 'themeVariables': { 'primaryColor': '#F6C7B3', 'primaryTextColor': '#5a3a2a', 'primaryBorderColor': '#d4956a', 'secondaryColor': '#C3DEDD', 'secondaryTextColor': '#1a3a47', 'secondaryBorderColor': '#4a8a9d', 'tertiaryColor': '#DCECE9', 'tertiaryTextColor': '#1a3a47', 'tertiaryBorderColor': '#82B2C0', 'lineColor': '#d4956a', 'textColor': '#5a3a2a'}}}%%
graph LR
    subgraph "1. Generate"
        P[User Prompt] --> S[Progressive Stream]
        S --> P1[Partial 1]
        S --> P2[Partial 2-3]
        S --> F[Final Image]
    end

    subgraph "2. Place"
        F --> Det[Canvas Image Node]
    end

    subgraph "3. Reuse"
        Det -->|edge| T1[Thread X]
        Det -->|edge| T2[Thread Y]
    end

    subgraph "4. Refine"
        T1 -->|multi-turn edit| Ref[Refined Image]
        Ref -->|edge| Comp[Composition Thread]
    end
```

**Progressive streaming**: An animated placeholder appears immediately when generation starts (`IMAGE_PARTIAL` with empty data). Up to three ephemeral partial previews update that pending run. The final bytes settle the preassigned output Asset, trigger content-addressed renditions, and attach the final node through the API-owned Asset/canvas transaction.

**Placement**: Generated images appear as separate canvas nodes connected back to the source thread/response by an edge.

**Multi-turn editing**: "Edit in New Thread" creates a fresh AI thread pre-linked to the image, carrying OpenAI's `previousResponseId` for fidelity continuity. The AI remembers the exact image it generated and can make targeted modifications without regenerating from scratch. Users can branch at any point — editing the same image in multiple directions simultaneously.

**Size options**: OpenAI: Square (1024×1024), Landscape (1536×1024), Portrait (1024×1536), Auto. Google: 1:1, 3:2, 2:3, 16:9, 9:16, 4:3, 3:4, 4:5, 5:4, 21:9, Auto. The size picker adapts automatically based on the selected provider.

## 5. Video Generation Pipeline

Video generation is powered by Google VEO through the same dual-model architecture as images. The user selects a text model and an explicit video model; the text model emits a `generate_video` tool call with a cinematic prompt, then the runner's LangGraph media workflow routes that prompt to a transient VEO provider.

VEO generation is asynchronous: the runner submits a `generateVideos` operation, polls until completion, reports keepalive events, and downloads the MP4. The API publishes the events, validates and stores the MP4 as the output Asset's original Blob, and asks NEX to produce preview, poster, thumbnail, and representative-frame renditions. The API validates/registers those immutable outputs and the completed Asset becomes a `VideoCanvasNode` through the membership transaction.

On the canvas, PIXI renders the poster/placeholder for stable geometry, while a visible browser-composited `<video>` element owns actual playback, seeking, scrubbing, and fullscreen. Hovering the video reveals the shared SVG control bar. Prior video nodes can be piped into later AI threads as representative stills, or extended directly through VEO's video input using **Extend video in new thread**. See [Video Generation](media-generation/VIDEO-GENERATION.md) for the full architecture.

### Durable media reference boundary

Before any media-capable reasoning call, the API stores a durable media request and compiles attached ProseMirror references into request-scoped `REFERENCE_n` aliases. Mutable Asset titles and filenames remain in the checkpoint for restoration/audit but are forbidden from provider-safe reasoning and generation payloads. Safe descriptors preserve visual meaning; depiction medium and subject identity remain distinct Asset facts.

Close free-form matches pause in the planned canvas slot for explicit selection. Providers use mandatory versioned policy profiles with their documented least-restrictive controls. Missing native identity verification also pauses before spending, while a provider rejection remains a visible terminal attempt with Edit request rather than an automatic retry. Request state, checkpoint retention, replay/live events, five-position identity attestations, and provider onboarding are documented in [Media Reference Identity and Provider Moderation](media-generation/MEDIA-REFERENCE-IDENTITY-AND-MODERATION.md).

---

## 6. System Architecture

Lixpi operates on a highly decoupled microservices architecture. All inter-service communication flows through NATS — no REST polling for real-time data.

```mermaid
%%{init: {'theme': 'base', 'themeVariables': { 'primaryColor': '#F6C7B3', 'primaryTextColor': '#5a3a2a', 'primaryBorderColor': '#d4956a', 'secondaryColor': '#C3DEDD', 'secondaryTextColor': '#1a3a47', 'secondaryBorderColor': '#4a8a9d', 'tertiaryColor': '#DCECE9', 'tertiaryTextColor': '#1a3a47', 'tertiaryBorderColor': '#82B2C0', 'lineColor': '#d4956a', 'textColor': '#5a3a2a'}}}%%
graph TB
    subgraph "Client Tier"
        UI[TypeScript SPA<br/>Canvas Engine · ProseMirror]
        Portal[User Portal SPA<br/>Gentelella]
    end

    subgraph "Gateway Tier"
        API[Node.js API<br/>Auth · CRUD · NATS Bridge]
    end

    subgraph "Message Broker"
        NATS[(NATS Cluster<br/>JetStream · Object Store · Pub/Sub)]
    end

    subgraph "Execution Tier"
        LLM[Agent runner<br/>Built-in agent graph and provider workflows]
        Provider[External Models<br/>OpenAI · Anthropic · Google]
    end

    subgraph "Auth Tier"
        LA[LocalAuth0<br/>Zero-config Mock Auth0]
        Auth0[Auth0<br/>Production SSO]
    end

    subgraph "Storage"
        DDB[(DynamoDB<br/>Assets · References · Blobs · Workspaces)]
    end

    UI <-->|WebSocket| NATS
    UI <-->|REST| API
    Portal <-->|WebSocket| NATS
    API <-->|Publish/Subscribe| NATS
    API <--> DDB
    LLM <-->|provider requests| Provider
    LLM <-->|signed work and callbacks| NATS
    API -.->|JWT verify| LA
    API -.->|JWT verify| Auth0
```

| Service | Language | Role |
|---------|----------|------|
| **web-ui** | TypeScript | Browser SPA — canvas rendering, ProseMirror editors, AI chat UI, context extraction. Vanilla TypeScript DOM components with Nano Stores for state |
| **web-ui-user-portal** | TypeScript | Account-management SPA at `user-portal.<domain>` with Gentelella UI backed by the shared browser auth, routing, and user Nano Stores |
| **api** | Node.js / TypeScript | JWT and application authorization, Asset/Blob authority, durable checkpoints and usage receipts, pipeline events, and provenance |
| **agent-runner** | Node.js / TypeScript | Executes admitted built-in turns and model or media work through the shared `@lixpi/agent-runtime` package |
| **nats** | Go (initially 3 nodes) | Embedded broker/auth, pub/sub, request/reply, JetStream replay and work queues, organization Blob Object Stores and NEX control state |
| **nex** | Node.js / TypeScript | NATS NEX workloads for file conversion and frame extraction |
| **localauth0** | Rust (vendored `primait/localauth0`) | Mock Auth0 for zero-config offline development — RS256 JWT signing, JWKS, same OAuth flows as production |

### Key Architecture Decisions

**NATS-native storage and messaging**: The browser connects to NATS over WebSocket for commands and live events. Permanent organization Blob bytes use NATS Object Store; replay logs, document steps and maintenance queues use JetStream. Asset/Blob metadata and domain authority remain in DynamoDB through the API. [NATS Cluster](platform/deployment/NATS-CLUSTER.md) explains replication, retained storage and snapshot recovery.

**Framework-agnostic canvas**: `WorkspaceCanvas.ts` is pure vanilla TypeScript with zero framework imports. It receives DOM elements and callbacks. The whole UI is vanilla TypeScript DOM built with the `html` helper in `@lixpi/ui-primitives/dom`, and component state lives in Nano Stores under `src/stores/`. This insulates the canvas from framework churn.

**Shared browser services**: `@lixpi/auth-client` owns browser auth adapters, auth/user Nano Stores, authenticated sessions, feature defaults, and current-user loading. `@lixpi/web-client-service-factory` owns dependency-neutral application startup and teardown, routing, base Nano Store creation, route-driven views, and common Vite/Sass setup. Each SPA injects its runtime dependencies and owns its route table, product services, transport, and UI kit. The AI Model Registry browser client uses the same factory without auth or a browser NATS connection.

**Provider-agnostic AI**: The conversation persists independently of any provider session. The API prepares authorized context for the model selected for the turn. Media-workflow provider adapters live in `services/harness/agents/lixpi/src/media/providers/`.

**Context selection is split safely**: the browser supplies node/Asset IDs, descriptors, explicit chips, and edge hints. The API authorizes selected Assets and resolves model-safe Blobs. Videos contribute representative-frame renditions; full MP4 bytes are used only for explicit extension.

---

## 7. Multi-Model Support

Each AI thread has a model selector dropdown. Users can switch models between messages mid-conversation.

| Provider | Models | Capabilities |
|----------|--------|-------------|
| **OpenAI** | GPT-5.6 Sol, GPT-5.6 Terra, GPT-5.6 Luna, GPT-5.5, GPT-5.5 Pro, GPT-5.4, GPT-5.4 Pro | Text generation with model-specific reasoning effort, mode, and verbosity controls |
| **OpenAI** | GPT Image 2 | Image generation with size, quality, and background controls |
| **Anthropic** | Claude Fable 5, Claude Opus 5, Claude Opus 4.8, Claude Opus 4.7, Claude Opus 4.6, Claude Sonnet 5, Claude Sonnet 4.6, Claude Haiku 4.5 | Text generation with model-specific adaptive or manual thinking behavior |
| **Google** | Gemini 3.7 Flash, Gemini 3.6 Flash, Gemini 3.5 Flash, Gemini 3.5 Flash-Lite, Gemini 2.5 Pro, Gemini 2.5 Flash, Gemini 2.5 Flash-Lite | Text generation with model-specific thinking levels or provider-managed thinking budgets |
| **Google** | Gemini 3.1 Flash Image, Gemini 3.1 Flash-Lite Image, Gemini 3 Pro Image | Image generation with model-specific aspect ratio and resolution controls |
| **Stability AI** | Stable Image Ultra, Stable Diffusion 3.5 Large | Image generation with reviewed aspect-ratio controls |
| **Google** | Veo 3.1, Veo 3.1 Fast, Veo 3.1 Lite | Video generation with audio (async submit/poll). See [Video Generation](media-generation/VIDEO-GENERATION.md). |
| **BytePlus** | Seedance 2.0, Seedance 2.0 Fast, Seedance 2.0 Mini, Seedance 2.5 | Video generation with model-specific resolution, duration, audio, watermark, last-frame, and output-format controls. See [Video Generation](media-generation/VIDEO-GENERATION.md). |

Each model carries metadata: context window size, max completion, supported modalities, and detailed pricing (input/output token rates, cached rates, image tiers by resolution, per-second or per-token video rates). Five modalities are defined in the type system: `text`, `image`, `audio`, `voice`, `video`. **Image and video are implemented** (video via Google Veo 3.1 and BytePlus Seedance 2.x); `audio` and `voice` remain infrastructure-ready.

---

## 8. Context Extraction Flow

When a user submits a prompt in an AI chat thread, the system traverses the preceding node graph to build the LLM's multimodal context payload.

```mermaid
%%{init: {'theme': 'base', 'themeVariables': { 'noteBkgColor': '#82B2C0', 'noteTextColor': '#1a3a47', 'noteBorderColor': '#5a9aad', 'actorBkg': '#F6C7B3', 'actorBorder': '#d4956a', 'actorTextColor': '#5a3a2a', 'actorLineColor': '#d4956a', 'signalColor': '#d4956a', 'signalTextColor': '#5a3a2a', 'labelBoxBkgColor': '#F6C7B3', 'labelBoxBorderColor': '#d4956a', 'labelTextColor': '#5a3a2a', 'loopTextColor': '#5a3a2a', 'activationBorderColor': '#9DC49D', 'activationBkgColor': '#9DC49D', 'sequenceNumberColor': '#5a3a2a'}}}%%
sequenceDiagram
    participant UI as Web UI
    participant Ext as Context Extractor
    participant API as Node.js API
    participant NATS as NATS JetStream
    participant LLM as Agent runner

    %% ═══════════════════════════════════════════════════════════════
    %% PHASE 1: TOPOLOGICAL TRAVERSAL & CONTENT RESOLUTION
    %% ═══════════════════════════════════════════════════════════════
    rect rgb(220, 236, 233)
        Note over UI, LLM: PHASE 1 — TOPOLOGICAL TRAVERSAL & CONTENT RESOLUTION
        UI->>Ext: User hits 'Send' on Thread Node
        activate Ext
        Ext->>Ext: Recursively map incoming edges to this Thread
        Ext->>Ext: Collect connected Asset and placement IDs
        Ext->>Ext: Extract conversation history of upstream connected Threads
        Ext->>API: Send Asset-backed context snapshot
        deactivate Ext
        API->>API: Authorize Assets and resolve snapshots/Blob coordinates
    end

    %% ═══════════════════════════════════════════════════════════════
    %% PHASE 2: PAYLOAD DELIVERY & EXECUTION
    %% ═══════════════════════════════════════════════════════════════
    rect rgb(195, 222, 221)
        Note over UI, LLM: PHASE 2 — PAYLOAD DELIVERY & EXECUTION
        activate API
        API->>NATS: Dispatch signed work to the admitted runner
        NATS->>LLM: Deliver authorized manifest
        activate LLM
        LLM->>NATS: Send signed progress and result callbacks
        NATS->>API: Deliver callbacks
        deactivate LLM
        API->>NATS: Publish live events and durable replay logs
        activate NATS
        NATS->>UI: Deliver pipeline events and ProseMirror steps
        deactivate NATS
        deactivate API
    end
```

### Execution Steps:
1. **Graph Traversal**: `findConnectedNodes()` filters workspace edges targeting the active thread. Traversal depth is configurable: `'direct'` (one hop, default) or `'full'` (recursive with cycle detection).
2. **Context Snapshot**: `extractConnectedContext()` records connected node IDs,
   Asset IDs, compact descriptors, and explicit context selections without
   exposing Object Store coordinates.
3. **Authority Resolution**: the API authorizes every referenced Asset, loads
   current document/conversation snapshots, and selects ready media renditions.
4. **Message Assembly**: internal Blob coordinates are resolved to provider-ready
   text/image blocks; `nats-obj://` values never cross the browser boundary.

---

## 9. Streaming Architecture

The complete AI response path from provider output to rendered DOM:

```mermaid
%%{init: {'theme': 'base', 'themeVariables': { 'primaryColor': '#F6C7B3', 'primaryTextColor': '#5a3a2a', 'primaryBorderColor': '#d4956a', 'secondaryColor': '#C3DEDD', 'secondaryTextColor': '#1a3a47', 'secondaryBorderColor': '#4a8a9d', 'tertiaryColor': '#DCECE9', 'tertiaryTextColor': '#1a3a47', 'tertiaryBorderColor': '#82B2C0', 'lineColor': '#d4956a', 'textColor': '#5a3a2a'}}}%%
graph LR
    subgraph "AI Provider"
        LLM[OpenAI / Anthropic / Google]
    end

    subgraph "Agent Runner"
        LG[Agent and provider workflows]
    end

    subgraph "API Service"
        Pub[StreamPublisher]
        Asm[ProseMirror Stream Assembler]
    end

    subgraph "NATS"
        Live["receiveMessage<br/>.{organizationId}.{conversationAssetId}"]
        Pipeline["pipelineEvents<br/>.{workspaceId}.{conversationAssetId}"]
        Steps["asset.document.steps<br/>.{organizationId}.{assetId}.{role}"]
    end

    subgraph "Browser"
        AIS[AiInteractionService]
        Auth[ProseMirrorAuthorityService]
        Plug[aiChatThreadPlugin]
        DOM[ProseMirror DOM]
        Canvas[Canvas media/lineage handlers]
    end

    LLM -->|provider chunks / operation results| LG
    LG -->|signed callbacks via NATS| Pub
    Pub -->|pipeline side events| Pipeline
    Pub -->|live side events| Live
    Pub -->|text + transcript media| Asm
    Asm -->|START / STEP / END| Steps
    Live -->|WebSocket| AIS
    Pipeline -.->|CHAT_PIPELINE_RESUME| AIS
    Steps -->|live + Asset document resume| Auth
    Auth -->|Step.fromJSON| DOM
    AIS --> Plug
    Plug --> Canvas
```

**Pipeline events**: `START_STREAM`, `STREAMING`, `END_STREAM`, image events (`IMAGE_PARTIAL`, `IMAGE_COMPLETE`), video events (`VIDEO_PENDING`, `VIDEO_GENERATING`, `VIDEO_COMPLETE`, `VIDEO_ERROR`), branch/lineage events, traces, and errors are published live and persisted briefly for replay.

**ProseMirror steps**: AI chat text is parsed on the API with `@lixpi/markdown-stream-parser`, assembled into ProseMirror transactions through `@lixpi/prosemirror`, and delivered to the browser as document step events. The browser applies those steps through `ProseMirrorAuthorityService`; it does not parse raw AI chat tokens into editor transactions.

**Circuit breaker**: A 20-minute timeout prevents runaway requests from consuming resources indefinitely.

---

## 10. Authentication & Security

Lixpi uses a dual authentication model — Auth0 JWTs for users, Ed25519 NKey JWTs for internal services.

```mermaid
%%{init: {'theme': 'base', 'themeVariables': { 'primaryColor': '#F6C7B3', 'primaryTextColor': '#5a3a2a', 'primaryBorderColor': '#d4956a', 'secondaryColor': '#C3DEDD', 'secondaryTextColor': '#1a3a47', 'secondaryBorderColor': '#4a8a9d', 'tertiaryColor': '#DCECE9', 'tertiaryTextColor': '#1a3a47', 'tertiaryBorderColor': '#82B2C0', 'lineColor': '#d4956a', 'textColor': '#5a3a2a'}}}%%
graph LR
    subgraph "Users"
        WebUI[Web UI]
    end

    subgraph "Services"
        API[API service]
    end

    subgraph "NATS Auth Callout"
        AC[Auth Callout Service]
        AV["@lixpi/auth-service"]
    end

    subgraph "Identity Providers"
        Auth0[Auth0 / LocalAuth0<br/>RS256 JWKS]
        NKey[NKey Ed25519<br/>Self-signed JWTs]
    end

    WebUI -->|Auth0 JWT| AC
    API -->|NKey JWT| AC
    AC --> AV
    AV -->|verify| Auth0
    AV -->|verify| NKey
    AC -->|signed user JWT| WebUI
    AC -->|signed service JWT| API
```

**NATS Auth Callout** runs inside each Go broker. It validates and decrypts signed broker requests, verifies browser JWTs and registered service credentials, resolves generated shared permissions, and returns encrypted signed responses. Bounded local workers use compatible peers on operational failure within the original connection deadline. Backend services run with scoped service permissions; browser clients receive user-scoped permissions.

**LocalAuth0** provides zero-config offline development. It generates RS256 keypairs, issues JWTs matching production Auth0's OAuth flows, and persists state in a Docker volume. No Auth0 account needed, no internet required.

---

## 11. Shared Infrastructure

Shared packages keep service contracts in sync:

| Package | Purpose |
|---------|---------|
| `@lixpi/constants` | Shared NATS subjects, shared types, AI model metadata with pricing |
| `@lixpi/nats-service` | TypeScript NATS client, JetStream Object Store helpers, NKey auth |
| `@lixpi/auth-service` | JWT verification (Auth0 RS256 + NKey Ed25519) used by API and NATS Auth Callout |
| `@lixpi/nats-subject-registry` | Explicit active endpoint declarations and browser transport policies shared by API and auth |
| Canvas Engine | Native viewport input, graph/port geometry and connector paths |

---

## Further Reading

This page is the product-level picture. For the technical deep dives, start at the [documentation index](README.md):

- **Platform** — [System Architecture](platform/SYSTEM-ARCHITECTURE.md), [AI Generation Pipeline](platform/AI-GENERATION-PIPELINE.md), [Streaming & Events](platform/STREAMING-AND-EVENTS.md), [Authentication](platform/AUTHENTICATION.md).
- **Canvas** — [Workspace Model](canvas/WORKSPACE-MODEL.md), [Rendering Engine](../packages/lixpi/canvas-engine/docs/RENDERING-ENGINE.md).
- **AI chat**: [Chat Panel & Sessions](ai-chat/CHAT-PANEL-AND-SESSIONS.md), [Explicit Workspace Context](ai-chat/CONTEXT-RELEVANCE.md).
- **Media generation** — [Image Generation](media-generation/IMAGE-GENERATION.md), [Video Generation](media-generation/VIDEO-GENERATION.md), [Branch Lineage & Provenance](media-generation/BRANCH-LINEAGE.md), [Media Reference Identity and Provider Moderation](media-generation/MEDIA-REFERENCE-IDENTITY-AND-MODERATION.md).
- **Library** - [Tools and Skills](library/TOOLS-AND-SKILLS.md), [Character Creator](library/CHARACTER-CREATOR.md), [Style Extraction Tool](library/STYLE-EXTRACTION-TOOL.md), [Media Library](library/MEDIA-LIBRARY.md), [Workspace Export & Import](library/WORKSPACE-EXPORT-IMPORT.md).
