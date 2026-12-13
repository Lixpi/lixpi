# Agent orchestration

A researcher asks why a benchmark score improved. A Lixpi agent can compare the two training runs while Codex checks the scoring code. The agents can work on different machines and use different accounts. When the researcher comes back, the conversation still shows who investigated each question and which findings informed the answer.

Lixpi coordinates the investigation through a **session**. Each agent in the session is a **participant**. One participant acts as the **lead**. It receives requests by default and can split a question into tasks for other participants. The researcher can also address any participant directly.

[Harness](./agent-harnesses.md) follows a single request from the API to the process that runs the agent. [Swarms](./agent-swarms.md) shows how several agents divide work, exchange reports and take over interrupted assignments.

## What the agents share

The API keeps the conversation, assignments and accepted results. Each participant keeps its own working context. A **harness** runs the agent's reasoning loop, and an enrolled **runner** starts and supervises the workload. The built-in Lixpi graph, Claude Code, Codex and customer-provided harnesses can all participate in the same session.

In the benchmark investigation, the Lixpi worker needs the run records and Codex needs read access to the evaluation code. Each worker can finish and report independently. The lead can compare their evidence without giving either worker the other's files or private conversation.

```lixpi-canvas
{
  "title": "Two assignments in one investigation",
  "description": "The API records two tasks for the same lead. A Lixpi worker compares run records and Codex checks the scoring code. The API accepts each report independently and makes it available to the lead.",
  "nodes": [
    {
      "id": "assignments",
      "title": "Two assignments",
      "summary": "The API saves each **task** with its recipient, objective and permitted inputs.",
      "detail": "The lead assigns two independent tasks. Each has its own delivery intent and can start when its participant is available.",
      "shapeId": "cloud/aws/architecture-service-icons/containers/arch_aws-fargate_64",
      "service": { "provider": "Application API" },
      "position": { "x": 0, "y": 138 },
      "dimensions": { "width": 320, "height": 168 }
    },
    {
      "id": "lixpi",
      "title": "Lixpi worker",
      "summary": "The worker compares the **run records** and reports which settings changed.",
      "detail": "A built-in worker uses its own graph and checkpoints. It receives the selected records through the tools available to its assignment.",
      "icon": "lixpi",
      "service": { "provider": "Built-in graph" },
      "position": { "x": 440, "y": 0 },
      "dimensions": { "width": 320, "height": 168 }
    },
    {
      "id": "codex",
      "title": "Codex participant",
      "summary": "Codex reads the **scoring code** at both revisions and reports changes to the metric.",
      "detail": "The runner delivers the task to the bound Codex workload with read-only access to the checkout.",
      "icon": "code",
      "service": { "provider": "Codex app server" },
      "position": { "x": 440, "y": 276 },
      "dimensions": { "width": 320, "height": 168 }
    },
    {
      "id": "reports",
      "title": "Report inbox",
      "summary": "The API checks each **attempt** and saves the report. The lead can retrieve either result later.",
      "detail": "Each report identifies the task, attempt, author and recipient. An accepted report remains available if the lead is busy.",
      "shapeId": "cloud/aws/architecture-service-icons/database/arch_amazon-dynamodb_64",
      "service": { "provider": "Session records in DynamoDB" },
      "position": { "x": 880, "y": 138 },
      "dimensions": { "width": 320, "height": 168 }
    }
  ],
  "edges": [
    { "source": "assignments", "target": "lixpi", "kind": "forward", "label": "Compare runs" },
    { "source": "assignments", "target": "codex", "kind": "forward", "label": "Review code" },
    { "source": "lixpi", "target": "reports", "kind": "forward", "label": "Run report" },
    { "source": "codex", "target": "reports", "kind": "forward", "label": "Code report" }
  ],
  "columns": [["assignments"], ["lixpi", "codex"], ["reports"]]
}
```

## How work reaches a participant

The API saves an assignment and the instruction to deliver it in the same DynamoDB transaction. A dispatcher publishes the job to the `AGENT_CONVERSATIONS` work queue in [NATS JetStream](./system-architecture.md#the-service-network). It removes the pending entry from the dispatch schedule only after JetStream confirms publication.

If the dispatcher stops between those two operations, it can publish the job twice. API replicas share the JetStream consumer, so a different replica might pick up the second copy. Each replica looks up the stored job by ID. If the first replica already finished and removed the job, the second has nothing to run. If work is still underway, the API checks who owns it before allowing another execution.

For a built-in turn, the API chooses a compatible runner with capacity. For an external participant, the API uses the binding that connects that participant to a specific runner and workload. The API sends work to the selected runner over NATS. The runner enforces the workload's limits and relays requests for workspace access to the API, which checks [what the participant may do](./capabilities.md#context-and-delegated-authority).

## What survives an interruption

A **task** identifies the work to finish. An **attempt** identifies one execution of that task. If Codex loses its connection during the review, the task still exists. Its current attempt holds a time-limited lease. Once that lease expires, the API rejects completion from the old owner and checks that the previous execution has stopped before a replacement starts.

A reply to a direct message appears in the [conversation transcript](./prosemirror-transactions.md#an-agent-writes-while-every-editor-is-closed). A delegated task produces a **report** tied to its task and attempt. If the Lixpi worker finished comparing the runs before Codex disconnected, its report is still available. The lead can use it with the eventual code review to decide whether the two scores are comparable.
