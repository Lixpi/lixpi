---
title: Canvas effects
description: Glass refraction, traveling outlines, material pixels and effect lifetime.
---

# Canvas effects

Glass and traveling outlines compose the engine's generic drawing API. Their geometry, material shading, animation and appearance belong here. The engine allocates resources, orders captures and retires GPU storage. Generic gradients and easing belong to [UI Primitives](../../ui-primitives/docs/GRADIENTS.md).

## Agent swarms

Await `createSwarmExtension({ agents, handoffs })` from `@lixpi/canvas-components/effects/swarm` before installing the result on a `CanvasController`. Each agent supplies a trusted SVG icon, a six-digit hex glow color, an entry time in seconds and positions for the opening fan and the expanded layout. Omit `ink` to follow the theme. An opaque `ink` sets a fixed color, a translucent tint blends with the original artwork, and `transparent` keeps the SVG colors. Set `iconOpacity` between 0 and 1 to change the strength of the mark independently of its halo and connectors. The browser decodes the icons once before playback. Positions use a centered 1110 by 744 design area that scales to fit the canvas.

The first agent leads until a timed handoff selects another agent by index. An optional `positions` array on each handoff places the icons in agent order. Use `verticalTargets` to list the agent indices whose wires should connect from above or below during that turn. The wire and its lights turn together as the ring changes hands. Each icon moves directly to its target. Without a target it returns to its expanded position. The ring sweeps between leaders and slows as it lands. Set `reverseArc: true` on a handoff to bend the path the other way when a follower sits between leaders. Each main wire follows the ring through the whole sweep, shortening until the ring reaches the destination halo. UI Primitives supplies the easing for the sweep, the icon movement and the rotating lights. Each connection and its moving lights share a curve that ends at the outer edge of the node's halo or leader ring. The lead's inner and outer outlines ripple at independent speeds in opposite directions. The middle band stays circular. The outer wave eases away from each passing light, and the inner wave settles as the lead leaves the icon. Each frame uses the current connector endpoints to keep a short, round arc around every attachment, including during handoffs. The canvas stays transparent between elements. The handoffs play once. If the host omits `results`, the agents hold their opening positions while the orbit and lights continue to move. Hiding the tab or panel pauses playback. By default, users who prefer reduced motion see the stationary final layout. The Web UI sets `previewMotion: true` on the development login page so designers can review the handoffs without changing their system settings. Production follows the system preference.

Use `children` to show temporary work. Each top-level child names a `parent` and an `agent` by index in `agents`. The parent owns the connection and the agent supplies the icon and colors. Nest another `children` list on a child to let that instance delegate work. Nested children connect to their immediate parent even when several workers share the same icon.

Set `enter` and `returnAt` in seconds from the start of playback. The child follows its parent at `offset`. If the parent gives up the lead, the child moves to `followerOffset` when supplied. Place siblings on the same side of their parent to fan their wires out from adjacent points on its ring. At `returnAt` the child collapses and the lights reverse along the wire. A flash on the parent marks delivery. Schedule each parent's return after its children finish sending replies. After the last handoff and child reply, the swarm returns to the opening layout. If the sequence includes results, the remaining agents start sending their replies while the layout is still moving.

Supply `results` to show three connected notes after the last handoff. Each note has a title, a summary, a connector color and a reveal duration in seconds. The list controls the reveal order. The optional `brief` places the question, task and constraint above the notes.

- `papers` maps the selected papers to three strategies. Each group includes a method description, paper count and share of the total. The `hypothesis` explains what to test next.
- `evaluation` plots the metric for each training epoch. The table compares baseline and tuned values for recall, mean reciprocal rank and latency. The `method` describes the comparison.
- `report` spans both columns. It explains the recommendation and lists three supporting files. The chart and table compare recall, latency and time left in the budget for each shortlist size. Both highlight the best recall within budget. The login illustration uses sample data. It makes no research requests and opens no files.

The renderer uses workspace fonts and surfaces. It draws each note into one texture at mount and refreshes it on theme changes. The title, figure and findings can appear independently. The lead moves between the two charts and the report while the last replies arrive. The previews open at 80% of their final size and start 25 milliseconds apart. Each wire meets the edge facing the lead. When the previews finish, the strokes retract toward the lead at full opacity. The lead contracts, then the charts and report expand into the space it occupied with the same easing and duration as the ring’s handoff. This taller layout fits a 1032 by 980 design area. Playback releases its frame callback. Resizing the panel or changing themes preserves the expanded layout. Reduced motion shows this layout immediately.

## Traveling outlines

Import `TravelingOutline` from `@lixpi/canvas-components/effects/outline`. Supply a drawing scope, texture pixels and `TravelingOutlineStyle`. Synchronize datums with stable IDs, bounds, radius and visibility. A datum can override direction, duration and snake length.

The effect samples a rounded perimeter into a continuous tapered strip with a rounded head and thin tail. Geometry buffers are reused, and the engine stages updates before upload. Material pixels provide the colored glass highlight/shadow treatment; the effect is not tied to generated images or a particular palette.

Motion uses the loop-safe traveling-outline easing by default. A caller can supply another easing function and stroke scale. Circular placeholders can scale duration to perimeter to retain a similar path speed as a larger rectangle. Node state and that duration choice belong to the consumer.

Hidden datums retain allocations for reuse. The frame subscription stops when no active visible outline remains, preserving the elapsed animation time. Resuming after that pause continues the lap at its saved position, including when loading requests release and reacquire their shared overlay during a render. Destroying the effect or its scope releases animation and resources without stopping another effect.

## Glass borders

Import `GlassBorder` and material bakers from `@lixpi/canvas-components/effects/glass`. A border receives screen-space rectangles, source layers/groups, material pixels and appearance settings. It does not discover application elements.

The effect creates a rounded ring mask, a stable displacement texture, a capture and a closed material strip. Neutral displacement pixels are centered at 128/128. The normal map bends sampled pixels near each target border; the material adds highlights and shadow without replacing the captured content with an opaque stroke.

The capture excludes the effect's own output to avoid feedback. Sample bounds include relevant target regions and displacement margins, so unrelated scene changes do not refresh it. Texture handles remain stable across size changes. This matters because backend filter bindings may retain references across frames.

`DomGlassBorder` adds explicit DOM target measurement relative to a supplied root. It observes target/root resizing and caches radii. Callers provide element references; it performs no document-wide selector discovery.

Glass samples engine-rendered content only: images, paths, connectors and other included resource groups. DOM text, editors and native video frames are not in that capture. Use ordinary DOM/CSS treatments for controls that do not need engine refraction.

## Material baking

The glass module provides traveling-strip, closed-strip and circular material bakers. `bake()` returns straight-alpha RGBA pixels for an engine texture and does not require a GPU. Circular bakers also support a DOM data URL through a canvas 2D context.

Pass colors and coefficients as configuration. Do not copy the shading math into a product component. The engine normalizes alpha for upload without changing caller pixels.

## Loading surface

`LoadingOverlay` owns a circular outline, error text and retry action. It bakes the shared outline mesh and material into a small bitmap synchronously, then rotates it with the configured duration and traveling-outline easing. This keeps the first loading frame independent of GPU initialization and module downloads. CSS centers the bitmap as the viewport resizes. Supply labels, dimensions and callbacks, then import `@lixpi/canvas-components/styles/loading-overlay`. Its custom properties cover text and retry colors, and the stylesheet handles reduced transparency.

Hiding the overlay pauses its animation without resetting the lap. Hide/clear state through its public API and destroy it with the enclosing view to cancel its frame callback.

## Custom effects

A custom `CanvasExtension` receives a drawing context and returns a disposer. Allocate resources in that context, subscribe through `requestFrame`, and declare captures through the generic API. The [media-board example](../examples/media-board.ts) includes a custom animated path without importing Pixi.

[Rendering resources](../../canvas-engine/docs/RENDERING-RESOURCES.md) defines paths, masks, pixels, meshes, materials, captures, frame callbacks and resource ownership. Tests cover geometry and lifetimes; they do not prove GPU visual output.
