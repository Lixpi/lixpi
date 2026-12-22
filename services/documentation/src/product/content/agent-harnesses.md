# Harness

A **harness** runs the loop that turns an instruction into a result. It builds context, asks a model what to do next, executes permitted tools and feeds the observations back into the next step. A **runner** starts and supervises that loop. The API decides which results it will accept.

Consider two assignments from the [benchmark investigation](./agent-orchestration.md). A Lixpi agent needs to count outcomes in the run records. Codex needs to inspect two revisions of the scorer. Both owe the lead a report, but the code that reads the data, the process that calls the model and the state available after a restart differ.

## Two ways to run an assignment

The built-in graph asks the runner to call the model. An external harness such as Codex runs its own model session. In both cases the API checks access to workspace operations and the runner controls the workload.

```lixpi-canvas
{
  "title": "Who calls the model?",
  "description": "The Lixpi graph asks the runner to call its model. Codex calls its provider from the app server. Both reach Lixpi tools through the runner, and only the Codex executor runs commands against the checkout.",
  "nodes": [
    {
      "id": "graph",
      "title": "Lixpi graph",
      "summary": "A worker requests **inference** over a private socket to compare the selected records.",
      "detail": "The worker cannot open a network connection. It sends typed requests to the runner and receives model output over the socket.",
      "service": { "provider": "Run comparison" },
      "icon": "lixpi",
      "grid": { "column": 0, "row": 1 }
    },
    {
      "id": "runner",
      "title": "Trusted runner",
      "summary": "The runner calls the **authorized endpoint** with its credentials and relays tool requests to the API.",
      "detail": "The runner uses the route authorized by the API and relays tool calls and checkpoint writes to the API.",
      "service": { "provider": "Execution controller" },
      "grid": { "column": 1, "row": 1 }
    },
    {
      "id": "route",
      "title": "Model endpoint",
      "summary": "The endpoint returns model output to the **runner**, which passes it to the graph.",
      "detail": "A registered route can reach a hosted service or a model near the customer runner. The graph cannot switch endpoints.",
      "service": { "provider": "Route selected by the API" },
      "grid": { "column": 2, "row": 1 }
    },
    {
      "id": "executor",
      "title": "Codex executor",
      "summary": "The executor inspects the **read-only checkout** without credentials and returns output to Codex.",
      "detail": "In this example, the runner exposes only the selected revision files. Command execution stays separate from the signed-in process.",
      "service": { "provider": "Scoring review" },
      "icon": "code",
      "grid": { "column": 0, "row": 2 }
    },
    {
      "id": "app",
      "title": "Codex app server",
      "summary": "The app server runs the **native turn**, requests commands and calls its provider directly.",
      "detail": "The adapter starts or resumes the participant thread. Requests to use Lixpi tools go through the attempt's private relay.",
      "service": { "provider": "Participant thread" },
      "icon": "code",
      "grid": { "column": 1, "row": 2 }
    },
    {
      "id": "provider",
      "title": "Native provider",
      "summary": "The provider handles inference under the **signed-in account** and returns output to Codex.",
      "detail": "The native harness uses its own provider session and usage accounting. Lixpi still checks access to workspace operations.",
      "service": { "provider": "Codex account" },
      "grid": { "column": 2, "row": 2 }
    },
    {
      "id": "api",
      "title": "Application API",
      "summary": "The API authorizes **inference** or returns a saved result. It checks both harnesses' workspace calls.",
      "detail": "For built-in work the API also stores checkpoints and records model outcomes. The Codex account handles its own provider usage.",
      "service": { "provider": "Authorization and receipts" },
      "shapeId": "cloud/aws/architecture-service-icons/containers/arch_aws-fargate_64",
      "grid": { "column": 1, "row": 0 }
    }
  ],
  "edges": [
    { "source": "graph", "target": "runner", "kind": "forward", "label": "Private socket", "bidirectional": true },
    { "source": "runner", "target": "api", "kind": "forward", "label": "Calls and checks", "bidirectional": true },
    { "source": "runner", "target": "route", "kind": "forward", "label": "Inference", "bidirectional": true },
    { "source": "runner", "target": "app", "kind": "forward", "label": "Control and tools", "bidirectional": true },
    { "source": "app", "target": "executor", "kind": "forward", "label": "Command and output", "bidirectional": true },
    { "source": "app", "target": "provider", "kind": "forward", "label": "Inference", "bidirectional": true }
  ],
  "columns": [["graph", "executor"], ["api", "runner", "app"], ["route", "provider"]]
}
```

For example, the trusted Codex app server mounts the account and transcript volumes. It connects to a separate executor to run commands. The executor sees the checkout the customer shared and has no access to those credentials. The [swarm collects the result](./agent-swarms.md#how-reports-become-inputs) the same way it collects a Lixpi report.

## Runner placement and isolation

An enrolled runner advertises its supported environments, model routes and execution slots. Lixpi operates hosted runners in a private fleet. A customer can enroll a runner near a local model or a repository that must stay on their network.

For a built-in turn, the API filters runners by customer, route, profile and isolation requirements. It compares the fraction of occupied slots on eligible runners. For an existing native participant, the API follows its **binding** to the runner, workload and account that hold the session. A free slot on another machine cannot resume that thread by itself.

The runner reserves capacity during preparation, records ownership locally and enforces resource limits. The environment determines what can stay ready between turns.

| Environment | What stays ready | What stays private |
| --- | --- | --- |
| Shared Lixpi | A pool of preloaded workers. Each handles one invocation and exits. | Each worker has its own process. The API stores checkpoints for its conversation. |
| Shared Claude Code or Codex | The service and configured account can serve several participants. | Each participant has a lease, workspace and tool relay. The harness keeps its session or thread. |
| Dedicated | The runner keeps a container for one participant while its lease lasts. | The participant gets separate resource limits. A built-in invocation still uses a fresh worker. |

A native launch with file grants uses a dedicated environment. For the scoring review the runner resolves the checkout against allowed roots and enforces read-only access. A writable grant uses a filesystem service on the runner. A writer claims an individual file and needs a valid ticket for each write. Other workers can still edit neighboring files. The runner keeps its configuration, credentials and Docker socket outside the grant.

## Inside a Lixpi turn

The API can accept the run comparison before a worker is available. It records the assignment so the worker can pick up the right question and inputs when a slot opens.

### Admission and execution

For a new built-in request, the API commits the message, turn, command, event, duplicate-submission receipt and dispatch instruction in one DynamoDB transaction. Retrying the same client message ID can recover that receipt. When a lead delegates to a Lixpi worker, the worker gets its own backing conversation and the assignment enters it as a turn.

An API replica picks up the [JetStream job](./agent-orchestration.md#how-work-reaches-a-participant), reloads the command and rechecks the account. It reconciles any expired predecessor, takes a renewable owner lease and advances the owner epoch. It records the runner assignment before sending the `run` message over NATS. The runner calls `admit-run` to bind one execution to that invocation.

### The reasoning loop

The worker starts a Deep Agents graph with an empty process environment and a read-only filesystem. It has no network, NATS connection, Docker socket or provider credentials. Its private Unix socket connects it to the runner.

```lixpi-canvas
{
  "title": "How the graph checks a run record",
  "description": "Start at Prepare context. The runner carries requests and results between the isolated graph and the API. At each model response the graph can finish or try a tool. Follow the middle branch to see how a bad request returns to the model.",
  "nodes": [
    {
      "id": "context",
      "title": "Prepare context",
      "summary": "The graph checks ownership and prepares **messages** and available tools for the next model call.",
      "detail": "On its first step the graph loads the checkpoint for this conversation or starts from the accepted messages. It checks tool availability again before each model call.",
      "service": { "provider": "Lixpi graph" },
      "icon": "lixpi",
      "grid": { "column": 0, "row": 1 }
    },
    {
      "id": "model",
      "title": "Ask the model",
      "summary": "The runner uses a **saved response** from the API or calls the model with the API's authorization.",
      "detail": "The API opens a model receipt. A completed call returns its saved response. An unresolved submission blocks another request under that identity.",
      "service": { "provider": "Trusted runner" },
      "grid": { "column": 0, "row": 0 }
    },
    {
      "id": "call",
      "title": "Answer or use a tool",
      "summary": "The model can **answer** or ask for evidence. Here it requests the newer run.",
      "detail": "A request names the tool and its proposed arguments. A final answer without another tool call can leave the loop here.",
      "service": { "provider": "Model response" },
      "grid": { "column": 1, "row": 0 }
    },
    {
      "id": "validate",
      "title": "Check the request",
      "summary": "The API checks scope and charges the budget. The graph rejects **invalid arguments** before execution.",
      "detail": "After the API authorizes the proposed call, it charges the tool budget and issues a permit for this application tool. Invalid input returns a field error to the model.",
      "service": { "provider": "Graph and API" },
      "icon": "lixpi",
      "grid": { "column": 1, "row": 1 }
    },
    {
      "id": "read",
      "title": "Read the record",
      "summary": "The API consumes a **single-use permit**, checks access again and runs the tool.",
      "detail": "The permit ties the tool name to its call ID. The API checks the actual input before invoking the registered tool.",
      "shapeId": "cloud/aws/architecture-service-icons/containers/arch_aws-fargate_64",
      "service": { "provider": "Application API" },
      "grid": { "column": 1, "row": 2 }
    },
    {
      "id": "result",
      "title": "Use the result",
      "summary": "The runner returns **80 correct answers** to the graph. The model can now request the baseline.",
      "detail": "The result goes into the worker's private reasoning context. It can request the baseline next or report both counts.",
      "service": { "provider": "Lixpi graph" },
      "icon": "lixpi",
      "grid": { "column": 0, "row": 2 }
    },
    {
      "id": "done",
      "title": "Report the result",
      "summary": "When both counts are known, the worker reports **80 correct in each run**. The API checks the attempt.",
      "detail": "The worker includes the records it checked. The API accepts a task report only for the current attempt and notifies the lead.",
      "service": { "provider": "Lixpi worker" },
      "icon": "lixpi",
      "grid": { "column": 2, "row": 0 }
    }
  ],
  "edges": [
    { "source": "context", "target": "model", "kind": "forward", "label": "Messages" },
    { "source": "model", "target": "call", "kind": "forward", "label": "Response" },
    { "source": "call", "target": "done", "kind": "forward", "label": "Final answer" },
    { "source": "call", "target": "validate", "kind": "forward", "label": "Tool request" },
    { "source": "validate", "target": "context", "kind": "forward", "label": "Field error" },
    { "source": "validate", "target": "read", "kind": "forward", "label": "Valid input" },
    { "source": "read", "target": "result", "kind": "forward", "label": "Tool result" },
    { "source": "result", "target": "context", "kind": "forward", "label": "Next step" }
  ],
  "columns": [["model", "context", "result"], ["call", "validate", "read"], ["done"]]
}
```

For this [workspace tool](./capabilities.md), the graph sends the proposed arguments to the API for authorization. If the call is in scope but fails schema validation, the model gets `AGENT_TOOL_INPUT_INVALID` and can correct the fields in the same turn. That call still counts against the budget. The API never executes the invalid operation. Private scratch commands follow a separate sandbox path.

LangGraph can save progress throughout the loop. The API checks the owner and continuation before accepting checkpoint writes. It separately authorizes metered calls and records usage. Once the worker has checked both runs, it reports the counts and the records it inspected. The API verifies the attempt before accepting that report. The graph process exits, and a shared environment can hand the next invocation to another preloaded worker.

## Claude Code, Codex and custom harnesses

For the scoring review, Codex already has a binding. The API offers a **delivery reference** to that binding. A supported participant can receive it through the Synadia Agents SDK on scoped NATS subjects. If the binding lacks SDK support or discovery finds no service, the API can offer it directly over NATS. An unconfirmed SDK offer stays unresolved. Sending a second offer immediately could start competing work.

### From delivery to a native turn

An SDK acknowledgement describes delivery of the offer. Codex still needs permission to start. If `accept` returns a duplicate grant, the runner finishes handling that offer without opening another turn. The original execution can continue. With a new grant the runner requests `nativeStart` through `renew` before sending the prompt.

```lixpi-canvas
{
  "title": "How Codex claims the scoring review",
  "description": "Read the top row from left to right. Once the API permits a turn, the app server sends commands to the executor and gets their output back. Follow the final finding to the left through the runner to the API.",
  "nodes": [
    {
      "id": "offer",
      "title": "Offer the task",
      "summary": "The API sends a **delivery reference** to the runner bound to Codex.",
      "detail": "The Synadia service or the direct NATS handler carries the offer. Its acknowledgement does not grant permission to start a model call.",
      "shapeId": "messaging/synadia/logos/nats",
      "service": { "provider": "NATS" },
      "grid": { "column": 0, "row": 0 }
    },
    {
      "id": "claim",
      "title": "Claim the attempt",
      "summary": "The runner calls **accept** with the thread ID. A duplicate grant starts no new turn.",
      "detail": "The API checks the stored assignment and the participant binding. The runner does not open a new turn for a duplicate grant.",
      "shapeId": "cloud/aws/architecture-service-icons/containers/arch_aws-fargate_64",
      "service": { "provider": "Runner and API" },
      "grid": { "column": 1, "row": 0 }
    },
    {
      "id": "permit",
      "title": "Request a start",
      "summary": "The runner requests **nativeStart** on renewal. It needs the API's permission and an unexpired lease.",
      "detail": "The runner must receive nativeStartGranted and an unexpired lease for the current ownership epoch before it invokes the harness.",
      "service": { "provider": "Runner and API" },
      "grid": { "column": 2, "row": 0 }
    },
    {
      "id": "turn",
      "title": "Open the turn",
      "summary": "The app server starts the **native turn**. The runner registers its ID with the API and renews the lease.",
      "detail": "The runner sends the thread and turn IDs on renewal. This connects native activity to the active Lixpi attempt.",
      "service": { "provider": "Codex app server" },
      "icon": "code",
      "grid": { "column": 2, "row": 1 }
    },
    {
      "id": "review",
      "title": "Inspect the checkout",
      "summary": "The executor reads the **scorer revisions** and returns command output to the app server.",
      "detail": "The runner renews independently of model text. Commands run in the sandbox with read-only access to the selected checkout.",
      "service": { "provider": "Codex executor" },
      "icon": "code",
      "grid": { "column": 2, "row": 2 }
    },
    {
      "id": "settle",
      "title": "Commit the report",
      "summary": "The API checks ownership and saves the **numbered report** with a notice for the lead.",
      "detail": "The API ties the report and completion receipt to the task. A successful direct message instead uses finish and can update the transcript.",
      "shapeId": "cloud/aws/architecture-service-icons/containers/arch_aws-fargate_64",
      "service": { "provider": "Application API" },
      "grid": { "column": 0, "row": 1 }
    },
    {
      "id": "submit",
      "title": "Submit the finding",
      "summary": "Codex found the **timeout filter**. The runner sends the finding and attempt identity to the API.",
      "detail": "The runner links the result to the same grant it used to open the native turn. It cannot transfer the finding to a replacement attempt.",
      "service": { "provider": "Agent runner" },
      "grid": { "column": 1, "row": 1 }
    }
  ],
  "edges": [
    { "source": "offer", "target": "claim", "kind": "forward", "label": "Reference" },
    { "source": "claim", "target": "permit", "kind": "forward", "label": "New grant" },
    { "source": "permit", "target": "turn", "kind": "forward", "label": "Start granted" },
    { "source": "turn", "target": "review", "kind": "forward", "label": "Command and output", "bidirectional": true },
    { "source": "turn", "target": "submit", "kind": "forward", "label": "Final finding" },
    { "source": "submit", "target": "settle", "kind": "forward", "label": "complete" }
  ],
  "columns": [["offer", "settle"], ["claim", "submit"], ["permit", "turn", "review"]]
}
```

If Codex needs a Lixpi operation, its private Model Context Protocol (MCP) relay exposes the permitted tools. The API checks the current session, grant, attempt and target on each call. When Codex answers a direct question, the runner uses `finish` to settle the reply in the [conversation transcript](./prosemirror-transactions.md#an-agent-writes-while-every-editor-is-closed). A late result cannot complete a replacement attempt.

### What each adapter can control

| Harness | How it keeps context | How the runner interacts with it |
| --- | --- | --- |
| Claude Code | The CLI uses the selected account profile and native session. | The adapter exchanges streaming JSON. It offers interruption when the CLI can acknowledge it. |
| Codex | The app server starts or resumes a thread. The executor runs separately in the sandbox. | The adapter can steer or interrupt a turn. Approval and clarification requests depend on the configured bridge. |
| Customer harness | A customer runner negotiates a protocol and a stable handle for resuming the session. | The adapter must accept prompts. It declares steering, interruption and MCP support separately. |

Suppose Codex needs permission to run `git status --short` and wants to know which revision to review. Those are two different decisions.

- **Permission to act.** For a current attempt, the API can send an allowlisted command preview to the assigning participant acting for the same authorized user. A file change needs human review. The conversation owner or requester can review it in the browser if they have workspace write access.
- **Clarification.** A question about the intended revision goes to the assigner or the lead according to the conversation owner's preference.

Approvals and answers to questions carry the attempt identity. If the team replaces the reviewer while a question is open, the old answer cannot authorize the new reviewer.

## When execution stops

The runner renews its lease independently of model output. A long, quiet inference can still be healthy. If the runner loses NATS and the lease expires, it stops the named workload locally. It confirms the stop only after the process is gone and the runner has saved that state.

For a **built-in turn**, the runner handles provider calls itself. Before it issues a clean exit receipt it waits for outstanding results and usage acknowledgements. A **native harness** manages its own provider session. The runner can confirm that the process stopped, but that alone cannot tell the API which provider requests completed.

The API checks several identities because different parts of an investigation can restart independently.

| Identity | What a stale message could otherwise do |
| --- | --- |
| Session generation | Apply work from an earlier session to the current one |
| Owner epoch | Let a former API owner commit after another replica took over |
| Invocation and execution nonces | Let a second execution answer callbacks for the same dispatch |
| Attempt grant and lease | Let a previous assignee complete a corrected task or use its tools |

A **checkpoint** records where reasoning stopped. A **receipt** records what happened to an operation. If the worker submitted a paid request and lost the response, a checkpoint alone cannot establish whether the provider processed it. For the same model call, the API returns a saved response if it has one. A submitted call with no confirmed outcome blocks resubmission. A tool budget entry only records a charge, so a successor must check the actual resource or the tool's own receipt before repeating a change.

A built-in turn can resume from checkpoints in its own conversation. A replacement participant may start a new conversation. A native harness needs its own session history, and the runner leaves an unknown native outcome unresolved. [Task recovery](./agent-swarms.md#corrections-during-execution) passes the successor the evidence it can check and identifies the work that remains uncertain.
