# Distributed architecture

Suppose one team opens a hundred documents while another starts a long investigation with several agents. Opening the documents puts pressure on the API. The investigation needs enough free slots to run the agents in parallel. Lixpi can add **API replicas, runner slots and broker capacity independently**. Both teams keep using the same subjects, document IDs and task records.

## Horizontal scaling in practice

A browser submits an edit to `asset.document.submitSteps`. The subject registry puts the API handlers for that request in a NATS queue group called `assetDocumentSteps`. Each new replica joins the group when it subscribes. NATS picks one group member per request, so the browser needs neither a server address for each replica nor a permanent connection to the process handling its edits.

```lixpi-canvas
{
  "title": "Two edits through one queue group",
  "description": "Two editors submit changes to different documents. Here a different API replica handles each request. Either replica could have handled both. Each submitter gets its own reply. The API relays step events to all authorized views, including the submitter.",
  "nodes": [
    {
      "id": "editors",
      "title": "Editors A and B",
      "summary": "Each editor sends **submitSteps** and gets an acceptance or conflict.",
      "detail": "Both clients address asset.document.submitSteps. The request reply and the live step echo travel independently.",
      "service": { "provider": "Lixpi · WebSocket" },
      "icon": "lixpi",
      "grid": { "column": 0, "row": 0 }
    },
    {
      "id": "requests",
      "title": "NATS queue group",
      "summary": "Choose **one API replica** for each edit and route its reply.",
      "detail": "Both requests use asset.document.submitSteps. The queue group distributes them across active subscribers.",
      "shapeId": "messaging/synadia/logos/nats",
      "service": { "provider": "assetDocumentSteps" },
      "grid": { "column": 1, "row": 0 }
    },
    {
      "id": "first",
      "title": "API replica 1",
      "summary": "Check edit A against **document A's version** and append its steps.",
      "detail": "The replica reads the current state of the subject for document A and rejects a stale version.",
      "shapeId": "cloud/aws/architecture-service-icons/containers/arch_aws-fargate_64",
      "service": { "provider": "AWS · ECS / Fargate" },
      "grid": { "column": 2, "row": 0 }
    },
    {
      "id": "second",
      "title": "API replica 2",
      "summary": "Edit B can proceed without waiting for **document A**.",
      "detail": "The append condition uses B's last subject sequence even when both documents share a stream.",
      "shapeId": "cloud/aws/architecture-service-icons/containers/arch_aws-fargate_64",
      "service": { "provider": "AWS · ECS / Fargate" },
      "grid": { "column": 1, "row": 1 }
    },
    {
      "id": "stream",
      "title": "JetStream",
      "summary": "Check the last sequence **per document** before accepting a step.",
      "detail": "The stream assigns global sequence numbers. Each append checks the previous sequence on the affected subject.",
      "shapeId": "messaging/synadia/logos/nats",
      "service": { "provider": "Organization step stream" },
      "grid": { "column": 2, "row": 1 }
    },
    {
      "id": "live",
      "title": "Live updates",
      "summary": "Authorized views get **accepted steps**, including the author.",
      "detail": "The relay consumes accepted steps and publishes to each authorized user. A single queue subscriber handles the original command.",
      "shapeId": "cloud/aws/architecture-service-icons/containers/arch_aws-fargate_64",
      "service": { "provider": "API relay over NATS" },
      "grid": { "column": 0, "row": 2 }
    }
  ],
  "edges": [
    { "source": "editors", "target": "requests", "kind": "forward", "label": "Submit / reply", "bidirectional": true },
    { "source": "requests", "target": "first", "kind": "forward", "label": "A / reply", "bidirectional": true },
    { "source": "requests", "target": "second", "kind": "forward", "label": "B / reply", "bidirectional": true },
    { "source": "first", "target": "stream", "kind": "forward", "label": "Append / ack", "bidirectional": true },
    { "source": "second", "target": "stream", "kind": "forward", "label": "Append / ack", "bidirectional": true },
    { "source": "stream", "target": "live", "kind": "forward", "label": "Step subject" },
    { "source": "live", "target": "editors", "kind": "forward", "label": "Step events" }
  ],
  "columns": [["editors", "live"], ["requests", "second"], ["first", "stream"]]
}
```

A replica can pick up the next request because the previous one left the durable state in shared storage. **Ordering belongs to the document.** If a competing writer advances the same subject between the read and the append, JetStream rejects the stale append. The editor can fetch the missing steps, rebase its own change and retry. An edit to a different document does not invalidate that comparison.

Delivering the result calls for the opposite behavior. Every open editor needs the accepted steps. The API relays updates to user-specific subjects, and ordinary subscriptions let each matching viewer receive them. A disconnected editor can [resume from a snapshot and replay missing changes](./prosemirror-transactions.md#how-nats-distributes-the-steps).

### Where to add capacity

| What is waiting | How to add capacity | What to check first |
| --- | --- | --- |
| Interactive requests | Increase the API service's ECS task count. New tasks join the configured queue groups. | An ungrouped subscription receives its own copy on every replica. Check each handler before increasing the count. |
| Accepted conversation work | More API consumers can pull from the same durable JetStream consumer. | A running turn still has one owner. Check dispatch backlog and lease recovery separately. |
| Independent agent tasks | Add eligible hosted slots or enroll customer runners near their data. | A free slot helps only if the runner supports the required profile, tools, files and model route. |
| Browser connections or new stream replicas | Raise the broker group's ceiling and let the scale-out policy add hosts. | Existing sockets stay on their brokers. A busy stream may need a placement change. |
| Record reads and writes | DynamoDB tables use on-demand capacity. The API pages history and fetches Blob bytes separately. | Concurrent updates to the same record still have to satisfy its revision check. |

The hosted configuration starts with one API task. Increasing that count is a deployment choice. The NEX task starts its own file-processing workloads, so duplicating the task would also start another copy of those workloads. The deployment keeps NEX at one task.

## How work survives a change of process

A queue group distributes a live request. A job that must survive a process exit needs a durable handoff. For an agent assignment the API commits the task and a pending dispatch record in the same DynamoDB transaction. A dispatcher publishes to the `AGENT_CONVERSATIONS` JetStream work queue and removes the pending entry from its schedule after publication succeeds.

The timing of a crash determines what the next dispatcher finds.

| Where the process stopped | How work resumes |
| --- | --- |
| After DynamoDB committed the assignment, before JetStream accepted it | A dispatcher scans pending records at startup and publishes the missing job. |
| After JetStream accepted the job, before the dispatcher cleared the pending entry | The scan can publish the job again. Both deliveries identify the same saved job. |

API replicas share the durable consumer `api-agent-conversations`. The replica that receives a delivery looks up the job by ID. For a built-in agent, a renewable lease identifies the active owner. A new owner advances an epoch so a late write from its predecessor cannot take effect.

Recognizing a duplicate job still leaves one question. Did the previous worker finish its last external action? Before a replacement starts, the API checks that the previous execution has stopped. The successor uses checkpoints and receipts to reconcile what happened before repeating a side effect. [Harness recovery](./agent-harnesses.md#when-execution-stops) covers the execution checks.

## Paying for the capacity a workload needs

The teams can keep costs down by **scaling the part doing the extra work**. A burst of document edits can use additional API tasks without adding a runner fleet. A team with an existing Docker host and a local model can run eligible assignments there while keeping the shared workspace, dispatch and reporting protocol. The team still pays for its own compute, but those jobs need no additional hosted execution slots.

The optional hosted fleet runs one runner per EC2 host. The API reports the age of the oldest hosted launch it retried. CloudWatch compares that age with the configured threshold and checks for free slots. CloudWatch treats missing slot data as zero free slots. When the wait reaches the threshold and no free slots are reported for two consecutive one-minute periods, the policy requests one more host within the fleet limit. The new runner must enroll and advertise capacity before it can accept work.

**The runner alarm only adds hosts.** Budget for the extra host until the fleet size is reduced, even after the burst ends. Brokers have a [separate retirement process](./distributed-architecture.md#growing-and-shrinking-the-broker-cluster).

At steady load, three choices help keep operating costs down.

- **Messaging.** The same NATS cluster distributes API requests, retains jobs and document steps, and stores Blobs in Object Store. Queue groups handle request distribution without a separate load balancer for those subjects. Stream replicas still consume disk and network capacity.
- **Storage.** Lixpi uses on-demand DynamoDB tables, so the team can pay for requests without reserving peak throughput. A workspace can reference an existing Asset, and identical bytes within an organization share a content hash. Attaching an existing file to another workspace can therefore add a reference without storing another copy of the file.
- **Certificate renewal.** A [scheduled Caddy job](./certificate-management.md#how-public-renewal-works) checks the public broker certificate. The issuer runs only when maintenance is due. Brokers keep serving traffic between checks.

The hosted stack has a baseline even when nobody is editing. The default broker group keeps three EC2 hosts with encrypted EBS volumes. The VPC has a NAT gateway, and retained disks, backups, running services, network traffic and model usage all contribute to cost. To estimate the cost of an additional investigation, count the extra task and runner hours, stored bytes, data transfers and provider calls above that baseline.

## Growing and shrinking the broker cluster

The hosted cluster runs one NATS task per EC2 host across availability zones. The minimum, desired and maximum counts default to three. Raising `NATS_MAX_NODES` gives CPU target tracking room to add hosts. The default target is 60 percent. Each broker has its own retained volume, and new hosts can accept connections and new stream placements.

The number of hosts and the number of copies of a stream are separate settings. With three replicas, two can acknowledge a write while the third is behind. A low CPU reading alone cannot establish that it is safe to remove a host.

```lixpi-canvas
{
  "title": "When a broker can leave the cluster",
  "description": "The controller retires one broker at a time. If load returns before peer removal, the controller can restore placement. Once removal starts, it must verify the surviving cluster before terminating the host.",
  "nodes": [
    {
      "id": "observe",
      "title": "Select a broker",
      "summary": "Check **low load**, capacity, replicas and zone coverage.",
      "detail": "The controller checks EC2 state, complete metrics, CPU, headroom and zone coverage. It selects at most one candidate.",
      "service": { "provider": "Scale-in controller" },
      "grid": { "column": 0, "row": 0 }
    },
    {
      "id": "fence",
      "title": "Stop new placement",
      "summary": "Block new assignments on **one broker** and verify the block.",
      "detail": "The retirement marker persists across task restarts. A constrained placement probe checks the metadata leader's view.",
      "shapeId": "messaging/synadia/logos/nats",
      "service": { "provider": "NATS placement fence" },
      "grid": { "column": 1, "row": 0 }
    },
    {
      "id": "restore",
      "title": "Cancel retirement",
      "summary": "If demand returns, **restore placement** and keep the host.",
      "detail": "The controller can cancel before it commits to removing the JetStream peer.",
      "service": { "provider": "Before peer removal" },
      "grid": { "column": 2, "row": 0 }
    },
    {
      "id": "move",
      "title": "Move assignments",
      "summary": "Move **streams and consumers** to healthy peers.",
      "detail": "NATS transfers assignments onto surviving peers. The controller waits for no remaining local assignments and healthy replicas.",
      "shapeId": "messaging/synadia/logos/nats",
      "service": { "provider": "JetStream" },
      "grid": { "column": 1, "row": 1 }
    },
    {
      "id": "membership",
      "title": "Remove peer",
      "summary": "A leader **steps down first**. Protect the host during removal.",
      "detail": "If the candidate is metadata leader it steps down first. The controller keeps the instance protected until removal is observed.",
      "shapeId": "messaging/synadia/logos/nats",
      "service": { "provider": "JetStream metadata" },
      "grid": { "column": 2, "row": 1 }
    },
    {
      "id": "verify",
      "title": "Check survivors",
      "summary": "Check that **JetStream is off on the target** and all peers exclude it.",
      "detail": "A later controller pass verifies the candidate is disabled and every surviving broker excludes it from metadata membership.",
      "service": { "provider": "Next controller pass" },
      "grid": { "column": 2, "row": 2 }
    },
    {
      "id": "terminate",
      "title": "Terminate host",
      "summary": "Recheck the instance ID and **retain the EBS disk**.",
      "detail": "The controller rechecks the group minimum. EBS remains retained for controlled recovery and later cleanup.",
      "shapeId": "cloud/aws/architecture-service-icons/compute/arch_amazon-ec2_64",
      "service": { "provider": "EC2 Auto Scaling" },
      "grid": { "column": 1, "row": 2 }
    }
  ],
  "edges": [
    { "source": "observe", "target": "fence", "kind": "forward", "label": "Eligible" },
    { "source": "fence", "target": "restore", "kind": "forward", "label": "Load rises" },
    { "source": "fence", "target": "move", "kind": "forward", "label": "Confirmed" },
    { "source": "move", "target": "restore", "kind": "forward", "label": "Load rises" },
    { "source": "move", "target": "membership", "kind": "forward", "label": "Drained" },
    { "source": "membership", "target": "verify", "kind": "forward", "label": "Check later" },
    { "source": "verify", "target": "terminate", "kind": "forward", "label": "Above min" }
  ],
  "columns": [["observe"], ["fence", "move", "terminate"], ["restore", "membership", "verify"]]
}
```

The controller retires one candidate at a time. It checks sustained low load, memory headroom, healthy replicas and remaining zone coverage. It blocks new placement on the candidate, then tests whether the metadata leader sees that restriction. If demand returns before peer removal, it can cancel retirement and restore placement.

After moving the streams and consumers, the controller waits for zero local assignments and healthy replacements. On a later pass it verifies that JetStream is disabled on the candidate and that every survivor agrees the peer is gone. Only then can it terminate that EC2 instance. A failed host still needs controlled storage recovery.

## Recovering stored work

Replication covers a failed copy. Backups cover a different problem, such as loss of all the broker disks. The scheduled backup captures application streams and durable consumers from the `AUTH` account in versioned, encrypted S3 storage. It writes checksums and a completion marker before advancing the pointer to the latest backup.

Restore starts with an empty, isolated target. Operators verify the snapshot and compare restored objects and event histories with the DynamoDB references. The two stores have no shared recovery point. A restored Asset record may point at bytes newer than the last complete backup, so recovery has to check object hashes, event replay and the age of each copy.
