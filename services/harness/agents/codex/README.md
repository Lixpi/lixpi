# Codex

The customer agent runner starts an account-only Codex app-server for OpenAI's device sign-in. A conversation uses a separate app-server with its own transcript volume and the selected user's managed credential volume. The executor runs in the participant's sandbox. [Agent runner configuration](../../runner/README.md#codex-settings-profiles)

## Image

`lixpi/agent-sandbox-codex` adds the pinned Codex CLI and the account app-server launcher to the [sandbox base](../../sandbox-base/README.md). Build the workload image through **Build agent sandbox images** in `./run.sh`. The runner starts workloads using the image pinned in their profile. [Starting a configured local runner](../../runner/README.md#starting-a-configured-local-runner)

## Shared native environment

The optional `agent-environments` Compose profile runs `lixpi-codex` for an enrolled local customer. It accepts leases from the trusted Agent Runner over the root-only `codex.sock` socket. Each lease gets a distinct workspace, Unix UID, and loopback executor port. The service returns a fresh connection token to the runner and gives the executor only its digest. The trusted account app-server connects to that executor. The execution service mounts neither the credential volume nor native transcript history.

When a lease expires or the runner removes it, the service closes the executor's process group and checks for any remaining processes with that lease's Unix UID. A service restart invalidates old handles. Set `AGENT_ENVIRONMENT_CODEX_IMAGE_SUFFIX` to `@sha256:<digest>` to pin the daemon image used by Compose.

## Verifying a change

The offline device sign-in fixture uses a loopback issuer and inert claims to verify that a fresh Codex process reads a managed account saved by device sign-in. Run it from the repository root in the Codex image.

```sh
docker run --rm --network none --read-only --user 10001:10001 --cap-drop ALL --security-opt no-new-privileges --tmpfs /tmp -v "$PWD/services/harness/agents/codex/src/codex-device-storage.fixture.ts:/proof.ts:ro" --entrypoint node lixpi/agent-sandbox-codex /proof.ts
```
