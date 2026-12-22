---
title: TypeScript Testing
description: Shared TypeScript test commands, infrastructure, and test-writing conventions.
---

# TypeScript Testing

This guide owns TypeScript testing across services and shared packages. A service does not get another testing guide just to repeat its domain name, Vitest environment, or runner command.

Read the [`code-quality` skill](${LIXPI_REPOSITORY_PATH}/skills/code-quality/SKILL.md) first. Its `CODING_AGENTS_TEST_EXECUTION_MODE` rule controls writing, modifying, and running tests. `true` and `auto` permit relevant test changes without a separate request; `false` requires explicit authorization. Formatting and lint checks follow the independent `CODING_AGENTS_TEST_LINTER_MODE` value.

## Test Runner Container

All TypeScript service and package tests run inside `lixpi-typescript-test-runner`, defined in `infrastructure/docker/utilities/code-quality/docker-compose.typescript-test-runner.yml` and included by `infrastructure/docker/utilities/code-quality/docker-compose.typescript-test-runner.yml`. Application containers do not ship a test runner. The reusable service definition lives in `dev-tools/code-quality/runner-compose/typescript-test.base.yml`; the runner's Compose file in `infrastructure/docker/` extends it and supplies the main repository's workspace mounts and cache volumes. [Code Quality Runners](../../../dev-tools/code-quality/README.md) explains how another repository supplies its own workspace mounts.

The test runner is invoked as a one-shot `docker compose run --rm` command. Each invocation gets the current Compose configuration and a generated container name, so concurrent runs do not collide.

Every `docker compose` command names its configuration with `--env-file .env.<stage>`. There is no default environment file, so a command without one runs with its variables unset. Replace `.env.<stage>` below with one of your `.env.*` files.

Every invocation runs `pnpm install` before the test command, but this is normally fast, not a full reinstall: a shared `typescript-test-runner-pnpm-store` volume caches downloaded package content, and a `typescript-test-runner-node-modules-*` volume per workspace directory (domain root plus each bind-mounted `packages/lixpi/*` member) persists the linked `node_modules` output across runs, so `pnpm install` is normally an incremental no-op ("Already up to date") rather than a from-scratch install. Both volume groups are declared in `infrastructure/docker/utilities/code-quality/docker-compose.typescript-test-runner.yml`.

If the cache is corrupt or keeps a stale workspace link after a dependency rename or removal, wipe it with `./dev-tools/code-quality/typescript-test-runner/nuke-cache.sh`. The next run performs a clean install. Routine dependency changes do not need this because each invocation reconciles `node_modules` against the lockfile.

Each service uses its own `package.json`, `pnpm-workspace.yaml`, and `vitest.config.ts`. The workspace manifest is mounted read-only in a staging directory and copied into the disposable workspace before `pnpm install`, so pnpm can record dependency build decisions without trying to replace a bind mount. The runner does not duplicate service configuration. Shared packages use the same copy-before-install pattern with `packages/lixpi/pnpm-workspace.yaml` so `workspace:*` dependencies resolve.

Use the same command for every configured service. The optional test path is relative to that service:

```bash
docker compose --env-file .env.<stage> -f infrastructure/docker/utilities/code-quality/docker-compose.typescript-test-runner.yml --profile dev run --rm --no-deps -T lixpi-typescript-test-runner <domain> [test-path]
```

Every ordinary mounted workspace is runnable without adding its name to the dispatcher. Its adapter mounts `package.json`, test configuration, and source under `/usr/src/service/<workspace>`, and stages an optional workspace manifest at `/usr/src/service/workspace-manifests/<workspace>/pnpm-workspace.yaml`. Workspace names are restricted to lowercase letters, digits, and internal hyphens. The adapter also owns the named `node_modules` volumes for its mounted workspace members.

`init-config`, `infrastructure`, `shared`, and `all` remain specialized main-repository domains. `init-config` runs the environment wizard's editor and prompt-flow tests against synthetic configuration contents. It copies the setup sources into the disposable container before installing dependencies. `all` runs service and shared-package suites; invoke `init-config` separately.

The `agent-runner` domain exercises launch reservations, lease expiry, container policy and scoped control against an isolated fake engine. It requires no container-engine control socket.

The `agent-lixpi` domain runs the built-in agent graph, provider transport and media execution tests from `services/harness/agents/lixpi`. Use the `agent-runner` domain for the Claude Code and Codex adapters that the runner hosts.

#### Built-in private sandbox Docker proof

Run this only on a test Docker daemon with no existing Lixpi sandbox containers. Load the runner controller image and a digest-pinned Alpine Node image in advance. From the repository root, replace the image digest and controller tag with those available on the test daemon. The networkless trusted controller gets the engine socket, read-only source mounts and no credentials. Its disposable command containers get their private scratch only. The fixture refuses an engine with existing Lixpi sandbox containers and removes only its own labeled resources.

```bash
docker run --rm --pull never --name lixpi-private-scratch-proof --network none --read-only --tmpfs /tmp:rw,nosuid,nodev,noexec,size=16m --cap-drop ALL --security-opt no-new-privileges --mount type=bind,source=/var/run/docker.sock,target=/var/run/docker.sock --mount "type=bind,source=$PWD/services/harness/runner/src,target=/usr/src/agent-runner/src,readonly" --mount "type=bind,source=$PWD/packages/lixpi/constants/ts,target=/usr/src/agent-runner/packages/lixpi/constants/ts,readonly" --env LIXPI_PRIVATE_SANDBOX_PROOF_IMAGE=node@sha256:IMAGE_DIGEST --entrypoint node lixpi/agent-runner:local --experimental-transform-types src/sandbox/private-sandbox-docker.fixture.ts
```

The proof invokes `AgentRunner.control` directly, supplies test enrollment with `setEnrolled(true)`, and leaves host-grant resolution unavailable. It uses `FileRunnerState` and the real `DockerSandboxEngine`. It verifies file reuse across operations and controller reconnection, a clean folder for a second attempt, pasted-script output, the command’s network and mount configuration, timeout cleanup of a running child, and rejection of a repeated write after its holder disappears. The fixture verifies removal of its own containers and volumes. Run the API and NATS suites separately for approval and transport behavior.

#### Customer custom harness Docker proof

Use the same isolated daemon, controller image and digest-pinned Alpine Node image as the private sandbox proof. In its command, change the controller name to `lixpi-custom-harness-proof` and the entry point's script path to `src/native/custom-agent-docker.fixture.ts`. The fixture starts two real customer sandboxes on a disposable Docker internal network. It verifies negotiation and binding, delivery of an addressed prompt through the normal runner listener, and a completion from the adapter. It confirms that a wrong-version adapter never binds and its container stops. The valid adapter also checks that the trusted controller's ungranted file and engine socket are inaccessible. The fixture substitutes the signed broker transport and API attempt grant with synthetic in-process responses. It removes its own containers, volumes and network.

The `nex` domain includes `workloads/nats-admission.runtime.test.ts`. Its opt-in application-cluster checks require NATS and LocalAuth0; set `LIXPI_NATS_AUTH_RUNTIME_TEST=true` and mount the selected local environment file read-only at `/run/nats-test.env`. They create and remove a unique Object Store bucket. `shared nats-subject-registry` verifies endpoint permission boundaries, user-scoped events, queues and declaration validation. Isolated Go admission tests are covered in [Go Testing and Tooling](GO.md).

With NEX workloads running, add `LIXPI_NATS_WORKLOAD_RUNTIME_TEST=true` to verify request/reply through conversion and fidelity identities. These requests exercise input rejection without processing user media.

`--rm` removes the container after the run, `-T` disables pseudo-TTY allocation, and `--no-deps` prevents unrelated services from starting. Both profiles are required because Compose validates cross-profile dependencies before selecting the target service.

For `shared`, the optional package name comes before the optional test path:

```bash
docker compose --env-file .env.<stage> -f infrastructure/docker/utilities/code-quality/docker-compose.typescript-test-runner.yml --profile dev run --rm --no-deps -T lixpi-typescript-test-runner shared [package] [test-path]
```

Without a package name, `shared` runs every shared package that defines `test:run`. Package tests follow the same colocation rule as service tests.

## Vitest Configuration

The `infrastructure` domain copies the Pulumi sources into the disposable runner and uses Pulumi mocks and synthetic AWS responses. Run `docker compose --env-file .env.<stage> -f infrastructure/docker/utilities/code-quality/docker-compose.typescript-test-runner.yml --profile dev run --rm --no-deps -T lixpi-typescript-test-runner infrastructure`. It does not preview or deploy a stack, build or publish images, or contact AWS.

The [Go test runner](GO.md) covers snapshot and restore acceptance with disposable brokers, temporary filesystem directories and an in-memory snapshot store. It also verifies compatibility in both directions with the pinned NATS CLI. The broker production image contains no CLI or shell. The infrastructure suite separately verifies the deployment adapter with mocked provider APIs.

`TestLiveScaleInPreservesSingleReplicaAndConcurrentWrites` in the Go broker package runs four disposable brokers, fences placement, evacuates streams and consumers, verifies retained R1 data, and continues R3 writes. The TypeScript infrastructure domain verifies controller transitions, unsafe health and placement rejection, singleton-zone protection, configurable node bounds and DynamoDB PITR.

The API's native storage acceptance uses a disposable NATS 2.15 server. It verifies permanent organization Blob bytes in native Object Store, JetStream event sequencing and deduplication, replay, purge and workqueue acknowledgements. It refuses application broker addresses and skips unless `NATIVE_NATS_TEST_SERVER` is supplied. Execute these commands in order and stop the disposable broker after the test, including after a failure:

```bash
docker run --rm -d --name lixpi-nats-native-storage-test --network nats nats:2.15.0-alpine@sha256:017eb6d9ec0eda3b7ba4d7858298ef58e4ccebdf7257692b97059dadf29d4552 --jetstream --store_dir /tmp/native-storage-test
docker compose --env-file .env.<stage> -f infrastructure/docker/utilities/code-quality/docker-compose.typescript-test-runner.yml --profile dev run --rm --no-deps -T -e NATIVE_NATS_TEST_SERVER=nats://lixpi-nats-native-storage-test:4222 lixpi-typescript-test-runner api src/services/native-nats-storage.runtime.test.ts
docker stop lixpi-nats-native-storage-test
```

### Signed runner and conversation session proof

Start the three disposable brokers with the synthetic authority from the [Go registration fixture](GO.md). The TypeScript suite checks that each enrolled runner can reach its own subjects and cannot publish to or subscribe to another runner's subjects. Add an in-memory DynamoDB Local instance on the same private network to run the session proof. Both services use synthetic identities and publish no host ports.

```bash
docker run --rm -d --name lixpi-session-dynamodb-proof --network lixpi-nats-embedded-proof --tmpfs /tmp:exec,size=128m amazon/dynamodb-local:3.3.2 -jar DynamoDBLocal.jar -inMemory -sharedDb
docker run --rm --network lixpi-nats-embedded-proof -e AWS_ACCESS_KEY_ID=test -e AWS_SECRET_ACCESS_KEY=test -e AWS_DEFAULT_REGION=us-east-1 --entrypoint /bin/sh amazon/aws-cli:2.39.3 -c 'set -eu; while read -r table hash range; do if [ -n "$range" ]; then set -- --attribute-definitions "AttributeName=$hash,AttributeType=S" "AttributeName=$range,AttributeType=S" --key-schema "AttributeName=$hash,KeyType=HASH" "AttributeName=$range,KeyType=RANGE"; else set -- --attribute-definitions "AttributeName=$hash,AttributeType=S" --key-schema "AttributeName=$hash,KeyType=HASH"; fi; aws dynamodb create-table --endpoint-url http://lixpi-session-dynamodb-proof:8000 --table-name "$table-proof-local" "$@" --billing-mode PAY_PER_REQUEST --query TableDescription.TableStatus --output text; done' <<'TABLES'
Agent-Conversations pk sk
Workspaces workspaceId
Assets assetId
Assets-Meta scopeAndOwner assetId
Assets-Search scopeAndOwner searchKey
Assets-Access-List assetId principalId
Asset-References assetId referenceKey
Blobs blobKey
Blob-References blobKey referenceKey
Compositions pk sk
TABLES
docker compose --env-file /dev/null -f infrastructure/docker/utilities/code-quality/docker-compose.typescript-test-runner.yml -f infrastructure/docker/utilities/code-quality/docker-compose.go-integration.yml --profile dev run --rm --no-deps -T -e NATS_REGISTRATION_TEST_TARGETS=nats://lixpi-nats-embedded-proof:4222,nats://lixpi-nats-embedded-proof-2:4222,nats://lixpi-nats-embedded-proof-3:4222 -e NATS_TEST_CLIENT_FIXTURE=/fixture -e ORG_NAME=proof -e STAGE=local -e AGENT_SESSION_PROOF_DYNAMODB=http://lixpi-session-dynamodb-proof:8000 -v /private/tmp/lixpi-nats-embedded-proof:/fixture:ro lixpi-typescript-test-runner api src/NATS/runtime-registration.runtime.test.ts
docker stop lixpi-session-dynamodb-proof
```

The session test recovers a committed outbox record from a new dispatcher, redelivers the same JetStream message, repeats runner acceptance and completion, and resumes the same native attempt after a simulated disconnect. It checks that Clear immediately prevents access to an old snapshot and attempt, then removes the transcript, blanks the Asset, purges its JetStream document steps and preserves its Canvas reference. The test consumes the Blob deletion work item and verifies the old content is gone from Object Store. Its runner replies simulate process reachability and a stop acknowledgment. It exercises the API and broker without starting a native harness.

Stop the database after a failure, too. Remove the proof brokers, their disposable storage, the private network and the generated synthetic authority files after the suite finishes.

### Composition publication and cold reconnect

Use the private network and in-memory database from the signed runner proof above. Keep the database running until both composition runs finish. The required tables are `Compositions`, `Blobs` and `Blob-References` with the proof suffix. The registration brokers are optional here. Start a separate disposable object store on that network. The test rejects any other endpoint names. Run only one suite using those names at a time.

```sh
docker run --rm -d --name lixpi-nats-native-storage-test --network lixpi-nats-embedded-proof --tmpfs /tmp:rw,size=256m nats:2.15.0-alpine@sha256:017eb6d9ec0eda3b7ba4d7858298ef58e4ccebdf7257692b97059dadf29d4552 --jetstream --store_dir /tmp/native-storage-test
docker compose --env-file .env.<stage> -f infrastructure/docker/utilities/code-quality/docker-compose.typescript-test-runner.yml -f infrastructure/docker/utilities/code-quality/docker-compose.go-integration.yml --profile dev run --rm --no-deps -T -e ORG_NAME=proof -e STAGE=local -e AWS_ACCESS_KEY_ID=test -e AWS_SECRET_ACCESS_KEY=test -e COMPOSITION_STORAGE_PHASE=seed -e COMPOSITION_PROOF_PUBLISHER=proof-reconnect -e COMPOSITION_PROOF_DYNAMODB=http://lixpi-session-dynamodb-proof:8000 -e NATIVE_NATS_TEST_SERVER=nats://lixpi-nats-native-storage-test:4222 lixpi-typescript-test-runner api src/services/composition-redeploy.runtime.test.ts src/services/composition-agent.runtime.test.ts
docker compose --env-file .env.<stage> -f infrastructure/docker/utilities/code-quality/docker-compose.typescript-test-runner.yml -f infrastructure/docker/utilities/code-quality/docker-compose.go-integration.yml --profile dev run --rm --no-deps -T -e ORG_NAME=proof -e STAGE=local -e AWS_ACCESS_KEY_ID=test -e AWS_SECRET_ACCESS_KEY=test -e COMPOSITION_STORAGE_PHASE=restore -e COMPOSITION_PROOF_PUBLISHER=proof-reconnect -e COMPOSITION_PROOF_DYNAMODB=http://lixpi-session-dynamodb-proof:8000 -e NATIVE_NATS_TEST_SERVER=nats://lixpi-nats-native-storage-test:4222 lixpi-typescript-test-runner api src/services/composition-redeploy.runtime.test.ts src/services/composition-agent.runtime.test.ts
docker stop lixpi-nats-native-storage-test lixpi-session-dynamodb-proof
```

Use a fresh publisher for another pair of runs against the same stores. The second process reconnects to the original data. It checks shared bytes, revocation and the effect of concurrent bindings on pruning. The installed agent test uses synthetic identity and approval callbacks and publishes a D3 interface and an isolated-build description without contacting the source repository. Actual VM execution, backup restoration and hosted routing require the separate [runtime qualification checks](../../platform/RUNTIME-COMPOSITIONS.md). Stop both proof containers on failure and remove the private network when all its proofs finish.

### Composition runtime HTTPS proof

Use the disposable broker to test the API's actual TLS client, credential file, scoped principal and denials for a different workspace, principal, action or resource. The broker generates its own test credentials in a temporary volume. The test runner can access the package network. The broker only joins the private proof network. Run one proof at a time and check that the resource names are free before starting. Once the broker reports readiness, run the API test. Clean up only the resources this run created, including after a failure.

```sh
docker compose --env-file .env.<stage> -f infrastructure/docker/utilities/code-quality/docker-compose.typescript-test-runner.yml -f infrastructure/docker/utilities/code-quality/docker-compose.composition-proof.yml --profile dev run --rm --no-deps -T -d --use-aliases --name lixpi-composition-broker-proof composition-broker-proof
docker logs lixpi-composition-broker-proof
docker compose --env-file .env.<stage> -f infrastructure/docker/utilities/code-quality/docker-compose.typescript-test-runner.yml -f infrastructure/docker/utilities/code-quality/docker-compose.composition-proof.yml --profile dev run --rm --no-deps -T lixpi-typescript-test-runner api src/services/composition-broker.runtime.test.ts
docker stop lixpi-composition-broker-proof
docker network rm lixpi-composition-broker-proof lixpi-composition-package-check
docker volume rm lixpi-composition-broker-proof-tls
```

### Authenticated composition graph

Use only an authorized Shelby-local development stack with LocalAuth0 and the bundled registry. This test creates a disposable workspace, searches the real catalog, saves the training workflow, model inspector and interactive counter, rejects a missing input port, reloads the stored connection and removes its own workspace. It never invokes compute.

```sh
docker compose --env-file .env.shelby-local -f infrastructure/docker/utilities/code-quality/docker-compose.typescript-test-runner.yml --profile dev run --rm --no-deps -T -e LIXPI_COMPOSITION_BROWSER_LOCAL=true -v "$PWD/.env.shelby-local:/run/nats-test.env:ro" lixpi-typescript-test-runner api src/NATS/composition-browser.local.runtime.test.ts
```

For an explicitly authorized interactive run, also pass `-e LIXPI_COMPOSITION_INTERACTIVE=true` before the service name. Open the printed workspace in the local application. The test waits up to seven minutes for a saved connection between the training workflow's model output and the model inspector's model input. Reload the page within one minute of connecting. The test reads back the edge from the server, then removes the disposable workspace.

### Live mixed-harness session and correction proof

Run Shelby-local with the existing LocalAuth0 user and the enrolled customer runner. The test requests its own LocalAuth0 token in memory, verifies the authenticated account against the runner enrollment, and creates and deletes a workspace with two disposable Canvas documents for each direction. The command below checks setup and cleanup without opening provider turns. The runner and LocalAuth0 mounts are read-only.

```bash
docker compose --env-file .env.shelby-local -f infrastructure/docker/utilities/code-quality/docker-compose.typescript-test-runner.yml --profile dev run --rm --no-deps -T -e LIXPI_LIVE_AGENT_SESSION_LOCAL=true -v "$PWD/.env.shelby-local:/run/nats-test.env:ro" -v lixpi_agent-runner-config:/run/live-proof-runner:ro lixpi-typescript-test-runner api src/NATS/live-agent-session.runtime.test.ts
```

Once both customer provider accounts are connected, add `-e LIXPI_LIVE_AGENT_SESSION_RUN_MODE=live` before `lixpi-typescript-test-runner`. Each case waits for both signed-in participants and their MCP tools before submitting a prompt. It also checks the saved Canvas geometry after the correction.

For a shorter native lifecycle smoke test, set `LIXPI_LIVE_AGENT_SESSION_RUN_MODE=smoke`. Both harnesses bind in each disposable workspace, and the lead answers two short prompts without using tools. The fixture reports the elapsed time for each complete reply and clears the conversation and workspace afterward.

For a different approved deployment, use an existing disposable workspace with an available Claude Code profile and an available Codex profile. Both must use the workspace user's connected provider accounts and expose the scoped MCP tools. The fixture launches real vendor turns. Supply the ordinary workspace user's authorized application token through a read-only file and keep it out of command arguments and logs.

Create a temporary fixture directory containing `config.json` and the access-token file. In `config.json`, set `disposableWorkspace` to `true`, `server` to the deployment's TCP NATS address reachable from the test container, `tokenFile` to `/run/live-proof/token`, and `userId` and `workspaceId` to the disposable user's values. Set `profiles.codex` and `profiles.claude-code` to objects containing `runnerId` and `profileId`. For `effects.codex` and `effects.claude-code`, provide these fields for the corresponding helper harness:

- `originalInstruction` asks the helper to produce a scoped effect first and continue working long enough to receive a correction while the attempt is active.
- `correctionInstruction` directs the helper to produce a different effect, then finish.
- `originalTool`, `correctedTool`, `originalResource` and `correctedResource` give the exact tool names and distinct resource references from `conversation.session.status` for those effects. A disposable Canvas with two separate nodes can provide the two targets. Keep the fixture small enough that status returns all effect receipts.

```bash
docker compose --env-file .env.<stage> -f infrastructure/docker/utilities/code-quality/docker-compose.typescript-test-runner.yml --profile dev run --rm --no-deps -T -e LIXPI_LIVE_AGENT_SESSION_PROOF=/run/live-proof/config.json -v /absolute/path/to/live-proof:/run/live-proof:ro lixpi-typescript-test-runner api src/NATS/live-agent-session.runtime.test.ts
```

The proof runs both lead/helper directions. It verifies real delegation, an original effect during the active attempt, the correction, the end of the predecessor before the corrected effect, and the lead using the helper's result in the turn triggered by report pickup. It records the effect and attempt timestamps. Each case clears its own conversation and waits for the runner stops, including after a failed assertion. A workspace supplied for another deployment retains its fixture edits for inspection.

### Workspace agent monitor event proof

Use the Shelby-local API, LocalAuth0 and NATS deployment. This test opens a disposable workspace and a conversation reservation through the ordinary authenticated API, then terminates the empty session. It checks that the workspace subscription receives the accepted command and that replay returns the same record. It also checks that the broker denies the same subscription for another user. The fixture clears its session and deletes its workspace without starting provider work.

```bash
docker compose --env-file .env.shelby-local -f infrastructure/docker/utilities/code-quality/docker-compose.typescript-test-runner.yml --profile dev run --rm --no-deps -T -e LIXPI_WORKSPACE_AGENT_MONITOR_RUNTIME_TEST=true -v "$PWD/.env.shelby-local:/run/nats-test.env:ro" lixpi-typescript-test-runner api src/NATS/workspace-agent-monitor.runtime.test.ts
```

For the account inventory proof, use the enrolled Shelby-local account after connecting Claude Code and Codex in Settings. The fixture verifies both actual sign-ins in an empty workspace and deletes it. The checks read status without starting a conversation or using a model.

```bash
docker compose --env-file .env.shelby-local -f infrastructure/docker/utilities/code-quality/docker-compose.typescript-test-runner.yml --profile dev run --rm --no-deps -T -e LIXPI_WORKSPACE_AGENT_INVENTORY_RUNTIME_TEST=true -v "$PWD/.env.shelby-local:/run/nats-test.env:ro" lixpi-typescript-test-runner api src/NATS/workspace-agent-inventory.runtime.test.ts
```

For the connected lead proof, use the same signed-in profiles and mount the existing runner configuration read-only. The test reserves two chats in a disposable workspace, selects Codex and then Claude Code through the workspace configuration API, and verifies that both chats report the shared logical lead while their transcripts and queues stay empty. Selecting a lead does not launch per-chat runtimes; delivery prepares the selected runtime when a message needs it. It clears both sessions and waits for runner cleanup before deleting the workspace.

```bash
docker compose --env-file .env.shelby-local -f infrastructure/docker/utilities/code-quality/docker-compose.typescript-test-runner.yml --profile dev run --rm --no-deps -T -e LIXPI_WORKSPACE_CONNECTED_LEAD_RUNTIME_TEST=true -v "$PWD/.env.shelby-local:/run/nats-test.env:ro" -v lixpi_agent-runner-config:/run/live-proof-runner:ro lixpi-typescript-test-runner api src/NATS/workspace-agent-inventory.runtime.test.ts
```

The idle native subagent proof needs one available, signed-in Codex launch profile in Shelby-local. It enables native subagents in a disposable workspace, launches Codex with no file grants, then turns native subagents off while the agent is idle. The participant endpoint must report `native-allowed` and then `managed-only` for the same participant and session generation. The proof sends no prompts. The provider resume handle stays private, so handle continuity is covered by the runner tests.

```bash
docker compose --env-file .env.shelby-local -f infrastructure/docker/utilities/code-quality/docker-compose.typescript-test-runner.yml --profile dev run --rm --no-deps -T -e LIXPI_WORKSPACE_NATIVE_AGENTS_RUNTIME_TEST=true -v "$PWD/.env.shelby-local:/run/nats-test.env:ro" lixpi-typescript-test-runner api src/NATS/workspace-native-agents.runtime.test.ts
```

To verify real observations, replace the runtime flag with `LIXPI_WORKSPACE_NATIVE_AGENTS_INFERENCE_TEST=true`. That case sends one prompt to Codex to start one native child and checks its terminal state and visible result through the authenticated activity endpoint. Both cases clear the disposable chat and delete its workspace.

### Hosted helper completion and runner loss

Use two fresh conversations in one disposable workspace on an allowlisted hosted deployment. Reserve two separately enrolled hosted runners, A and B, with the supported native helper profiles, a compatible model tier and spare capacity on each. Both profiles need the same disposable progress resource and the scoped session tools. Use the deployment's existing approved authentication mode. Customer API-key profiles require an already provisioned key for the exact customer, organization, mode, billing principal and harness. The customer runner's Settings subscription capability applies only to customer placement.

1. In the first conversation, explicitly launch the hosted helper on A and assign a task that produces a unique result marker. Wait for the real task report and delivery to the delegator. Record its conversation, session generation, task, helper, runner, profile and exact marker.
2. In a second conversation, explicitly launch helpers on A and B. Delegate to A with a tier range that includes B. Have A write a newly generated marker into one disposable resource, then work on a second resource. The task instruction should tell a replacement to read the first resource, preserve the completed operation, finish the second and report the original marker. Keep the value out of the assignment text. Record the first applied receipt and the marker observed in the actual resource.
3. Have the hosted operator isolate only A's broker connection during this active task. Use the disposable deployment's existing scoped fault mechanism. Keep the runner process, its engine, workload and provider connection alive so its local lease can expire. Capture the last acknowledged local execution deadline, isolation time, the engine's exit timestamp and the full container ID for this instance. Keep B and the API connected. Withhold a genuine terminal result from the original runner's authenticated path for the late-callback check.
4. Restore A's broker connection after its engine reports that exact workload has exited. Let the API obtain stop confirmation, select the replacement and complete the assignment. Deliver the retained original callback under its original identity and epoch after confirmation. Capture its actual rejection code and timestamp from that same request. A fabricated result, a callback sent as a browser user, or the absence of an old report cannot establish stale-result rejection.
5. Before clearing either conversation, run the read-only verifier below. It reads the accepted commands, replay, applied effects and reports from the deployment using the normal workspace-user identity. It compares that evidence with the operator's independently captured local exit and late callback receipts. Leave at least one spare slot on A and B for their profiles to appear in live launch choices, and keep the two conversations short enough for the activity, effects and report views to fit in one page. Clear the disposable conversations after capturing the outcome and restore the fault mechanism.

Mount a private directory with `config.json`, the ordinary workspace user's short-lived access-token file and the operator's `fault.json`. Set `disposableWorkspace: true`, `server`, `tokenFile`, `userId` and `workspaceId` in the config. Its `completion` and `recovery` objects each contain `conversationAssetId`, `sessionGeneration`, `taskId`, `helperId`, `helperRunnerId`, `helperProfileId` and `resultMarker`. The recovery object additionally contains `replacementId`, `replacementRunnerId`, `replacementProfileId`, `originalResource`, `remainingResource` and `faultReceiptFile`. Use the resource references from the real tool effect receipts.

The receipt file identifies the same `workspaceId`, `conversationAssetId`, `sessionGeneration`, `taskId`, `attemptId`, `runnerId`, `participantId` and full Docker `containerId`. Include `progressMarker` from the first resource, `lateReplyCode` from the delayed callback, and synchronized UTC millisecond timestamps for `disconnectAt`, `localLeaseExpiresAt`, `containerExitAt`, `reconnectAt` and `lateReplyAt`. Retain the source engine event and proxy receipts with the operator's run record.

```sh
docker compose --env-file .env.<stage> -f infrastructure/docker/utilities/code-quality/docker-compose.typescript-test-runner.yml --profile dev run --rm --no-deps -T -e LIXPI_LIVE_HOSTED_RUNNER_PROOF=/run/hosted-proof/config.json -v /absolute/path/to/disposable-hosted-proof:/run/hosted-proof:ro lixpi-typescript-test-runner api src/NATS/live-hosted-agent-session.runtime.test.ts
```

### Signed built-in agent recovery proof

Use the same three disposable brokers and synthetic authority as the signed runner proof. Set `LIXPI_GRAPH_RUNTIME_TEST=true` in the TypeScript test container. This proof needs only the brokers. Two separately enrolled runner identities start the production graph host with a synthetic model route. The API uses its real runner driver, conversation owner, checkpoint saver and model receipt code with an in-memory conditional database.

The first runner executes a tool and pauses at the next model boundary. The proof verifies its exit receipt, then closes that runner and confirms the API reports it unavailable. A new owner resumes the same thread on the second runner. Checkpoints retain the first tool result without running the tool or loading the original prompt again. The proof verifies that the old owner loses its fence, the two model calls have separate settled receipts, and both a foreign built-in runner and a native-only customer runner are denied on the first runner's graph subjects. Clean up the disposable brokers and keys as in the signed runner proof.

### Synadia managed Codex proof

The [pinned upstream Codex channel](https://github.com/synadia-ai/synadia-agents/tree/92efea2221cb4156e83f1a6ca7aff278209ce255/agents/codex) has package version 0.1.0 and is tested from its source because that version is unavailable from the public npm registry. It locks the host and caller SDKs to 0.6.0. The commands below use Linux ARM64, Bun 1.3.14 and NATS 2.15.0. The container downloads public source and binaries, then disconnects from Docker's bridge before the tests start. It uses a loopback broker with synthetic accounts, a temporary Codex home and the upstream fake stdio peer. It issues no inference requests.

```bash
docker run --rm -d --name lixpi-synadia-channel-proof --tmpfs /tmp:exec,size=768m -e npm_config_cache=/tmp/npm node:24.22.2-alpine sh -c 'sleep 1800'
docker exec lixpi-synadia-channel-proof sh -lc 'set -eu; mkdir -p /tmp/source /tmp/tools; wget -qO /tmp/source.tar.gz https://codeload.github.com/synadia-ai/synadia-agents/tar.gz/92efea2221cb4156e83f1a6ca7aff278209ce255; tar -xzf /tmp/source.tar.gz -C /tmp/source --strip-components 1; wget -qO /tmp/bun.zip https://github.com/oven-sh/bun/releases/download/bun-v1.3.14/bun-linux-aarch64-musl.zip; unzip -qo /tmp/bun.zip -d /tmp/tools; ln -s /tmp/tools/bun-linux-aarch64-musl/bun /tmp/tools/bun; wget -qO /tmp/nats.tar.gz https://github.com/nats-io/nats-server/releases/download/v2.15.0/nats-server-v2.15.0-linux-arm64.tar.gz; tar -xzf /tmp/nats.tar.gz -C /tmp/tools --strip-components 1; cd /tmp/source/agents/codex; BUN_INSTALL_CACHE_DIR=/tmp/bun-cache /tmp/tools/bun install --frozen-lockfile --ignore-scripts'
docker cp services/harness/runner/src/native/synadia-managed-scope.fixture.ts lixpi-synadia-channel-proof:/tmp/source/agents/codex/scripts/lixpi-scoped-proof.ts
docker network disconnect bridge lixpi-synadia-channel-proof
docker exec -w /tmp/source/agents/codex lixpi-synadia-channel-proof sh -lc 'PATH=/tmp/tools:$PATH bun scripts/codex-runtime-smoke.ts'
docker exec -e SYNADIA_SCOPE_PROOF=lixpi-synadia-channel-proof -w /tmp/source/agents/codex lixpi-synadia-channel-proof /tmp/tools/bun scripts/lixpi-scoped-proof.ts
docker stop lixpi-synadia-channel-proof
```

The upstream smoke test creates a managed thread and streams the fake peer's response through the caller SDK. The Lixpi fixture confirms that the product-style runner grants deny the unmodified managed host's discovery, prompt, status and heartbeat subjects. It confirms that the same upstream host and caller stream successfully in the private account, where the caller cannot reach product delivery subjects. Stop the fixture container after a failure to remove its temporary files.

Each domain owns its Vitest environment, include patterns, setup files, and aliases in `vitest.config.ts`. Browser clients use Happy DOM where their tests need DOM APIs. Add configuration to the domain rather than copying it into this guide or the shared runner.

## GitHub Actions

The `CI` workflow groups TypeScript checks under `typescript-tests` and `typescript-quality`, with `TypeScript / Tests` and `TypeScript / Formatting and linting` status names. Each configured service and shared-package test domain runs as an independent matrix job. Each test job invokes the same test-runner image through `infrastructure/docker/utilities/code-quality/docker-compose.typescript-test-runner.yml`; the GitHub host does not install pnpm, service dependencies, or Vitest.

CI sets non-secret local placeholder values for the Vite variables required by the test-runner Compose service and still uses `--no-deps`, so no application, NATS, auth, or database service starts. Pointing Compose at the one-shot runner file preserves the local image, mounts, dispatcher, and domain boundary without requiring a developer `.env` file or parsing the root application graph. Both TypeScript matrices and the separate Go quality, test, and build jobs must succeed for the stable `Required CI gate` status used by branch rules.

Tests use **Vitest**. Globals are enabled, so you can use `describe`, `it`, `expect`, `vi` etc. without importing them, but we **do import them explicitly** for clarity.

```typescript
import { describe, it, expect, beforeEach, vi } from 'vitest'
```

## File Naming

Test files are **colocated** with their source files. Put `MyThing.test.ts` right next to `MyThing.ts`. No separate `__tests__` directories, no `tests/` folder — the test lives where the code lives.

```
src/
  utils/
    formatDuration.ts
    formatDuration.test.ts       ← right here
  services/
    RetryQueue.ts
    RetryQueue.test.ts           ← right here
  parsers/
    config/
      parseConfig.ts
      parseConfig.test.ts        ← right here
```

## Test Structure

We use `describe` blocks with section comment banners to organize tests visually. Each major area gets a banner:

```typescript
// =============================================================================
// SOME LOGICAL GROUP OF TESTS
// =============================================================================

describe('SomeThing — behavior name', () => {
    let manager: SomeThing

    beforeEach(() => {
        manager = createSomeThing()
    })

    it('does X when Y', () => {
        // ...
    })
})
```

Nested `describe` blocks are fine for sub-grouping, but keep nesting shallow (2 levels max).

## Testing Pure Functions

The easiest tests — no mocking needed. Import the function, call it, assert the result.

```typescript
import { describe, it, expect } from 'vitest'
import { clamp } from './clamp.ts'

describe('clamp', () => {
    it('returns the value when it is within range', () => {
        expect(clamp(5, 0, 10)).toBe(5)
    })

    it('clamps to the upper bound', () => {
        expect(clamp(15, 0, 10)).toBe(10)
    })
})
```

Always prefer testing pure, exported functions. If a class has complex logic buried in a method that reads only its own in-memory fields, you can still construct the class with minimal stubbed collaborators to get at the logic.

## Source-Shape Tests

Some regression tests inspect source text directly when a behavior depends on code structure that is hard to exercise through a small unit test. Keep these assertions terse on failure.

A stylesheet value, such as a color, size or weight, usually comes from a theme token, which compiles to `var(--theme-<role>, <light default>)`. Searching the `.scss` source for the literal breaks every time a value moves into a token, though nothing renders differently. Check values against `compileThemedStylesheet(path)` from `@lixpi/test-utils/stylesheets` instead, with `sass` in the testing package's dev dependencies: it compiles the stylesheet the way the application does and replaces each theme variable with its light default, so the assertion sees what the default theme renders. Keep structural checks, such as which selectors, mixins and imports exist, on the source. Sass simplifies some expressions as it compiles, for example `calc()` inside `min()`, so a literal value written directly in the source is still checked there.

Never use direct `.toContain(...)` or `.not.toContain(...)` assertions on whole files or large extracted function/block strings. Vitest prints the entire received source when these fail, which makes failures noisy and hard to read.

Required pattern:

- If you are inspecting source text, wrap assertions through `.includes(...)` with a targeted error message.
- Use dedicated helper functions for this style of check.

Use this shape:

```typescript
function expectSourceToContain(source: string, snippet: string, label = 'source excerpt'): void {
    expect(
        source.includes(snippet),
        `${label} should contain:\n${snippet}`
    ).toBe(true)
}

function expectSourceNotToContain(source: string, snippet: string, label = 'source excerpt'): void {
    expect(
        source.includes(snippet),
        `${label} should not contain:\n${snippet}`
    ).toBe(false)
}
```

Use these helpers for extracted handlers, function bodies, config blocks, and full-file source strings. This keeps failures focused on the missing or unexpected snippet instead of dumping the entire source excerpt.
If a test can be written as a runtime behavior test, prefer that over source-shape checks.

## Test Noise Hygiene

When tests hit expected failure paths, do **not** let `console` spam leak into test output.

Use per-test spies with strict restore in `beforeEach`/`afterEach`, and restore every spy before the test suite exits.

```typescript
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

let consoleWarnSpy: ReturnType<typeof vi.spyOn> | null = null
let consoleErrorSpy: ReturnType<typeof vi.spyOn> | null = null

describe('AiChatThreadService', () => {
    beforeEach(() => {
        consoleWarnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
        consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    })

    afterEach(() => {
        consoleWarnSpy?.mockRestore()
        consoleWarnSpy = null
        consoleErrorSpy?.mockRestore()
        consoleErrorSpy = null
    })

    it('logs and returns null when backend transport fails', () => {
        // ...
    })
})
```

If the behavior under test expects specific warnings or errors, assert against those spies instead of printing to stdout/stderr.

For noisy external side effects (Auth/token refresh, fetch retries, third-party SDK logs), mock the underlying dependency so the test controls the failure mode and does not generate real environment noise.

## Helper Factory Patterns

For tests that need structured input data, create typed factory functions that build it with sensible defaults:

```typescript
type Job =
    | { jobId: string; type: 'email'; recipient: string; retries: number }
    | { jobId: string; type: 'export'; format: string; retries: number }

function makeJob(overrides: Partial<Job> & { jobId: string; type: Job['type'] }): Job {
    const base = { retries: 0 }

    if (overrides.type === 'email') {
        return { ...base, recipient: 'user@example.com', ...overrides } as Job
    }

    return { ...base, format: 'json', ...overrides } as Job
}
```

The `overrides` pattern forces you to provide required discriminant fields (`jobId`, `type`) while giving everything else a default. This keeps tests focused on what matters.

## Testing Classes with DOM Dependencies

When a class requires DOM elements but the behavior under test does not render, create the smallest DOM-backed config that satisfies its constructor. Inject state through the class's public methods, then assert the resulting values and callbacks instead of testing unrelated rendering.

```typescript
const createMockConfig = () => {
    const paneElement = document.createElement('div')
    const viewportElement = document.createElement('div')

    return {
        paneElement,
        viewportElement,
        getTransform: () => [0, 0, 1] as [number, number, number],
        panBy: vi.fn().mockResolvedValue(true),
        onChange: vi.fn(),
    }
}
```

Creating DOM elements directly is allowed in tests. Production UI code remains governed by the DOM templating rules in the TypeScript coding guide.

## Testing ProseMirror Code

Use `prosemirror-test-builder` for ProseMirror documents and position tracking. Shared builders, the test schema and a mock editor view come from `@lixpi/prosemirror/test-helpers`; extend those helpers instead of calculating node positions by hand in each test. Editor feature tests in `@lixpi/prosemirror` get fake application services from `createTestEditorServices` in that package's `src/test-helpers/test-editor-services.ts`.

```typescript
import {
    type NodeSelection,
} from 'prosemirror-state'
import {
    aiImg,
    createEditorState,
    createStateWithNodeSelection,
    doc,
    img,
    p,
} from '@lixpi/prosemirror/test-helpers'

const testDocument = doc(p('Hello world'), img({ src: 'cat.jpg' }))
const state = createEditorState(testDocument)
```

Builder defaults are separate from schema defaults. If a test checks a schema default, pass that value explicitly because omitting the attribute uses the builder's default.

```typescript
const node = aiImg({
    imageData: 'data:image/png;base64,test',
    responseId: '',
})
const state = createStateWithNodeSelection(
    doc(node),
    0,
)
const selection = state.selection as NodeSelection

expect(selection.node.attrs.responseId).toBe('')
```

Use parameterized cases when several node types share behavior:

```typescript
const imageNodeCases = [
    {
        name: 'image',
        createNode: () => img({ src: 'test.jpg' }),
    },
    {
        name: 'aiGeneratedImage',
        createNode: () => aiImg({ imageData: 'data:image/png;base64,test' }),
    },
] as const

for (const testCase of imageNodeCases) {
    it(`treats ${testCase.name} as a block node`, () => {
        const state = createStateWithNodeSelection(
            doc(testCase.createNode()),
            0,
        )
        const selection = state.selection as NodeSelection

        expect(selection.node.isBlock).toBe(true)
    })
}
```

## What NOT To Do

- **Don't create `__tests__/` directories** — colocate. Always.
- **Don't use JSDoc comments** — project-wide rule, tests included.
- **Don't import with `.js` extensions** — always use `.ts` imports.
