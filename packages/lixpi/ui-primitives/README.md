# UI Primitives

Dependency versions in `package.json` are generated from [the version registry](../../../dev-tools/versions-registry/README.md). Edit the central entry and synchronize before rebuilding a consuming service.

[Gradients](docs/GRADIENTS.md) covers shared color and rendering utilities. [Color analysis](docs/COLOR-ANALYSIS.md) explains the numeric analysis workflow and its limits.

`@lixpi/ui-primitives` supplies shared DOM templates, gradients, easing functions and Sass transition helpers. SVG geometry, path rendering, animation and fill control live in `@lixpi/svg-primitives`. Icon artwork, concrete icon definitions and SVG textures belong to [UI-kit](../ui-kit/README.md).

Consumers import TypeScript source through explicit package exports. No package build or generated JavaScript is required.

```typescript
import { html, applyStyle, createDocumentEl, createDocumentHtml } from '@lixpi/ui-primitives/dom'
import { appendSvgPathIcon, roundedRectanglePath } from '@lixpi/svg-primitives'
import { Easing, easeHover } from '@lixpi/ui-primitives/animation'
import { createShiftingGradientBackground } from '@lixpi/ui-primitives/gradients'
```

`html` and `createEl` create real elements in the current document. They attach event handlers, append child nodes and apply class, style, data and attribute values. `applyStyle` updates several style properties on an existing HTML or SVG element. These helpers do not mount elements or own their cleanup.

The DOM template bindings support consumers using either NodeNext or Bundler TypeScript module resolution. Both use the same `htm/mini` runtime binding.

`createDocumentHtml(document)` binds a template to a supplied browser document, including detached documents without a window. `createDocumentEl(document)` provides the same document-bound behavior as an element factory for components whose tag name is selected dynamically. Both support nested child arrays, numeric text, boolean attributes, `textContent` and trusted `innerHTML`; null, undefined and false attributes are omitted. They keep document-local rendering independent of the global document.

`getElementBorderRadius(element, width, height)` resolves a circular corner radius from the element's computed pixel or percentage radii, clamped to its box. It uses the element's document and does not discover or cache DOM targets.

`ElementStyleLease` temporarily overrides named CSS properties on an explicit element. It preserves overlapping owners when they finish out of order, then restores the original inline values and priorities after the final lease ends. Pass CSS property names such as `user-select`; call `destroy()` when the interaction or component ends.

`getElementScale(element)` reads the element's transform scale. `copyCssCustomProperties(source, target, names)` copies an explicit list of computed custom properties, falling back to inline values for detached elements. Neither helper searches for application containers or copies unrelated styling.

`applyCssCustomProperties(element, values)` sets named CSS custom properties and removes entries whose value is null or undefined. Use it for permanent custom-property updates; use `ElementStyleLease` when the values are temporary and must restore what was there before.

`isEditableTarget(target)` recognizes form controls and contenteditable descendants without relying on global browser constructors. Controllers use it to leave text-editing keys with the editor.

`extractSvgPathIcon` parses caller-supplied SVG path data and dimensions. `appendSvgPathIcon` replaces a D3 group's children with normalized paths in a requested box. `roundedRectanglePath` creates path data from a rectangle and radius. `AnimatedSvgIcon` animates caller-defined SVG parts between named states and releases its transitions when destroyed. None of these utilities embeds an icon catalog.

`sanitizeSvgId` normalizes an identifier for SVG resource references. `flattenSvgPath` samples a single continuous path made of `M`, `L`, `H`, `V`, `C`, `Q` and `Z` commands, including relative coordinates and compact numeric syntax. Unsupported commands, multiple subpaths and incomplete coordinates throw. `getPathLength`, `getPointAtPathLength` and `isPointNearPath` operate on those sampled points without a DOM. Curves use fixed sampling, so lengths and hit tests are approximations.

`CssGradientRenderer` serializes typed native CSS linear and radial layers without changing their order, stops, units, or custom-property references. Components retain palette and layout ownership in their stylesheets. `FreeformGradientRenderer` samples colors and paints bitmaps. `SvgGradientRenderer` creates and animates SVG gradient definitions. `ShiftingGradientBackground` owns its renderer and observers unless the caller supplies a shared `ShiftingGradientRenderer`. Destroy backgrounds individually; destroy an explicitly shared renderer when its owner ends. Pattern loads are cancelled on disposal or replacement. Palettes and pattern artwork are caller data. Use `triggerAnimation()` for a single step or `triggerAnimation('sweep')` to rotate the anchors and blend adjacent colors in the same palette.

The gradient entrypoint also supplies six-digit hex normalization, RGB/HSL conversion, color mixing and bounded saturation/lightness adjustment. Invalid hex input uses the caller's fallback, or black when omitted. `svgToCssImageUrl` in the SVG entrypoint encodes caller-supplied artwork for a CSS background without embedding any icon definitions.

`@lixpi/ui-primitives/scrollbars` replaces native scrollbars with OverlayScrollbars overlays that look and behave the same on every browser and platform. `acquireDocumentScrollbars(document)` returns a lease; one controller serves each document and stops when the last lease is released. Applications started through the web client service factory hold a lease automatically. The controller discovers scroll containers the first time a pointer, wheel, focus or scroll event reaches them, so new UI needs no setup. The container itself becomes the viewport, so its layout and class contracts stay intact, and the library stylesheet is injected inside `@layer overlayscrollbars` so application rules always win over its defaults. The bar is 3px wide and appears only while the container scrolls or its thumb is dragged. Colors come from the theme's `scrollbar-track`, `scrollbar`, `scrollbar-hover` and `scrollbar-active` roles, falling back to the container's text color when no theme is loaded.

A container whose own CSS sets `scrollbar-width: none` keeps its hidden scrollbar and never gets an overlay. `data-scrollbars="off"` excludes a subtree. Inside editable content the editor owns every node, so containers there are skipped unless the nearest boundary is a `data-scrollbars="auto"` region whose NodeView ignores DOM mutations. Attaching re-appends a container's children once; the controller restores the selection and scroll offset afterwards. The scrollbars live in a zero-size `position: sticky` slot that is the container's first child. The browser pins the slot to the visible area, and a sticky offset never grows the scrollable area, so the scrollbars never add blank space below shrinking content. Engines disagree on where sticky insets start (WebKit counts from the scrollport edge, Chromium from inside the container's padding), so the controller measures where the slot actually sits and places the scrollbars from that offset. The first OverlayScrollbars call measures the browser by focusing a hidden probe scroller; discovery ignores the events fired during its own pass, so that probe is never taken for a new container. The slot returns to the front when an application replaces or prepends children. Grid containers and flex containers that reverse or distribute their items keep the library's own placement, which moves the scrollbars with a transform. Scroll containers default to `overscroll-behavior: none`, which removes WebKit's rubber-band bounce and stops a finished scroll from continuing into the parent; a component that sets its own overscroll behavior keeps it. A `textarea` keeps its native scrollbar because OverlayScrollbars cannot host one. Chromium and WebKit hide native bars before a container is first reached; Firefox shows its native bar until then.

The `@lixpi/ui-primitives/styles/scrollbars` stylesheet holds the overlay theme and the native-bar hiding. The web client service factory's foundation stylesheet loads it.

```scss
@use '@lixpi/ui-primitives/styles/transitions' as *;
```

The stylesheet exports hover, standard, pop-out, overlay visibility, panel slide, and click-feedback helpers. The animation module supplies matching JavaScript easing curves and CSS timing strings.

Run colocated tests through the repository's Docker runner:

```bash
docker compose --env-file .env.<stage> -f infrastructure/docker/utilities/code-quality/docker-compose.typescript-test-runner.yml --profile dev run --rm --no-deps -T lixpi-typescript-test-runner shared ui-primitives
```
