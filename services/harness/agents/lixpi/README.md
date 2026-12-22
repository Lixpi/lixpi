# Lixpi agent

Lixpi runs the built-in conversation graph and input workflows. The API owns admission, checkpoints, and transcript projection. The trusted runner owns provider calls, their credentials, and the invocation's authorization. The graph environment runs with a read-only filesystem and no network. It exchanges invocation and callback frames with the runner over a private Unix socket. The environment starts as `10001:0` and refuses unexpected environment variables before loading the graph libraries.

The native harness contract shared with the runner carries the model ID and, when available from the harness, the applied reasoning effort from session preparation. It also carries the harness's native delegation report and an optional source of observed native subagent activity. Adapters fill a bounded observation log that keeps verified lineage, stable event IDs and explicit partial coverage, and the runner reads it in batches.

## Rejected tool input

The [graph](src/harness.ts) sends the proposed arguments to the API for authorization. For an authorized call it charges the tool budget and then checks the schema. If validation fails, the graph skips execution and returns `AGENT_TOOL_INPUT_INVALID` with an `issues` list naming the rejected fields and what the schema accepts. The model can correct the call in the same turn. The [API](../../../api/src/llm/agent/conversation-graph-worker-ports.ts) consumes a single-use permit and rechecks access when the graph asks it to execute an application tool.

## Shared and dedicated environments

In `./run.sh`, open **Start services** and select `lixpi-lixpi-agent` under **Agent Environments** and `lixpi-agent-runner`. The shared environment keeps a bounded reserve of preloaded workers, and the default Lixpi participant uses it. In the conversation participant picker, `lixpi-shared` adds another participant in the shared service. `lixpi-dedicated` starts a separate container from the same image. Its runner-managed lease keeps that container ready across turns. Ending the participant releases the environment.

For hosted runners, set `graphEnvironmentImage` in `AGENT_RUNNER_HOSTED_CONFIG` to the published image digest. Bootstrap preloads it and the runner uses it for shared and dedicated environments. [Agent runner configuration](../../runner/README.md#shared-and-dedicated-lixpi-environments)

## Image and checks

The environment derives from the [sandbox base](../../sandbox-base/README.md). **Build agent sandbox images** in `./run.sh` builds it together with the Claude Code and Codex images. Lixpi installs its graph dependencies at build time and removes the Node package managers from the runtime image.

The Dockerized `agent-lixpi` test domain covers graph execution and the environment protocol, including the dedicated lease and participant boundary. [TypeScript test commands](../../../../documentation/code-quality/testing/TYPESCRIPT.md)
