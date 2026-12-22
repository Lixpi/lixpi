# NATS subject registry

Dependency versions in `package.json` are generated from [the version registry](../../../dev-tools/versions-registry/README.md). Edit the central entry and synchronize before rebuilding a consuming service.

This package declares Lixpi endpoint metadata and subject permissions, and prepares signed runtime registrations from deployment configuration. API subscription creation uses the same declarations. The package does not run handlers, verify connecting clients or contact the broker.

Domain declarations live in `src/subjects/`. `src/contracts.ts` assembles and validates the selected groups, `src/types.ts` defines their shared shape, and `src/service-permissions.ts` declares service allowlists. Keep the assembly and permission machinery separate from the subject declaration files.

## Subjects and permissions

`@lixpi/constants` owns subject names and wire values. Each endpoint uses `NATS_SUBJECTS` for its subject and `getNatsSubjectPath()` for its ID. Never copy either into a separate string declaration.

An endpoint declares `type`, `payloadType`, an optional queue, and required `permissions`. Permission directions describe the connecting user: `pub` permits sending to a subject, and `sub` permits receiving from it. `permissions: 'none'` explicitly keeps an endpoint private. Empty allowlists also grant nothing. A registered handler does not imply user access.

`activeContractGroups` explicitly selects endpoint groups and their order. `permissionTemplates` collects their grants plus `portalPermissions`, which has no corresponding API handler. User placeholders remain unresolved here; the auth resolver substitutes the verified identity and adds its scoped reply inbox. Per-resource authorization remains in API handlers.

`@lixpi/nats-subject-registry/service-permissions` exports `builtInPermissions` for API, workers, backup, operator, model registry, and NEX identities. These are complete service allowlists. Auth composition attaches configured public keys and application accounts to them.

## API subscriptions

The workspace composition requests require a signed registration that includes both new subjects. The API resolves exact pins for authorized readers and sends management requests to one replica in the `workspaceCompositionWrites` queue. The registry checks entry permissions again when it commits a change.

API domain files call `createNatsSubscriptions()` with their group name and handlers keyed by `getNatsSubjectPath()`. The factory attaches the shared metadata and rejects missing or extra handlers. The API composition checks that all active groups are supplied with matching subjects, formats, queues, and interaction kinds.

The workspace group includes authenticated navigation snapshot and autosave requests. Navigation writes use the `workspaceNavigationWrites` queue so one API replica handles each request. Queue metadata changes the diagnostic policy digest but does not change the signed subject grants or registration version; deploy the same queue declaration to all API replicas. An old replica with a plain subscription still receives its own copy until replaced. The API validates organization and workspace access, document identities, expected revision, and explicit creation/deletion sets before publishing a saved document. The endpoint permission grants only the ability to send the request; it does not grant access to any workspace. The new navigation subjects require a regenerated signed declaration alongside their API and browser release.

The workspace group declares `workspace.agentConfiguration.get`, `.update`, `.decide` and `.cancel`. The three mutations share the `workspaceAgentConfigurationWrites` queue. The API checks workspace access and the expected configuration revision on mutations. Include these subjects in the signed registration for the corresponding API and browser release.

The workspace group also declares `workspace.canvas.collaborate`, handled by one API replica per request. It grants browser subscriptions only to `workspace.canvas.events.{userIdToken}`. The browser may request collaboration operations and receive events addressed to its verified identity. The API service alone publishes those events and uses `workspace.canvas.internalPresence` to exchange transient presence and routing invalidations between replicas. Workspace access is checked independently of these broker grants.

The user group declares six `user.modelProfiles.*` requests for listing, reading, creating, updating and deleting account model profiles and for moving the account default. Each grants the browser only its own request subject. They share the `userModelProfiles` queue so one API replica handles each request. The API scopes every request to the verified user's own records. These subjects require a regenerated signed declaration alongside their API and browser release.

The conversation group declares `conversation.session.command` for session commands, `conversation.session.status` for lifecycle and recovery, and `conversation.session.participants`, `conversation.session.activity` and `conversation.session.reports` for paginated reads. Each grants the browser only its own request subject and the user-scoped conversation status events. The API checks workspace access and that the conversation belongs to that workspace on every request. These subjects require a regenerated signed declaration alongside their API release.

To add an endpoint, declare its subject in constants, add its metadata and explicit permissions to the appropriate contract group, and supply its API handler. Add a new group to the explicit composition when needed. Review service permissions separately: user grants do not define the API's internal requests or storage access.

## Signing and applying declarations

Contract assembly rejects duplicate IDs or subjects, missing permission declarations, invalid subject patterns, unknown placeholders and explicit user inbox templates. `policy.ts` exports schema 3 and a digest for application diagnostics. These are application declarations; internal broker transport subjects and peer grants live in Go.

`registration.ts` binds service public keys and browser issuer settings to those permissions. A local registration signs a browser profile for both LocalAuth0 and the configured Auth0 tenant, so `MOCK_AUTH0` alone chooses which one the API trusts and switching it never requires a new signature. Deployed registrations sign only the tenant. It adds the application's scoped inbox templates and expresses empty permission directions as explicit deny-all grants. `registrationEnvironment()` signs the manifest with a deployment-owned account NKey. Reusing identical declarations preserves the application version; changing them increments it. An existing payload with a mismatched signature is rejected.

The [environment setup container](../../../dev-tools/config-utils/README.md) writes the signed manifest and trusted public authority configuration. It keeps `NATS_REGISTRATION_AUTHORITY_SEED` in deployment configuration. The API receives `NATS_APPLICATION_REGISTRATION` and `NATS_REGISTRATION_PASSWORD`, submits the approved bytes at startup, then connects using its own service credential. The broker verifies and persists registrations in protected native JetStream KV. It does not import or build this TypeScript package.

`ACCOUNT_ADMISSION_ENABLED=true` adds the private account-admission subject, structured claim name and `ACCOUNT_ADMISSION_STREAM` to the signed browser profile. The API's grants allow the private responder; browser permissions exclude both admission and account-change subjects. This flag belongs to the coordinated hosted-signup release and defaults to false. Enable it only with the matching API, broker, provisioning service, control stream and Auth0 Action configured together.

After changing a subject grant, regenerate the signed declaration and restart the API with it. An endpoint handler change alone does not update broker permissions. Keep the manifest with the matching application release; old replicas cannot overwrite a newer registration. The [runtime registration protocol](../../../services/nats/documentation/CONFIGURATION.md#registration-protocol) also accepts independently signed declarations for other applications.

Tests assert public/private access, event-only grants, user-scoped events, queue metadata, portal extensions, constant-derived IDs, and invalid declarations directly. Run the package through the [shared Docker test runner](../../../documentation/code-quality/testing/TYPESCRIPT.md):

```bash
docker compose --env-file .env.<stage> -f infrastructure/docker/utilities/code-quality/docker-compose.typescript-test-runner.yml --profile dev run --rm --no-deps -T lixpi-typescript-test-runner shared nats-subject-registry
```

See [Authentication](../../../documentation/platform/AUTHENTICATION.md) for credential verification, accounts, and request authorization. The [NATS service architecture](../../../services/nats/documentation/ARCHITECTURE.md) explains signed runtime declarations, authoritative reads and revision checks during peer admission.

### Agent runner enrollment

The configuration save workflow reads `NATS_AGENT_RUNNER_ENROLLMENTS` as a JSON array. Each entry specifies a unique runner ID and public user NKey, its location, and the profile IDs the deployment allows it to advertise. A customer runner also requires its customer ID. The signed declaration permits that identity to publish registration requests, receive controls on its own subject, and receive replies on its own inbox prefix. The runner keeps its private seed. Each hosted instance needs its own enrolled identity.

A customer enrollment can allow `direct-terminal`, `claude-customer-sign-in` and `codex-customer-sign-in` independently. The subscription-backed profile must also appear in the enrolled profile IDs. [Customer runner Settings](../../../services/harness/runner/README.md#codex-settings-profiles)

Participant delivery and execution use `conversation.participant.<runner-token>.<instance-token>.deliver` and `conversation.participant.<runner-token>.<instance-token>.execution`. The runner token is the UTF-8 runner ID encoded as hex. The API resolves the instance through a current binding for the authorized workspace, conversation and session generation. Runner identities cannot use Synadia's standard `agents.*` or shared `$SRV.*` discovery subjects. The opt-in test runs those subjects on an isolated NATS account with no exports to the product account. [Managed Codex scope proof](../../../documentation/code-quality/testing/TYPESCRIPT.md#synadia-managed-codex-proof)

The `built-in-agent` capability grants a runner its own `conversation.internal.graph.<runner-token>` subjects. The API dispatches work and authorizes callbacks there. The runner publishes attempt callbacks, outcomes and exit receipts under its own scope. The signer accepts this capability for Lixpi-hosted runners and for the customer runner selected by `AGENT_NATIVE_SANDBOX_RUNNER_ID` in a local deployment. The grant excludes browsers and other customer runners. [Runner configuration](../../../services/harness/runner/README.md#configuring-a-runner)
