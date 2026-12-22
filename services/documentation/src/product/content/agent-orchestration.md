# Agent orchestration

A team sees its benchmark score rise from 80% to 88.9%. **Did the model improve, or did the benchmark change?**

In this example a Lixpi lead asks a Lixpi worker to compare the runs, Claude Code to check which cases counted and Codex to inspect the scorer. Another worker compares their findings. The agents can use different accounts and run on different machines. The researcher follows one conversation.

## The system behind the conversation

A **session** holds the conversation and the record of work. Each agent in it is a **participant**. The **lead** receives messages by default and decides how to divide the work. The application API checks those decisions, dispatches work and records the outcome. That division lets the lead change while the investigation continues.

```lixpi-canvas
{
  "title": "Where a request runs",
  "description": "Start with the researcher. The API saves the request before dispatch and checks the result before publishing it. The two NATS cards show separate exchanges on the same network. Follow the arrows back to the workspace for the reply.",
  "nodes": [
    {
      "id": "client",
      "title": "Workspace",
      "summary": "The researcher selects the **run records**, asks a question and follows the replies.",
      "detail": "The browser sends commands over a NATS WebSocket and can reconnect to the saved conversation.",
      "service": { "provider": "Lixpi web app" },
      "icon": "lixpi",
      "grid": { "column": 0, "row": 0 }
    },
    {
      "id": "nats",
      "title": "NATS for the workspace",
      "summary": "NATS carries the browser's **question** to the API and returns accepted updates.",
      "detail": "The browser uses a WebSocket. The API also uses NATS to reach runners on separate subjects.",
      "shapeId": "messaging/synadia/logos/nats",
      "service": { "provider": "Browser connection" },
      "grid": { "column": 1, "row": 0 }
    },
    {
      "id": "api",
      "title": "Application API",
      "summary": "The API checks access, **saves the work** and dispatches it. It verifies results before publishing updates.",
      "detail": "Replicas read the stored command before dispatch. Each completion must still belong to the active attempt.",
      "shapeId": "cloud/aws/architecture-service-icons/containers/arch_aws-fargate_64",
      "service": { "provider": "Session coordination" },
      "grid": { "column": 1, "row": 1 }
    },
    {
      "id": "agent",
      "title": "Agent harness",
      "summary": "The harness runs the **reasoning loop** and returns findings to the runner. It can use models and tools.",
      "detail": "A participant can use the Lixpi graph, Codex, Claude Code or a customer harness. Each has its own working context.",
      "service": { "provider": "Built-in or external" },
      "grid": { "column": 0, "row": 1 }
    },
    {
      "id": "runner",
      "title": "Agent runner",
      "summary": "The runner reserves a slot, starts the **harness** and returns its results to the API.",
      "detail": "The runner manages isolation, relays permitted requests and stops the workload when its lease expires.",
      "service": { "provider": "Hosted or customer infrastructure" },
      "grid": { "column": 0, "row": 2 }
    },
    {
      "id": "store",
      "title": "DynamoDB",
      "summary": "The session retains **tasks**, delivery instructions, attempts and accepted reports.",
      "detail": "Each conversation has a partition. A built-in worker can have its own backing conversation, separate from the shared assignments.",
      "shapeId": "cloud/aws/architecture-service-icons/database/arch_amazon-dynamodb_64",
      "service": { "provider": "Conversation records" },
      "grid": { "column": 2, "row": 1 }
    },
    {
      "id": "dispatch",
      "title": "NATS for execution",
      "summary": "**JetStream** delivers a job to an API replica. That replica uses NATS to reach the runner.",
      "detail": "API replicas share a durable consumer. A runner receives a separate request and replies over NATS.",
      "service": { "provider": "Jobs and runner requests" },
      "shapeId": "messaging/synadia/logos/nats",
      "grid": { "column": 1, "row": 2 }
    }
  ],
  "edges": [
    { "source": "client", "target": "nats", "kind": "forward", "label": "WebSocket", "bidirectional": true },
    { "source": "nats", "target": "api", "kind": "forward", "label": "Chat traffic", "bidirectional": true },
    { "source": "api", "target": "store", "kind": "forward", "label": "Save and read", "bidirectional": true },
    { "source": "api", "target": "dispatch", "kind": "forward", "label": "Jobs and results", "bidirectional": true },
    { "source": "dispatch", "target": "runner", "kind": "forward", "label": "Run and reply", "bidirectional": true },
    { "source": "runner", "target": "agent", "kind": "forward", "label": "Task and result", "bidirectional": true }
  ],
  "columns": [["client", "agent", "runner"], ["nats", "api", "dispatch"], ["store"]]
}
```

A participant can stay in the session long after its process exits. Its [harness](./agent-harnesses.md) determines how it reasons and calls tools. Its **runner** controls where that code runs and what it can reach. For example, Codex can inspect a checkout on the team's own machine while a hosted Lixpi agent reads selected workspace records. Neither worker needs the other's credentials.

## From the first message to an answer

### 1. The lead receives a question

The browser sends the question over NATS. The API checks the sender, the conversation and the selected inputs. It also checks the **session generation**, a number that identifies the current lifetime of the session. Closing a session invalidates commands from that generation and preserves the history. Clearing it also removes the session records. For a built-in lead, it saves the message and the instruction to start a turn in one DynamoDB transaction. The researcher can close the browser once the API acknowledges that write.

### 2. The lead decides what needs a task

The lead can answer immediately or bring other participants into the investigation. The researcher can also address anyone directly. The difference between a message and a task matters when a [swarm](./agent-swarms.md) needs to use one result in another assignment.

```lixpi-canvas
{
  "title": "Where replies and reports go",
  "description": "Read each column down. In the first, the researcher asks Codex a question. In the second, the lead assigns Codex a review. The runner sends both outcomes to the API, which records them differently.",
  "nodes": [
    {
      "id": "ask",
      "title": "Direct question",
      "summary": "\"Which **revision** did you open?\"",
      "detail": "The researcher addresses Codex by name. The session can route this message independently of the lead.",
      "service": { "provider": "Researcher to Codex" },
      "icon": "lixpi",
      "grid": { "column": 0, "row": 0 }
    },
    {
      "id": "text",
      "title": "Codex reply",
      "summary": "Codex answers with the **revision ID**. Its runner streams partial text, then sends the final reply.",
      "detail": "After the API records the native turn ID, the runner can send successive pieces of text with their byte offsets.",
      "service": { "provider": "App server and runner" },
      "icon": "code",
      "grid": { "column": 0, "row": 1 }
    },
    {
      "id": "transcript",
      "title": "Transcript",
      "summary": "The researcher sees the **final answer** in place of the draft in the conversation.",
      "detail": "The API stores the message and schedules a projection. Readers see the accepted text in the conversation document.",
      "service": { "provider": "ProseMirror" },
      "icon": "lixpi",
      "grid": { "column": 0, "row": 3 }
    },
    {
      "id": "assign",
      "title": "Assigned review",
      "summary": "\"Find the **scoring change** that explains the difference.\"",
      "detail": "The lead names the checkout and the two revisions. It can declare this task as a prerequisite for the comparison.",
      "service": { "provider": "Lead to Codex" },
      "icon": "lixpi",
      "grid": { "column": 1, "row": 0 }
    },
    {
      "id": "review",
      "title": "Codex finding",
      "summary": "Codex finds that the scorer **excludes timeouts**. The runner submits the finding for this attempt.",
      "detail": "The runner submits the finding against the task and attempt. The API checks whether that attempt can still complete it.",
      "service": { "provider": "App server and runner" },
      "icon": "code",
      "grid": { "column": 1, "row": 1 }
    },
    {
      "id": "record",
      "title": "Accepted report",
      "summary": "The lead gets a **report notice**. The saved report can satisfy a prerequisite for the comparison.",
      "detail": "The assigner gets a notification. A comparison that requires this report can proceed once its remaining reports arrive.",
      "shapeId": "cloud/aws/architecture-service-icons/database/arch_amazon-dynamodb_64",
      "service": { "provider": "Session in DynamoDB" },
      "grid": { "column": 1, "row": 3 }
    },
    {
      "id": "save",
      "title": "Settle the reply",
      "summary": "The API saves the reply under the **draft's ID**. It discards an unfinished draft on failure or expiry.",
      "detail": "The runner uses finish on success. The API schedules a projection when it saves the reply or removes a failed attempt's draft.",
      "service": { "provider": "Application API" },
      "grid": { "column": 0, "row": 2 }
    },
    {
      "id": "accept",
      "title": "Check the attempt",
      "summary": "The API checks that Codex still owns the **active attempt** before it saves a numbered report.",
      "detail": "The completion transaction stores the report and queues a notice to the assigner. A stale attempt cannot complete a replacement's task.",
      "service": { "provider": "Application API" },
      "grid": { "column": 1, "row": 2 }
    }
  ],
  "edges": [
    { "source": "ask", "target": "text", "kind": "forward", "label": "Message" },
    { "source": "text", "target": "save", "kind": "forward", "label": "finish" },
    { "source": "save", "target": "transcript", "kind": "forward", "label": "Project text" },
    { "source": "assign", "target": "review", "kind": "forward", "label": "Task" },
    { "source": "review", "target": "accept", "kind": "forward", "label": "complete" },
    { "source": "accept", "target": "record", "kind": "forward", "label": "Store report" }
  ],
  "columns": [["ask", "text", "save", "transcript"], ["assign", "review", "accept", "record"]]
}
```

### 3. The workers gather evidence

The API records each assignment with its delivery instructions. A built-in agent can run on a compatible runner with capacity. An external participant has a binding that identifies its runner and workload. Each worker gets the instructions and access its task requires. Its private history, scratch files and provider session stay separate.

A second Lixpi worker acts as the analyst. It waits for all three reports, then compares the results against the original case list. Both runs have 80 correct answers. The newer scorer left ten timeouts out of the denominator. That explains the higher percentage. The analyst submits a report. The lead uses it to answer the original question and recommends scoring both runs against the same 100 cases. **Both runs scored 80% on that basis.**

### 4. The researcher returns

The returning researcher can read the lead's answer in the [ProseMirror conversation](./prosemirror-transactions.md#an-agent-writes-while-every-editor-is-closed). The API projects accepted messages into that document and keeps task reports separately. The analyst can use the scoring review even if the researcher never asks Codex a question.

Now take the direct question from the diagram, "Which revision did you open?" As Codex replies, the runner sends each piece of text with its byte offset. The API recognizes repeated text and rejects gaps. On success the final reply replaces the draft under the same message ID. If the attempt fails or expires, the API removes the draft and schedules a fresh projection so readers don't mistake a partial answer for a finished one.

## How work reaches a participant

Two different exchanges happen on the [NATS network](./system-architecture.md#the-service-network). **JetStream delivers a job to an API replica.** The replica then uses **NATS to contact the runner**. The runner can be busy or offline even though JetStream has already delivered the job.

```lixpi-canvas
{
  "title": "Why the API looks up a delivered job",
  "description": "Start at Assignment. The API writes a due entry and a saved job together. The dispatcher uses the due entry to publish the job. The receiving replica uses the saved job to decide whether the delivery is still valid.",
  "nodes": [
    {
      "id": "commit",
      "title": "Assignment",
      "summary": "The API saves the **scoring review** and its delivery instructions together.",
      "detail": "The task, session intent, participant queue entry and dispatch records commit together for this Codex assignment.",
      "shapeId": "cloud/aws/architecture-service-icons/database/arch_amazon-dynamodb_64",
      "service": { "provider": "DynamoDB transaction" },
      "grid": { "column": 0, "row": 1 }
    },
    {
      "id": "schedule",
      "title": "Due entry",
      "summary": "The dispatcher publishes the job when due. It clears **only this entry** after JetStream confirms.",
      "detail": "The dispatcher scans entries in due-time order within each shard. The entry remains recoverable if publication fails.",
      "service": { "provider": "Dispatch schedule" },
      "grid": { "column": 0, "row": 0 }
    },
    {
      "id": "stream",
      "title": "JetStream",
      "summary": "The stream delivers the job to **one API replica** through the shared consumer.",
      "detail": "The consumer can receive another copy after a dispatcher crash or an unacknowledged delivery.",
      "shapeId": "messaging/synadia/logos/nats",
      "service": { "provider": "AGENT_CONVERSATIONS" },
      "grid": { "column": 1, "row": 0 }
    },
    {
      "id": "job",
      "title": "Saved job",
      "summary": "The API keeps the **job by ID** until a replica finishes handling the dispatch.",
      "detail": "This record remains available after the dispatcher clears the due entry. The consumer reloads it before running the job.",
      "shapeId": "cloud/aws/architecture-service-icons/database/arch_amazon-dynamodb_64",
      "service": { "provider": "Conversation in DynamoDB" },
      "grid": { "column": 1, "row": 1 }
    },
    {
      "id": "consumer",
      "title": "API replica",
      "summary": "The replica takes the **job ID** from the delivery and looks up the original dispatch in DynamoDB.",
      "detail": "A stale delivery with no matching dispatch record does nothing. The router checks the current session generation and original actor's workspace access.",
      "shapeId": "cloud/aws/architecture-service-icons/containers/arch_aws-fargate_64",
      "service": { "provider": "Conversation dispatcher" },
      "grid": { "column": 2, "row": 0 }
    },
    {
      "id": "lookup",
      "title": "Is the job current?",
      "summary": "The replica ignores **missing jobs**. For a saved job it checks workspace access and session generation.",
      "detail": "A crash after publication can cause redelivery. A missing record means there is no pending dispatch to run.",
      "service": { "provider": "Application API" },
      "grid": { "column": 2, "row": 1 }
    },
    {
      "id": "offer",
      "title": "Offer the review",
      "summary": "The API offers a reference to the **bound runner** over NATS. If delivery must wait, the job stays pending.",
      "detail": "An unreachable runner can receive a later offer. The runner still needs a grant from the API to begin.",
      "service": { "provider": "Participant dispatch" },
      "grid": { "column": 2, "row": 2 }
    }
  ],
  "edges": [
    { "source": "commit", "target": "schedule", "kind": "forward", "label": "Due entry" },
    { "source": "commit", "target": "job", "kind": "forward", "label": "Saved job" },
    { "source": "schedule", "target": "stream", "kind": "forward", "label": "Publish" },
    { "source": "stream", "target": "consumer", "kind": "forward", "label": "Deliver" },
    { "source": "consumer", "target": "lookup", "kind": "forward", "label": "Job ID" },
    { "source": "job", "target": "lookup", "kind": "forward", "label": "Stored data" },
    { "source": "lookup", "target": "offer", "kind": "forward", "label": "Authorized" }
  ],
  "columns": [["schedule", "commit"], ["stream", "job"], ["consumer", "lookup", "offer"]]
}
```

API replicas share the `api-agent-conversations` consumer. The replica that receives a delivery reloads the saved job by ID. The API checks the original actor's workspace access and the current session generation before offering the assignment. If it needs to defer delivery, the job can stay pending.

Suppose the dispatcher crashes after JetStream accepts the job but before it clears the due entry. A later sweep can publish the job again. If an API replica already handled it and removed the saved job, the second delivery has nothing to run. Even if the job is present, the runner must [claim the attempt](./agent-harnesses.md#from-delivery-to-a-native-turn) before it can start.

## What survives an interruption

Suppose the Codex runner loses its connection after the other two reviews finish. The **task** still names the scoring review. Its **attempt** identifies the particular execution that lost contact. The API retains the other reports and keeps the comparison waiting for the missing one. Before it authorizes a successor, it checks what happened to the previous attempt.

- [Harness](./agent-harnesses.md) follows one task into a process, including how it calls a model, reaches files and stops safely.
- [Swarms](./agent-swarms.md) follows the whole investigation, including how reports release dependent work and how a new lead picks up an unfinished investigation.
