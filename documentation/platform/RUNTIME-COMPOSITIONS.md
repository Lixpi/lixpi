---
title: Runtime compositions
description: Publish pinned interfaces, configure execution targets and verify a restored installation.
---

# Runtime compositions

A composition defines what a view displays, which data it accepts and which operations it can request. Publishing assigns an immutable revision. A saved view keeps the entry ID, revision, configuration and optional deployment ID. Two views can show one running service. Duplicating or removing either view leaves the service and its charges unchanged.

The [shape library](../../packages/lixpi/svg-shapes-library/docs/LIBRARY.md) serves the built-in blocks and describes the manifest and SDK. The [Canvas package](../../packages/lixpi/canvas-components/README.md) hosts views and previews. The [Workspace Canvas capability](../../packages/lixpi/capability-system/README.md) owns agent actions, approvals and workload control. The [API](../../services/api/README.md) supplies persistence, verified callers and deployment connections.

## Author and share an entry

Choose a lowercase ID such as `workshop/inventory`. The bundled catalog reserves the publishers `lixpi` and `examples`. See the [service card](../../packages/lixpi/svg-shapes-library/library/compositions/revisions/lixpi/service-card/1.json) for a complete manifest with configuration fields, artwork and a preview.

1. Save a private draft with its base revision, configuration fields, logical ports, exact dependency pins and synthetic examples. Start a new entry at base revision zero. Each draft edit needs the version returned by the previous write.
2. Resolve dependencies and test the examples. The authoring test materializes native elements with fixture data. Custom code requires separate frame and behavior tests. Supply the declared source, bundles, documentation and artwork with sizes, digests, origins and rights. Register secret references only.
3. Publish the exact reviewed draft. The registry checks its base, audience and dependencies before exposing the new record. Existing views and workloads stay pinned. To correct a defect, reproduce it with an example, branch a new draft from the published revision, retest and publish.
4. Review the entire retained history before widening or restricting visibility. A change affects every published revision. Public readers can download the files, including source code. Revoking access cannot recall copies. Each dependency has its own permissions.
5. Select a compatible revision explicitly when upgrading. A missing pin retains the saved configuration and edges. Choose an exact replacement and validate its configuration and all bindings before saving a repair. A stopped service cannot switch revisions if a retained mount would disappear, become temporary or change path or access mode. Resolve the data migration separately, even if no view currently uses the service.

The workspace owner controls agent approvals in the Agents overview. **Ask for approval** is the default. **Approve for me** uses an independent read-only reviewer when available. Missing original instructions, incomplete evidence, an unavailable reviewer or a timeout require human review. An external participant without an authorized reviewer falls back to a human. **Full access** still checks current grants. Agent requests to publish or change access use the workspace policy and a conditional database write. A proposal that cannot fit in the native approval record must be reduced or reviewed through a supported path. The server rejects oversized approvals.

## Preview and execution

In the documentation, open **Building Blocks** and choose **Browse blocks**. The gallery and workspace agents search the same registry. Signed-out readers see built-in and public blocks. Sign in to browse published blocks from all accessible workspaces and every organization you belong to. Drafts stay private to the people who can work on them. Each view on the canvas keeps its saved revision, configuration and connections.

**Make global** shares an agent-created block with everyone in the organization that owns its workspace. A user with permission to change access reviews the organization and revision count before confirming. Sharing covers the published history, revision files and future publications. The entry keeps its ID and source workspace. The API checks permissions again, rejects stale confirmations and blocks changes that would break existing references or expose private dependencies.

The gallery uses `/api/public/compositions` for anonymous reads and `/api/compositions` for signed-in readers. The API checks access on every read, including revision files. Register the [workspace subjects](../../packages/lixpi/nats-subject-registry/README.md) for authenticated delivery. Previewing a manifest never allocates compute or authorizes data movement. An operation needs an authorized deployment or external connection. A transfer separately identifies the source revision, selected data, destination and purpose.

The Web UI loads chart templates when it draws a chart that names one. A production build is static files, so it reads them from the API at `/api/public/shape-library/`, and the desktop app does the same because it opens that build. The API answers with `CHART_REGISTRY_UNAVAILABLE` until `COMPOSITION_CATALOG_URL` points to a registry it can reach. In development the Vite server proxies `/shape-library/compositions/charts/` to the asset container. A host page can set `window.LIXPI_SHAPES_BASE_URL` before the application starts to use another registry.

A backend entry declares a digest-pinned `runtime.json` artifact with `schemaVersion` 1, `workloads` and `externalOperations`. Each workload uses the [runtime contract](../../packages/lixpi/capability-system/src/capabilities/workspace-canvas/backend/runtime/runtime-contracts.ts). Its identity, lifecycle, operations, architectures and image digest or source commit must match the manifest. An isolated source build records the recipe, lockfile digest and dedicated execution boundary. A service requires a health check. Persistent mounts survive stops and compute suspension. A job releases temporary resources when it finishes.

## Provision the execution host

The API's [runtime client](../../services/api/src/services/composition-runtime-host.ts) connects to a private [HTTPS broker](../../services/composition-runtime/server.py). The [execution profiles](../../infrastructure/docker/utilities/composition-runtime/docker-compose.composition-runtime.yml) run separately from the application stack. The KubeVirt driver is a candidate for qualification. Keep real workloads disabled until you have validated the isolation, credentials, image retention, storage, metering, billing and recovery controls on the intended fleet. Configure the OCI namespace and retention proof as described in the [API guide](../../services/api/README.md).

| Setting | Operator responsibility |
| --- | --- |
| `COMPOSITION_CATALOG_URL` | Set the trusted bundled registry origin reachable from the API. The Docker development default is `http://lixpi-svg-shapes:3004/`. Chart templates and examples always come from this origin, including when a catalog organization is set. |
| `COMPOSITION_CATALOG_ORGANIZATION_ID` | Set only for an authorized catalog installation. Maintenance imports all reserved published history and artifacts into this organization's storage and makes the installed examples public. The API then reads those pins exclusively from storage. Leave unset to read bundled entries directly. |
| `COMPOSITION_RUNTIME_HOST` | Supply a trusted HTTPS origin. Requests use fixed paths under `/v1/`. Redirects are rejected. |
| `COMPOSITION_RUNTIME_TOKEN_FILE` | Mount the runtime service credential read-only outside the checkout and provide its path inside the API container. Guests must never receive it. |
| `COMPOSITION_MAINTENANCE_INTERVAL_MS` | Set the recovery and cleanup interval in milliseconds, at least 1000. Enable it before launching a workload. |
| `COMPOSITION_LOW_BALANCE_MICROS` | Set the warning threshold in millionths of the billing currency. |
| `COMPOSITION_EXHAUSTION_GRACE_MS` | Choose how long confirmed exhaustion allows existing compute to run. A zero value suspends immediately. |

The execution service receives a server-derived principal and a typed payload by POST. Responses contain the same tenant and workspace IDs and a result. The [ports](../../packages/lixpi/capability-system/src/capabilities/workspace-canvas/backend/runtime/runtime-ports.ts) define authorization, independent credentials, target reservations, build provenance, idempotent start and stop, health, metering, external operations and transfer revocation. Require the operator's independent verifier to supply target evidence bound to the current identity generation and its expiry. Verify dedicated isolation, clean writable state, default-deny networking, startup time, metering, cost and every offered GPU model. Do not accept target self-attestation.

A confirmed depleted balance blocks paid starts immediately. The first confirmed event sets the grace deadline. A top-up can prevent suspension. A settlement outage blocks new paid starts while existing work continues to meter independently. Reconcile each durable receipt once after recovery. Keep stop, observation and settlement available during a rollback.

### Configure the private broker

The `broker` profile runs as UID 65534 on port 8443 without publishing host ports. Provision private routing to the API. Mount `COMPOSITION_BROKER_CONFIG` read-only at `/etc/lixpi` with `server.crt`, `server.key`, `api.token` and `workspaces.json`. Use an independent random ASCII token of at least 32 bytes and mount a copy into the API. Trust the server certificate's issuing authority there. Mount `COMPOSITION_BROKER_STATE` at `/state` on a separate persistent volume writable by the broker. Its `identity` file must match the configured `stateIdentity`. Preserve each tenant's SQLite file and journals during recovery. Never share that directory with a workload.

`workspaces.json` includes `stateIdentity` and a `workspaces` array with exactly one record per enabled pair of `tenantId` and `workspaceId` under `scope`. The [broker fixture](../../services/composition-runtime/test_broker.py) shows the structure with synthetic evidence. Never use the test grants, measurements or prices on live targets.

* Supply `grants` for each allowed `principalId`, `kind` and `action`, with `expiresAt` in Unix milliseconds. Use `where` for exact resource constraints and `permissions` for operations. The API separately checks workspace policy. Changing the broker configuration cannot grant a user access to a workspace.
* Supply independently verified `targets` and an `images` inventory with repository, SHA-256 digest, architectures and `retention` set to `until-explicit-release`. Each `vm.images` mapping binds an exact workload image to a qualified guest disk. Missing delivery stays pending. Limit external `connections` to approved HTTPS origins, methods and paths. Credentials stay in operator-mounted files.
* The [transfer service](../../services/composition-runtime/transfers.py) checks source and destination grants separately and copies only inventoried files into approved inboxes. Mount the source read-only. Use either a local destination root or the separately authorized remote inbox below.

The [local ledger](../../services/composition-runtime/billing.py) uses a configured payer, currency, initial balance in millionths, unique credit IDs and rates per resource unit per millisecond. See the [rate fixture](../../services/composition-runtime/test_billing.py) for fields. Use the same payer settings in all workspaces sharing that account. Reservations and credits are tenant-wide. Each receipt identifies the workspace that measured the interval. Retained volumes keep accruing storage charges after compute stops. Reconciliation is periodic, so reaching a limit can precede actual suspension. This ledger does not collect money or connect to hosted payments.

Optional top-level `billingNotifications` records identify a unique `tenantId` and `payerId`, an HTTPS `origin` and a `tokenFile` or client certificate and key. The broker retries delivery to `/v1/billing/notices` with the same idempotency key until the receiver returns JSON with `accepted` true and `deliveryId` equal to that key. Deduplicate at the receiver and route only to authorized payer contacts. Notices include the creation time and any suspension deadline. Without a receiver, notices stay in the journal. Verify receipt by an actual user before enabling paid workloads.

### Receive files on another machine

The optional `inbox` profile runs a [mutual TLS receiver](../../services/composition-runtime/remote_inbox.py) on port 8443. Set `COMPOSITION_INBOX_CONFIG` to a private directory containing `server.crt`, `server.key`, `broker-ca.crt` and `inbox.json`. Mount `COMPOSITION_INBOX_DATA` at `/inboxes` and provision an exclusive writable subdirectory per workspace. Keep received files separate from guest execution, boot disks and configuration.

Each record in `inbox.json` under `workspaces` supplies `scope`, a unique `clientCertificateSha256` list, an absolute `root` and an `imports` list. Each import grant needs an expiry in `expiresAt` and the exact approved `subject`, including source revision, subset, destination identity, purpose, byte count and inventory digest. The [transfer fixture](../../services/composition-runtime/test_remote_inbox.py) shows a transfer between two endpoints using different certificates.

On the sender, set the matching inbox's `remote` fields to `origin`, `caFile`, `certFile`, `keyFile` and `scratch`. Reserve private scratch space for a verified copy of the selected data. The receiver checks the broker certificate and grant before transfer, hashes the incoming files, then rechecks the grant before exposing the completed directory. A transfer ID identifies a retry. Revocation cannot recall already delivered files. Provision private routing and verify latency and storage limits with representative data sizes. The current transport has no partial-file resume.

### Connect a guest and relay

Use a dedicated namespace and scoped Kubernetes credentials per execution trust boundary. In `vm`, configure `apiOrigin`, `caFile`, `tokenFile`, `namespace`, `targetIds`, `architecture`, a digest-pinned `guestImage`, `vsock` set to true, `storageClass`, `volumeBytes` and approved `gpuDevices`. Each delivery in `vm.images` names the exact `image` and `guestImage` and a `mode` of `preloaded` or `archive`. Archive delivery also requires a pinned `archiveDisk` and the archive's hex `archiveSha256`.

Provision the [guest supervisor](../../services/composition-runtime/guest.py) inside the dedicated VM. Mount the command disk at `/run/lixpi-guest/LIXPICMD` read-only, the optional read-only `LIXPIIMAGE/image.oci.tar` beside it and approved persistent mounts under `LIXPIVOL0`, `LIXPIVOL1` and so on. The guest needs Podman, nsenter and, for archives, skopeo. It starts offline and serves the host over VSOCK port 4317. Services receive health checks and POST requests to `/operations/{operationId}` on the declared health port inside the guest. The candidate driver refuses workloads requiring outbound network access or guest secrets.

The `relay` profile mounts `COMPOSITION_RELAY_CONFIG` at `/etc/lixpi-relay`. Supply `server.crt`, `server.key`, `broker-ca.crt` and `relay.json`. Each relay workspace specifies its `scope`, unique client leaf certificate fingerprints in `clientCertificateSha256` (hex SHA-256 over DER), matching `vm` settings and `virtctl` with absolute `path`, verified `sha256` and `kubeconfig`. Restrict access to the required namespace and VSOCK subresource. Set the broker workspace's `relay` fields to `origin`, `certFile`, `keyFile` and `caFile`. Test certificate rotation, guest identity changes and lost acknowledgments before exposing operations.

Run local fixtures without allocating a target. The [HTTPS proof](../code-quality/testing/TYPESCRIPT.md#composition-runtime-https-proof) also checks the TypeScript client against the broker.

```sh
docker compose --env-file .env.development -f infrastructure/docker/utilities/composition-runtime/docker-compose.composition-runtime.yml --profile test run --rm --no-deps -T composition-runtime-test
```

### Build an approved source revision

The broker accepts a digest-pinned image or a source repository with an immutable commit, recipe path and lockfile digest. Provision separate `queue` and `exports` directories under the broker state volume. Set `COMPOSITION_BUILD_QUEUE` and `COMPOSITION_BUILD_EXPORTS` to those two absolute paths. The driver receives only the queue. The promotion process reads both directories without write access.

1. Set the workspace's `builder` to the qualified `generation`, `expiresAt`, `boundary` of `vm`, `isolated` true, `repositories` allowlist, `lockfilePath`, `retainedRepository`, `maxImageBytes`, `queueRoot` of `/state/queue` and `exportRoot` of `/state/exports`. A repeated request reuses its immutable [ticket](../../services/composition-runtime/build_queue.py). The build stays pending until the exact image has verified retention and a corresponding delivery disk.
2. The `builder` profile mounts `COMPOSITION_BUILD_CONFIG` at `/etc/lixpi-build-driver`. Each workspace in `driver.json` supplies its `scope`, the matching `builder`, scoped `virtctl` credentials and a separate `vm` namespace for disposable builds. Add qualified `architectures`, `timeoutSeconds`, `transferSeconds`, `maxFileBytes`, `maxSourceBytes` and `maxFiles` under `builder`. Supply VM `resources` in `cpuMillis`, `memoryBytes` and `ephemeralBytes`, a digest-pinned boot image and `sources` mapping each approved repository and commit to an immutable `sourceDisk`.
3. Prepare each source disk from a trusted repository mirror. Mount its bare repository at `/mnt/LIXPISRC/repository.git` and the command disk at `/etc/lixpi-build-guest`, both read-only. Install an offline BuildKit daemon with a private socket at `/run/buildkit/buildkitd.sock`, its base images, Git and buildctl in the disposable VM. Run the [build channel](../../services/composition-runtime/build_channel.py) there alongside [build_guest.py](../../services/composition-runtime/build_guest.py). The [driver](../../services/composition-runtime/build_driver.py) validates the bounded VSOCK response, ticket, image descriptors and archive digest before handing off the output. It removes the instance after completion or failure.
4. The `promotion` profile requires `COMPOSITION_PROMOTION_CONFIG` pointing to a trusted JSON file with the same `scope` and `builder`, plus `promotion.registryOrigin`, `promotion.repositoryPrefix` and `promotion.retentionUrl`. The repository path begins with the prefix followed by the tenant ID's SHA-256 hex digest and a slash. Provide separate registry and retention credentials under `COMPOSITION_OCI_REGISTRY_BEARER_TOKEN` and `COMPOSITION_OCI_RETENTION_TOKEN`. Size private scratch space for the full archive. The profile defaults to 96 MiB of temporary space.
5. Only after authorization to write to that registry, invoke the [promotion utility](../../services/composition-runtime/oci_promotion.py) with `--ticket-id` and the exact ticket digest. It uploads by digest to the configured registry. Exit code 2 means the independent retention proof is pending. Exit code 1 means the operation failed. On success verify the returned receipt, update the trusted image inventory and prepare a matching preloaded guest or archive disk. Never grant execution based on an upload alone.

## Qualify a Linux target

Run the utility on the intended Linux Docker host. It requires a usable KVM device for VM checks. The CUDA check needs an NVIDIA GPU, its driver and the Docker GPU runtime. The probes do not use a Docker socket or a privileged container. Each command runs independently.

```sh
docker compose --env-file .env.development -f infrastructure/docker/utilities/composition-qualification/docker-compose.composition-qualification.yml --profile kvm run --rm --no-deps -T composition-kvm
docker compose --env-file .env.development -f infrastructure/docker/utilities/composition-qualification/docker-compose.composition-qualification.yml --profile cuda run --rm --no-deps -T composition-cuda
docker compose --env-file .env.development -f infrastructure/docker/utilities/composition-qualification/docker-compose.composition-qualification.yml --profile guest-test run --rm --no-deps -T composition-guest-test
```

Set `COMPOSITION_QUALIFICATION_KERNEL` to the absolute path of a trusted native Linux kernel and `COMPOSITION_QUALIFICATION_KERNEL_SHA256` to its expected digest. The guest check builds a fixed initramfs and requires a fresh boot nonce before the guest exits.

```sh
docker compose --env-file .env.development -f infrastructure/docker/utilities/composition-qualification/docker-compose.composition-qualification.yml --profile guest run --build --rm --no-deps -T composition-guest
```

For a CUDA check inside a KVM guest, use a separate dedicated NVIDIA device already bound to `vfio-pci`. The device must occupy its own IOMMU group. The utility checks PCI identity, group membership and the VFIO safety setting. It never unbinds a host driver. A GPU reserved for passthrough will be unavailable to the host CUDA probe. Reserve 6 GiB of container memory and allow 5 GiB of locked memory for this check.

Use the same verified kernel settings as for the CPU boot. Set `COMPOSITION_QUALIFICATION_PCI` to the full PCI address, `COMPOSITION_QUALIFICATION_GROUP` to its numeric IOMMU group, `COMPOSITION_QUALIFICATION_GPU_INITRAMFS` to the trusted GPU initramfs path and `COMPOSITION_QUALIFICATION_GPU_SHA256` to its expected digest. This operator-supplied image needs matching NVIDIA modules, libcuda, Python and the [guest test](../../dev-tools/composition-qualification/guest-cuda.py) beside [probe.py](../../dev-tools/composition-qualification/probe.py). Its init process must mount proc, sysfs and devtmpfs, initialize the driver, run `python3 -B guest-cuda.py` on the serial console and power off. Use only trusted local fixtures. The guest has no network or writable host volume.

```sh
docker compose --env-file .env.development -f infrastructure/docker/utilities/composition-qualification/docker-compose.composition-qualification.yml --profile guest-gpu run --build --rm --no-deps -T composition-guest-gpu
```

The guest must report exactly one device and a successful 4 KiB transfer with the current boot nonce. Verify repeated allocation, device reset and reassignment, cross-tenant isolation, operation routing, performance under load and cost separately. Do not issue release evidence from the smoke test alone.

## Retention and recovery

Use persistent stores outside the repository. Provision the Compositions, Blobs and Blob References DynamoDB tables, the organization's JetStream Object Store, retained OCI manifests and layers, and separate workload volumes. Preserve their identities when changing a checkout or replacing containers. Stop writes at a known recovery point before taking coordinated snapshots. Preserve audience and grant records, exact dependency and consumer references, deletion markers, workload state, mount mappings, metering cursors, receipts and outstanding billing authorizations.

### Capture and verify an offline backup

The [recovery tool](../../dev-tools/composition-recovery/recovery.py) operates on quiesced filesystem copies and complete exports. Operators must pause writers and dispatch, capture provider snapshots where necessary and protect the backup volumes with encryption. Keep recovery keys outside the archive. For filesystems with extended attributes, hard links or special files, use a storage-native snapshot and recovery process. The portable copier refuses those files.

Set `COMPOSITION_RECOVERY_SOURCE`, `COMPOSITION_RECOVERY_ARCHIVES`, `COMPOSITION_RECOVERY_TARGETS` and `COMPOSITION_RECOVERY_CONTROLS` to four separate absolute directories outside the checkout. The container reads `/source` and `/controls` and writes only to `/archives` and `/targets`. The local suite exercises destructive cases on disposable fixtures.

```sh
docker compose --env-file .env.development -f infrastructure/docker/utilities/composition-recovery/docker-compose.composition-recovery.yml --profile test run --rm --no-deps -T composition-recovery-test
```

1. Put complete unfiltered DynamoDB AttributeValue scans under `/source/scans/<LOGICAL_TABLE>.json` for every table in [the inventory schema](../../dev-tools/composition-recovery/inventory.py). Combine all pages and counts. Put nonsecret deployment settings in `/source/configuration.json`. Stage a directory per store under `/source/stores/<id>`. Include DynamoDB, all JetStream members, raw Blob exports by bucket and object key, the OCI layout or registry storage, broker state and every retained workload volume.
2. Write `/source/capture.json` with `installationId`, `recoveryPoint`, `quiesced` true, `stores` with each store's ID, kind and physical identity, `blobExportStore`, `imageRepositories` mapping repositories to store IDs and `volumeBindings` mapping tenant, workspace, runtime and mount IDs to a store. The [capture fixture](../../dev-tools/composition-recovery/test_recovery.py) shows the exact fields. Independently record `/controls/identities.json` with `installationId` and a `stores` map from store ID to physical identity.
3. Use the Compose command below with the arguments in the table. Save the generated inventory as `/source/inventory.json` through the staging process. Preserve current access and deletion evidence independently as `/controls/fences.json`. Never regenerate current controls from a stale backup. Keep the printed snapshot digest in a separate trusted location.

```sh
docker compose --env-file .env.development -f infrastructure/docker/utilities/composition-recovery/docker-compose.composition-recovery.yml --profile recovery run --rm --no-deps -T composition-recovery inventory --source /source --capture /source/capture.json
```

| Command | Arguments after the service name |
| --- | --- |
| Export current controls | `inventory --source /source --capture /source/capture.json --emit fences` |
| Capture | `snapshot --source /source --archive /archives/point-1 --installation <id> --identities /controls/identities.json --fences /controls/fences.json` |
| Verify | `verify --archive /archives/point-1 --installation <id> --identities /controls/identities.json --fences /controls/fences.json --manifest-sha256 <digest>` |
| Restore to a new directory | `restore --target /targets/point-1 --archive /archives/point-1 --installation <id> --identities /controls/identities.json --fences /controls/fences.json --manifest-sha256 <digest>` |
| Reconcile fresh exports | `reconcile --observed /source --target /targets/point-1 --archive /archives/point-1 --installation <id> --identities /controls/identities.json --fences /controls/fences.json --manifest-sha256 <digest>` |

Restore into an isolated installation with outbound billing and production dispatch disabled. Re-export the recovered stores into a fresh source directory, generate a new inventory there and run reconciliation. Verify the recovered inventory with the [release checker](../../packages/lixpi/svg-shapes-library/src/composition-release.ts). Compare digests, reference counts, pins, architecture support, SDK compatibility, deployment bindings, permissions and deletion markers. An unexpected empty store, missing artifact or mixed recovery point blocks activation. Reconnect readers first and check previously saved views and fixtures. Recover a missing store from the matching backup before enabling mutations. Never advance a pin automatically. If an upgrade fails, restore compatible readers and indexes while preserving newer access restrictions, deletion markers and running workload records.

### Prune an entry

No automatic pruning occurs. Inspect the preview for direct and indirect references, logical bytes, possible reclamation and unknown consumers. Explicit force deletion can break ordinary references. A deployment conflict or unknown runtime state blocks deletion in every approval mode. Show the user the affected instances and consequences. Wait for the user to cancel, resolve the dependencies or authorize destruction of named instances. Stopping a service retains its data and its revision reference. Recheck the impact after resolving dependencies. The cleanup worker resumes interrupted deletion without republishing deleted revisions.
