# Canvas Engine

Dependency versions in `package.json` are generated from [the version registry](../../../dev-tools/versions-registry/README.md). Edit the central entry and synchronize before rebuilding a consuming service.

[Rendering and lifecycle](docs/RENDERING-ENGINE.md), [connections](docs/EDGES-AND-CONNECTIONS.md), [collisions](docs/COLLISION-RESOLUTION.md), [graph layout](docs/GRAPH-LAYOUT.md), [media resources](docs/IMAGE-RENDERING-PERFORMANCE.md), and [viewport input](docs/VIEWPORT-INPUT.md) document the engine. [Engine-only example](examples/engine-only.ts) uses public exports.

`@lixpi/canvas-engine` supplies generic scene geometry, collisions, layout, connectors and browser rendering. Component data is opaque to the engine. It does not depend on Lixpi Assets, generation requests, application stores or the constants package.

Shared DOM, SVG, gradients and easing utilities belong to [UI Primitives](../ui-primitives/README.md). Browser engine modules import the utilities they need from that package; engine exports do not expose copies or forwarding aliases.

The interaction stylesheet isolates each `.canvas-engine-pane` and places its GPU canvas behind DOM node content. This ordering also applies when the renderer initializes after the scene DOM, so labels and native playback remain visible without consumer-specific z-index fixes.

## Using the source package

Add Canvas Engine and UI Primitives to the consuming workspace. Imports resolve directly to TypeScript; there is no generated distribution or package build. The consumer's frontend tooling must handle TypeScript, Sass package exports and module workers created with `new URL(..., import.meta.url)`. The image decoder also accepts a `workerFactory` when a host needs explicit worker construction.

Use public export paths rather than importing from another package's `src/`. Shared and backend entrypoints can run without a DOM; frontend entrypoints require browser APIs. Import `@lixpi/canvas-engine/styles/interaction` once for each application using automatic canvas input.

The [engine-only example](examples/engine-only.ts) receives a sized root and error callback, registers a basic node, and accepts engine intents into its own snapshot. Destroy its returned owner when the host unmounts.

## Shared geometry

The root and `/shared` entrypoints expose only runtime-independent code. API code can import them without loading browser rendering:

```typescript
import {
    applyNodeGeometry,
    buildNodesById,
    computeWorldPosition,
    resolveRigidCanvasNodeGroupCollisions,
    type EngineNode,
} from '@lixpi/canvas-engine/shared'
```

Scene nodes have an open type key, component data, position, dimensions, optional parent, and named connector ports. Geometry helpers also accept structural node types, so callers can retain their own payload fields without converting their stored data. Geometry updates preserve omitted parent relationships; an explicit `parentId: null` removes a parent.
A node geometry policy can omit resize constraints to disable automatic resize handles and resize gestures for that node type.

Shared modules contain:

- `geometry`: points, rectangles, aspect fitting and centering.
- `scene`: generic scene contracts, node indexing, world positions and geometry updates.
- `scene/validation`: typed geometry, parenting, node/port identity and endpoint diagnostics. Scene application validates before changing mounted content.
- `collision`: rectangle collision resolution.
- `canvas-node`: rigid group movement that preserves caller node payloads.
- `tree-layout`: tidy-tree layout over abstract boxes.
- `graph-layout`: `layoutCanvasGraph` places a scene's nodes from fan-out trees and routes forward, relation and feedback edges. See [graph layout](docs/GRAPH-LAYOUT.md).
- `viewport/fit`: `computeCanvasFitViewport` returns the viewport that shows a content rectangle inside a canvas of a given size.
- `zoom-scaling`: bounded sizing for controls and connector geometry. `scaleCanvasControlsWorldSizeForZoom` returns sizes for transformed canvas content; `scaleCanvasControlsScreenSizeForZoom` returns projected screen sizes. `getCanvasControlsScreenLayout` positions a control group outside the transformed viewport.

Lixpi branch lineage and generated-output admission belong to `@lixpi/canvas-components/workspace/shared`. Their adapters supply measurements and constraints to the engine.

## Browser entrypoints


Browser code imports `/frontend`, `/frontend/connectors`, or `/frontend/rendering` explicitly. Shared modules must never import these entrypoints. The rendering backend owns Pixi resources; application-specific source lookup and persistence belong to the caller.

`CanvasController` composes rendering, registered node views, viewport input, selection, drag/resize, named-port connections and extension lifetimes. Import `/styles/interaction` and mount it inside a positioned element with an explicit size. Supply the initial scene, viewport, registry, `onIntent` and `onError`. The host accepts geometry, connection, deletion and viewport intents into its own state and forwards authoritative changes through `setScene` or `setViewport`; the engine does not write application state.

The controller's interaction configuration supplies thresholds, handle sizing, marquee appearance, viewport settings, selection callbacks and interactive-content exclusions. `interaction: false` disables automatic input bindings. Connector settings and marker geometry are explicit. `collisions` enables measured collision resolution when geometry is committed; rigid groups and parent/child movement stay together, and nonmovable groups remain fixed. Geometry intents contain changed parent-relative positions and dimensions. `installExtension` returns an idempotent disposer and releases a failed mount's resources. Destroying the controller removes only its own roots, scopes, input listeners and renderer.

The same controller draws an editable workspace and a read-only diagram on a documentation page; presentation flags decide which one a host gets. Each flag has a constructor option and a setter, so a host can change it while the canvas is mounted:

- `locked` (`setLocked`) keeps panning, zooming and node clicks but rejects every content change. Presses on nodes pan instead of dragging, handles disappear, marquees and Delete do nothing, connections cannot be drawn, selected or removed, and `startNodeDrag` and `startNodeResize` cancel with the `locked` reason and return null. The root carries `data-canvas-locked`.
- `autoFit` (`setAutoFit`) keeps the whole content in view. The canvas refits when its root resizes and when node positions, sizes or route points change. Visual footprints set the fitted area, but only raw scene geometry decides when to refit, so zoom-dependent footprints cannot chase their own viewport. `fitToContent()` applies the same fit once, and `fit` (`setFitOptions`) sets the padding, zoom range and alignment. With an installed viewport, the fit reaches the host through that viewport's transform callback; otherwise the controller applies it and emits a viewport intent.
- `scrollCapture` (`setScrollCapture`) is `always` by default. `on-activate` leaves wheel and trackpad scrolling to the page until a press inside the canvas activates it. Leaving the canvas or pressing Escape returns scrolling to the page. While idle, the canvas root and its direct children allow scroll chaining (`overscroll-behavior: auto`) so the page can scroll even with a global `overscroll-behavior: none` reset. The root's `data-canvas-scroll-capture` attribute is `idle` or `armed`.
- `layout` (`setLayout`) places nodes and routes edges with the [graph layout](docs/GRAPH-LAYOUT.md). The layout owns positions, so automatic drags are disabled while it is on. `setLayout(layout, scene)` replaces the layout and the scene together, for a host whose stages change with the scene, such as a page that switches layouts at a width breakpoint. Turning it off emits a geometry intent with the positions it assigned, so a host that accepts the intent keeps the arranged diagram.
- `onNodeClick` reports a press and release that stays within five pixels over one node, in locked and editable canvases alike.

Custom canvas controls can use `interaction: false` and install their callbacks through `installViewport`, `installMarquee`, `installSelectionOverlay` and `installKeyboard`. Each control can be installed once and belongs to the controller lifetime. `startNodeDrag` and `startNodeResize` use its gesture and geometry owners; callbacks receive world bounds to project or commit. A scene switch, removal of a transforming node or controller disposal cancels the session. Custom selection-overlay callbacks retain control of the displayed group bounds. Use `selection` and `geometry` from the controller rather than creating parallel owners. Connection controls can draw multiple peer-selected edges through `setRemoteSelectedEdges` without changing the local edge selection.

`root` contains the input surface. An optional `renderRoot` places the renderer inside another element, and `overlayRoot` places DOM content independently. Keep those hosts in the same coordinate system. The controller creates and removes its own children without removing supplied hosts.

`NodeRegistry` accepts caller-named component registrations with an opaque data type, geometry policy and mount function. A mounted view receives updates, world geometry, selection, visibility and disposal. Optional prefetch belongs to the view. `ComponentContext` describes scoped drawing/media services, scene/view subscriptions, overlay mounting and a node-owned DOM root. Registrations do not receive Pixi objects.

The shared `getFacingConnectorSides` helper chooses consistent endpoint sides for graph layout and workspace projection. Connector spreading supports all four sides and can preserve stored attachment fractions; arrow geometry follows the selected path direction.

For a positioned scene, call `planOrthogonalPorts` from `@lixpi/canvas-engine/frontend/connectors` with the connector's marker geometry. The planner reserves straight runs first and chooses clear side ports for the remaining orthogonal edges. For symmetric splits and joins, it favors opposite sides of the shared node when both branches can make one clear turn. Set `label` on an edge to supply plain text. The [connector manager](docs/EDGES-AND-CONNECTIONS.md#connector-labels) measures and places it after routing and updates it as the path moves.

Orthogonal connector gaps fit within the free space outside their ports. When zoom compensation would consume that space, the engine closes the gaps and keeps every arrowhead at the configured size, so nearby nodes stay connected as the viewport zoom changes.

Connector policies can supply centering, alternate geometry, source anchors and marker selection without replacing controller lifetime or mutation handling. `sourceMarker` and `targetMarker` choose the artwork at each end of one connector, so a bidirectional relationship uses one path with two arrowheads. Source-anchor callbacks receive opaque edge data and the owning node's DOM root. Input listens on the supplied canvas root, including a separately supplied `overlayRoot` inside that root.

Use `installConnections` when connection setup follows controller construction. It returns controls for selection, deletion, menu/handle gestures and connector geometry queries. The controller owns graph synchronization and disposal. Supply `onEdgesChange` to translate changes back into an external wire format, including fractional attachment positions; without it, the controller emits connection intents. Failed installation releases its resources and permits a retry. Proximity connections require an explicit policy opt-in.

Connector settings are copied when installed. Use `CanvasController.setConnectionSettings(settings)` or the installed controls' `updateSettings(settings)` to apply a complete new settings snapshot. The update refreshes route geometry, marker and stroke scaling, hit areas and proximity distance without replacing the controller or node views. A changed proximity distance clears a pending candidate so it must be checked against the new distance before it can connect; other active gestures remain intact.

Floating endpoints let a connector leave its stored ports and attach to the node sides that face each other, so a line stays short as nodes move around one another. The feature is off unless a host turns it on. `ConnectionSettings.floatingEndpoints` sets the canvas default, and a scene edge's `floatingEndpoints` overrides it for that edge, including `'off'` to keep one edge on its ports while the rest of the canvas floats. In `'perimeter'` mode each endpoint slides along its side toward the other node, and aligned nodes get a straight connector. In `'side-center'` mode each endpoint attaches to the middle of its side. Endpoints travel around the node outline when the facing side changes and turn gradually as they pass a corner. Turning floating on or off, switching modes or changing an edge's override moves the endpoints between their fixed ports and floating sides instead of jumping. Reduced motion and a zero `transitionDuration` make every move immediate. The stored ports stay the edge's identity, so connection intents and persisted edges do not change. [Floating endpoints](docs/EDGES-AND-CONNECTIONS.md#floating-endpoints) covers side selection, motion and what floating ignores.

```typescript
const canvas = new CanvasController({
    ...options,
    connectors: {
        settings: {
            ...connectorSettings,
            floatingEndpoints: { mode: 'perimeter' },
        },
    },
})

canvas.setScene({
    ...scene,
    edges: [
        // Keeps its stored ports and layout route on a floating canvas.
        {
            ...pinnedEdge,
            floatingEndpoints: 'off',
        },
        // Attaches at the center of the facing sides.
        {
            ...summaryEdge,
            floatingEndpoints: 'side-center',
        },
    ],
})
```

`CanvasScene` coordinates registered views on an existing renderer. It resolves parent-relative positions before passing nodes to geometry measurement, indexes visual bounds for culling, and propagates live parent transforms to descendants. Pass the visible screen size to `setViewport`, and configure `visibilityMargin` and `prefetchBatchSize` for the host's loading policy. Scene switches dispose node scopes; metadata updates preserve their views. Drawing contexts remove subscriptions and mounted overlays with their scope. Destroy the scene before destroying its renderer. `getStatistics()` returns scene node/edge counts, retained mounted views and nodes inside the engine's visibility region. Viewport visibility includes the configured margin. Culling hides presentation and resources; it does not dispose the node view. Read these constant-time counts after a scene or viewport update to inspect large scenes without walking DOM elements.

`CanvasRenderer.exportDrawingLayer()` waits for renderer initialization, renders the retained scene and extracts its current viewport at the configured resolution. It returns the graphics layer only; hosts must await their content and compose any DOM layers separately. It rejects calls after destruction. The workspace package supplies the shared composition used by API-backed canvas inspection.

`getNodeGeometry` returns copies of raw world geometry and the registration's visual, hit, selection, collision and connector footprints. Pass a shared `GeometryOverrides` owner when interaction and presentation need the same coordinates. Call `refreshGeometry` after a batch of scoped changes. Same-scene updates retain externally owned scopes; a scene switch expires their writers. `setLiveBounds` supplies an owned presentation override that resets on snapshot adoption.

Image decoding shares a pending request per rendition. The worker retries temporary HTTP gateway and network failures with bounded delays and cancels the scheduled retry when the requesting scope closes.

Scene snapshots reject nonfinite or negative geometry, duplicate IDs, missing/cyclic parents and invalid edge ports. Geometry measurements are staged before applying a snapshot, so a failed measurement keeps the previous views and bounds. Unregistered types retain an unstyled diagnostic shell and report `unknown-node-type` through `onDiagnostic`, or through `onError` as a `CanvasDiagnosticError` when no diagnostic callback is supplied.

`planVisualState` acknowledges a pending visual commit or retains its visual fields through caller-supplied identity, coverage and merge functions. This allows a host to accept unrelated authoritative metadata while waiting for its visual write to be acknowledged. `planSceneTransition` separates route identity, loaded scene identity and missing/error state without importing application routes or loading enums.

`/frontend/viewport` exports `ViewportBridge`, which applies one viewport to the supplied DOM root, overlay roots and renderer targets. Targets expose only `setViewport`; no rendering-library object crosses this boundary.

`ViewportController` owns native pan/zoom on an explicit root and reports transform changes. Its private `ViewportInput` owns Pointer Events, wheel policy, contact tracking, pointer capture and cancellable zoom animation. Each `lock()` call returns its own release callback; releasing one interaction does not unlock another. Configuration and viewport state belong to the instance. Programmatic `syncViewport()` applies authoritative state without reporting a new user interaction. The input root leases `touch-action: none` while drag input is enabled; excluded editors retain their own descendant scroll containers. See [viewport input](docs/VIEWPORT-INPUT.md) for touch policy and desktop WebView integration.

`/frontend/runtime` exports `GestureController`, `GeometryOverrides`, `InteractionLocks`, `CanvasScrollLock` and `NodeLayerManager`. Gestures own document listeners, optional pointer capture and leased cursor styles. They end once or cancel on Escape, window blur, pointer cancellation or explicit owner disposal. Call `cancelAll('scene-change')` before replacing interaction state. Each geometry override scope can affect only its own entries; higher priorities override lower ones, and ending a gesture reveals an underlying product projection. Clearing the owner expires its scopes, so late callbacks cannot change a replacement scene.

Shared resize functions accept explicit minimum/maximum dimensions, handle direction and aspect policy. Drag planning accepts container and movement policies without knowing a node's product type. `computeConnectorDatum()` resolves connector paths and endpoints using caller-supplied colors, sizes and marker-body length; it contains no icon artwork. `computeConnectorEndpoints()` exposes the same anchor, offset and arrow-length compensation for hosts that plan world-space waypoints before rendering. Both functions use the same endpoint calculation.

`CanvasKeyboardController` handles Escape and deletion only for its root, optional owned portal targets, or the canvas that most recently received a background pointer interaction. It respects handled events and leaves deletion in editable content alone. Destroy it with the surface to remove its document listeners.

`CanvasSelection` owns membership, toggle behavior and marquee origin independently for each canvas. Replacing membership returns the previous read-only snapshot. Rectangle helpers accept caller-measured footprints for hit tests, marquee intersection and padded selection bounds. `computeConnectorSpread` uses an explicit centered-anchor predicate and alignment limits; product types and settings remain outside engine.

`NodeTransformController` owns drag thresholds, zoom conversion, rigid group geometry, resize constraints, transient override scopes and optional interaction locks. Its callbacks receive copied world bounds; completion releases only that session's overrides and lock before reporting the result. Cancellation restores underlying geometry without committing. `GeometryOverrides.worldPosition()` and `worldBounds()` combine parent-relative nodes with scoped world overrides without applying a parent transform twice.

`MarqueeController` owns the movement threshold, rectangle normalization and gesture lock. It reports activation only after movement crosses the threshold, and cancellation does not call its completion callback. `SelectionOverlay` owns the marquee DOM and invisible group drag target; import `/styles/interaction` for structural positioning. The caller supplies marquee colors and radius. The group surface has no visual skin and can be paired with `RectangleOverlay` drawing.

Automatic node interaction keeps invisible connection and resize hit targets. The framework does not paint port circles or corner ornaments when a node is selected. Dragging, named-port connections and corner resize gestures retain their existing geometry and intent contracts.

`NodeShell` owns canvas placement, a drag overlay and optional resize handles. Its callbacks supply selection and content behavior. `NodeResizeHandles` owns handle listeners, custom content disposal and zoom-dependent dimensions; callers provide artwork or a content mount without moving that artwork into engine. `NodeHandles` combines the same resize owner with named-port hit targets for registered scenes.

`ConnectionManager` accepts structural graph projections, connector settings and explicit root/viewport elements. A node may supply named ports in local world units on any of the four sides. Port roles preserve input/output direction even when a drag starts at an input. The default structural projection uses left/right handles. Product adapters supply centered-anchor, source-content anchor, marker and optional proximity policies. Proximity is disabled unless `canConnectProximity` is supplied.

A finite `sourceAnchorT` returned by the content policy overrides the vertical position of a left/right named port and aligns an eligible target. Returning null or a nonfinite value preserves the configured port. Top/bottom ports retain their explicit coordinates.

`ConnectionGeometry` stages complete extent-aware graph snapshots and caches resolved port centers. `PortMeasurement` reads fallback DOM ports with explicitly supplied zoom; registered ports bypass DOM measurement. Shared path and coordinate helpers have no browser dependencies. Automatic orthogonal paths use endpoint runs and a perpendicular lane, transposing the same obstacle solver for top/bottom port pairs. Detours absorb newly encountered blockers into a bounded envelope. When the selected anchors have no clear route, the manager reports `OrthogonalRoutingError` and draws a fallback. It first tries removing invalid waypoints while keeping all obstacles. If the endpoint or route is still blocked, the fallback may pass behind nodes. A subsequent geometry change retries clearance. Scene edges may supply world-space `bendPoints` computed by a shared layout. Explicit routes are checked for orthogonal segments and intermediate node clearance before rounding; endpoint bodies are excluded from obstacle checks. Shared planners can call `getOrthogonalRoutePoints` to reserve the same native route before rounding and request a minimum outward lead for bounded endpoint offsets. `isOrthogonalRouteSimple` rejects self-crossings and retraced legs using the same orthogonal clearance primitive. Automatic routing checks simplicity before accepting a path and tries directed bridges around the endpoint escapes when the first route would double back. Center anchors choose an outward direction toward the opposite endpoint; their fallback escape extends beyond the node body before routing around other nodes. Internal connector callers import path functions and types directly from their defining modules under `src/shared/connectors/`.

Each connection manager has its own flow identity and owns connector hover/click listeners, handle gestures and auto-pan work. `onDraftChange` reports the temporary connector's world endpoints and line style while a connection is dragged or reconnected, then reports `null` when it closes. `cancelTransientConnection()` ends a gesture without treating it as an empty-space reconnect drop. Escape, blur, source-node removal and disposal cancel the same way. An actual reconnect drop in empty space removes its edge. Late auto-pan completion cannot resume a cancelled gesture.

`/frontend/media` exports `ImageDecoder`. Each instance owns a lazy worker pool. Pass a URL or a source descriptor with credentials/headers, and an optional abort signal per request. Cancellation rejects that request and closes late bitmaps; destruction rejects pending requests and terminates only that instance's workers. The worker is TypeScript source resolved relative to the package. A caller can provide a worker factory when its environment requires another URL or worker setup.

Components acquire images and native playback URLs through their drawing scope's `media` service. Supply `mediaResolver` to the renderer to map content descriptors and rendition IDs into sources; the engine does not construct application URLs. Image leases share decoding and cached textures by content key, version and rendition. Each request and scope can cancel independently. Larger decoded renditions can satisfy smaller requests, and mipmaps support zoomed-out rendering. Idle textures are evicted according to `mediaCache` limits; live leases remain retained. Source cleanup runs after decoding, and decoded bitmaps remain owned until their texture can be physically disposed. Playback resolvers must return URLs usable by native media elements without custom request headers.

`CanvasRenderer` mounts a transparent drawing surface and exposes `ready`, `setViewport`, `resize`, and `destroy`. Create a drawing scope with `createScope()` for each component or effect. Its `resources` accept opaque handles, pixels, mesh arrays and vector paths. A scope can sample borrowed textures and layers, but can only mutate or release its own allocations. Its abort signal, frame subscriptions and resources end together when the scope or renderer is destroyed. `requestFrame` supplies milliseconds since the preceding frame, starting with zero.

A [drawing group](docs/RENDERING-RESOURCES.md#scopes-and-layers) can fade all its children together. Pass `alpha` between 0 and 1 to `updateGroup` to change opacity without changing the group's position or scale.

Enable [Web UI profiling](../../../documentation/platform/DEVELOPMENT.md#profiling-the-web-ui) to measure synchronous frame, capture and draw phases.

Window and host resizing preserve scene positions and viewport zoom. `resize` queues the latest surface dimensions; the renderer applies its CSS/backing-store size and draws the matching frame together. Between frames, the displayed canvas keeps its last painted pixel size instead of stretching to the host.

Captures declare their source layers/groups and excluded output groups. The backend orders dependent captures, rejects feedback cycles and refreshes captures when included content changes within their bounds. Movement invalidates both the old and new area. Explicit `invalidate(bounds)` uses screen coordinates; omitting bounds invalidates all captures. Resizing a capture preserves its borrowed texture handle. Release the capture, not its texture.

Use `sampleBounds` when an effect reads only part of a larger capture. These rectangles use the capture's coordinate space and limit which changes refresh its texture. Include any displacement or filter sampling margin in those rectangles. Setting `enabled: false` pauses capture updates while retaining the texture; enabling it refreshes the capture before dependent drawing.

Mesh inputs are copied into backend buffers. Pixel inputs use straight-alpha RGBA; the backend copies fully opaque inputs directly and premultiplies its upload copy when any pixel is translucent or transparent. The caller retains its original pixel data. Resources detach from the scene immediately when released, while physical GPU disposal waits for submitted work. The WebGPU backend applies the same retirement to the buffer and texture records its own Pixi renderer allocates, without changing native GPUBuffer or GPUTexture prototypes. Pixi destroys those records itself, for example a texture's storage when a capture is resized, and a command buffer that still uses a destroyed resource can fail. The backend detaches the record immediately and destroys the native object only after submitted work settles.

On a tile-based GPU, such as any Apple Silicon Mac, Pixi keeps the canvas's antialiasing samples in transient tile memory and rebuilds them whenever a frame opens a second pass on the canvas. WebKit's GPU process fails those frames with a Metal invalid resource error as soon as workspace images are drawn, and the device is lost. Chrome runs the same commands without error. The backend keeps antialiasing and turns off Pixi's transient path, so the multisampled buffers are ordinary stored textures, and it reapplies this after Pixi restores a lost device. Renderer initialization and resource lifetime tests do not verify shader compilation or GPU output.

## Development

See [Rendering Resources](docs/RENDERING-RESOURCES.md) for layer order, transforms, vector strokes, material shader bindings, captures and disposal.

Consumers import TypeScript source directly through the package export map, following the repository's shared-package convention. No package build is required. Run tests only through the Docker test runner.

The shared test runner runs the colocated engine tests:

```bash
docker compose --env-file .env.<stage> -f infrastructure/docker/utilities/code-quality/docker-compose.typescript-test-runner.yml --profile dev run --rm --no-deps -T lixpi-typescript-test-runner shared canvas-engine
```

Tests cover behavior and the server-safe shared import boundary. Source under `shared` must not import another Lixpi package, browser modules or application code.
