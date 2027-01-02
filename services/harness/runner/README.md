# Agent runner

The agent runner executes the built-in Lixpi agent and starts isolated Docker workloads for native participants. It connects to NATS with its enrolled identity and tells the API which model routes and participant profiles it can run and how much capacity it has. The API authorizes each turn and retains application effects and checkpoints. A separate binding ties a native participant to its workload before the API sends it a turn. [API placement and recovery](../../api/README.md#trusted-agent-runners)

The runner enforces the profile's resource limits, the customer's file grants and the instance lease. A grant must resolve inside an allowed host directory. The runner protects its Docker socket, configuration and state directory from file grants. During an active attempt the runner renews its own execution lease independently of model output. It stops the exact workload when the lease expires, even if the broker connection is unavailable. The runner confirms stop after the execution container is gone and its stopped state is saved. The runner can also provision a user's direct Claude Code terminal on demand. [Claude Code](../agents/claude-code/README.md) and [Codex](../agents/codex/README.md)

The built-in Lixpi environment preloads a spare graph worker before the runner advertises its model routes. It starts a replacement when it hands out that worker. Each worker has an empty environment, accepts one invocation, and exits when it finishes or loses its execution lease. The runner and environment communicate over a private Unix socket. The environment has no network, provider credentials, broker connection, or Docker socket. The runner still owns model requests and the API still authorizes each request and records its usage.

The API names one route for each built-in turn, and the runner calls only that route. `bedrock` sends Anthropic models to Amazon Bedrock. `openai` sends OpenAI models to the OpenAI Responses API at `https://api.openai.com/v1`, whatever `OPENAI_BASE_URL` says. `openai-bedrock` sends the same OpenAI models to the Responses API on Bedrock Runtime and signs each request with SigV4. The API pins the exact ID of an OpenAI run before dispatch: the model version on `openai`, and the priced inference profile from the catalog, such as `us.openai.gpt-5.6-luna`, on `openai-bedrock`. These routes refuse a run without that pin and never look for another ID. Each route accepts only the endpoint IDs it serves for the selected model and refuses a model profile priced for another endpoint.

The OpenAI routes ask for the standard service tier, which is the rate the catalog prices. They send the run's reasoning effort and response verbosity, and the native route also sends its reasoning mode. Bedrock Runtime has no Pro mode, so `openai-bedrock` refuses a run that selects a mode. The Anthropic route refuses a mode or verbosity selection, because it can send only effort. Requests run with `store` disabled and ask for encrypted reasoning. A reply keeps its output items together with the exact endpoint and model ID that produced it, and a tool result goes back with that reasoning only when the next request names the same endpoint and ID.

Built-in turns, native participants and Settings login workloads use the runner's shared capacity. A built-in turn's bounded expert and input continuations use its slot. Its matching private sandbox also shares that slot on the same runner. Preparing a native sandbox consumes a slot while the runner resolves credentials and creates its volumes. Inspection and renewal for other instances can proceed during preparation. A repeated request for the same launch joins the pending result. A stop waits for preparation to settle and confirms cleanup before replying. The local controller uses `CHOWN` to assign each private MCP relay socket to the participant's sandbox UID. The socket is mode `0600` before ownership transfers.

Stopping a parent cancels child launches that are still in preparation and waits for their cleanup before confirming the stop. A child that already finished launching keeps its own lease and can continue running.

Native Claude Code and Codex bindings carry the model the harness reports during preparation and the reasoning effort when the harness reports one. The runner logs native readiness failures by harness, preparation stage and reason when they change. These logs omit command data, provider output and credentials.

Codex and Claude Code participants expose a Synadia Agents service on the binding's scoped NATS subjects. The service accepts delivery references. It calls the same fenced runner execution path that handles native controls and the custom harness protocol. Its reply stream carries the offer status, and Lixpi commits authoritative task and message results through the attempt ledger. [Synadia Agents SDK](https://github.com/synadia-ai/synadia-agents)

## Configuring a runner

Enroll the runner's public NKey in the deployment and give the runner the matching seed. Set exactly one of `NATS_AGENT_RUNNER_NKEY_SEED_FILE` or `NATS_AGENT_RUNNER_NKEY_SEED`. Set `NATS_SERVERS` to the comma-separated broker addresses. Include `built-in-agent` in the signed enrollment for the hosted runner or the designated local customer runner. The runner starts the built-in execution host when the API confirms that capability. [Runner enrollment and signed permissions](../../../packages/lixpi/nats-subject-registry/README.md#agent-runner-enrollment)

Set `AGENT_RUNNER_CONFIG_FILE` to the absolute path of the runner's JSON configuration. It declares the profiles, capacity, maximum lease, allowed customers, file grant roots, resource limits, nonroot sandbox user and dedicated Docker network. Set `AGENT_RUNNER_DOCKER_SOCKET` to the engine socket and `AGENT_RUNNER_VOLUME_INITIALIZER_IMAGE` to the image used to prepare workload volumes. [Runner configuration type](src/sandbox/sandbox-types.ts)

Give each replica its own enrolled identity, Docker engine and persistent state directory. Set `AGENT_RUNNER_STATE_DIRECTORY` to the absolute path for that replica. The entrypoint takes an exclusive lock there before starting Node. If a second process tries to start against the same directory, it exits. Keep the directory across restarts so the runner can reconcile the workloads it already owns. [Persisted runner state](src/runner-state.ts)

The built-in agent's `bedrock` route uses `ANTHROPIC_USE_AWS_BEDROCK_INFERENCE` and AWS credentials from the runner's environment. `OPENAI_USE_AWS_BEDROCK_INFERENCE` selects the OpenAI route, matching the flag that makes the catalog price OpenAI models at Bedrock. When it is `true` the runner serves `openai-bedrock` with the same AWS credentials and `AWS_REGION`. Otherwise it serves `openai` if `OPENAI_API_KEY` is set. The local controller uses the configured AWS SSO profile and the hosted controller uses its ECS task role. The controller loads configured provider keys for its other inference routes. The hosted task receives those keys from Secrets Manager. Native workloads start with their profile's explicit environment and credentials for their own provider account. Hosted sandbox networks block host services and AWS credential endpoints.

The same runner executes the media graph, model fanout and vendor calls. The API admits each call and persists usage and media results against the authorized request. Video downloads use a private scratch directory under the runner state directory. The runner and API exchange video parts in bounded chunks so large clips do not have to fit in a graph frame.

For local inference, set `localModels` in the designated local runner's `runner.json`. Each entry declares `id`, `title`, `baseUrl`, `model`, `contextWindow`, `maxCompletionTokens` and `supportsImages`. Set `apiKey` only if the endpoint requires it. The endpoint must be reachable by the runner container, and the model must support Chat Completions function tools. The API receives the model title, limits and route ID. It keeps the model scoped to the runner's enrolled customer. [Local endpoint configuration type](src/inference/local-model-routes.ts)

For BytePlus identity verification, give the trusted runner `ARK_API_KEY`, `BYTEPLUS_IDENTITY_VERIFICATION_SESSION_URL`, and `BYTEPLUS_IDENTITY_VERIFICATION_EXCHANGE_URL`. `BYTEPLUS_IDENTITY_VERIFICATION_URL` is the existing alternate name for the session endpoint. Set `BYTEPLUS_PROJECT_NAME` if the provider uses a project other than `default`. The runner starts and exchanges verification sessions at those endpoints. The API keeps the callback signing secret and owns session and Asset state.

## Sharing writable files

A writable grant uses a filesystem service on the trusted runner. Each participant sees its selected resources under `/workspace/resources`. The Docker engine mounts the service through a private Unix socket using its Linux 9P client. The kernel must support 9P2000.L and the Unix socket transport. The runner state directory must be a persistent Docker volume or bind mount whose engine path fits in a Unix socket address. The runner discovers that path and its own immutable image ID from its container metadata. Run the controller with Docker's default container-ID hostname.

A write to a free file acquires that individual file. The runner records the participant, request ID and acquisition time in its state directory. A participant can also request a file before opening it. Other participants can read the file and edit neighboring files while they wait. Releasing the holder promotes the earliest remaining waiter. A confirmed workload stop releases its outstanding claims. Each native write checks the ticket that opened the file, including when its former owner still has the descriptor open. Renaming a regular file checks both names. Empty directories can be created and removed. Directory renames, hard-linked files, symlinks, special files and nested mounts are excluded from mediated writes.

The runner opens backing files through isolated I/O workers running as the participant's nonroot user. Each worker has one grant and communicates with the runner over standard input and output. Customer sandboxes receive the mediated volume. After a controller restart the runner removes disconnected file workers and stops the affected writable sandboxes before handing their files to other participants.

## Native subagents

Claude Code and Codex can start subagents of their own. The API turns the workspace setting for each harness into `nativeSubagents` in the launch request, and an absent value means off. The choice is part of the launch identity, so repeating a launch request with a different choice is a conflict. Only Claude Code and Codex profiles accept `true`.

The isolated Codex and Claude environment fixtures verify that quiescence kills only the selected workload and preserves its files for the next start.

When the setting is off, Settings-backed Claude Code participants start with `--tools ''`, and API-key participants keep their default tools but deny `Agent` and `Task`. When it is on, Settings-backed participants get `--tools Agent`, which adds only the subagent tool. Codex participants on every path start with `features.multi_agent=false` and `features.multi_agent_v2.disable_native_tools=true` when the setting is off. The Lixpi MCP relay is configured separately and is the same either way.

Claude Code lists its tools when each turn starts. The runner requires that list and closes the session if the subagent tool contradicts the launch. Codex reads the prepared thread's exact model from its app-server catalog. It reports verified control for the v2 collaboration catalog and unknown control when catalog evidence is unavailable or unverified. The Lixpi MCP server stays connected in the pinned Codex runtime with either v2 mode.

Codex saves each new native thread before the runner publishes its binding by setting its existing title or the default title "Lixpi conversation". This writes session metadata only and lets the runner resume the same native thread before any prompt has been sent. Resumed threads keep their title.

The native MCP initialization instructions describe how Claude Code, Codex and other native clients can deliver charts in replies or use authorized workspace tools. The invocation-scoped tool list exposes the same chart catalog, canvases and documents as the built-in agent. The runner adds the canvas or standalone document captured at message submission to the native harness prompt, while each tool call can name a different target by ID.

The runner reports observations through the authenticated parent execution after the API registers its native turn. It holds the original lease until known native work drains. A later delivery gets its own MCP grant after the old work is quiescent and the old relay clients are disconnected. Child activity that arrives after parent completion can be reported for children already recognized by the API for that attempt. Late observations carry no MCP authority.

`restart-native` records an epoch for the exact participant and blocks new deliveries before ending the current process. It requires an idle participant and a harness with verified controls. After the old process confirms exit, the runner keeps the workspace container, authorization, mounts and native chat handle while preparing the replacement. Repeating the same epoch and mode inspects or resumes that operation. A persisted stop fence with no confirmed exit keeps the participant unavailable until the old process can be accounted for. The runner publishes the requested mode after it verifies the replacement binding. An explicit interrupt request can quiesce the same workload before restart. Dedicated containers stop and start without removing volumes. Shared workloads reap their reserved execution identity and retain the workspace and transcript. A quiescence receipt names the original restart epoch, workload and native chat handle so the API can retire the interrupted work.

## Clarification questions

The Codex adapter relays native task questions from its active thread through the participant execution endpoint. It uses the original question ID and attempt while polling for a reply. Secret questions receive no shared reply. Claude Code in print mode can use `ask_session_question` through the scoped MCP relay.

## Provider quota waits

The Codex and Claude Code adapters recognize structured provider quota responses during task, peer-message and report turns. The adapter requests interruption when the harness can keep retrying and supports interruption. A custom adapter can report quota on its matching terminal turn event after the work stops. The runner reports the exact turn ID and any known reset time. Lixpi keeps unfinished work queued until a worker of the same verified capability tier can take a linked attempt. If the acknowledgement is lost, the runner retries the same receipt while its execution lease holds.

## Claude Code Settings profiles

A customer runner can open a native Claude Code terminal and launch a conversation participant using the same user's existing Settings sign-in. Enable the corresponding `direct-terminal` and `claude-customer-sign-in` capabilities in its trusted customer enrollment. Set `claudeSettings` in the runner configuration:

- `accountScope` is the Settings scope derived by the API from the stage and authenticated account. The runner checks it together with its single enrolled `allowedCustomerIds` entry.
- `image` is the digest-pinned `lixpi/agent-sandbox-claude-code` image. A subscription-backed Claude profile uses this same image, owner `customer`, and auth mode `customer-sign-in`. Set `mcpRelay: true` if the profile needs Lixpi tools. [Claude Code image](../agents/claude-code/README.md#image)
- `profilesVolume` and `controlVolume` are the existing local Docker volumes used by Settings. They must be on the runner's Docker engine, which must support `volume-subpath`. Mount the control volume into the trusted runner at `/run/lixpi-claude` read-only so the runner can confirm the terminal socket is ready.

The runner's one-shot allocator reads the root-owned account mapping and returns the account UID and directory selector. Each workload mounts just that account's subdirectory. A direct terminal has a new home and workspace and shares runner capacity with conversation participants. The runner saves direct terminal reservations and cancellation receipts in its state directory, so a timed-out caller can cancel without starting a second container.

For a conversation participant, the official CLI must report an active first-party subscription sign-in before the participant can bind. The runner reads the CLI's applied model through its control protocol without sending a prompt. The first turn verifies the session and model against that selection. A confirmed signed-out status ends that launch so the user can sign in in Settings and start a new participant. Temporary CLI or connection failures leave preparation pending. Native turns recheck authentication and reuse the participant's CLI process. The process has no built-in filesystem or shell tools and uses the scoped MCP relay for authorized Lixpi tools. Shared Claude environments keep transcripts in the service's temporary home under the participant's workspace key. Dedicated Claude participants store transcripts in their own home volume. The native CLI manages credentials in the shared account path. [Claude Code authentication](https://code.claude.com/docs/en/authentication#credential-management)

## Codex Settings profiles

A customer runner can connect the user's ChatGPT account from Settings. Enable `codex-customer-sign-in` and the corresponding Codex profile ID in the signed enrollment. Set `codexSettings.image` to the digest-pinned `lixpi/agent-sandbox-codex` image and `codexSettings.accountScope` to the Settings scope derived from the stage and authenticated account. Use that image in the customer-owned Codex profile with auth mode `customer-sign-in`. An existing Claude Settings installation can provision the Codex profile by mounting its configuration volume at `/config` in a one-shot controller container and running the following command there. The command refuses an image that Claude Settings or a Claude Code profile already uses. The existing Claude profile retains its image and settings.

```sh
node --experimental-transform-types /usr/src/agent-runner/src/provision-codex-settings.ts /config/runner.json 'lixpi/agent-sandbox-codex@sha256:<digest>' codex-local
```

To move Claude to an updated workload, verify its Claude CLI and ttyd, then run the following command in the same kind of one-shot container before restarting an idle runner. It updates `claudeSettings.image` together with every customer Claude profile that used the previous Claude Settings image, and refuses the Codex image. Account profiles stay in the existing Settings volumes, so users remain signed in.

```sh
node --experimental-transform-types /usr/src/agent-runner/src/provision-claude-settings.ts /config/runner.json 'lixpi/agent-sandbox-claude-code@sha256:<digest>'
```

Keep each pinned image installed until the runner configuration no longer references it, including when pruning Docker. A terminal startup failure releases its slot once Docker confirms the owned workload has stopped. Settings reads the saved Claude subscription state using the same `claude auth status` probe and profile UID as a participant launch. Concurrent checks share a single probe and do not reserve or close a terminal.

**Connect Codex** checks free blocks and inodes on the customer runner's actual account volume as the native workload user before requesting OpenAI's device URL and user code. If the volume fills during approval, free space on that Docker engine and request a new code. Codex manages sign-in and refresh on the customer runner. The runner verifies the managed account and its paid plan before launching a participant. A per-account Docker volume holds the credential file. A separate per-participant volume stores its native thread history.

Native tools run in the participant's credential-free Docker workspace. The trusted app-server connects to its loopback exec-server with the local environment disabled. Only the trusted process mounts the account and transcript volumes. The Codex stdio MCP client runs from the participant's assigned workspace. Once the runner claims a turn, Codex reconnects to the relay and discovers the current attempt's tools before it sends the prompt. [OpenAI app-server protocol](https://developers.openai.com/codex/app-server/)

## Shared and dedicated Lixpi environments

In `./run.sh`, start `lixpi-lixpi-agent` from **Agent Environments** and start `lixpi-agent-runner`. The default Lixpi participant uses the shared environment. In a conversation's participant picker, `lixpi-shared` starts another participant in that environment and `lixpi-dedicated` starts one with its own read-only, networkless container. The dedicated profile is offered while the runner has room for another container. The selected participant reuses its container across turns while the runner renews its lease. Ending the participant waits for its graph attempts to stop and releases that participant's container.

On hosted runners, `AGENT_RUNNER_HOSTED_CONFIG.graphEnvironmentImage` names the digest-pinned Lixpi graph image. Bootstrap preloads it alongside the native images. The controller opens one networkless shared container and starts dedicated containers from the same image when a user chooses that profile. If the shared environment is unavailable, built-in turns wait for a runner that advertises a ready environment. [Hosted runner settings](../../../documentation/platform/deployment/INFRASTRUCTURE-OVERVIEW.md)

## Shared and dedicated native environments

In `./run.sh` under **Start services**, `lixpi-agent-runner`, `lixpi-claude-code`, and `lixpi-codex` are selected by default as base services. Keep them selected to have the native environments ready for chats. Each environment stays running and can host multiple participants for the enrolled local customer. The runner assigns each participant its own lease, workspace and tool relay. Claude participants keep their stream open between turns. Codex participants keep their thread and account app-server open while the Codex environment runs their authenticated, credential-free executors. [Claude Code environment](../agents/claude-code/README.md) [Codex environment](../agents/codex/README.md)

A subscription profile without file grants uses the matching shared service when its image matches the profile's pinned digest. Shared participants use the service's aggregate memory, CPU and process limits. Claude participants share their Settings account UID and get distinct groups for tool relays and workspaces. Codex executors get distinct UIDs and authenticated endpoints. Set `isolation` to `dedicated` on a profile to give its participants their own execution containers and resource limits. Any launch with file grants uses a dedicated container so Docker can attach the selected grants. An enrolled dedicated profile is available in the existing participant profile picker. Set `isolation` to `shared` when the shared service is required for grant-free launches.

On renewal, the runner releases a shared lease once it confirms that the workload is gone. If the supervisor is unreachable while its Docker container could still be running, the runner keeps the lease until shutdown or removal is confirmed.

## Starting a configured local runner

In `./run.sh`, choose **Build agent sandbox images** to build the common Node and Bash base and the Lixpi, Claude Code, and Codex images derived from it. **Start services** builds missing images for the selected local environments. The build keeps existing digest pins resolvable when it replaces their local tags. To start pinned native images, set `AGENT_ENVIRONMENT_CLAUDE_IMAGE_SUFFIX` and `AGENT_ENVIRONMENT_CODEX_IMAGE_SUFFIX` to the matching `@sha256:…` references in the stage environment. Build the controller from the repository root using the application stack's `agent-runner` profile.

```sh
docker compose --env-file .env.shelby-local -f infrastructure/docker/docker-compose.yml --profile agent-runner build lixpi-agent-runner
```

Set each harness's workload digest in the runner configuration to the image that was built for it: Claude Settings and Claude Code profiles use `lixpi/agent-sandbox-claude-code`, and Codex Settings and Codex profiles use `lixpi/agent-sandbox-codex`. The provisioning commands in [Codex Settings profiles](#codex-settings-profiles) apply those digests to an existing configuration. The local Compose service reads `runner.json` and its mode-0600 `runner.seed` from the `agent-runner-config` volume. Record the matching public enrollment with the `built-in-agent` capability under `NATS_AGENT_RUNNER_ENROLLMENTS`, select that runner with `AGENT_NATIVE_SANDBOX_RUNNER_ID`, and set `AGENT_RUNNER_VOLUME_INITIALIZER_IMAGE` to a locally available digest-pinned image. Refresh the stage's signed registration before recreating the API. [Local registration workflow](../../../dev-tools/config-utils/README.md)

```sh
docker compose --env-file .env.shelby-local -f infrastructure/docker/docker-compose.yml --profile agent-runner up -d --no-build --no-deps lixpi-api lixpi-agent-runner
```

The local runner has access to the existing Docker engine. Treat its container as trusted because that socket can also control unrelated containers on the same engine. The API and the agent workloads receive no engine socket. Each browser session starts one workload on demand and releases its capacity when it ends.

## Hosted acceptance

The hosted acceptance procedure requires an allowlisted disposable deployment with two distinct enrolled runners. It checks a real helper's report, then the local exit, stale callback rejection and automatic recovery of a second task after loss of one runner. [Hosted helper completion and runner loss](../../../documentation/code-quality/testing/TYPESCRIPT.md#hosted-helper-completion-and-runner-loss)

## Testing

Run the runner suite from the repository root. It uses an isolated fake engine to exercise launch reservations, lease expiry, container policy and scoped control.

```sh
docker compose --env-file .env.shelby-local -f infrastructure/docker/utilities/code-quality/docker-compose.typescript-test-runner.yml --profile dev run --rm --no-deps -T lixpi-typescript-test-runner agent-runner
```

For changes to Docker mounts, private scratch storage or process cleanup, the testing guide also describes the real-engine fixture and its prerequisites. [TypeScript testing guide](../../../documentation/code-quality/testing/TYPESCRIPT.md)
