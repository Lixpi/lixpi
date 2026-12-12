# Codex

The customer agent runner starts an account-only Codex app-server for OpenAI's device sign-in. A conversation uses a separate app-server with its own transcript volume and the selected user's managed credential volume. The executor runs in the participant's sandbox. The runner reads the model and any reasoning effort from the app-server's thread start or resume response when the session binds. The participant app-server applies the workspace's native collaboration setting to the Codex v2 tool catalog. A catalog that explicitly disables native collaboration reports unsupported control. A reported native child is linked from a verified spawn or descendant thread event before the adapter reads its paged history. Codex v2 reports a child only as activity on its parent during a root turn, and that activity is not proof of descent. The adapter reads the candidate's exact thread metadata and links it only when the parent is the root or an already verified child. Child events that arrive before that proof are kept in a bounded buffer and applied only after it. Each child turn names the root turn that caused it, and only a child turn that belongs to that root turn and was unknown when the work was reported can settle the work. Reported work stays held, including after the root turn ends, until the child's own turn reports a final status. The adapter then reads the child's recent persisted turns, so the turn's visible result is imported before the work is released. A report that never produces a child turn keeps the work held and marks the child partial. When a thread resumes, the adapter rebuilds the earlier child tree from root history, the same metadata proof and each child's recent turns, and reports it as partial history. A new root turn discards observations still queued from an earlier attempt and reintroduces those children as partial. Child history contains the visible items the harness exposes and can be partial. [Native subagents](../../runner/README.md#native-subagents) [Agent runner configuration](../../runner/README.md#codex-settings-profiles)

## Image

`lixpi/agent-sandbox-codex` adds the pinned Codex CLI and the account app-server launcher to the [sandbox base](../../sandbox-base/README.md). Build the workload image through **Build agent sandbox images** in `./run.sh`. The runner starts workloads using the image pinned in their profile. [Starting a configured local runner](../../runner/README.md#starting-a-configured-local-runner)

## Shared native environment

The optional `agent-environments` Compose profile runs `lixpi-codex` for an enrolled local customer. It accepts leases from the trusted Agent Runner over the root-only `codex.sock` socket. Each lease gets a distinct workspace, Unix UID, and loopback executor port. The service returns a fresh connection token to the runner and gives the executor only its digest. The trusted account app-server connects to that executor. The execution service mounts neither the credential volume nor native transcript history.

When a lease expires or the runner removes it, the service closes the executor's process group and checks for any remaining processes with that lease's Unix UID. A service restart invalidates old handles. Set `AGENT_ENVIRONMENT_CODEX_IMAGE_SUFFIX` to `@sha256:<digest>` to pin the daemon image used by Compose.

## Verifying a change

The shared environment control fixture checks UID-scoped quiescence, workspace retention, and endpoint rotation on restart. [Shared environment fixture](../lixpi/src/native-environments/environment-control.fixture.ts)

The offline device sign-in fixture uses a loopback issuer and inert claims to verify that a fresh Codex process reads a managed account saved by device sign-in. Run it from the repository root in the Codex image.

```sh
docker run --rm --network none --read-only --user 10001:10001 --cap-drop ALL --security-opt no-new-privileges --tmpfs /tmp -v "$PWD/services/harness/agents/codex/src/codex-device-storage.fixture.ts:/proof.ts:ro" --entrypoint node lixpi/agent-sandbox-codex /proof.ts
```
