# Agent sandbox

The customer agent runner starts this workload when a user opens a Claude Code terminal or adds a Claude Code conversation participant. The runner resolves the account's Settings profile before it starts the container. Claude Code runs as that account's operating-system user, and the workload mounts only its assigned profile subdirectory. Claude Code owns sign-in and credential refresh. [Agent runner configuration](../../README.md#claude-code-settings-profiles)

A browser terminal keeps its home and workspace for the lifetime of the session. The API relays one private session socket and asks the runner to retire the workload when the browser disconnects. From Settings, **Connect Claude Code** opens the vendor approval page. If Claude returns a code, select **Open Claude Code terminal** in Settings and paste the code into the waiting session.

A conversation participant reads the same account profile and stores its native conversation history in its own home. A network-disabled preflight runs Claude Code’s native auth status command before the runner creates the participant. The same probe serves Settings. It gives the CLI 7.5 seconds to report local account state within the runner’s Docker and broker reply deadlines. It reports confirmed signed-out status or an unallocated profile separately from a CLI, container, or storage failure. The profile allocation command runs inside a separate, short-lived container.

The same image supplies the Codex app-server and Codex workspace executor. Settings starts an account-only app-server for OpenAI's device login. A conversation uses a separate app-server with its own transcript volume and the selected user's managed credential volume. Its executor runs in the participant's sandbox. [Codex Settings configuration](../../README.md#codex-settings-profiles)

## Verifying a change

After building the workload image, run its unit tests from the repository root. The checkout mount is read-only and each test creates its own temporary account directories.

```sh
docker run --rm --network none --read-only --tmpfs /tmp -v "$PWD/services/agent-runner/workloads/agent-sandbox:/sandbox:ro" --entrypoint node lixpi/agent-sandbox --test '/sandbox/src/*.test.ts'
```

The offline Codex device fixture uses a loopback issuer and inert claims to verify that a fresh native process reads a managed account saved by device login. Run it without a live account or network access.

```sh
docker run --rm --network none --read-only --user 10001:10001 --cap-drop ALL --security-opt no-new-privileges --tmpfs /tmp -v "$PWD/services/agent-runner/workloads/agent-sandbox/src/codex-device-storage.fixture.ts:/proof.ts:ro" --entrypoint node lixpi/agent-sandbox /proof.ts
```

The [browser sign-in fixture](src/browser-sign-in.fixture.ts) takes the 64-character terminal ID for an already running disposable `login` workload. Run the fixture with Node in a separate container and mount both its source directory and the proof control volume read-only. Mount the control volume at `/run/lixpi-claude`. It checks the vendor approval URL, terminal attachment, reconnect and close without submitting a sign-in code.

