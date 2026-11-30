# Agent runner

The agent runner starts and supervises Docker workloads for Lixpi conversations. It connects to NATS with its enrolled identity and tells the API which agent profiles it can run and how much capacity it has. The API uses that inventory to place a participant. A separate binding ties the participant to a particular running instance before the API sends it a turn. [API placement and recovery](../api/README.md#trusted-agent-runners)

The runner enforces the profile's resource limits, the customer's file grants and the instance lease. A grant must resolve inside an allowed host directory. The runner protects its Docker socket, configuration and state directory from file grants. During an active attempt the runner renews its own execution lease independently of model output. It stops the exact workload when the lease expires, even if the broker connection is unavailable. The runner confirms stop after the execution container is gone and its stopped state is saved. The runner can also provision a user's direct Claude Code terminal on demand. [Agent sandbox](workloads/agent-sandbox/README.md)

Preparing a sandbox consumes a runner slot while it resolves credentials and creates its volumes. Inspection and renewal for other instances can proceed during that preparation. A repeated request for the same launch joins the pending result. A stop for that launch waits for its preparation to settle and confirms cleanup before replying. The local controller uses `CHOWN` to assign each private MCP relay socket to the participant's sandbox UID. The socket is mode `0600` before ownership transfers.

Stopping a parent cancels child launches that are still in preparation and waits for their cleanup before confirming the stop. A child that already finished launching keeps its own lease and can continue running.

The runner logs native readiness failures by harness, preparation stage and reason when they change. These logs omit command data, provider output and credentials.

Codex and Claude Code participants expose a Synadia Agents service on the binding's scoped NATS subjects. The service accepts delivery references. It calls the same fenced runner execution path that handles native controls and the custom harness protocol. Its reply stream carries the offer status, and Lixpi commits authoritative task and message results through the attempt ledger. [Synadia Agents SDK](https://github.com/synadia-ai/synadia-agents)

## Configuring a runner

Enroll the runner's public NKey in the deployment and give the runner the matching seed. Set exactly one of `NATS_AGENT_RUNNER_NKEY_SEED_FILE` or `NATS_AGENT_RUNNER_NKEY_SEED`. Set `NATS_SERVERS` to the comma-separated broker addresses. The public enrollment determines which customer or hosted pool and profiles the API will accept from that identity. [Runner enrollment and signed permissions](../../packages/lixpi/nats-subject-registry/README.md#agent-runner-enrollment)

Set `AGENT_RUNNER_CONFIG_FILE` to the absolute path of the runner's JSON configuration. It declares the profiles, capacity, maximum lease, allowed customers, file grant roots, resource limits, nonroot sandbox user and dedicated Docker network. Set `AGENT_RUNNER_DOCKER_SOCKET` to the engine socket and `AGENT_RUNNER_VOLUME_INITIALIZER_IMAGE` to the image used to prepare workload volumes. [Runner configuration type](src/sandbox/sandbox-types.ts)

Give each runner a dedicated, persistent directory and set `AGENT_RUNNER_STATE_DIRECTORY` to its absolute path. The entrypoint takes an exclusive lock there before starting Node. If a second process tries to start against the same directory, it exits. Keep the directory across restarts so the runner can reconcile the workloads it already owns. [Persisted runner state](src/runner-state.ts)

## Sharing writable files

A writable grant uses a filesystem service on the trusted runner. Each participant sees its selected resources under `/workspace/resources`. The Docker engine mounts the service through a private Unix socket using its Linux 9P client. The kernel must support 9P2000.L and the Unix socket transport. The runner state directory must be a persistent Docker volume or bind mount whose engine path fits in a Unix socket address. The runner discovers that path and its own immutable image ID from its container metadata. Run the controller with Docker's default container-ID hostname.

A write to a free file acquires that individual file. The runner records the participant, request ID and acquisition time in its state directory. A participant can also request a file before opening it. Other participants can read the file and edit neighboring files while they wait. Releasing the holder promotes the earliest remaining waiter. A confirmed workload stop releases its outstanding claims. Each native write checks the ticket that opened the file, including when its former owner still has the descriptor open. Renaming a regular file checks both names. Empty directories can be created and removed. Directory renames, hard-linked files, symlinks, special files and nested mounts are excluded from mediated writes.

The runner opens backing files through isolated I/O workers running as the participant's nonroot user. Each worker has one grant and communicates with the runner over standard input and output. Customer sandboxes receive the mediated volume. After a controller restart the runner removes disconnected file workers and stops the affected writable sandboxes before handing their files to other participants.

## Clarification questions

The Codex adapter relays native task questions from its active thread through the participant execution endpoint. It uses the original question ID and attempt while polling for a reply. Secret questions receive no shared reply. Claude Code in print mode can use `ask_session_question` through the scoped MCP relay.

## Provider quota waits

The Codex and Claude Code adapters recognize structured provider quota responses during task, peer-message and report turns. The adapter requests interruption when the harness can keep retrying and supports interruption. A custom adapter can report quota on its matching terminal turn event after the work stops. The runner reports the exact turn ID and any known reset time. Lixpi keeps unfinished work queued until a worker of the same verified capability tier can take a linked attempt. If the acknowledgement is lost, the runner retries the same receipt while its execution lease holds.

## Claude Code Settings profiles

A customer runner can open a native Claude Code terminal and launch a conversation participant using the same user's existing Settings sign-in. Enable the corresponding `direct-terminal` and `claude-customer-sign-in` capabilities in its trusted customer enrollment. Set `claudeSettings` in the runner configuration:

- `accountScope` is the Settings scope derived by the API from the stage and authenticated account. The runner checks it together with its single enrolled `allowedCustomerIds` entry.
- `image` is the digest-pinned `lixpi/agent-sandbox` image. A subscription-backed Claude profile uses this same image, owner `customer`, and auth mode `customer-sign-in`. Set `mcpRelay: true` if the profile needs Lixpi tools.
- `profilesVolume` and `controlVolume` are the existing local Docker volumes used by Settings. They must be on the runner's Docker engine, which must support `volume-subpath`. Mount the control volume into the trusted runner at `/run/lixpi-claude` read-only so the runner can confirm the terminal socket is ready.

The runner's one-shot allocator reads the root-owned account mapping and returns the account UID and directory selector. Each workload mounts just that account's subdirectory. A direct terminal has a new home and workspace and shares runner capacity with conversation participants. The runner saves direct terminal reservations and cancellation receipts in its state directory, so a timed-out caller can cancel without starting a second container.

For a conversation participant, the official CLI must report an active first-party subscription sign-in before the participant can bind. The runner reads the CLI's applied model through its control protocol without sending a prompt. The first turn verifies the session and model against that selection. A confirmed signed-out status ends that launch so the user can sign in in Settings and start a new participant. Temporary CLI or connection failures leave preparation pending. Native turns recheck that authentication and run with a fresh environment and no built-in filesystem or shell tools. Authorized Lixpi tools can still run through the scoped MCP relay. Native transcripts belong to the participant's own home volume. The native CLI manages the credentials in the shared account path. [Claude Code authentication](https://code.claude.com/docs/en/authentication#credential-management)

## Codex Settings profiles

A customer runner can connect the user's ChatGPT account from Settings. Enable `codex-customer-sign-in` and the corresponding Codex profile ID in the signed enrollment. Set `codexSettings.image` to the digest-pinned agent sandbox image and `codexSettings.accountScope` to the Settings scope derived from the stage and authenticated account. Use that image in the customer-owned Codex profile with auth mode `customer-sign-in`. An existing Claude Settings installation can provision the Codex profile by mounting its configuration volume at `/config` in a one-shot controller container and running the following command there. The existing Claude profile retains its image and settings. Keep that pinned image installed when rotating the sandbox or pruning Docker. To move Claude to an updated workload, verify its Claude CLI and ttyd, then update both `claudeSettings.image` and the matching customer Claude profile’s `image` before restarting an idle runner. A terminal startup failure releases its slot once Docker confirms the owned workload has stopped. Settings reads the saved Claude subscription state using the same `claude auth status` probe and profile UID as a participant launch. Concurrent checks share a single probe and do not reserve or close a terminal.

```sh
node --experimental-transform-types /usr/src/agent-runner/src/provision-codex-settings.ts /config/runner.json '<workload-image>@sha256:<digest>' codex-local
```

**Connect Codex** checks free blocks and inodes on the customer runner's actual account volume as the native workload user before requesting OpenAI's device URL and user code. If the volume fills during approval, free space on that Docker engine and request a new code. Codex manages sign-in and refresh on the customer runner. The runner verifies the managed account and its paid plan before launching a participant. A per-account Docker volume holds the credential file. A separate per-participant volume stores its native thread history.

Native tools run in the participant's credential-free Docker workspace. The trusted app-server connects to its loopback exec-server with the local environment disabled. Only the trusted process mounts the account and transcript volumes. Selected file grants and the scoped MCP relay are available in the execution workspace. The Codex stdio MCP client uses that environment and explicitly sets its working directory to `/workspace`, which the remote executor requires. Once the runner claims a turn, Codex reconnects to the relay and discovers the current attempt's tools before it sends the prompt. [OpenAI app-server protocol](https://developers.openai.com/codex/app-server/)

## Starting a configured local runner

Build the controller and its workload image from the repository root. The `agent-runner-build` profile builds the images used by the controller. Start the `agent-runner` profile to run the controller.

```sh
docker compose --env-file .env.shelby-local -f infrastructure/docker/docker-compose.yml --profile agent-runner --profile agent-runner-build build lixpi-agent-runner lixpi-agent-sandbox-image
```

Set the workload digest in the runner configuration to the image that was built. The local Compose service reads `runner.json` and its mode-0600 `runner.seed` from the `agent-runner-config` volume. Record the matching public enrollment under `NATS_AGENT_RUNNER_ENROLLMENTS`, select that runner with `AGENT_NATIVE_SANDBOX_RUNNER_ID`, and set `AGENT_RUNNER_VOLUME_INITIALIZER_IMAGE` to a locally available digest-pinned image. Refresh the stage's signed registration before recreating the API. [Local registration workflow](../../dev-tools/config-utils/README.md)

```sh
docker compose --env-file .env.shelby-local -f infrastructure/docker/docker-compose.yml --profile agent-runner up -d --no-build --no-deps lixpi-api lixpi-agent-runner
```

The local runner has access to the existing Docker engine. Treat its container as trusted because that socket can also control unrelated containers on the same engine. The API and the agent workloads receive no engine socket. Each browser session starts one workload on demand and releases its capacity when it ends.

## Hosted acceptance

The hosted acceptance procedure requires an allowlisted disposable deployment with two distinct enrolled runners. It checks a real helper's report, then the local exit, stale callback rejection and automatic recovery of a second task after loss of one runner. [Hosted helper completion and runner loss](../../documentation/code-quality/testing/TYPESCRIPT.md#hosted-helper-completion-and-runner-loss)

## Testing

Run the runner suite from the repository root. It uses an isolated fake engine to exercise launch reservations, lease expiry, container policy and scoped control.

```sh
docker compose --env-file .env.shelby-local -f infrastructure/docker/utilities/code-quality/docker-compose.typescript-test-runner.yml --profile dev run --rm --no-deps -T lixpi-typescript-test-runner agent-runner
```

For changes to Docker mounts, private scratch storage or process cleanup, the testing guide also describes the real-engine fixture and its prerequisites. [TypeScript testing guide](../../documentation/code-quality/testing/TYPESCRIPT.md)
