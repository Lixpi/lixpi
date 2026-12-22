# System architecture

A researcher can ask a team of agents why a benchmark score changed, close the workspace and come back to their reports. The browser draws the canvas and edits documents. The API keeps the assignments and results, and runners execute the work. **NATS connects them** so an investigation can continue while every browser is offline.

## The service network

The browser addresses a message to a named channel, or **subject**, over a secure WebSocket. It can send the same request whether one API process or several are listening. **Agent orchestration runs inside the application API.** The lead decides who should do each task. The API checks that plan and dispatches work through NATS to an enrolled runner. Hosted runners operate on a private EC2 fleet. A customer runner can use a Docker engine near local files and models.

```lixpi-canvas
{
  "title": "Agent orchestration across the workspace",
  "description": "Start at the browser. NATS carries the question to the API. The lead agent divides the work, and the API saves each assignment before dispatch. Reports travel back through the runner and NATS. The API accepts them and sends the lead's reply to the workspace.",
  "nodes": [
    {
      "id": "clients",
      "title": "Web workspace",
      "summary": "Ask the **lead agent** a question and follow its reply.",
      "detail": "The browser can close once the API records the request. A returning editor resumes the conversation document.",
      "service": { "provider": "Lixpi · ProseMirror" },
      "icon": "lixpi",
      "grid": { "column": 0, "row": 1 }
    },
    {
      "id": "nats",
      "title": "NATS cluster",
      "summary": "Route commands to the API and **offers to runners**.",
      "detail": "The same cluster carries replies, tool callbacks and live updates. JetStream supplies its durable queue.",
      "shapeId": "messaging/synadia/logos/nats",
      "service": { "provider": "Messaging · EC2" },
      "grid": { "column": 1, "row": 1 }
    },
    {
      "id": "api",
      "title": "Agent orchestration",
      "summary": "The API schedules **tasks**, checks attempts and accepts reports.",
      "detail": "The lead chooses assignments. The API enforces prerequisites and delivers accepted reports to the assigner.",
      "shapeId": "cloud/aws/architecture-service-icons/containers/arch_aws-fargate_64",
      "service": { "provider": "Application API · Fargate" },
      "grid": { "column": 1, "row": 0 }
    },
    {
      "id": "records",
      "title": "Session records",
      "summary": "Save **tasks and dispatch** together. Keep attempts and reports.",
      "detail": "A conditional write records completion and the instruction to notify the assigner. Checkpoints also live in the conversation partition.",
      "shapeId": "cloud/aws/architecture-service-icons/database/arch_amazon-dynamodb_64",
      "service": { "provider": "AWS · DynamoDB" },
      "grid": { "column": 2, "row": 0 }
    },
    {
      "id": "jobs",
      "title": "Dispatch queue",
      "summary": "An **API replica** takes each job and reloads its saved record.",
      "detail": "The dispatcher publishes due jobs to AGENT_CONVERSATIONS. A consumer checks the saved job before offering work to a runner.",
      "shapeId": "messaging/synadia/logos/nats",
      "service": { "provider": "NATS · JetStream" },
      "grid": { "column": 0, "row": 0 }
    },
    {
      "id": "runner",
      "title": "Agent runners",
      "summary": "Start **isolated workloads** and relay tools and results.",
      "detail": "The enrolled runner advertises profiles and free slots. Existing native sessions use their runner binding.",
      "shapeId": "cloud/aws/architecture-service-icons/compute/arch_amazon-ec2_64",
      "service": { "provider": "Hosted EC2 or customer Docker" },
      "grid": { "column": 1, "row": 2 }
    },
    {
      "id": "lixpi",
      "title": "Lixpi agents",
      "summary": "A **lead** delegates tasks. Workers use tools and report back.",
      "detail": "Each graph worker handles one invocation. It asks its runner to call the assigned model over a private socket.",
      "service": { "provider": "Built-in graph · Private socket" },
      "icon": "lixpi",
      "grid": { "column": 0, "row": 2 }
    },
    {
      "id": "native",
      "title": "Native agents",
      "summary": "A native harness can **lead or review** in its own session.",
      "detail": "The runner supervises the workload. The harness uses the provider account configured for that environment.",
      "service": { "provider": "Claude Code · Codex" },
      "icon": "code",
      "grid": { "column": 2, "row": 2 }
    },
    {
      "id": "provider",
      "title": "Model endpoints",
      "summary": "**Lixpi** uses runner credentials. Native agents call directly.",
      "detail": "The API authorizes the built-in route. Claude Code and Codex manage their own provider sessions.",
      "service": { "provider": "Hosted or local inference" },
      "grid": { "column": 2, "row": 1 }
    }
  ],
  "edges": [
    { "source": "clients", "target": "nats", "kind": "forward", "label": "Question / reply", "bidirectional": true },
    { "source": "nats", "target": "api", "kind": "forward", "label": "Requests / events", "bidirectional": true },
    { "source": "api", "target": "records", "kind": "forward", "label": "Commit / load", "bidirectional": true },
    { "source": "api", "target": "jobs", "kind": "forward", "label": "Queue / claim", "bidirectional": true },
    { "source": "nats", "target": "runner", "kind": "forward", "label": "Offer / result", "bidirectional": true },
    { "source": "runner", "target": "lixpi", "kind": "forward", "label": "Turn / report", "bidirectional": true },
    { "source": "runner", "target": "native", "kind": "forward", "label": "Task / report", "bidirectional": true },
    { "source": "runner", "target": "provider", "kind": "forward", "label": "Lixpi calls", "bidirectional": true },
    { "source": "native", "target": "provider", "kind": "forward", "label": "Native calls", "bidirectional": true }
  ],
  "columns": [["jobs", "clients", "lixpi"], ["api", "nats", "runner"], ["records", "provider", "native"]]
}
```

Three kinds of traffic share this network. A request needs a reply from one handler. A live update such as a collaborator's cursor position can reach many viewers and quickly becomes obsolete. A document edit or an accepted job must survive a disconnect. Lixpi uses ordinary NATS messaging for the first two cases and **JetStream** for work that needs acknowledgement or replay.

The distinction lets each part of the system grow independently. More API replicas can share requests, additional runners can execute independent tasks, and new brokers can take connections and host stream replicas. [Distributed architecture](./distributed-architecture.md) explains how horizontal scaling works, what stays ordered and how to limit the cost of handling a burst.

## From a request to a result

For the benchmark investigation, a Lixpi agent compares run records, Claude Code checks which cases counted and Codex reads the scorer. Each assignment passes through two handoffs.

1. **Record the task.** The API saves the assignment and its pending dispatch in one DynamoDB transaction. A dispatcher publishes the job to JetStream. An API replica takes the delivery and reloads the saved job.
2. **Start the work.** The API uses NATS to contact an enrolled runner. A new execution needs a compatible profile and a free slot. An existing native session can already have a runner. For a built-in agent, the runner calls the authorized model endpoint. Claude Code and Codex use the credentials configured for their environment.

Each reviewer can finish independently. Once the API has saved all three reports, another Lixpi agent can [compare the evidence](./agent-swarms.md#how-reports-become-inputs) even if the lead is busy.

[Agent orchestration](./agent-orchestration.md) follows that investigation through dispatch, execution and handoff. The [Capabilities guide](./capabilities.md) explains how the agents use Tools, Skills and Artifacts. The [ProseMirror transaction system](./prosemirror-transactions.md) lets a backend job edit a document without an open editor. A returning browser loads a snapshot and replays the steps it missed.

## One identity for retained work

A canvas node is a placement. An **Asset** gives a document, conversation, file or Capability Artifact a stable identity. Two workspaces can place the same Asset without copying its content. The workspace owns the geometry, connections and presentation. The Asset points to the current versions of its documents and renditions.

```lixpi-canvas
{
  "title": "How a canvas file stays available",
  "description": "Follow the top row to find the file. The API looks up the Asset and its rendition, then fetches the object using the Blob record. The two references below explain what keeps the Asset and its bytes alive.",
  "nodes": [
    {
      "id": "placement",
      "title": "Canvas placement",
      "summary": "Each placement stores an **Asset ID** and its own geometry.",
      "detail": "The workspace revision also records connections and local presentation.",
      "service": { "provider": "Workspace graph" },
      "icon": "lixpi",
      "grid": { "column": 0, "row": 0 }
    },
    {
      "id": "asset",
      "title": "File Asset",
      "summary": "The Asset points to each rendition by **content hash**.",
      "detail": "The Asset ID stays stable when its current document or rendition changes.",
      "shapeId": "cloud/aws/architecture-service-icons/database/arch_amazon-dynamodb_64",
      "service": { "provider": "AWS · DynamoDB" },
      "grid": { "column": 1, "row": 0 }
    },
    {
      "id": "blob",
      "title": "Blob record",
      "summary": "The **organization and hash** locate a bucket and object key.",
      "detail": "The Blob record also tracks size, type and lifecycle.",
      "shapeId": "cloud/aws/architecture-service-icons/database/arch_amazon-dynamodb_64",
      "service": { "provider": "AWS · DynamoDB" },
      "grid": { "column": 2, "row": 0 }
    },
    {
      "id": "reference",
      "title": "Asset Reference",
      "summary": "One reference lists **all placements** of this Asset here.",
      "detail": "Membership and placement changes update the relevant counts and projections together.",
      "service": { "provider": "Workspace membership" },
      "grid": { "column": 0, "row": 1 }
    },
    {
      "id": "retention",
      "title": "Blob Reference",
      "summary": "The reference keeps **shared bytes** alive for this owner.",
      "detail": "Only bytes with no remaining owners can be collected.",
      "service": { "provider": "Retention by owner" },
      "grid": { "column": 1, "row": 1 }
    },
    {
      "id": "bytes",
      "title": "Object Store",
      "summary": "The API reads **immutable bytes** from the organization bucket.",
      "detail": "The object key derives from the SHA-256 digest of the bytes.",
      "shapeId": "messaging/synadia/logos/nats",
      "service": { "provider": "NATS · JetStream" },
      "grid": { "column": 2, "row": 1 }
    }
  ],
  "edges": [
    { "source": "placement", "target": "asset", "kind": "forward", "label": "Asset ID" },
    { "source": "asset", "target": "blob", "kind": "forward", "label": "Hash" },
    { "source": "blob", "target": "bytes", "kind": "forward", "label": "Bucket / key" },
    { "source": "reference", "target": "placement", "kind": "forward", "label": "Node IDs" },
    { "source": "reference", "target": "asset", "kind": "forward", "label": "Membership" },
    { "source": "asset", "target": "retention", "kind": "forward", "label": "Owns" },
    { "source": "retention", "target": "blob", "kind": "forward", "label": "Retains" }
  ],
  "columns": [["placement", "reference"], ["asset", "retention"], ["blob", "bytes"]]
}
```

Attaching an Asset commits the placement, membership reference, counts and projections together. A full canvas save cannot silently change membership.

Suppose the team places the same file twice. Removing one placement leaves the other intact. Even after the workspace releases its membership, a catalog entry or another workspace can keep the Asset alive. **Removing the last reference marks the Asset for deletion.** Cleanup releases its Blob References and removes only bytes that no owner still needs.

The workspace graph has its own revisions and operation receipts. Browsers render gestures locally and submit changes to the API. Independent targets can change in parallel. A lease coordinates competing edits to one target, and a person can take priority over an agent. Presence updates carry selections, carets and followed views while each viewer keeps their own camera and panels. A canvas connection supplies context. Executable task dependencies belong to the [swarm's assignments](./agent-swarms.md#how-reports-become-inputs).

## Browser delivery and storage

```lixpi-canvas
{
  "title": "Documents, file processing and the model catalog",
  "description": "The workspace uses HTTPS for file bytes and NATS for edits and job updates. The API manages Assets and retries. NEX converts files independently of agent execution. The registry maintains its own catalog.",
  "nodes": [
    {
      "id": "clients",
      "title": "Web workspace",
      "summary": "Send **edits over NATS** and transfer files over HTTPS.",
      "detail": "The workspace sends document steps over a secure WebSocket. Only the API can fetch authorized file bytes for it.",
      "service": { "provider": "Lixpi" },
      "icon": "lixpi",
      "grid": { "column": 0, "row": 0 }
    },
    {
      "id": "api",
      "title": "Application API",
      "summary": "The API checks **Asset access** and builds document snapshots.",
      "detail": "API replicas in private subnets also schedule conversions. The API reads and writes organization Blobs through Object Store.",
      "shapeId": "cloud/aws/architecture-service-icons/containers/arch_aws-fargate_64",
      "service": { "provider": "AWS · ECS / Fargate" },
      "grid": { "column": 1, "row": 0 }
    },
    {
      "id": "records",
      "title": "DynamoDB tables",
      "summary": "The API updates **Asset pointers** and reads the model catalog.",
      "detail": "The API saves references to snapshots and renditions. Their bytes live in Object Store.",
      "shapeId": "cloud/aws/architecture-service-icons/database/arch_amazon-dynamodb_64",
      "service": { "provider": "AWS · DynamoDB" },
      "grid": { "column": 2, "row": 0 }
    },
    {
      "id": "nats",
      "title": "NATS and JetStream",
      "summary": "Route **edits and jobs**. Retain steps and Blobs on EBS.",
      "detail": "JetStream stores accepted steps for replay. Object Store supplies the bytes for files and snapshots.",
      "shapeId": "messaging/synadia/logos/nats",
      "service": { "provider": "Brokers on EC2" },
      "grid": { "column": 1, "row": 1 }
    },
    {
      "id": "nex",
      "title": "NEX file worker",
      "summary": "Read the original Blob and write **converted files**.",
      "detail": "The worker uses LibreOffice and Poppler. The API tracks the resulting state and retries.",
      "shapeId": "cloud/aws/architecture-service-icons/containers/arch_aws-fargate_64",
      "service": { "provider": "AWS · ECS / Fargate" },
      "grid": { "column": 0, "row": 1 }
    },
    {
      "id": "registry",
      "title": "AI model registry",
      "summary": "Merge model data, save the **catalog** and publish changes.",
      "detail": "A catalog change is independent of a request to run an agent. The registry writes a separate DynamoDB table.",
      "shapeId": "cloud/aws/architecture-service-icons/containers/arch_aws-fargate_64",
      "service": { "provider": "AWS · ECS / Fargate" },
      "grid": { "column": 2, "row": 1 }
    }
  ],
  "edges": [
    { "source": "clients", "target": "api", "kind": "forward", "label": "HTTPS files", "bidirectional": true },
    { "source": "clients", "target": "nats", "kind": "forward", "label": "WebSocket", "bidirectional": true },
    { "source": "api", "target": "records", "kind": "forward", "label": "Read / write", "bidirectional": true },
    { "source": "api", "target": "nats", "kind": "forward", "label": "Steps / jobs", "bidirectional": true },
    { "source": "nats", "target": "nex", "kind": "forward", "label": "Jobs / Blobs", "bidirectional": true },
    { "source": "registry", "target": "nats", "kind": "forward", "label": "Catalog events" },
    { "source": "registry", "target": "records", "kind": "forward", "label": "Save catalog" }
  ],
  "columns": [["clients", "nex"], ["api", "nats"], ["records", "registry"]]
}
```

CloudFront serves the workspace and account portal from separate S3 origins. The API, NEX and the model registry run as separate Fargate services in private subnets. The registry owns its own DynamoDB catalog table. The browser transfers files, workspace archives and document snapshots over HTTPS through the API. The API resolves Blob references in DynamoDB and reads the bytes from JetStream Object Store. NEX uses LibreOffice and Poppler to convert documents into renditions. The API tracks the resulting Asset state and retries.

[Certificate management](./certificate-management.md) traces the separate HTTPS and WebSocket connections from local development to AWS. [Authentication and permissions](./authentication-and-permissions.md) follows a signed-in user from the first connection to a specific document edit.
