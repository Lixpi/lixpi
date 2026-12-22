# Capabilities

A researcher asks an agent to put the benchmark finding at the start of a shared review. The **Workspace Canvas** module teaches the agent how to locate the document and gives it a typed operation to change the text. The API checks whether this particular agent can make that change.

Some work needs several operations, each with its own inputs and outputs. A **packaged Tool** can describe that workflow in a manifest. Lixpi records its execution as a **Capability Run**. The distinction matters when you want to find a result later. For the review, look at the document's version. For a packaged workflow, look at the Run and the Assets it points to.

## What a module contributes

A module owns its public contracts, instructions and behavior. It can register document types, operations and specialists. The host supplies services such as storage through typed interfaces. The catalog presents the module as a single entry and keeps its internal packages together.

People can type `/` in the prompt to choose a module. The `@` picker also lets them reference standalone Tools and Skills. The prompt stores each selection by ID. When the message arrives, the API reads those IDs from the document and checks them against the active workspace and organization.

An agent uses `search_capabilities` to find entries available to its current invocation. Here's what each entry lets the agent do.

| Entry | What the agent receives | What using it does |
| --- | --- | --- |
| Skill | Instructions and resources from an authorized package. | Adds context. A turn can pin the files it used. |
| Agent Tool | An operation name and an argument schema. | Requests a registered action on a specific target. The API checks the arguments and permissions. |
| Domain expert | A task contract and an execution scope. | Delegates to a focused agent or workflow within both the caller's and the expert's limits. |

The two kinds of package are **Tools and Skills**. An expert is a registration. A module can also register operations directly. Workspace Canvas has a Skill as its entry package and registers its canvas operations directly for agents.

## From a request to a shared edit

The agent consults the Canvas Skill, uses `inspect_canvas` to find the placement and calls `read_canvas_document` to inspect its content. Several placements can refer to the same [Asset](./system-architecture.md#one-identity-for-retained-work).

```lixpi-canvas
{
  "title": "One edit to a shared document",
  "description": "The agent wants to insert a finding before the first character of a paragraph. If version 40 is still current, the edit produces version 41 of the same document. If another writer got there first, the agent must locate the paragraph in the latest version.",
  "nodes": [
    {
      "id": "find",
      "title": "Find the review",
      "summary": "The agent finds the **review node** on the shared canvas.",
      "detail": "The agent uses the Workspace Canvas Skill to identify the placement of the document it needs to edit.",
      "service": { "provider": "inspect_canvas" },
      "icon": "lixpi",
      "grid": { "column": 0, "row": 0 }
    },
    {
      "id": "read",
      "title": "Read the document",
      "summary": "The agent reads the Asset's content, initially at **version 40**.",
      "detail": "The agent requests the content role and finds the opening paragraph in the returned document.",
      "service": { "provider": "read_canvas_document" },
      "grid": { "column": 1, "row": 0 }
    },
    {
      "id": "edit",
      "title": "Request an insertion",
      "summary": "The agent sends the **expected version**, position and text.",
      "detail": "The request names the review node, the content role, the expected version and the text range.",
      "service": { "provider": "edit_canvas_document" },
      "grid": { "column": 2, "row": 0 }
    },
    {
      "id": "result",
      "title": "Confirm the edit",
      "summary": "The agent receives the **Asset ID**, content role and new version.",
      "detail": "The Tool returns the version of the saved document to the agent independently of updates to open editors.",
      "service": { "provider": "Workspace Canvas" },
      "grid": { "column": 0, "row": 1 }
    },
    {
      "id": "conflict",
      "title": "Version conflict",
      "summary": "The agent must **read again** and recalculate the position.",
      "detail": "Another edit changed the document. A stale position could now point into a different paragraph.",
      "service": { "provider": "Workspace Canvas" },
      "grid": { "column": 1, "row": 1 }
    },
    {
      "id": "check",
      "title": "Check the edit",
      "summary": "The API checks access, the **target and Asset leases**, and the version.",
      "detail": "The node must still point to the authorized Asset. The API rejects an unauthorized request before applying the edit.",
      "shapeId": "cloud/aws/architecture-service-icons/containers/arch_aws-fargate_64",
      "service": { "provider": "Application API" },
      "grid": { "column": 2, "row": 1 }
    },
    {
      "id": "commit",
      "title": "Save version 41",
      "summary": "The API saves a **snapshot** and queues the step for publication.",
      "detail": "The API commits the new snapshot pointer and the pending publication together. This edit creates no new Artifact.",
      "service": { "provider": "Object Store + DynamoDB" },
      "grid": { "column": 2, "row": 2 }
    },
    {
      "id": "publish",
      "title": "Publish the step",
      "summary": "The API publishes the edit to **JetStream** before replying.",
      "detail": "If a publish attempt has an uncertain outcome, the API can check the step ID and version in replay.",
      "shapeId": "messaging/synadia/logos/nats",
      "service": { "provider": "API publisher · NATS" },
      "grid": { "column": 1, "row": 2 }
    },
    {
      "id": "views",
      "title": "Update editors",
      "summary": "The API relays the step to **authorized editors**, who apply it.",
      "detail": "Editors apply the step to the shared document. A returning editor can request the snapshot and any later steps.",
      "service": { "provider": "Document event relay" },
      "grid": { "column": 0, "row": 2 }
    }
  ],
  "edges": [
    { "source": "find", "target": "read", "kind": "forward", "label": "Node ID" },
    { "source": "read", "target": "edit", "kind": "forward", "label": "Text / version" },
    { "source": "edit", "target": "check", "kind": "forward", "label": "Edit request" },
    { "source": "check", "target": "conflict", "kind": "forward", "label": "If stale" },
    { "source": "conflict", "target": "read", "kind": "feedback", "label": "Retry" },
    { "source": "check", "target": "commit", "kind": "forward", "label": "If approved" },
    { "source": "commit", "target": "publish", "kind": "forward", "label": "Queued step" },
    { "source": "publish", "target": "result", "kind": "forward", "label": "Tool reply" },
    { "source": "publish", "target": "views", "kind": "forward", "label": "Version 41" }
  ],
  "columns": [["find", "result", "views"], ["read", "conflict", "publish"], ["edit", "check", "commit"]]
}
```

Suppose the node ID is `review` and its document contains one paragraph that starts with "Both runs scored 80%." The agent calls `edit_canvas_document` with these arguments.

```json
{
    "nodeId": "review",
    "role": "content",
    "expectedVersion": 40,
    "edit": { "from": 1, "to": 1, "text": "Finding: " }
}
```

The positions are absolute ProseMirror offsets. Position 1 falls just inside the opening paragraph. Equal endpoints insert text without deleting any characters. The first line now reads **Finding: Both runs scored 80%.** If someone else changed the document first, the agent reads it again and recalculates the range.

For richer changes, the agent can send one serialized step in `edit.stepJson` or deliberately replace the document with a serialized array of top-level nodes in `edit.contentJson`. The [transaction guide](./prosemirror-transactions.md#an-agent-writes-while-every-editor-is-closed) follows the resulting step to other editors.

## Context and delegated authority

An explicit reference identifies a source to consider. Discovery and mixed modes can also select workspace-visible sources. The API checks access before expanding a document or Artifact. Copying an identifier from a file or a model response grants no access.

In an [agent swarm](./agent-swarms.md), the lead can give a reviewer read access only. That reviewer can narrow the sources, operations and file access further when delegating. Loading the Canvas Skill explains how to edit but leaves the reviewer's permissions unchanged.

The built-in graph invokes registered operations through its runner. Supported [external harnesses](./agent-harnesses.md#claude-code-codex-and-custom-harnesses) use a private Model Context Protocol relay. In either case the API checks the active attempt, caller and target. Invalid arguments produce a diagnostic the agent can use to correct the request.

## What survives a run

A packaged Tool defines a directed acyclic graph of actions. For example, a workflow could read two authorized inputs independently and compare them once both reads finish. The manifest names the dependencies and maps each output to the next action's inputs. The host must already support those actions.

```lixpi-canvas
{
  "title": "How a packaged Tool runs",
  "description": "A detached Run can continue after its client disconnects. The client receives the Run ID once the runner saves the pending Run. The owner can later ask the API for the saved state and a page of progress events.",
  "nodes": [
    {
      "id": "client",
      "title": "Start a detached Run",
      "summary": "The client sends the **workspace ID**, Tool package ID and inputs.",
      "detail": "A detached request can start independently of a conversation. The client receives a Run ID before the workflow finishes.",
      "service": { "provider": "Signed-in client" },
      "icon": "lixpi",
      "grid": { "column": 0, "row": 0 }
    },
    {
      "id": "request",
      "title": "Check the caller",
      "summary": "The API verifies **workspace access** before resolving the Tool.",
      "detail": "The API identifies the workspace organization and supplies the caller's identity for package authorization.",
      "service": { "provider": "Capability Run API" },
      "grid": { "column": 1, "row": 0 }
    },
    {
      "id": "resolve",
      "title": "Build a verified plan",
      "summary": "Check package access, kind, status, **hashes and allowed actions**.",
      "detail": "The resolver checks the Tool and its dependencies against their catalog entries. It rejects a missing or unauthorized package.",
      "service": { "provider": "Capability resolver" },
      "grid": { "column": 2, "row": 0 }
    },
    {
      "id": "packages",
      "title": "Package contents",
      "summary": "The store returns **manifests and resources** by content hash.",
      "detail": "The resolver uses the hashes it captured from the catalog, even when an update points later requests to a new version.",
      "shapeId": "messaging/synadia/logos/nats",
      "service": { "provider": "NATS Object Store" },
      "grid": { "column": 2, "row": 1 }
    },
    {
      "id": "create",
      "title": "Create the Run",
      "summary": "The runner validates inputs and saves a **pending Run** first.",
      "detail": "The runner checks the Tool's input schema before recording the Run and notifying the API of its ID.",
      "service": { "provider": "Workflow runner" },
      "grid": { "column": 1, "row": 1 }
    },
    {
      "id": "state",
      "title": "Run state",
      "summary": "The Run stores **manifest hashes**, status and output Asset IDs.",
      "detail": "The API checks ownership before returning the record identified by the workspace and Run ID.",
      "shapeId": "cloud/aws/architecture-service-icons/database/arch_amazon-dynamodb_64",
      "service": { "provider": "AWS · DynamoDB" },
      "grid": { "column": 0, "row": 1 }
    },
    {
      "id": "execute",
      "title": "Run eligible steps",
      "summary": "The runner checks **each action's permissions**. Ready steps can run in parallel.",
      "detail": "The runner binds earlier outputs to later inputs. It validates each action's input and output and checks the Tool's final output.",
      "service": { "provider": "Workflow runner" },
      "grid": { "column": 1, "row": 2 }
    },
    {
      "id": "events",
      "title": "Record progress",
      "summary": "The workspace stream keeps **ordered Run events** for replay.",
      "detail": "Each Run has its own subject. The API checks the owner's identity before returning retained events.",
      "shapeId": "messaging/synadia/logos/nats",
      "service": { "provider": "NATS · JetStream" },
      "grid": { "column": 2, "row": 2 }
    }
  ],
  "edges": [
    { "source": "client", "target": "request", "kind": "forward", "label": "Start / Run ID", "bidirectional": true },
    { "source": "request", "target": "resolve", "kind": "forward", "label": "Package ID" },
    { "source": "resolve", "target": "packages", "kind": "forward", "label": "Fetch bytes", "bidirectional": true },
    { "source": "resolve", "target": "create", "kind": "forward", "label": "Verified plan" },
    { "source": "create", "target": "state", "kind": "forward", "label": "Pending Run" },
    { "source": "create", "target": "request", "kind": "feedback", "label": "Run ID" },
    { "source": "create", "target": "execute", "kind": "forward", "label": "Begin work" },
    { "source": "execute", "target": "state", "kind": "forward", "label": "Updates" },
    { "source": "execute", "target": "events", "kind": "forward", "label": "Progress" }
  ],
  "columns": [["client", "state"], ["request", "create", "execute"], ["resolve", "packages", "events"]]
}
```

**Sealing a Run** pins the package manifests and their resources. Suppose someone updates the Tool while the two reads are in progress. The catalog now points to a new manifest. The running comparison still uses the hashes it captured, and the store retains the previous resources for a grace period. Access checks still apply to resource reads and event replay. A saved hash alone grants no permission.

DynamoDB keeps the execution state and output Asset IDs in `CAPABILITY_RUNS`. The workflow runner returns individual action outputs separately. The manifest and resource bytes live in Object Store. JetStream retains progress events under a subject for the workspace and Run. When the owner reconnects, the API verifies their identity before returning the saved state or a page of events.

An **Artifact** is a result with its own registered type, schema and presentation. It has an Asset ID, so a workspace can place it, a conversation can reference it and an authorized agent can return to it. A Run can point to output Assets without creating a new Artifact. The reviewer who edited the paragraph only advanced the existing document.
