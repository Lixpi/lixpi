# Harness

Within an [agent session](./agent-orchestration.md), the harness determines how a participant runs. A built-in turn uses a Lixpi graph worker. For Claude Code or Codex, the runner talks to the agent through an adapter that understands its native protocol. A customer can also supply a harness on a runner they control.

The distinction matters for credentials and recovery. A Lixpi worker asks the runner to call the model and saves checkpoints through the API. A native harness uses its own provider account and keeps its own session history. Both can work in the same [swarm](./agent-swarms.md).

## From an accepted command to running work

The API checks the sender, context and recipient. For a built-in turn, one DynamoDB transaction commits the user message, turn, command, event, duplicate-submission receipt and intent to dispatch. The caller can now rely on the request being recorded. The work may still be waiting for a runner slot.

```lixpi-canvas
{
  "title": "Ownership and dispatch for a built-in turn",
  "description": "The API’s acceptance, JetStream delivery and runner assignment have separate receipts and conditions. Native intents use the participant execution path.",
  "nodes": [
    {
      "id": "command",
      "title": "API admission",
      "summary": "The API checks the sender, context and recipient. A **client message ID** prevents duplicate turns.",
      "detail": "The API normalizes input and acknowledges only after the turn and its dispatch intent are committed.",
      "shapeId": "cloud/aws/architecture-service-icons/containers/arch_aws-fargate_64",
      "service": {
        "provider": "Application API"
      },
      "position": {
        "x": 0,
        "y": 0
      },
      "dimensions": {
        "width": 320,
        "height": 148
      }
    },
    {
      "id": "outbox",
      "title": "Accepted transaction",
      "summary": "One transaction saves the message, turn, command and a **pending outbox record** for dispatch recovery.",
      "detail": "The same transaction records the user message, event, idempotent acknowledgement and canonical dispatch.",
      "shapeId": "cloud/aws/architecture-service-icons/database/arch_amazon-dynamodb_64",
      "service": {
        "provider": "DynamoDB"
      },
      "position": {
        "x": 440,
        "y": 0
      },
      "dimensions": {
        "width": 320,
        "height": 148
      }
    },
    {
      "id": "queue",
      "title": "JetStream work queue",
      "summary": "JetStream queues dispatches for API consumers. Each retry uses the **original dispatch ID**.",
      "detail": "The dispatcher removes the due row after JetStream confirms publication. The consumer reloads the stored record.",
      "shapeId": "messaging/synadia/logos/nats",
      "service": {
        "provider": "NATS JetStream"
      },
      "position": {
        "x": 880,
        "y": 0
      },
      "dimensions": {
        "width": 320,
        "height": 148
      }
    },
    {
      "id": "result",
      "title": "Callback authority",
      "summary": "The API saves receipts and checkpoints, then projects authorized results into the **conversation document**.",
      "detail": "The API checks current ownership and continuation before accepting tool effects and other callbacks.",
      "shapeId": "cloud/aws/architecture-service-icons/containers/arch_aws-fargate_64",
      "service": {
        "provider": "Application API"
      },
      "position": {
        "x": 0,
        "y": 256
      },
      "dimensions": {
        "width": 320,
        "height": 148
      }
    },
    {
      "id": "placement",
      "title": "Runner assignment",
      "summary": "The API saves its runner choice and sends a scoped NATS manifest. Each invocation allows **one execution nonce**.",
      "detail": "Placement considers customer, model route, environment and load. The runner admits a single execution nonce for the invocation.",
      "icon": "code",
      "service": {
        "provider": "API directory + trusted runner"
      },
      "position": {
        "x": 440,
        "y": 256
      },
      "dimensions": {
        "width": 320,
        "height": 148
      }
    },
    {
      "id": "owner",
      "title": "Conversation owner",
      "summary": "The next owner confirms the previous owner’s exit, takes a **renewable lease** and advances the epoch.",
      "detail": "Current account and workspace access supplement the owner and continuation fences. A prior graph exit needs reconciliation before new ownership.",
      "shapeId": "cloud/aws/architecture-service-icons/database/arch_amazon-dynamodb_64",
      "service": {
        "provider": "API + DynamoDB"
      },
      "position": {
        "x": 880,
        "y": 256
      },
      "dimensions": {
        "width": 320,
        "height": 148
      }
    }
  ],
  "edges": [
    {
      "source": "command",
      "target": "outbox",
      "kind": "forward",
      "label": "Accept task"
    },
    {
      "source": "outbox",
      "target": "queue",
      "kind": "forward",
      "label": "Queue work"
    },
    {
      "source": "queue",
      "target": "owner",
      "kind": "forward",
      "label": "Take lease"
    },
    {
      "source": "owner",
      "target": "placement",
      "kind": "forward",
      "label": "Assign runner"
    },
    {
      "source": "placement",
      "target": "result",
      "kind": "forward",
      "label": "Callbacks",
      "bidirectional": true
    }
  ],
  "columns": [
    [
      "command",
      "result"
    ],
    [
      "outbox",
      "placement"
    ],
    [
      "queue",
      "owner"
    ]
  ]
}
```

The [shared dispatch queue](./agent-orchestration.md#how-work-reaches-a-participant) delivers the job to an API process through the `api-agent-conversations` consumer. The process reloads the accepted command and rechecks the account before it starts a turn.

For a built-in graph, the API reconciles any expired predecessor before acquiring a renewable owner lease and advancing the owner epoch. It persists the runner choice before sending a signed dispatch. Native participant deliveries follow the existing participant binding and require a grant for the current attempt.

## Runner placement and isolation

Each enrolled runner advertises the environments and model routes it supports and how many execution slots it can offer. The API filters the available runners by customer, route, profile and isolation requirements. For eligible built-in placements it compares the share of slots already in use. Control messages for a running workload go to the selected runner.

```lixpi-canvas
{
  "title": "Placement, dispatch and runner environments",
  "description": "Hosted and customer controllers enroll under the same API placement contract. Model routes, file grants and available slots determine where an admitted workload can run.",
  "nodes": [
    {
      "id": "hosted",
      "title": "Hosted placement",
      "summary": "Lixpi’s private fleet accepts hosted work through enrolled controllers that advertise **available execution slots**.",
      "detail": "Lixpi operates enrolled controllers on EC2 with configured profiles and finite execution slots.",
      "shapeId": "cloud/aws/architecture-service-icons/compute/arch_amazon-ec2_64",
      "service": {
        "provider": "AWS · EC2"
      },
      "position": {
        "x": 0,
        "y": 0
      },
      "dimensions": {
        "width": 320,
        "height": 168
      }
    },
    {
      "id": "api",
      "title": "API placement",
      "summary": "The API picks an eligible runtime from its **scoped list of enrolled runners** and sends work over NATS control subjects.",
      "detail": "Route, environment, account eligibility and capacity constrain selection. Native work uses an authenticated participant binding.",
      "shapeId": "cloud/aws/architecture-service-icons/containers/arch_aws-fargate_64",
      "service": {
        "provider": "Application API"
      },
      "position": {
        "x": 440,
        "y": 0
      },
      "dimensions": {
        "width": 320,
        "height": 168
      }
    },
    {
      "id": "customer",
      "title": "Customer placement",
      "summary": "An enrolled customer runner works near approved files and models. It checks each file path against the **granted roots**.",
      "detail": "An enrolled customer controller checks allowed roots and retains its local workload state.",
      "icon": "code",
      "service": {
        "provider": "Customer Docker engine"
      },
      "position": {
        "x": 880,
        "y": 0
      },
      "dimensions": {
        "width": 320,
        "height": 168
      }
    },
    {
      "id": "graph",
      "title": "Built-in environment",
      "summary": "Each invocation runs an isolated **Deep Agents graph**. The worker talks to its runner over a private Unix socket.",
      "detail": "Shared and dedicated environments use one-invocation graph workers. The trusted runner keeps network and credentials.",
      "icon": "lixpi",
      "service": {
        "provider": "Lixpi runtime"
      },
      "position": {
        "x": 0,
        "y": 276
      },
      "dimensions": {
        "width": 320,
        "height": 168
      }
    },
    {
      "id": "controller",
      "title": "Trusted runner",
      "summary": "The runner reserves capacity, manages Docker and tracks ownership locally. When a **lease expires**, it stops that exact workload.",
      "detail": "Each controller enforces leases and limits, controls its engine and keeps durable local ownership state.",
      "icon": "code",
      "service": {
        "provider": "Enrolled controller"
      },
      "position": {
        "x": 440,
        "y": 276
      },
      "dimensions": {
        "width": 320,
        "height": 168
      }
    },
    {
      "id": "native",
      "title": "Native environment",
      "summary": "The bound participant runs Claude Code, Codex or a custom workload. Each **MCP grant** covers a single attempt.",
      "detail": "Shared or dedicated placement contains the adapter and its runtime. An attempt receives a distinct grant for application tools.",
      "icon": "code",
      "service": {
        "provider": "Runner-managed environment"
      },
      "position": {
        "x": 880,
        "y": 276
      },
      "dimensions": {
        "width": 320,
        "height": 168
      }
    },
    {
      "id": "provider",
      "title": "Configured inference",
      "summary": "The **trusted runner** sends built-in requests to the selected endpoint. A native harness uses its own provider account.",
      "detail": "The trusted runner makes built-in inference requests. A native harness uses its separately configured provider session.",
      "service": {
        "provider": "Provider or local endpoint"
      },
      "position": {
        "x": 0,
        "y": 552
      },
      "dimensions": {
        "width": 320,
        "height": 168
      }
    },
    {
      "id": "scratch",
      "title": "File and scratch boundary",
      "summary": "The sandbox checks the **current lease** and explicit file grants. Customer file writes also require claims and tickets.",
      "detail": "Scratch commands use a controlled sandbox. The runner checks allowed roots and per-file claims for granted writes.",
      "icon": "code",
      "service": {
        "provider": "Runner-managed sandbox"
      },
      "position": {
        "x": 440,
        "y": 552
      },
      "dimensions": {
        "width": 320,
        "height": 168
      }
    },
    {
      "id": "native-inference",
      "title": "Native provider session",
      "summary": "Trusted processes hold the credentials for the **bound harness account**. The native provider meters its calls.",
      "detail": "The native adapter uses its configured account or route. Native provider calls stay outside built-in model authorization.",
      "service": {
        "provider": "Claude, Codex or adapter"
      },
      "position": {
        "x": 880,
        "y": 552
      },
      "dimensions": {
        "width": 320,
        "height": 168
      }
    }
  ],
  "edges": [
    {
      "source": "api",
      "target": "hosted",
      "kind": "forward",
      "label": "Hosted pool",
      "bidirectional": true
    },
    {
      "source": "api",
      "target": "customer",
      "kind": "forward",
      "label": "Customer pool",
      "bidirectional": true
    },
    {
      "source": "api",
      "target": "controller",
      "kind": "forward",
      "label": "Dispatch",
      "bidirectional": true
    },
    {
      "source": "controller",
      "target": "graph",
      "kind": "forward",
      "label": "Unix socket",
      "bidirectional": true
    },
    {
      "source": "controller",
      "target": "native",
      "kind": "forward",
      "label": "Bind workload",
      "bidirectional": true
    },
    {
      "source": "controller",
      "target": "provider",
      "kind": "forward",
      "label": "Inference",
      "bidirectional": true
    },
    {
      "source": "controller",
      "target": "scratch",
      "kind": "forward",
      "label": "Sandbox grants"
    },
    {
      "source": "native",
      "target": "native-inference",
      "kind": "forward",
      "label": "Model calls",
      "bidirectional": true
    }
  ],
  "columns": [
    [
      "hosted",
      "graph",
      "provider"
    ],
    [
      "api",
      "controller",
      "scratch"
    ],
    [
      "customer",
      "native",
      "native-inference"
    ]
  ]
}
```

A hosted runner uses Lixpi's private fleet. A customer runner can work near approved files and local model endpoints. Both use the [NATS network](./system-architecture.md#the-service-network) to receive work and return scoped callbacks. Both reserve capacity during preparation and keep local ownership records.

A shared environment can keep workers ready for new invocations. A dedicated environment gives a participant its own container and can stay available across turns under a lease. A file grant can require a dedicated environment. Where customer files are allowed, the runner checks the configured roots and access mode. Writable access also uses per-file claims and tickets. Runner configuration, credentials and the Docker socket stay outside those grants.

## Inside a Lixpi agent

A built-in invocation runs a Deep Agents graph with LangGraph checkpoints. The graph interprets the request, selects [Tools and Skills](./capabilities.md), delegates work and decides what to do with the results. A preloaded worker accepts one invocation and exits when it ends. The environment prepares another worker for later work.

```lixpi-canvas
{
  "title": "Built-in reasoning, inference and callbacks",
  "description": "The isolated graph makes typed requests to the runner. The runner handles inference and carries application callbacks back to the API. The API retains execution state.",
  "nodes": [
    {
      "id": "graph",
      "title": "Lixpi agent graph",
      "summary": "The graph interprets the request and chooses tools. It uses a **private Unix socket** and has no network access or credentials.",
      "detail": "Deep Agents runs with a LangGraph checkpointer, scoped tools, approved Skills and private scratch.",
      "icon": "lixpi",
      "service": {
        "provider": "Isolated invocation worker"
      },
      "position": {
        "x": 0,
        "y": 0
      },
      "dimensions": {
        "width": 320,
        "height": 168
      }
    },
    {
      "id": "runner",
      "title": "Trusted runner",
      "summary": "The runner handles provider traffic and typed callbacks on **registered routes** while its execution lease is active.",
      "detail": "A registered runner hosts the invocation and drains active requests and settlements before clean exit.",
      "icon": "code",
      "service": {
        "provider": "Enrolled execution host"
      },
      "position": {
        "x": 440,
        "y": 0
      },
      "dimensions": {
        "width": 320,
        "height": 168
      }
    },
    {
      "id": "provider",
      "title": "Inference endpoint",
      "summary": "The trusted runner sends each request to the **approved model endpoint**, either hosted or local to the runner.",
      "detail": "Provider credentials stay in the trusted runner. Customer-local routes stay within their runner placement.",
      "service": {
        "provider": "Built-in inference route"
      },
      "position": {
        "x": 880,
        "y": 0
      },
      "dimensions": {
        "width": 320,
        "height": 168
      }
    },
    {
      "id": "tools",
      "title": "Scoped tool operations",
      "summary": "Handlers validate typed arguments and check the **current scope** before applying a tool’s changes to the application.",
      "detail": "Typed handlers check the current action, concrete arguments and admitted sources before any application effect.",
      "service": {
        "provider": "API & Capability services"
      },
      "position": {
        "x": 0,
        "y": 276
      },
      "dimensions": {
        "width": 320,
        "height": 168
      }
    },
    {
      "id": "authority",
      "title": "API callbacks",
      "summary": "The API checks **ownership and continuation** before tool effects or model calls. It authorizes and settles metered usage.",
      "detail": "Checkpoint, scratch and tool operations stay scoped to the invocation. Hosted metered requests use API-created authorization receipts.",
      "shapeId": "cloud/aws/architecture-service-icons/containers/arch_aws-fargate_64",
      "service": {
        "provider": "Scoped NATS callback channels"
      },
      "position": {
        "x": 440,
        "y": 276
      },
      "dimensions": {
        "width": 320,
        "height": 168
      }
    },
    {
      "id": "checkpoint",
      "title": "Execution records",
      "summary": "**LangGraph checkpoints** preserve progress. The API keeps results and receipts for model calls and tool operations.",
      "detail": "Large checkpoint and result payloads use retained Blob references. A saved response can be reused without another provider call.",
      "shapeId": "cloud/aws/architecture-service-icons/database/arch_amazon-dynamodb_64",
      "service": {
        "provider": "DynamoDB + Blob references"
      },
      "position": {
        "x": 880,
        "y": 276
      },
      "dimensions": {
        "width": 320,
        "height": 168
      }
    }
  ],
  "edges": [
    {
      "source": "graph",
      "target": "runner",
      "kind": "forward",
      "label": "Unix socket",
      "bidirectional": true
    },
    {
      "source": "runner",
      "target": "provider",
      "kind": "forward",
      "label": "Model call",
      "bidirectional": true
    },
    {
      "source": "runner",
      "target": "authority",
      "kind": "forward",
      "label": "NATS callbacks",
      "bidirectional": true
    },
    {
      "source": "authority",
      "target": "tools",
      "kind": "forward",
      "label": "Tool call",
      "bidirectional": true
    },
    {
      "source": "authority",
      "target": "checkpoint",
      "kind": "forward",
      "label": "Checkpoints",
      "bidirectional": true
    }
  ],
  "columns": [
    [
      "graph",
      "tools"
    ],
    [
      "runner",
      "authority"
    ],
    [
      "provider",
      "checkpoint"
    ]
  ]
}
```

The graph starts with an empty process environment. It has no network access, provider credentials, NATS connection or Docker socket. It sends typed requests over a private Unix socket. The trusted runner calls the approved inference endpoint and relays application requests back to the API. Scratch commands run in a controlled sandbox.

The API checks the owner and active continuation before accepting a tool effect or checkpoint. For metered hosted calls it authorizes usage and retains settlement receipts. A checkpoint tells a successor where reasoning stopped. A receipt tells it what happened to a particular operation. Both are needed if a process disappears after submitting an external request.

## Claude Code, Codex and custom harnesses

A native binding ties the participant to an enrolled runner, workload and account. Lixpi supports customer-provided harnesses on customer-controlled runners. For each delivery the runner accepts the attempt through Lixpi before opening the native turn. Supported bindings can receive a prompt through the Synadia Agents SDK. Direct NATS delivery and SDK delivery both refer back to the same durable attempt record.

```lixpi-canvas
{
  "title": "Native participants and scoped tool authority",
  "description": "Native inference uses the harness account and route. The API grants the participant’s attempt and checks calls to application tools through the runner relay.",
  "nodes": [
    {
      "id": "ledger",
      "title": "Participant ledger",
      "summary": "The API records the authenticated binding, attempt and grant. The **attempt epoch and lease** identify the current owner.",
      "detail": "The API validates the runner, workspace, session generation and active participant attempt.",
      "shapeId": "cloud/aws/architecture-service-icons/database/arch_amazon-dynamodb_64",
      "service": {
        "provider": "Application API"
      },
      "position": {
        "x": 0,
        "y": 0
      },
      "dimensions": {
        "width": 320,
        "height": 168
      }
    },
    {
      "id": "host",
      "title": "Runner manager",
      "summary": "The runner prepares the workload in a **bound participant offer**. A scoped grant lets it launch and supervise the work.",
      "detail": "Native NATS and supported Synadia Agents delivery resolve to the same fenced execution path.",
      "icon": "code",
      "service": {
        "provider": "Enrolled runner"
      },
      "position": {
        "x": 440,
        "y": 0
      },
      "dimensions": {
        "width": 320,
        "height": 168
      }
    },
    {
      "id": "harness",
      "title": "Native adapter",
      "summary": "The adapter drives **Claude Code or Codex** and returns results. Custom adapters can run other workloads.",
      "detail": "Claude Code uses stream JSON and Codex uses its app server. A custom workload negotiates the supported adapter protocol.",
      "icon": "code",
      "service": {
        "provider": "Isolated participant workload"
      },
      "position": {
        "x": 880,
        "y": 0
      },
      "dimensions": {
        "width": 320,
        "height": 168
      }
    },
    {
      "id": "api",
      "title": "Application tool checks",
      "summary": "The API checks current permissions and the **execution grant** before applying a tool’s effects. It rejects stale attempts.",
      "detail": "The participant execution endpoint can reauthorize resources, schema, attempt state and specific tool arguments.",
      "shapeId": "cloud/aws/architecture-service-icons/containers/arch_aws-fargate_64",
      "service": {
        "provider": "API participant MCP endpoints"
      },
      "position": {
        "x": 0,
        "y": 276
      },
      "dimensions": {
        "width": 320,
        "height": 168
      }
    },
    {
      "id": "relay",
      "title": "Scoped MCP relay",
      "summary": "For supported bindings, the relay exposes only **authorized tool schemas** and limits calls to the current attempt.",
      "detail": "Native and built-in tool authority converge at the API, while the runner enforces the active attempt channel.",
      "service": {
        "provider": "Runner-owned relay"
      },
      "position": {
        "x": 440,
        "y": 276
      },
      "dimensions": {
        "width": 320,
        "height": 168
      }
    },
    {
      "id": "provider",
      "title": "Native provider session",
      "summary": "The native harness makes inference calls over the configured route using the account in its **verified runner binding**.",
      "detail": "The native provider relationship is independent of built-in model-call and usage receipts.",
      "service": {
        "provider": "Harness provider route"
      },
      "position": {
        "x": 880,
        "y": 276
      },
      "dimensions": {
        "width": 320,
        "height": 168
      }
    }
  ],
  "edges": [
    {
      "source": "ledger",
      "target": "host",
      "kind": "forward",
      "label": "Attempt grant",
      "bidirectional": true
    },
    {
      "source": "host",
      "target": "harness",
      "kind": "forward",
      "label": "Start turn",
      "bidirectional": true
    },
    {
      "source": "harness",
      "target": "provider",
      "kind": "forward",
      "label": "Inference",
      "bidirectional": true
    },
    {
      "source": "harness",
      "target": "relay",
      "kind": "forward",
      "label": "MCP calls",
      "bidirectional": true
    },
    {
      "source": "relay",
      "target": "api",
      "kind": "forward",
      "label": "Check scope",
      "bidirectional": true
    },
    {
      "source": "api",
      "target": "ledger",
      "kind": "forward",
      "label": "Access check",
      "bidirectional": true
    }
  ],
  "columns": [
    [
      "ledger",
      "api"
    ],
    [
      "host",
      "relay"
    ],
    [
      "harness",
      "provider"
    ]
  ]
}
```

| Harness | How the runner communicates | How control works |
| --- | --- | --- |
| Claude Code | The adapter drives the CLI through streaming JSON and uses the selected account profile. | It accepts a prompt and advertises interruption when the CLI reports support for an interrupt receipt. |
| Codex | The adapter starts or resumes a thread through the Codex app server. | It can steer or interrupt an active turn. Approval and clarification callbacks depend on the configured bridge. |
| Custom | A customer runner negotiates the adapter protocol and a stable resume handle. | The adapter must support prompts. It declares steering, interruption and MCP support separately. |

The native harness makes its own inference calls using its configured provider session. A private Model Context Protocol (MCP) relay can expose Lixpi operations to that harness. The relay presents only authorized schemas. The API checks the current session, attempt, grant and requested resources when the tool runs. The set of available operations depends on the binding.

Text from an addressed reply is retained against its current attempt and enters the shared [ProseMirror transcript](./prosemirror-transactions.md#an-agent-writes-while-every-editor-is-closed). A delegated task returns a report to its assigner. Questions and approvals also identify the attempt, so an old answer cannot authorize a replacement.

## When execution stops

Several identities protect different parts of a run. The session generation invalidates old session activity. The API owner epoch prevents a former owner from committing state. An invocation nonce identifies the dispatch, and the runner admits one execution nonce for it. A participant grant applies to a specific attempt.

The runner renews its execution lease independently of model output. Even if NATS becomes unavailable, the local deadline still applies. On expiry the runner stops the exact workload and confirms the stop after it has gone and the runner has saved that state. A clean exit also requires outstanding provider results and usage acknowledgements to drain.

A response lost after submission leaves the result uncertain. The API must reconcile the operation before another paid attempt. Once the predecessor's outcome is known, the session can [continue the same task on another worker](./agent-swarms.md#corrections-during-execution) using its retained checkpoints, receipts and limits.
