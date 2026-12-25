# SVG shapes library

`@lixpi/svg-shapes-library` supplies a small runtime client and a separately published SVG collection. Importing the client performs no requests and imports no artwork or catalog data. Each shape has a stable domain/provider/collection/name identifier, source attribution, original source path and content hash. Lixpi-owned shapes use `ownership: "lixpi"`; third-party collections retain their own attribution and terms.

## Resolve a shape at runtime

```typescript
import { ShapeRegistryClient } from '@lixpi/svg-shapes-library'

const registry = new ShapeRegistryClient({ baseUrl: assetEndpoint })
const shape = await registry.resolve(pageNode.shapeId, abortSignal)
image.src = registry.assetUrl(shape)
image.alt = shape.name
```

`pageNode.shapeId` can come from a user-defined page. Resolution reads one metadata record, then the image element requests only that SVG. Asset paths use readable names nested by domain, provider, collection and source variant. For example, the NATS logo is `assets/messaging/synadia/logos/nats.svg`. SHA-256 values remain inside metadata for integrity checks; they are never filenames.

Use SVGs as `<img>` or SVG `<image>` sources. Do not inject third-party SVG markup into the page DOM. The endpoint also serves a restrictive Content Security Policy for direct navigation.

## Browse without downloading the library

AWS General resources use one record for each monochrome shape. The record lists the original source variants and carries `fillControlled: true`. Call `registry.paintedSvg(record, document, size, fill)` to create the SVG when its preview enters view. The default fill is `currentColor`. Set the returned element's `fill` attribute to recolor it later. The shared renderer in `@lixpi/svg-primitives/paint` uses the artwork's alpha mask to preserve its transparent details. Full-color shapes use their original artwork URL.

Call `catalog()` when opening a shape picker. The catalog contains collection metadata and page URLs, never SVG content or every shape record. `page(collection, index)` fetches at most 64 records. Display one page at a time and load previews only when visible. Both methods and `resolve()` accept an AbortSignal; clients should cancel requests when their page is destroyed or selection changes. No in-memory cache grows with the full collection.

## Source and publication layout

- `src/`: browser client, contracts and separately exported Node publisher.
- `scripts/`: Docker-run import and HTTP server entry points.
- `library/assets/<domain>/<provider>/<collection>/<shape>.svg`: published SVG files in readable nested directories. Collection paths can include categories and size variants.
- `library/registry/shapes/<id>.json`: individually addressable current metadata, including provenance.
- `library/registry/collections/<domain>/<provider>/<collection>/page-1.json`: bounded, readable collection pages.
- `library/catalog.json`: current collection directory, published last.

The client export does not reference `library/`, Node code or scripts. Do not add an asset barrel, `import.meta.glob`, sprite containing all shapes, or copy the library into an application's public directory. Applications build independently of the library. The asset container mounts the library at runtime, so additions require no image rebuild or application compilation.

## Import SVGs

Run the importer inside Docker, with the source mounted read-only and the destination package writable. The repository's documentation image already supplies the configured Node runtime:

```sh
docker run --rm -v /Users/shallbee/Code/lixpi/packages/lixpi/svg-shapes-library:/package -v '/Users/shallbee/Code/AWS icons:/source:ro' --entrypoint node lixpi/documentation /package/scripts/import-svg.ts /source /package/library cloud aws third-party 'AWS Architecture Icons; supplied AWS collection'
```

Arguments are source directory, library directory, domain, provider, ownership and attribution. The importer recursively includes every `.svg`, retains source variants, rejects normalized-name collisions and crops framed AWS category SVGs to the colored tile. The published hash and byte count describe the cropped file. Source folders define collection hierarchy; dated release suffixes on the top-level collection folder are excluded from stable identifiers. Check source provenance and distribution rights before publishing third-party collections; importing does not relicense artwork.

The supplied NATS artwork retains its embedded Streamline attribution. Its registry record identifies Synadia as the provider and Streamline as the artwork source.

Publish assets first, individual records and collection pages second, and `catalog.json` last. Local writes replace files atomically. For object storage/CDN, upload the same readable layout with `image/svg+xml` for artwork and `application/json` for metadata. Use ETags and `Cache-Control: public, no-cache`: browsers retain bytes and revalidate, receiving a body-free 304 response when content is unchanged. This permits updates at readable URLs without stale immutable caches. Shape references resolve the current artwork; this contract does not archive prior revisions. Concurrent publishers require serialization by the publishing workflow. Browsers need GET access and CORS when the asset endpoint is on another origin. Keep the restrictive SVG response policy from the local server on the hosted endpoint.

## Local delivery

The dev console exposes `lixpi-svg-shapes` through the application stack. Documentation depends on it and proxies `/shape-library/` to the asset container. The standalone endpoint listens on `http://localhost:3004/`. Production documentation deployments must route `/shape-library/` to the published library or inject a runtime endpoint through `window.LIXPI_SHAPES_BASE_URL` before mounting the application. This value is runtime configuration, not a Vite build variable.

The asset service streams requested files from disk and performs no startup scan. Library size affects storage and publication volume, not application bundle size or server startup memory. The publisher scans metadata during publication; it does not read all SVGs into memory at once. Global full-text search is not part of the static contract: the browser searches collection names and filters the current metadata page without secretly downloading every collection.

## Runtime compositions

The [model inspector](../library/compositions/revisions/examples/model-inspector/1.json) accepts the training workflow's `model/revision` output. This pair exercises a typed connection without starting a job. The inspector's example provides a sample revision for the preview.

Compositions use the same discovery service with independent manifest and SDK versions. A canvas reference saves an entry ID and its immutable revision, configuration and optional deployment ID. `searchCompositions` returns bounded summary pages. `compositionHistory` retrieves retained revision identities and hashes, and `resolveComposition` resolves the saved revision and its dependencies. Consumers can load the manifest and example without executing a job or service.

The public bundled collection uses `library/compositions/revisions/<publisher>/<entry>/<revision>.json`. Its local publisher validates the manifests, exact dependencies and artifact hashes before updating the history and discovery index. It rejects changes to already published revision bytes. The bundled collection includes `lixpi/service-card@1` for architecture diagrams, `examples/training-workflow@1` for a fixture with typed ports, charts and infrastructure operation contracts, and `examples/interactive-counter@1` for an interface written in TypeScript and bundled with D3 selection and the guest SDK. Adding another validated composition to the collection requires no consumer package edits. Run the publisher within a Docker container against the mounted library:

```sh
docker run --rm -v "$PWD/packages/lixpi/svg-shapes-library:/package" --entrypoint node lixpi/documentation /package/scripts/publish-compositions.ts /package/library
```

The [service card manifest](../library/compositions/revisions/lixpi/service-card/1.json) is the only definition of that card. It requires a `title` and accepts an optional `subtitle` and `icon` for the header. Use `description` for a short explanation and `metadata` for extra labeled facts in the body. `detail` adds context to the accessible description, and `appearance` changes artwork size, typography and colors. Consumers render it with the generic [composition node](../../canvas-components/README.md#composition-nodes) and supply their own placement.

The public bundled collection is separate from authenticated user-owned publication, where the API allocates revisions and checks audience, approved changes and dependencies. A public preview grants no permission to execute a declared operation.

The interactive counter is prebuilt. Its source is retained alongside its immutable bundle. To reproduce the fixture locally, use the documentation image with the existing Vite and D3 selection dependencies:

```sh
docker run --rm -v "$PWD/packages/lixpi/svg-shapes-library:/repo/packages/lixpi/svg-shapes-library" -v "$PWD/packages/lixpi/canvas-components:/repo/packages/lixpi/canvas-components:ro" --entrypoint node lixpi/documentation /repo/packages/lixpi/svg-shapes-library/scripts/build-counter-fixture.ts /repo/packages/lixpi/svg-shapes-library/library /usr/src/service
```

The script refuses to replace the existing revision if the build or source bytes differ. Build a new revision for a changed interface. The public endpoint serves declared source files as plain text and bundled module artifacts as bytes. The client verifies the artifact against the manifest hash before loading it.

## Chart templates and examples

The registry also holds the chart templates and examples used by documentation, editors and agents. Applications read them through `ChartRegistryClient` from [`@lixpi/constants`](../../constants/README.md), so publishing a chart needs no application build. The data is under `library/compositions/charts/`:

- `index.json` lists the latest revision of every template and example with a short summary and search keywords.
- `templates/<id>/<revision>.json` and `examples/<id>/<revision>.json` each hold one full definition.
- `digests.json` records the hash of every published revision. Only the publisher uses it, and the server does not expose it.

A chart can save the template ID and revision it was made with, so a published revision must never change or disappear. The publisher compares each one with its recorded hash and stops if it differs or is missing. The server lets browsers keep revisions permanently and makes them revalidate the index.

Searches read only the index, so the publisher derives `keywords` for each entry from its description and use cases. It skips common words and words the summary already contains, and limits the length to keep the index small. Do not write `keywords` in a definition, because the publisher rejects them there. Publishing again adds them to an index that has none and leaves the revisions unchanged.

To add a template, create `library/compositions/charts/templates/<id>/1.json`. This example gives the existing line chart its own colors and rounded lines:

```json
{
    "id": "brand-trend",
    "revision": 1,
    "kind": "line",
    "name": "Brand trend",
    "description": "A line chart in the brand colors.",
    "data": "An ordered label or date followed by one or more numeric series. Use null for gaps.",
    "sample": {
        "kind": "line",
        "title": "Orders by month",
        "columns": ["Month", "Orders"],
        "rows": [["Jan", 23], ["Feb", 35]]
    },
    "instructions": "Draw a line chart of orders by month in the brand colors.",
    "useCases": ["Show a trend in a branded report."],
    "interpretation": "Follow the line from left to right.",
    "style": {
        "colors": ["#0057b8", "#f2a900"],
        "smooth": true,
        "showSymbol": false
    }
}
```

`kind` must be one the renderer already supports, and the sample must be valid for that kind. A new kind needs renderer code first. `style` accepts only hex colors and the two switches shown. Definitions contain data only, and the publisher rejects unknown fields, so they cannot carry renderer options, markup or code. To change a published definition, copy it to the next revision number and edit the copy.

Publish the added files from the repository root:

```sh
docker run --rm -v "$PWD/packages/lixpi/svg-shapes-library:/repo/packages/lixpi/svg-shapes-library" -v "$PWD/packages/lixpi/constants:/repo/packages/lixpi/constants:ro" --entrypoint node lixpi/documentation /repo/packages/lixpi/svg-shapes-library/scripts/publish-charts.ts /repo/packages/lixpi/svg-shapes-library/library
```

The built-in templates and the Apache examples are generated from `packages/lixpi/constants/ts/chart-example-details/` and `services/documentation/src/charts/guidance.ts`. Run the generator after changing either source. It writes a new revision only for content that has never been published, keeps separately authored templates, and then publishes:

```sh
docker run --rm -v "$PWD/packages/lixpi/svg-shapes-library:/repo/packages/lixpi/svg-shapes-library" -v "$PWD/packages/lixpi/constants:/repo/packages/lixpi/constants:ro" -v "$PWD/services/documentation:/repo/services/documentation:ro" --entrypoint node lixpi/documentation /repo/packages/lixpi/svg-shapes-library/scripts/generate-charts.ts /repo/packages/lixpi/svg-shapes-library/library
```

Commit the definitions, `digests.json` and `index.json` together. When uploading them to a hosted registry, send the index last so that it never lists a revision that is not there yet. An example dropped from the source stays published until its removal is handled deliberately, because the publisher does not delete revisions.

## Release recovery checks

Keep an inventory outside the checkout identifying the deployment, database, Blob store, OCI registry and workload volume identities. Record a consistent recovery point, the manifest data and exact revision digests, deletion markers, independently verified Blob hashes and their references, OCI digest and architecture coverage, permission digests, saved view and connection state digests, and deployment identity and volume state. Collect the same inventory from the actual stores before reopening an installation restored or attached to a new checkout. A matching Docker volume name is insufficient evidence of a matching store.

`evaluateCompositionRelease` from `@lixpi/svg-shapes-library/composition-release` accepts the earlier inventory, observed inventory and the candidate host contract from `createCompositionHost` in `@lixpi/svg-shapes-library/composition-compatibility`. Supply `restoreIdentities` only after deliberately provisioning an isolated restore, and `knownDeletions` from deletion records newer than the backup so restored content cannot resurrect those pins. Use `targetArchitectures` from verified execution targets. The report marks each pin compatible, incompatible or unverified and identifies active pins that block release. A failed check leaves the original pin intact. Repair the store or return to a compatible host and repeat verification.

The utility compares evidence from inventory collectors. It does not snapshot storage, inspect actual OCI layers, verify database backup integrity or provision a workload. Before activation, operators must collect that evidence from the real restored stores and verify isolated fixture operations. Keep writes, cleanup and automatic starts disabled during reconciliation. Use the recovery and rollback requirements in the [runtime compositions plan](../../../../documentation/memory/RUNTIME-COMPOSITIONS.md).

## Verification

Run package tests through the shared Docker test runner:

```sh
docker compose --env-file .env.<stage> -f infrastructure/docker/utilities/code-quality/docker-compose.typescript-test-runner.yml --profile dev run --rm --no-deps -T lixpi-typescript-test-runner shared svg-shapes-library
```

The import audit runs when `SVG_IMPORT_AUDIT_SOURCE` and `SVG_IMPORT_AUDIT_LIBRARY` point to read-only mounted source and library directories inside the runner. It compares the complete AWS source file list, every SVG byte, integrity hashes and readable asset paths. The documentation test configuration also runs package tests and a simulated-DOM test for visible-preview loading and teardown. No browser is required.
