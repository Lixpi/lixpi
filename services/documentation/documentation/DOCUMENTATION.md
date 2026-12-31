---
title: Documentation Service
description: Run and extend the Lixpi documentation service and its live examples.
---

# Documentation Service

The documentation service in `services/documentation` mounts the source packages from the same checkout in a standalone browser service. Its live examples cover the canvas engine, reusable canvas components and Lixpi workspace composition, and the general UI packages every Lixpi browser application shares: themes, UI kit, UI primitives, the ProseMirror editors and their code themes, and the web client service factory. Examples use local scene, Asset, document and route fixtures; actions do not contact an API, authenticate a user or submit provider work.

## Apache ECharts

In the **Building Blocks** navigation group, expand **Data Visualization** and open [Apache ECharts](http://localhost:3003/domains/charts/echarts) to compare chart types, edit sample data and copy a chart into a document. The page lists the editable templates first, then the Apache examples grouped by purpose. Every chart type also has its own row under Apache ECharts and its own address, such as `/domains/charts-line`, so a filtered page can be bookmarked or refreshed. Search covers the page that is open and matches names, types, descriptions and use cases. A chart must match every word of the query, in any order, apart from common words such as "of".

The gallery reads its charts from the chart registry, under `compositions/charts/` in the [shape library](#svg-shapes) endpoint, through the shared `ChartRegistryClient` in `@lixpi/constants`. Opening a page fetches a compact index with names, types, revisions and search keywords. The full definition of a template is requested when its tile comes near the visible area or when someone opens it, and the definition of an Apache example only when it is opened. A chart published to the registry therefore appears the next time the page opens, without rebuilding the documentation. If the index or a definition cannot be loaded, the page says so and offers **Retry**. Leaving a chart or a page discards any response that is still on its way.

A template has its own ID and revision, and names the chart kind that draws it. Several templates can share one kind, for example a line chart with a particular set of colors. Each one appears on the page of its kind. The sample data of a template includes a `definition` with that ID and revision, and the chart component reads the template's style from it. Copying the chart keeps the pin, so the document continues to use the revision it was made from. A pinned chart cannot switch to another kind.

Every template and example opens in place of the gallery with a preview, a description, a table of sample data, an explanation of how to read the chart, use cases and instructions that can be copied to an agent. **Back to charts** returns to the same search, scroll position and tile.

A template also has a live preview beside its editable data, and its table follows the last valid version of that data. A fenced `chart` block contains a title, chart kind, column names and rows. The first column usually contains categories. Each template explains its own input rules.

For example, ask an agent to compare January and February sales of 12 and 19 units in a bar chart. Specify a document or canvas if the chart should be saved there. Charts keep a snapshot by default. To follow another chart, ask for a live chart and identify the source chart in the same workspace. A missing or inaccessible source leaves the chart unavailable.

The gallery indexes the [upstream examples](https://github.com/apache/echarts-examples) under the [Apache License 2.0](https://www.apache.org/licenses/LICENSE-2.0). An opened example shows a local preview instead of running the original, which can include JavaScript, maps and WebGL. Its source link opens the original on the Apache ECharts website and is the only part that leaves Lixpi. Lixpi draws only the chart kinds its renderer supports. The renderer accepts data and does not run example scripts or arbitrary options from agents.

Most previews are unmodified Apache thumbnails served from `public/chart-examples/<id>.webp`. The same folder holds their license and `CREDITS.txt`, which names the source revision. Apache publishes no thumbnail for some examples, including everything under `doc-example/`. Those show one of [the sample previews](../src/charts/sample-preview.ts), which Lixpi draws in the browser from invented data when the tile comes into view. They carry a **Sample** badge, and the opened example explains that the original can look different. The page knows which of these examples use a sample, so it does not request their missing images. An example published without a thumbnail or a sample shows "Preview not available" and still opens.

The registry generator builds the published definitions from source data in the repository. The description, use cases, instructions and sample table of each example come from `chartExampleDetails` in `@lixpi/constants`. [The chart guidance](../src/charts/guidance.ts) explains how to read each chart type and holds the full text for the templates. The gallery does not import either one, and a test keeps it that way. Edit the source data and publish the registry again to change the text of a chart.

The Docker-only refresh script `dev-tools/echarts/sync.py` pins the Apache source revision and prints the examples that have no thumbnail. Add each new one to the sample previews, and remove any that gained a thumbnail. Review the categories, license and catalog tests when updating the revision. [The chart families](../src/charts/families.ts) give each Apache category its title, purpose group and navigation row. Examples from a category without a family appear under **More charts** on the Apache ECharts page. Tests fail when the refreshed catalog contains a category without a family, an example without its details, or sample previews that do not match the missing images.

## Run the service

From the checkout containing the service:

```sh
docker compose --env-file .env.<stage> -f infrastructure/docker/docker-compose.yml --profile dev --profile main up --build -d lixpi-documentation
```

Open [http://127.0.0.1:3003](http://127.0.0.1:3003). The service is part of the application stack under **Dev tools**, off by default, and you can also tick it in `./run.sh` under **Start services**. It binds only the local loopback interface and starts with the SVG asset service. Source and fixture assets come from that checkout; shared package code is copied into the container-owned workspace by the existing [workspace package sync helper](../../../scripts/docker/workspace-package-sync.sh).

Stop this service with:

```sh
docker compose --env-file .env.<stage> -f infrastructure/docker/docker-compose.yml --profile dev --profile main stop lixpi-documentation
```

Rebuild after changing dependency manifests or the Dockerfile. TypeScript, styles and fixture assets update through the development server. Dependencies and generated installation files stay inside Docker volumes or image layers.

## Navigation

The left panel has three groups: **Product**, **Building Blocks** and **User Interface**. Product holds Markdown-backed product guides. Under Building Blocks, **Browse blocks** opens the composition gallery. **Data Visualization** has no page of its own and only expands or folds. Its **Apache ECharts** row opens the chart gallery and holds one row per chart type, and a direct link to any of them expands both levels. Choosing the row of the gallery page that is already open returns from a block or template to its list. User Interface holds two blocks of packages: **Canvas** holds the canvas engine and canvas components, and **UI components** holds themes, UI kit, UI primitives, ProseMirror, ProseMirror themes and the web client service factory. Each package is a collapsible section whose children are its pages, so a reader can find a component by the package that exports it. Clicking a package opens its first page; clicking the package that is already open folds or unfolds it. The package containing the current page always opens.

## SVG shapes

The **SVG shapes library** section opens `/domains/svg-shapes`. It browses domain/provider collections from the independently served [SVG registry](../../../packages/lixpi/svg-shapes-library/docs/LIBRARY.md). Opening that page fetches collection metadata and one page of at most 64 shape records. Only visible previews request SVG bytes. Collection search filters the collection directory; shape search filters the current page. Changing collections or leaving the page cancels pending requests. The browser preserves source attribution beside each preview.

Documentation starts the `lixpi-svg-shapes` dependency and proxies `/shape-library/` to it. Production hosting must route that path to the asset endpoint or inject `window.LIXPI_SHAPES_BASE_URL` before application startup. Asset data is excluded from the application image, package sync and Vite bundle. New registry publications require no application rebuild.

Open [Browse blocks](http://localhost:3003/domains/building-blocks/building-blocks) under **Building Blocks**. The gallery shows blocks built into Lixpi and public blocks created by agents. Sign in to see published blocks from every workspace you can access and global blocks in your organizations. Each card identifies the source and who can use it. **Refresh** picks up new publications without a documentation build. Filter by job or service, compare revisions and preview the published examples with synthetic data. Previews cannot call operations.

To share a workspace block, choose **View block**, then **Make global**. Review the organization and the revisions that will be shared before you choose **Confirm**. Everyone in that organization can use the published revisions, their files and future publications. The entry stays in storage with its original workspace. Only people who can change access in the source workspace see this control.

The development proxy forwards `/api/public/compositions` and `/api/compositions` to the API. Hosted documentation needs the authenticated route on the documentation origin. Configure the same Lixpi sign-in settings and register the documentation root URL as a callback and logout URL. `window.LIXPI_COMPOSITIONS_BASE_URL` overrides only the anonymous endpoint. If the API is unavailable, the gallery can still read the bundled catalog.

## Product pages

The Product section opens [System architecture](../src/product/content/system-architecture.md) at `/product/system-architecture`. Its first diagram follows a workspace request through NATS, API orchestration and runner dispatch to Lixpi and native agents. The next two diagrams follow file retention, document updates, file processing and catalog changes. Three subpages explain access, scaling and certificate management.

- [Authentication and permissions](../src/product/content/authentication-and-permissions.md) follows a connection through broker admission and an API request through resource checks. Check the [authentication guide](../../../documentation/platform/AUTHENTICATION.md), [broker verifier](../../nats/internal/auth/verifier.go), [request middleware](../../api/src/NATS/middleware/nats-auth-middleware.ts) and [workspace grants](../../api/src/services/workspace-navigation/access.ts) when revising it.
- [Distributed architecture](../src/product/content/distributed-architecture.md) covers horizontal scaling, operating costs and recovery. The [subject registry](../../../packages/lixpi/nats-subject-registry/src/subjects/asset.ts), [conversation dispatcher](../../api/src/llm/agent/conversation-dispatcher.ts), [runner scaling policy](../../../infrastructure/pulumi/src/resources/hosted-agent-runner.ts) and [broker deployment](../../../infrastructure/pulumi/src/resources/NATS-cluster/README.md) define the behavior behind the examples.
- [Certificate management](../src/product/content/certificate-management.md) explains local trust, public renewal and broker rotation. Follow the [initialization action](../../../dev-tools/dev-console/actions/init-infrastructure.sh), [Caddy operations guide](../../caddy/documentation/OPERATIONS.md), [maintenance job](../../caddy/internal/maintenance/manager.go), [Lambda deployment](../../../infrastructure/pulumi/src/resources/certificate-manager/lambda-certificate-manager.ts), [delivery adapter](../../../infrastructure/pulumi/src/resources/NATS-cluster/deployment-adapter/adapter.ts) and [broker certificate checks](../../nats/internal/maintenance/certificates.go).

The other product guides follow the work across the system.

- [ProseMirror transactions](../src/product/content/prosemirror-transactions.md) follows a change from a browser or headless API through publication, replay and snapshot storage.
- [Agent orchestration](../src/product/content/agent-orchestration.md) follows a benchmark question from the workspace to a saved answer. Check the [session outbox](../../api/src/llm/agent/conversation-session-outbox.ts) and [JetStream dispatcher](../../api/src/llm/agent/conversation-dispatcher.ts) for delivery. The [execution ledger](../../api/src/llm/agent/conversation-participant-execution.ts) and [transcript projector](../../api/src/llm/agent/conversation-projector.ts) handle addressed replies.
  - [Harness](../src/product/content/agent-harnesses.md) compares the processes behind the run review and the code review. Check the [runner](../../harness/runner/README.md), [graph loop](../../harness/agents/lixpi/src/harness.ts), [model receipts](../../api/src/llm/agent/agent-model-calls.ts), [tool callbacks](../../api/src/llm/agent/conversation-graph-worker-ports.ts), [graph admission](../../api/src/llm/agent/conversation-graph-attempt-host.ts), [participant transport](../../api/src/llm/agent/conversation-participant-nats.ts) and [native execution](../../harness/runner/src/native/native-participant-execution.ts) when revising the execution paths.
  - [Swarms](../src/product/content/agent-swarms.md) follows the three parallel reviews into a dependent comparison and a lead reply. Check [assignment rules](../../api/src/llm/agent/conversation-session.ts), [workflow inputs](../../api/src/llm/agent/conversation-workflow-inputs.ts), [report delivery](../../api/src/llm/agent/conversation-report-delivery.ts), [native child observations](../../api/src/llm/agent/conversation-native-agent-observations.ts), [workspace settings](../../api/src/llm/agent/workspace-agent-configuration.ts) and [lead recovery](../../api/src/llm/agent/conversation-session-maintenance.ts). Keep the illustrative scores, prerequisites and reports consistent across the three pages.
- [Capabilities](../src/product/content/capabilities.md) compares a direct [Workspace Canvas operation](../../../packages/lixpi/capability-system/src/capabilities/workspace-canvas/backend/index.ts) with a packaged Tool workflow. Check the [Tool arguments](../../../packages/lixpi/capability-system/src/capabilities/workspace-canvas/backend/canvas-agent-tools.ts), [package resolver](../../../packages/lixpi/capability-system/src/backend/capability-resolver.ts), [Run record](../../api/src/models/capability-run.ts) and [event storage](../../../documentation/library/CAPABILITY-STORAGE.md).

`src/product/catalog.ts` sets the reading order. Add a guide's slug to a parent's `children` list to nest it in the sidebar. Each page keeps its own `/product/<slug>` address. Selecting a parent opens its article and reveals its children. The chevron toggles the branch without navigating. A direct link to a child expands its parent.

The inspector closes on product pages and the SVG shapes library to give their content room. Its toggle still exposes the shared theme controls. Component examples reopen the inspector. Building Blocks pages, including opened blocks and chart templates, have no right panel or toggle, and the stage uses the full width. Each section sets this through `inspector` in [the section catalogue](../src/catalog/sections.ts). The inspector's selected tab and resized width are kept while a page without one is open.

Product prose, diagram labels, component explanations and graph relationships live together in `src/product/content/*.md`. The catalogue discovers these files automatically. Add a file named with a lowercase, hyphenated slug and a single `# Page title`; it appears in Product navigation at `/product/<slug>`. Ordinary Markdown supplies headings, paragraphs, lists, links, tables and code. Pages use the available content width without a separate heading toolbar or collapsed sections. Relative links to sibling `.md` pages become product routes. Keep implementation claims tied to current source, and distinguish proposed research behavior from verified implementation.

An interactive diagram uses a fenced `lixpi-canvas` block containing JSON. This keeps the file readable in a Markdown editor and gives the site structured data without executable page code:

````markdown
```lixpi-canvas
{
  "title": "Authorize the work",
  "description": "The API checks the request before execution.",
  "nodes": [
    { "id": "request", "title": "Request", "summary": "Goal and scope", "detail": "The person states the work and its permitted inputs." },
    { "id": "api", "title": "API", "summary": "Authorization", "detail": "The API checks access before dispatching accepted work." }
  ],
  "edges": [{ "source": "request", "target": "api", "kind": "forward", "label": "Authorize" }],
  "columns": [["request"], ["api"]]
}
```
````

Node IDs must be unique, every edge must reference existing nodes, and every node must occur in exactly one nonempty column. Columns supply the native graph layout's reading order. For a service map, give each node a zero-based grid cell such as `"grid": { "column": 1, "row": 0 }`. Use the grid throughout that map and omit `position` and `dimensions`. Other diagrams can use explicit coordinates on every node. Edge kinds are `forward`, `relation` and `feedback`. Set `bidirectional` to add a source arrowhead to the same path. Give an edge a short plain-text `label` to identify the action or protocol. The canvas engine routes the connector and places its label automatically.

Nodes with `service` data resolve the `lixpi/service-card@1` composition from the [runtime library](../../../packages/lixpi/svg-shapes-library/docs/LIBRARY.md#runtime-compositions). Add `"service": { "provider": "NATS · EC2 brokers" }` to show the provider alongside the title and artwork. Write the visible explanation in `summary`, for example `"An **embedded verifier** admits clients."` The renderer recognizes strong emphasis and treats other markup as literal text. Use `detail` for additional context in the accessible description. Optional `service.metadata` entries each have a `label` and a `value`.

`shapeId` selects artwork from the shape endpoint, which serves SVGs on demand. Use `icon: "lixpi"` or `icon: "code"` for the corresponding UI Kit artwork. Omit both fields when there is no appropriate artwork. Nodes without `service` show a title and optional artwork, with summaries and details retained as authoring context.

Service nodes inherit the application's heading, body and small font sizes. The composition node registration measures each rendered card. `service-layout.ts` owns the starting card size and grid spacing, and aligns the center of each card with the others in its row. The tallest card determines where the next row starts. The view recalculates ports, routes and canvas bounds when text wraps, fonts load or content changes. Keep architecture diagrams within 1200 world pixels for readability at normal desktop widths.

Marked tokenizes the Markdown source into schema-validated ProseMirror JSON. `schema.ts` registers the Product document kind using the shared editor's text nodes and marks, with headings, lists, tables and atomic embedded content. Raw HTML and image syntax remain literal text, and links accept HTTP(S), product-page and local-anchor destinations. No Markdown HTML is inserted into the page.

The shared `codeBlockFeature` renders fenced and indented code blocks in read-only CodeMirror, with the same theme, syntax highlighting and line numbers as Web UI. Inline code stays in the surrounding text. The compiler reserves `lixpi-canvas` fences for interactive diagrams.

Wide tables scroll horizontally within the article. Their vertical overscroll behavior allows wheel input to continue scrolling the page, including when the table has no vertical overflow.

`view.ts` mounts the same shared `mountDocumentEditor` infrastructure used by Web UI chat, with `readOnly: true`, the editable feature and a transaction guard. Text remains selectable and links remain usable, while content-changing transactions are rejected. Host document replacement is explicit. Embedded blocks use registered node-view renderers: the `canvas` renderer mounts `ProductDiagramView`, and further interactive elements can register another renderer and authoring conversion without bypassing ProseMirror. Node views isolate their DOM mutations and interactions from the editor, and release their owned component on replacement or document destruction.

`scene.ts` adapts embedded diagram data to native nodes, connections and graph layout. `ProductDiagramView` uses the canvas engine, exact registry pin, generic composition node registration and native connector artwork. It owns each controller, registry request and theme subscription. Leaving the page releases them through the ProseMirror node-view lifecycle. The view also sets the frame paint and locks the nodes in place. UI Kit styles the article. Canvas Components supplies the node frame and primitive styles through `/styles/basic-node` and `/styles/composition`. The card itself is defined only by its registry manifest, which readers can open under **Browse blocks**.

For positioned diagrams, `scene.ts` passes the node geometry and shared marker settings to [the canvas port planner](../../../packages/lixpi/canvas-engine/docs/EDGES-AND-CONNECTIONS.md#planning-ports-for-positioned-scenes). It keeps aligned neighbors connected directly and chooses clear orthogonal routes for the remaining connections. The connector manager measures each label on the canvas and moves it clear of cards, lines, arrowheads and other labels. Product files contain no port overrides, bend coordinates or label offsets.

Product tests parse every discovered page and validate its scene. Automatically arranged diagrams use the real graph layout. The routing tests check turn counts, arrowhead clearance and label collisions across zoom levels. The tests also check malformed graph rejection and Markdown rendering boundaries. Run them in the shared test-runner image from the repository root:

```sh
docker compose --env-file .env.<stage> -f infrastructure/docker/utilities/code-quality/docker-compose.typescript-test-runner.yml --profile dev run --rm --no-deps -T -v "$PWD/services/documentation:/usr/src/documentation-test-source:ro" --entrypoint sh lixpi-typescript-test-runner /usr/src/documentation-test-source/run-tests.sh
```

The adapter copies service sources and shared packages into the disposable container workspace before invoking the existing test dispatcher. Installation output stays inside Docker. The tests mount real read-only ProseMirror views, check embed interaction and cleanup, validate authored scenes, and calculate every connector through the native router with shared port and marker geometry. They do not establish GPU rendering or browser gesture behavior.

## Canvas pages

Each standalone control, library, context preview, progress timeline and output details panel has its own page under **Canvas components**. Open **Document and image actions** or **Media and model controls** to try either group on its own. The examples use local fixture data.

The canvas engine section holds Connectors, Interaction, Arrangement, Tree layout, Collisions and Large scenes. The canvas components section holds Nodes, Diagrams, Effects and loading, individual controls, libraries, previews, progress, output details, and Input and agentic chat. Nodes is one list containing Basic node, Image, Video, Audio, Document, Uploaded document, branch nodes, Shape and Metadata shell, so basic and composite nodes share the same navigation. Basic node shows the `CanvasBasicNode` frame that every DOM node is drawn in: one frame driven by shape, corner radius, fill, border, shadow and text color controls beside a frame that takes every part from the canvas theme. Shape shows the workspace shape node, a rectangle with the theme appearance, a filled and bordered rectangle, an ellipse with a shadow and an unfilled dashed outline, all drawn from stored configuration. Diagrams is not a node: it shows a whole canvas used as a read-only picture. Its Branch diagram page draws workspace branch markers placed by the graph layout, with relation and feedback edges, and starts locked, fitted and inactive for page scrolling until clicked. Uploaded document shows read-only files added as prompt context: a PDF, a Word file converted to PDF, a Markdown file and a file whose first-page image failed. Its page images in `public/fixtures/` were made with the production conversion tools in the nex image. The Image page includes contain, cover and stretch variants. One Metadata shell page displays an empty shell and several wrapped nodes together. Branches shows origin, fork and continuation together with their native parent links and directional connections. A native Variant selector keeps document lease/loading/retry states (the loading state shows the spinner inside the node, as a node added to a workspace already on screen does), Artifact module views, operation states and branch actions on their corresponding canonical node pages. Connectors includes every path, line style and endpoint marker, named ports, routing and proximity connections. Interaction covers independent canvases and validation. Large scenes starts with 1000 nodes and regenerates the requested scene count without a demo ceiling. Its grid scales with the requested count, and initial mounting, regeneration and Fit content fit the complete scene at whatever zoom the count requires. The inspector reports the engine's scene-node, mounted-view and visible-node counts; visibility includes the engine culling margin and does not imply that off-screen node views were destroyed. Arrangement, Tree layout and Collisions cover parent-relative layout, the tidy tree and the collision solver. Effects and loading, and Workspace components, contain their related surface and composition examples.

## UI component pages

Every UI page mounts the package's public export into a scrollable column of specimens and renders on the application theme, through the `--theme-*` properties, rather than the canvas theme. Live parameters change the mounted component through its public setters, or remount it when a setting is only accepted at construction, and the Code tab shows the matching call.

Themes shows every preset's semantic roles, palette and generated stylesheet roles; two regions under different `data-color-theme` scopes; and `ApplicationThemeBinding`. The binding writes to the document root, so choosing a preference on that page re-themes the whole documentation until the page is left, when the binding restores the previous theme.

UI kit has a page for each component family: button, text fields, action panel, application panel, dropdowns, switches and sliders, tag pill, bubble menu, tooltips and popovers, progress, error placeholder, media controls, block card tiles, auth panel, typography and navigation rows, and icons. The application panel page mounts the same panel this page uses inside a frame that contains its fixed layers, on either side and with push or overlay placement. Video controls drive the local `public/fixtures/canvas-sample.webm` fixture.

UI primitives covers the `html` DOM template, SVG path icons and path geometry, the shared easing curves, the shifting gradient background, color utilities, and overlay scrollbars. ProseMirror covers the nested-list editor, a rich-text document view with every rich-editing feature, CodeMirror code blocks, and `mountDocumentView` with a host-written feature. ProseMirror themes mounts one CodeMirror editor per exported theme. The web client service factory pages run a router against an in-memory browser window, so they never change the documentation page's own address; they also cover the route view outlet, stores and application mounting.

The resizable left panel mounts a read-only `@lixpi/prosemirror/frontend/nested-list` view of the catalogue. Group headings, domain items, and the nested Nodes pages come from the catalogue data; the shared plugin owns item activation, collapse, active ancestor marking, and keyboard interaction. Expansion state stays in memory and is independent of the selected page: navigating to another domain leaves opened groups expanded, and the chevron explicitly toggles its group. The navigation and the inspector are the same ApplicationPanel the web UI uses for its navigation and conversation panels, mounted on the left and on the right and pushed beside the stage, so they look, resize, toggle and slide exactly as they do in the web UI. The service supplies only their content. The inspector holds the example selector and three tabs: Parameters with live controls, Code with the current public API snippet, and Theme with the live canvas theme editor. Domain URLs and direct example URLs can be opened independently. The stage fills the space between the panels. Parameter choices use UI-kit Dropdown, boolean fields use ToggleSwitch, and the inspector tabs use SlidingTabsSwitch. These controls retain their instances during live theme changes, including body-mounted dropdown menus.

Descriptions and component references use read-only ProseMirror views. Code uses the same ProseMirror code-block NodeView and nested CodeMirror editor as the web UI, through `@lixpi/prosemirror/frontend/code-block`. Its shared Gruvbox Light theme, Söhne Mono font and code-block stylesheet retain the web UI presentation. Read-only mode disables editing in both editors while preserving text selection and copying. Switching examples releases these editor views, while the sidebar list stays mounted until the documentation closes.

Dedicated examples compare all connector paths, solid and dashed lines, endpoint markers, proximity preview and commit, collision resolution, rigid groups and tidy-tree spacing. They call the same exported engine algorithms and renderers as application canvases. The engine examples also expose real scene updates for selection, marquee, drag, resize, deletion, parenting, collisions, named-port connections, orthogonal routing, viewport movement, scene replacement and validation. Separate examples exercise visibility in a larger scene and independent canvas lifetimes.

The reusable component examples mount image surfaces, native video/audio playback, glass materials and borders, traveling outlines, loading overlays and shared loading leases. Media fixtures are local synthetic PNG, WebM and WAV files. Failure controls change the fixture's resolver or request state; recovery uses the component's normal lifecycle.
Effects expose component-specific controls: glass width and height resize both the measured and explicit rectangles, while rectangle radius writes the shared media or generation-outline theme field. Circular samples retain their circular geometry. Loading controls reflect the current overlay visibility or active leases after start, completion, failure and retry; the next failure message does not replace an error already displayed.

Video and Audio use the shared `PlaybackControls` adapter and UI-kit SVG controls around native media elements. Browser controls are disabled. The gallery supplies engine gesture, bounds and viewport ports, and starts from `createLixpiUiSettings()` production settings. Loop, mute, playback speed, volume and player control height update the actual player. Theme changes retain the native media elements and dispose replaced control instances.

Metadata shell opens with an empty shell beside wrapped Image, Video and Audio nodes in one canvas. Every example uses `withNodeShell` to wrap an existing registration; the empty example supplies a NodeView with no content rendering. The wrapped examples reuse the same media registrations as their standalone pages. The standalone pages focus on node content and controls, while this page owns the shared controls examples.

`CanvasNodeShell` provides DOM slots for a title, metadata and actions. `withNodeShell` mounts the original NodeView in the engine's content root and the shell in its screen overlay, retaining the registration's geometry and media contract. The title appears above the node, and metadata and actions appear below it. Node and viewport changes keep the shell aligned through dragging, resizing, panning and zooming. Playback examples offset the footer after their player controls.

The host supplies slot factories with update and destroy lifecycles. This page uses text slots for the title and current type, dimensions and media identity, plus shared canvas-node footer controls for Select and Delete. Show shell changes control visibility while preserving the content, native playback elements and slot instances. The production workspace output component supplies a ProseMirror title editor through its host editor port; the reusable shell has no editor or product-model dependency. Removing the node or leaving the page releases the wrapped view and its slots.

Workspace examples compose the package-owned renderer, node views, editors, libraries, conversation surfaces, progress and review components through typed host ports. Capability Artifact views and validation come from the installed module definitions. The service supplies fixture documents and transport responses; it does not implement Capability behavior.

Prompt input, agentic conversation and read-only generation history are demonstrated only in **Input and agentic chat**. Individual canvas-node variants use the original renderer with composer, conversation panel, side panel and app toolbars disabled. Libraries omit the optional history mount; progress/review retains metadata and timeline components without a chat transcript. The dedicated history example preserves the original read-only conversation projection.
The input example uses the same `WorkspacePromptComposer.mountConversation` composition and `WorkspacePromptControlRail` as production. Conversation, context tray and prompt share the native composer host; media-mode and model controls occupy the native responsive rail. The fixture supplies editor, catalog and transport ports.

Reset destroys and remounts the selected example. Navigation releases its scene, renderer, subscriptions and editor instances. Live parameters update the example through public setters or a controlled remount when a component only accepts constructor configuration. Numeric fields have no demo min/max/step limits. The real component or framework validates values; count generators reject negative or fractional counts with a visible error instead of rounding. Code snippets reflect the current parameter values.

## Shared theme

Application text and panels use the web UI's shared [UI Kit styles](../../../packages/lixpi/ui-kit/README.md): `@lixpi/ui-kit/styles/typography`, `@lixpi/ui-kit/styles/application-panel` and `@lixpi/ui-kit/styles/navigation-side-panel`. The shared `@lixpi/prosemirror/styles/nested-list` entry owns the catalogue list body, including hierarchy, collapse, active rows, and drag controls in the interactive example. The surrounding navigation wrapper adds no padding to the editor; shared block styles own its spacing. Actual menu items contain only a label and nested lists, while section headings and paragraphs remain outside complete lists. UI-kit owns the panel surface, edge shadow, resize handle, toggles and glass backdrop through the shared application panel settings, which the service cannot override. `@lixpi/ui-kit/styles/documentation` lays out only the stage and the inspector content.

The default named preset is `lixpi-light`. TypeScript imports both `lixpiLightTheme` and `oneDarkProMarianaTheme` from `@lixpi/themes`, then passes those native preset objects to `createLixpiCanvasThemeFromPreset`. Their matching `@lixpi/themes/dist/scss/<preset>/theme` style entries supply the same canonical semantic roles to application CSS. Preset selection updates the document's named theme scope as well as the canvas store. The service does not recover preset values from hidden DOM elements.

The live store supplies `--canvas-*` tokens to example canvases. The inspector's Theme tab edits it.

One `CanvasThemeStore` supplies every example through the original canvas package APIs. Its live editor exposes colors, typography, shape, controls, shadows, selection, connectors, GPU effects and Lixpi component properties. Preset changes and field edits update mounted canvases and remain active when switching domains. Theme JSON can be copied into an application's own store. Theme source and attribution are documented in [Application themes](../../../packages/lixpi/ui-kit/README.md#application-themes).

## Extend an example

The application runtime, routing, Vite setup and document foundation come from [Web Client Service Factory](../../../packages/lixpi/web-client-service-factory/README.md). The service owns its catalogue, domain navigation and fixture composition.

The service defines no stylesheets or static visual defaults. Its entrypoint composes public package style entries. Canvas fixture presentation, the plain labeled box that engine examples drag and connect, and the appearance of reusable media and workspace controls come from `@lixpi/canvas-components/styles/library-examples` and `@lixpi/canvas-components/library`. The UI page shell, specimens and fixture surfaces use the `documentation-ui-*` rules in `@lixpi/ui-kit/styles/documentation`. Add reusable presentation to the owning package; keep scene data, host ports, event handling and dynamic geometry in the example. Use the canonical component and named-theme defaults rather than defining a separate documentation palette.

Add metadata and a lazy mount in [the catalogue](../src/catalog/catalog.ts), then assign its ID to one domain in [the domain catalogue](../src/catalog/domains.ts). Each domain names its package section from [the section catalogue](../src/catalog/sections.ts). A UI package example registers its metadata in [the UI example catalogue](../src/catalog/ui-examples.ts) and maps its ID to an example module in the catalogue's loader table. That module exports `createExample(host, id)`, builds its page on the `UiExample` shell, adds each component with `specimen()` and registers cleanup with `own()`. List only the actual components and node types demonstrated by the example. Use public package exports and the package-owned styles. A mount returns an owner with `destroy()` and its `ExampleFrame` instances. Each frame owns a canvas host and a separate inspector. Canonical node variants dispose the previous factory before mounting a different component into the same host and replace its inspector in place. The Metadata shell page mounts all five examples in one scene; its Show shell control updates their retained shells and content. Register numeric, selection, boolean or text parameters on the frame and provide a `code()` callback that reflects their current values. Asynchronous mounts must also be safe to destroy after the user navigates away.

Keep fixture state in the example or its typed host adapter. Accept engine intents into that state and send updated snapshots back through the public API. Reuse shared components, settings, renderers and module definitions instead of copying their implementation into the service. The Icons page searches the real public SVG artwork from UI-kit and displays export names.

## Verification

Build the browser bundle inside its running container:

```sh
docker compose --env-file .env.<stage> -f infrastructure/docker/docker-compose.yml exec -T lixpi-documentation pnpm run build
```

Check direct-route loading and navigation, every registered example, reset, source failures and recovery, independent canvases, document and Artifact editing, and pointer/keyboard interactions. A successful bundle build alone does not establish that GPU output, media playback or canvas gestures work.

The same standalone Compose project exposes the shared TypeScript quality runner through the `quality` profile:

```sh
docker compose -f infrastructure/docker/utilities/code-quality/docker-compose.documentation-quality.yml --profile quality run --rm --no-deps -T lixpi-documentation-quality files validate services/documentation/src services/documentation/vite.config.ts
```

Use `files fix` with the same paths to apply the repository formatter and lint fixes. The adapter mounts only this service's sources for writing and uses the existing runner implementation.
