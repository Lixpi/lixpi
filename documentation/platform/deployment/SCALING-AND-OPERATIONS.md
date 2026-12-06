---
title: Scaling & Operations
description: How a Lixpi stack scales — horizontal scaling profile, NATS sizing, the realistic traffic ceiling, scaling-up steps, failure modes — plus environments and stacks, the operational workflow, and observability.
---

# Scaling & Operations

This page covers what happens as a Lixpi stack grows and how it is operated day to day: the horizontal scaling profile, NATS cluster sizing, the realistic traffic ceiling, the steps to scale up for real load, and how the system behaves when components fail. It then walks through environments and stacks, the operational workflow, and observability.

For the topology these pieces scale within, see [Infrastructure Overview](INFRASTRUCTURE-OVERVIEW.md). For the NATS cluster internals, see [NATS Cluster](NATS-CLUSTER.md). For the runtime architecture and queue-group model, see [System Architecture](../SYSTEM-ARCHITECTURE.md).

## Scaling and Capacity

### Horizontal Scaling Profile

| Service | Scaling mechanism | Notes |
|---------|-------------------|-------|
| `web-ui` | CloudFront edge cache | No origin scaling needed; global CDN |
| `api` | ECS desired count + NATS queue group `aiInteraction` | Handles request authorization, durable application writes, runner callbacks, and browser stream projection. |
| `agent-runner` | Hosted EC2 fleet capacity plus ECS daemon scheduling | One enrolled runner per instance. Executes built-in agent turns and provider jobs within its admitted slots. |
| `nats` | Three-instance ECS EC2 capacity provider plus daemon scheduling | One NATS task per host; scale only through a reviewed cluster topology and replica-placement change |
| `DynamoDB` | On-demand capacity mode (default) | No manual scaling; pay per request |
| `Lambda` (cert-manager, sidecar) | AWS-managed | Short-lived, invoked rarely |

NATS does not use task-count auto scaling. The daemon service binds one node to each EC2 instance, and JetStream streams and Object Store buckets expect three replicas. Changing the instance count requires a reviewed storage, route-membership, quorum, and backup-capacity plan.

### NATS Cluster Sizing

The default deployment runs three NATS EC2 instances with encrypted gp3 EBS volumes. Capacity must be validated with Lixpi-shaped payloads, including Capability packages, Asset document streams, and replay traffic.

- The NATS server is a single Go binary that typically uses **under 20 MB of RAM** per node (per [nats.io/about](https://nats.io/about/)).
- Published NATS benchmarks are high, but Lixpi's real ceiling depends on WebSocket clients, payload size, JetStream/Object Store use, auth middleware, and API task concurrency.
- Unlike a traditional HTTP load balancer, NATS queue groups distribute subject work directly to connected subscribers.

### Realistic Traffic Ceiling of the Default Setup

Use load tests rather than hardcoded estimates. The dimensions to measure are:

| Dimension | What to watch |
|-----------|---------------|
| WebSocket clients | Connection count, reconnect behavior, auth-callout latency |
| Message throughput | Subject mix, payload size, queue-group distribution, dropped/error responses |
| AI streams | API callback and projection latency, runner slot availability, provider latency, cancellation drain time |
| Media traffic | Object Store reads/writes, HTTP byte routes, video range requests |
| DynamoDB | Hot partitions, throttling, stream/cleanup lag |

Measure API callback and application write load independently of runner saturation. A runner can be out of slots while API CPU is idle, and available runner slots do not increase a provider's quota.

### Scaling Up for Real Load

Scale the component that limits throughput.

- Increase the `api` desired task count when request handling, runner callbacks, or browser stream projection are saturated. New tasks join the NATS queue group for incoming requests.
- Increase hosted runner capacity when eligible runner slots are saturated and provider quotas allow more concurrency. Each host needs its own enrolled runner identity and the routes required by the admitted workload. Monitor cancellation and scale-in drain before adjusting capacity again. [Hosted agent runners](INFRASTRUCTURE-OVERVIEW.md#hosted-agent-runners)
- Size NATS compute and storage against measured traffic. Plan storage, route membership, and replica placement together before changing cluster topology.

### Failure Modes and Recovery

| Failure | What happens |
|---------|--------------|
| One NATS task dies | ECS replaces it; Lambda sidecar removes the dead IP from Route53; surviving nodes carry traffic via gossip with no client disruption for existing connections in the other two nodes. Browsers reconnect transparently using the remaining A records. |
| AZ2 fails | NATS tasks in AZ1 keep serving traffic. `api` tasks in AZ1 keep running. |
| AZ1 fails | NATS tasks in AZ2 keep serving clients. Private-subnet API tasks, hosted runners, and Lambdas in AZ2 remain healthy but **lose outbound internet egress** because there is only one NAT Gateway and it lives in AZ1. Full multi-AZ egress would require a second NAT Gateway (one per AZ). |
| `api` task dies | NATS distributes new requests among surviving tasks. Built-in conversation recovery uses durable checkpoints and model receipts when another API task takes ownership. |
| Runner loses its connection or exits | The API admits new work on eligible runners with capacity. Recovery uses saved results when available. A paid operation with an uncertain outcome remains unresolved instead of being resubmitted automatically. |
| Cert-manager Lambda fails | Existing certs keep working until they expire. Alarming on Lambda errors is the remediation path. |
| CloudFront origin S3 unavailable | Edge cache continues serving existing assets. New users hit stale cache until restored. |
| DynamoDB throttle | Retryable errors; `api` handles retries. On-demand mode makes this rare. |

## Environments and Stacks

Every developer and environment has its own full AWS copy — there are no shared environments. A stack is bootstrapped by the config utility ([`dev-tools/config-utils/`](../../../dev-tools/config-utils)) which:

1. Prompts for a name and environment type (`local`, `dev`, `production`).
2. Generates fresh NATS NKeys + XKeys + passwords using `@nats-io/nkeys`.
3. Writes an `.env.<name>-<environment>` file at the repo root.
4. Optionally writes AWS SSO config.

From there the dev console (`run.sh`) picks up the env file and run the Pulumi Docker container with the right command.

## Operational Workflow

```mermaid
%%{init: {'theme': 'base', 'themeVariables': { 'primaryColor': '#F6C7B3', 'primaryTextColor': '#5a3a2a', 'primaryBorderColor': '#d4956a', 'secondaryColor': '#C3DEDD', 'secondaryTextColor': '#1a3a47', 'secondaryBorderColor': '#4a8a9d', 'tertiaryColor': '#DCECE9', 'tertiaryTextColor': '#1a3a47', 'tertiaryBorderColor': '#82B2C0', 'lineColor': '#d4956a', 'textColor': '#5a3a2a'}}}%%
flowchart LR
    Dev["Developer"] -->|run.sh| Init[config-utils Docker]
    Init -->|writes| ENV[".env.{name}-{env}"]
    Dev -->|pulumi preview| Pulumi[Pulumi Docker]
    Pulumi -->|reads| ENV
    Pulumi -->|plan| AWS["AWS APIs"]
    Dev -->|pulumi up| Pulumi
    Pulumi -->|apply| AWS
    Dev -->|pulumi destroy| Pulumi
    Dev -->|pulumi clean-ecr| Pulumi
```

### Common Commands

| Command | Purpose |
|---------|---------|
| `pulumi preview` | Dry run — show what would change |
| `pulumi up` | Apply changes |
| `pulumi refresh` | Reconcile state with real AWS |
| `pulumi destroy` | Tear down everything in the stack |
| `pulumi force-destroy` | Clean ECR images first, then destroy (ECR repos refuse to delete while they hold images) |
| `pulumi clean-ecr` | Not implemented yet, so this currently deletes nothing |
| `pulumi outputs` | Show stack outputs (endpoint URLs, IDs) |

## Observability

- **CloudWatch Logs** — Every ECS task streams to `/aws/ecs/<service-name>` with retention configured via `CLOUDWATCH_LOG_RETENTION_DAYS`.
- **Container Insights** — Opt-in per stack via `CLOUDWATCH_CONTAINER_INSIGHTS_ENABLED`. When on, ECS publishes CPU/memory/task-count metrics and you get per-task debugging in the console.
- **NATS monitoring** — Every NATS node exposes `/healthz` and `/varz` on port 8222 inside the VPC; the ECS health check uses `/healthz`. For deeper metrics, point the [Prometheus NATS exporter](https://github.com/nats-io/prometheus-nats-exporter) at the same endpoint.
- **DynamoDB metrics** — Native CloudWatch metrics cover throttles, latency, item counts per table.

## Related Pages

| Page | What it covers |
|------|----------------|
| [Infrastructure Overview](INFRASTRUCTURE-OVERVIEW.md) | The high-level AWS topology, Pulumi, network layout, the `api` ECS service, Web UI, and DynamoDB |
| [NATS Cluster](NATS-CLUSTER.md) | The NATS cluster internals: ports, CloudMap discovery, the Lambda sidecar, Caddy-in-Lambda TLS, and the auth callout |
| [System Architecture](../SYSTEM-ARCHITECTURE.md) | The runtime architecture, queue groups, and design decisions |
