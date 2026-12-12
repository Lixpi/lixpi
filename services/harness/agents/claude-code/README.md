# Claude Code

The customer agent runner starts this workload when a user opens a Claude Code terminal or adds a Claude Code conversation participant. The runner resolves the account's Settings profile before it starts the container. Claude Code runs as that account's operating-system user, and the workload mounts only its assigned profile subdirectory. Claude Code owns sign-in and credential refresh. [Agent runner configuration](../../runner/README.md#claude-code-settings-profiles)

A browser terminal keeps its home and workspace for the lifetime of the session. The API relays one private session socket and asks the runner to retire the workload when the browser disconnects. From Settings, **Connect Claude Code** opens the vendor approval page. If Claude returns a code, select **Open Claude Code terminal** in Settings and paste the code into the waiting session.

A conversation participant reads the same account profile and stores its native conversation history in its own home. A network-disabled preflight runs Claude Code’s native auth status command before the runner creates the participant. The same probe serves Settings. It gives the CLI 7.5 seconds to report local account state within the runner’s Docker and broker reply deadlines. It reports confirmed signed-out status or an unallocated profile separately from a CLI, container, or storage failure. The profile allocation command runs inside a separate, short-lived container. The runner reads the model and any applied effort from the CLI's `get_settings` response when the session binds. Before submitting a prompt, it checks those values again and closes the session if either has changed.

## Image

`lixpi/agent-sandbox-claude-code` adds the pinned Claude Code package, ttyd, tmux, the browser terminal supervisor and the Claude profile helpers to the [sandbox base](../../sandbox-base/README.md). The base provides Node, Bash, the unprivileged sandbox user and `/workspace`. Build the workload image through **Build agent sandbox images** in `./run.sh`. The runner starts workloads using the image pinned in their profile. [Starting a configured local runner](../../runner/README.md#starting-a-configured-local-runner)

## Shared native environment

The optional `agent-environments` Compose profile runs `lixpi-claude-code` for an enrolled local customer. It accepts control requests from the trusted Agent Runner over the root-only `claude-code.sock` socket. The service reads the selected account profile from the same Settings volume as the direct terminal. Participants share the account's Unix UID and Claude profile. Each participant has a separate Unix group, workspace, process, and MCP relay. Claude's built-in tools are disabled in participant print mode. When the workspace allows Claude Code's own subagents, the runner ends the participant arguments with `--tools Agent`. The service accepts that one choice and keeps the other built-in tools off. The adapter reports native Task activity from the parent tool invocation and matching stream events. It reports the visible messages and summaries those events carry. It never reads a task's output file. [Native subagents](../../runner/README.md#native-subagents)

When a lease expires or the runner removes it, the service closes the participant's process group and clears its transcript subtree. A runner reconnecting to a live lease can reopen the Claude session from that transcript. Restarting the Claude service clears its temporary home and ends its leases. Lixpi retains the conversation and disconnects the old participant. A new launch opens a fresh Claude session. The direct terminal uses its own workload and control socket. Set `AGENT_ENVIRONMENT_CLAUDE_IMAGE_SUFFIX` to `@sha256:<digest>` to pin the daemon image used by Compose.

## Verifying a change

The shared Claude environment fixture checks GID-scoped quiescence and keeps the selected workspace and both participants' transcripts through restart. [Shared environment fixture](src/claude-environment.fixture.ts)

After building the workload images, run the unit tests from the repository root. They cover the Claude Code terminal and profile helpers, so they run in the Claude Code image. The checkout mount is read-only and each test creates its own temporary account directories.

```sh
docker run --rm --network none --read-only --tmpfs /tmp -v "$PWD/services/harness/agents/claude-code:/sandbox:ro" --entrypoint node lixpi/agent-sandbox-claude-code --test '/sandbox/src/*.test.ts'
```

The [browser sign-in fixture](src/browser-sign-in.fixture.ts) takes the 64-character terminal ID for an already running disposable `login` workload. Run the fixture with Node in a separate container and mount both its source directory and the proof control volume read-only. Mount the control volume at `/run/lixpi-claude`. It checks the vendor approval URL, terminal attachment, reconnect and close without submitting a sign-in code.
