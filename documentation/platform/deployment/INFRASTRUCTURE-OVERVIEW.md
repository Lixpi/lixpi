---
title: Infrastructure Overview
description: How Lixpi is deployed to AWS — the Pulumi program, the high-level topology, network layout, the api ECS service, Web UI hosting, and DynamoDB.
---

# Infrastructure Overview

This page explains how Lixpi is deployed to AWS: how Pulumi provisions the infrastructure, how the topology fits together, how the network is laid out, and how each piece — the `api` service, the Web UI, and DynamoDB — lives inside AWS.

It is the entry point for the deployment domain. The NATS cluster has enough moving parts to deserve its own page; see [NATS Cluster](NATS-CLUSTER.md). Scaling, environments, and day-to-day operations live in [Scaling & Operations](SCALING-AND-OPERATIONS.md). For the runtime architecture and service responsibilities, see [System Architecture](../SYSTEM-ARCHITECTURE.md).

## Core Concepts

A handful of building blocks recur throughout the deployment. Understanding them first makes the rest of this domain read quickly.

| Concept | What it is |
|---------|------------|
| **Pulumi** | Infrastructure-as-Code tool. Lixpi uses the Pulumi **TypeScript** SDK to describe every AWS resource (VPC, ECS, DynamoDB, CloudFront, Route53, Lambda, IAM, ACM, CloudMap). The Pulumi program itself runs inside a Docker container so developers don't need Pulumi installed locally. |
| **Stack** | A named Pulumi environment (for example `shelby-dev` or `production`). Each stack has its own state and its own AWS resources. One stack = one full copy of Lixpi. |
| **ECS compute** | Application services, auth responders and scheduled backups use Fargate. NATS starts with three small EC2 hosts and configurable scaling bounds; retained EBS preserves native JetStream data across task replacement. |
| **CloudMap** | AWS service discovery. NATS servers use a **private** CloudMap namespace to find each other inside the VPC, and a Route53 **public** DNS record (managed by a small Lambda sidecar) so browsers can reach them over the internet. |
| **CloudFront + S3** | Each browser SPA is built into its own S3 bucket and served through its own global CloudFront distribution. The main UI uses the stack domain; the user portal uses `user-portal.<domain>`. |

{% callout type="note" %}
**NATS auth callout.** Each Go broker embeds connection admission. Its dispatcher verifies browser and registered service credentials locally, with bounded peer retries on operational failure, and NATS enforces the returned permissions. The API verifies application requests separately. This page only names the mechanism — the conceptual model lives in [Authentication](../AUTHENTICATION.md), and the AWS-specific wiring lives in [NATS Cluster](NATS-CLUSTER.md).
{% /callout %}

## High-Level AWS Topology

```mermaid
%%{init: {'theme': 'base', 'themeVariables': { 'primaryColor': '#F6C7B3', 'primaryTextColor': '#5a3a2a', 'primaryBorderColor': '#d4956a', 'secondaryColor': '#C3DEDD', 'secondaryTextColor': '#1a3a47', 'secondaryBorderColor': '#4a8a9d', 'tertiaryColor': '#DCECE9', 'tertiaryTextColor': '#1a3a47', 'tertiaryBorderColor': '#82B2C0', 'lineColor': '#d4956a', 'textColor': '#5a3a2a'}}}%%
flowchart TB
    Browser["🌐 Browser"]

    subgraph Edge["AWS Edge"]
        CF["CloudFront<br/>(main UI)"]
        PortalCF["CloudFront<br/>(user portal)"]
        R53["Route53<br/>(Hosted Zone)"]
        ACM["ACM<br/>(TLS for CloudFront)"]
    end

    subgraph VPC["VPC: 10.0.0.0/16, 3 AZs"]
        subgraph Public["Public Subnets"]
            NATS1["NATS node 1<br/>ECS EC2 + EBS"]
            NATS2["NATS node 2<br/>ECS EC2 + EBS"]
            NATS3["NATS node 3<br/>ECS EC2 + EBS"]
            NAT["NAT Gateway"]
        end

        subgraph Private["Private Subnets"]
            API["api service + LLM workflow<br/>Fargate"]
            CertLambda["cert-manager<br/>Lambda (Caddy)"]
            Sidecar["nats-sidecar<br/>Lambda"]
        end

        CM["CloudMap<br/>(private DNS)"]
    end

    subgraph Storage["AWS Storage & Secrets"]
        S3["S3<br/>(main UI bundle)"]
        PortalS3["S3<br/>(user portal bundle)"]
        DDB[("DynamoDB<br/>application tables")]
        SM["Secrets Manager<br/>(TLS certs)"]
        SSM["SSM Parameter Store"]
    end

    subgraph External["External"]
        Auth0["Auth0"]
        AIProv["AI Providers<br/>OpenAI / Anthropic / Google"]
    end

    Browser -->|HTTPS| CF
    CF --> S3
    PortalCF --> PortalS3
    R53 -.->|alias| CF
    R53 -.->|portal alias| PortalCF
    ACM -.->|cert| CF
    ACM -.->|wildcard cert| PortalCF

    Browser -->|WSS :443| NATS1
    Browser -->|WSS :443| NATS2
    Browser -->|WSS :443| NATS3
    R53 -.->|A record| NATS1
    R53 -.->|A record| NATS2
    R53 -.->|A record| NATS3

    NATS1 <-->|cluster :6222| NATS2
    NATS2 <-->|cluster :6222| NATS3
    NATS1 <-->|cluster :6222| NATS3
    NATS1 -.->|register| CM
    NATS2 -.->|register| CM
    NATS3 -.->|register| CM

    Admission[Embedded admission in each broker] <-->|encrypted auth callout| NATS1
    API -->|pub/sub| NATS1
    API --> DDB
    API -->|verify JWT| Auth0
    API --> AIProv

    CertLambda --> SM
    NATS1 -.->|read cert| SM
    Sidecar -.->|update A records| R53

    Private --> NAT
    NAT --> Auth0
    NAT --> AIProv
```

| Component | AWS Resource | Purpose |
|-----------|--------------|---------|
| `web-ui` | S3 + CloudFront | Static SPA served from a global CDN with HTTP/3 |
| `web-ui-user-portal` | S3 + CloudFront | Independent account-management SPA served from `user-portal.<domain>` |
| `api` | ECS/Fargate (private subnets) | CRUD, request authorization, DynamoDB access, AND in-process LangGraph LLM workflow (pipeline events, ProseMirror transcript steps, image generation, vendor SDK egress) |
| `nex` | ECS/Fargate (private subnets, 1 task) | NATS NEX node — runs background workloads (the hourly AI-models sync), writes the `AI_MODELS_LIST` table. See [NEX Execution Engine](NEX-EXECUTION-ENGINE.md) |
| `nats` | ECS EC2 daemon service (initially 3 public-subnet instances, one encrypted EBS volume each) | Message bus, native JetStream event streams and work queues, and permanent organization Blob Object Stores |
| `cert-manager` | Lambda (Caddy + ACME) | Issues real TLS certs for the NATS domain |
| `nats-sidecar` | Lambda | Watches ECS task IPs and updates Route53 A records |
| `DynamoDB` | On-demand application tables | Application data, with streams on selected tables |
| `Route53` | Hosted zone | DNS for web UI, API, NATS |
| `ACM` | Certificate | TLS for CloudFront (web UI) |
| `Secrets Manager` | Secrets | Stores NATS TLS certs issued by cert-manager |
| `SSM` | Parameter Store | Cross-stack parameters and config |
| `CloudMap` | Private namespace | Internal NATS cluster discovery |

## Pulumi: How Infrastructure is Described

The Pulumi program lives in [`infrastructure/pulumi/src/`](../../../infrastructure/pulumi/src). The entry point is [`pulumiProgram.ts`](../../../infrastructure/pulumi/src/pulumiProgram.ts), which calls resource factories in order.

### Project Layout

```
infrastructure/pulumi/src/
  cli.ts                  # yargs CLI: init | up | preview | destroy | ...
  stackManager.ts         # Wraps @pulumi/pulumi automation API
  workspace.ts            # Pulumi workspace + AWS config
  pulumiProgram.ts        # The actual infra program (top-level orchestrator)
  local-dynamodb-init.ts  # DynamoDB Local bootstrap for dev
  resources/
    network.ts            # VPC, subnets, IGW, NAT, route tables
    ECS-cluster.ts        # Shared Fargate cluster
    NATS-cluster/         # 3-node NATS cluster + service discovery sidecar
    main-api-service.ts   # api service (ECS task) — also hosts the LLM workflow in-process
    web-ui.ts             # Shared static-SPA resource and main Web UI wrapper
    web-ui-user-portal.ts # User portal static-SPA wrapper
    db/DynamoDB-tables.ts # DynamoDB table definitions
    dns-records.ts        # Route53 records + hosted zone
    certificate.ts        # ACM certificate for the web domain
    certificate-manager/  # Lambda-based Caddy TLS issuer for NATS
    SSM-parameters.ts     # Cross-stack SSM parameters
```

### Dockerized Pulumi Runner

`createHostedZone`, `createDelegationRecord`, and `createDnsRecords` can be reused by separately deployed services. Reference an existing application zone by ID without importing it into another stack. If a separate deployment creates the developer zone first, set `AWS_ROUTE53_HOSTED_ZONE_ID` to that zone ID before deploying the application. LocalAuth0 setup needs no public DNS.

Developers never run `pulumi` directly. [`infrastructure/pulumi/Dockerfile`](../../../infrastructure/pulumi/Dockerfile) packages the CLI, AWS tools, and Node runtime. The image mounts the repo, reads the `.env.<name>-<environment>` file, and runs a single command:

```bash
# Triggered by the top-level shell scripts
docker run ... lixpi/pulumi up
```

The CLI supports `init`, `up`, `preview`, `destroy`, `force-destroy`, `clean-ecr`, `refresh`, `outputs`, `list-stacks`, `create-stack`, `remove-stack`, `cancel` — see [`cli.ts`](../../../infrastructure/pulumi/src/cli.ts).

### Separately deployed static websites

The shared [Pulumi Compose base](../../../infrastructure/pulumi/runner-compose/pulumi.base.yml) supplies the same image, runtime and cache mount to the main application and consuming repositories. A repository adapter supplies its environment, source and existing AWS profile mounts. Runtime configuration stays in a root `.env.<name>`; `env.lixpi` identifies the main checkout used by the adapter.

Set `PULUMI_PROGRAM=static-website` to use the shared [static website program](../../../infrastructure/pulumi/src/static-website/program.ts). `PULUMI_PROJECT_NAME`, `STAGE` and `STATE_STORAGE_URL` identify the existing project, stack and backend. With `PULUMI_REQUIRE_EXISTING_STACK=true`, the runner selects that stack and fails instead of creating one. `AWS_EXPECTED_ACCOUNT_ID` restricts both the default AWS provider and the certificate provider. The normal application program and project remain the defaults when these selectors are absent.

The website program preserves its established resource identities through explicit hosting, certificate and DNS naming options. The shared static client factory also accepts local artifact commands; its existing Docker build mode and externally managed artifact mode retain their behavior. [Build preparation](../../../infrastructure/pulumi/src/static-website/prepare-build.ts) copies website build inputs and the required shared UI packages, including the named themes from `@lixpi/ui-kit`, into an isolated directory before installation and compilation. Deployment consumes the existing shared SSO cache and never configures authentication.

### Local vs AWS Mode

The program inspects `ENVIRONMENT`. When it's `local`, only the DynamoDB tables are created (against DynamoDB Local through a custom provider), and the program returns early. Everything else — VPC, ECS, NATS, certs, CloudFront — is created only when `ENVIRONMENT !== 'local'`.

```typescript
const DEPLOY_TO_AWS = process.env.ENVIRONMENT !== 'local'
const USE_LOCAL_DYNAMODB = !DEPLOY_TO_AWS
// ... create DynamoDB tables (always)
if (!DEPLOY_TO_AWS) return { dynamoDBtables }
// ... everything else runs only for real AWS stacks
```

### Staged legacy-table removal

The Asset/Blob cutover removed the document, chat-thread, and media-library tables from the active table contract. Production tables had DynamoDB deletion protection, so their infrastructure removal requires two Pulumi deployments against the same stack:

1. Before the removal window, set `LEGACY_STORAGE_REMOVAL_STAGE=retain` explicitly. Pulumi retains the inert legacy resource URNs and keeps production deletion protection enabled.
2. Set `LEGACY_STORAGE_REMOVAL_STAGE=disable-protection` and deploy. Pulumi retains the same resource URNs and updates only `deletionProtectionEnabled` to `false`.
3. Set `LEGACY_STORAGE_REMOVAL_STAGE=remove` (or unset it, because `remove` is the completed phase-11 default) and deploy again. The legacy definitions are absent, so Pulumi deletes the now-unprotected tables.

Do not skip the disable-protection deployment on a stack that still owns protected resources. Do not set `retain` again after removal because that would redeclare the retired tables. Local DynamoDB definitions contain only the current tables and do not participate in this removal gate.

Legacy Object Store buckets were created dynamically and are not Pulumi
resources. After the revision-2 archive/rollback artifact is verified and the
cutover release is active, enumerate NATS Object Stores and delete only the
retired families `workspace-<workspaceId>-files` and
`media-library-<scope>-<scopeOwnerId>-files` through the NATS administrative
path. [`remove-legacy-object-stores.ts`](../../../services/api/src/debug-tools/remove-legacy-object-stores.ts)
enumerates those exact retired families in dry-run mode and requires
`--confirm-delete-legacy-object-stores` before calling the destructive Object
Store operation. It always excludes `blobs-<organizationId>-files`; those are
the active content-addressed buckets. Current Workspace deletion contains no
bucket-lifecycle call.

### Deployment Order

Pulumi figures out the dependency graph automatically, but the program is written in the order that matches the dependency chain. A few edges are explicit via `dependsOn`:

```mermaid
%%{init: {'theme': 'base', 'themeVariables': { 'primaryColor': '#F6C7B3', 'primaryTextColor': '#5a3a2a', 'primaryBorderColor': '#d4956a', 'secondaryColor': '#C3DEDD', 'secondaryTextColor': '#1a3a47', 'secondaryBorderColor': '#4a8a9d', 'tertiaryColor': '#DCECE9', 'tertiaryTextColor': '#1a3a47', 'tertiaryBorderColor': '#82B2C0', 'lineColor': '#d4956a', 'textColor': '#5a3a2a'}}}%%
flowchart TB
    DDB[DynamoDB tables]
    SSM[SSM parameters]
    NET[VPC + subnets + NAT + IGW]
    HZ[Route53 hosted zone]
    CERT[ACM cert for web domain]
    CM[CloudMap private namespace]
    ECS[ECS cluster]
    PLACE[NATS DNS placeholder 8.8.8.8]
    CERTMGR[Lambda cert-manager<br/>issues NATS TLS cert]
    NATS[NATS cluster 3x ECS EC2 + EBS]
    API[api service + LLM workflow]
    WEB[Web UI — S3 + CloudFront]
    DNS[Web + www A records]

    DDB --> ECS
    SSM --> ECS
    NET --> ECS
    NET --> CM
    HZ --> CERT
    HZ --> PLACE
    PLACE --> CERTMGR
    CERTMGR -->|dependsOn| NATS
    CM --> NATS
    ECS --> NATS
    ECS --> API
    DDB --> API
    CERT --> WEB
    WEB --> DNS
```

The explicit `dependsOn` relationship worth highlighting:

- **NATS depends on cert-manager** — NATS must not start until Caddy has written a valid TLS cert to Secrets Manager, otherwise the cluster boots with self-signed certs and browsers reject the WebSocket handshake.

## Network Layout

[`network.ts`](../../../infrastructure/pulumi/src/resources/network.ts) builds a three-zone VPC:

```mermaid
%%{init: {'theme': 'base', 'themeVariables': { 'primaryColor': '#F6C7B3', 'primaryTextColor': '#5a3a2a', 'primaryBorderColor': '#d4956a', 'secondaryColor': '#C3DEDD', 'secondaryTextColor': '#1a3a47', 'secondaryBorderColor': '#4a8a9d', 'tertiaryColor': '#DCECE9', 'tertiaryTextColor': '#1a3a47', 'tertiaryBorderColor': '#82B2C0', 'lineColor': '#d4956a', 'textColor': '#5a3a2a'}}}%%
flowchart LR
    IGW["Internet Gateway"]

    subgraph AZ1["Availability Zone 1"]
        PUB1["Public Subnet<br/>10.0.0.0/24"]
        PRIV1["Private Subnet<br/>10.0.2.0/24"]
    end

    subgraph AZ2["Availability Zone 2"]
        PUB2["Public Subnet<br/>10.0.1.0/24"]
        PRIV2["Private Subnet<br/>10.0.3.0/24"]
    end

    subgraph AZ3["Availability Zone 3"]
        PUB3["Public Subnet<br/>10.0.4.0/24"]
        PRIV3["Private Subnet<br/>10.0.5.0/24"]
    end

    NAT["NAT Gateway<br/>(in AZ1 public)"]

    IGW --> PUB1
    IGW --> PUB2
    IGW --> PUB3
    PUB1 --> NAT
    NAT --> PRIV1
    NAT --> PRIV2
    NAT --> PRIV3
```

| Subnet | CIDR | What runs there |
|--------|------|-----------------|
| Public AZ1 | `10.0.0.0/24` | NATS EC2 instances, NAT Gateway |
| Public AZ2 | `10.0.1.0/24` | NATS EC2 instances |
| Public AZ3 | `10.0.4.0/24` | NATS EC2 instances |
| Private AZ1 | `10.0.2.0/24` | api, Lambdas |
| Private AZ2 | `10.0.3.0/24` | api, Lambdas |
| Private AZ3 | `10.0.5.0/24` | api, Lambdas |

**Why NATS sits in public subnets.** Browsers connect directly to NATS over WebSocket Secure. Each NATS EC2 host has a routable public IP that the discovery sidecar can publish to Route53. The daemon task uses host networking and stores JetStream data on the host's mounted EBS volume.

**Why api sits in private subnets.** The main app-command path reaches the API through NATS subjects, so the Fargate service does not need public ingress for normal Workspace/Asset operations or AI streaming. Outbound traffic (Auth0, OpenAI, Anthropic, Google, Stability) goes through the single NAT Gateway.

The API process also defines HTTP routes for media bytes, Capability resources, workspace export/import, and health checks. Local development calls those routes directly through `VITE_API_URL`. The current AWS topology shown here does not create a public `api.*` route or a CloudFront API origin, so any production feature that depends on those HTTP routes needs an explicit front door before it can work from the hosted SPA.

## ECS Services: api

The `api` service follows the standard pattern: a Docker image pushed to ECR, a Fargate task definition, an IAM role scoped to the resources it needs, CloudWatch logs, and a security group with no public ingress in the current Pulumi topology. It is defined in [`main-api-service.ts`](../../../infrastructure/pulumi/src/resources/main-api-service.ts).

| Service | CPU | Memory | Subnets | Public IP | Inbound | Scale |
|---------|-----|--------|---------|-----------|---------|-------|
| `api` | 512 | 1024 MB | Private | no | none in current AWS topology | configurable |

The CPU/memory baseline is sized to accommodate the in-process LangGraph LLM workflow (live pipeline events, ProseMirror step assembly, image generation, and vendor SDK egress) that previously ran in the separate `llm-api` Fargate task.

### Why No Load Balancer for NATS Subjects?

For NATS request/reply subjects, there is nothing HTTP-shaped to route. The service pulls work off NATS subjects using **queue groups**. When you add another `api` task, it joins the same queue group, NATS starts distributing messages across the tasks, and no external load balancer needs to know about that subject.

That does not remove the need for an HTTP front door for byte routes. The Express routes under `/api/assets`, `/api/workspaces`, and `/api/capabilities` exist in the API service; exposing them from the hosted SPA is a separate deployment concern.

The revision-2 storage cutover removes the legacy document, chat-thread, and media-library tables after their deletion protection is disabled. Production therefore requires two explicitly staged removal deployments: `disable-protection`, then `remove`. Phase 11 defaults to the completed `remove` state so retired resources are not recreated; use explicit `retain` only before the removal window. Verify the revision-2 export/rollback artifact before the second deployment. Do not target-delete protected tables or bypass Pulumi state.

### Deployment Strategy

The service uses standard rolling deploy settings:

- `deploymentMinimumHealthyPercent: 50` — at least half the desired tasks stay up during a deploy.
- `deploymentMaximumPercent: 200` — ECS may double the task count briefly to swap in new images.
- `deploymentCircuitBreaker.enable: true, rollback: true` — if new tasks fail health checks, ECS rolls back automatically.
- `forceNewDeployment: true` — every `pulumi up` replaces running tasks so new code actually ships.

### IAM Bindings — Principle of Least Privilege

Each service gets a `taskRole` with only the permissions it actually needs:

- `api` — DynamoDB point, batch, query/scan, and `TransactWriteItems` access on its bound tables and indexes; SSM read; CloudWatch Logs write. AI provider keys (OpenAI, Anthropic, Google, Stability) are passed via env vars; egress to vendor APIs flows through the NAT Gateway.
- `nats` — CloudWatch Logs + Secrets Manager read (for the TLS cert). Nothing else.

{% callout type="note" %}
**Historical note.** The former `llm-api` service ran AI orchestration in a separate Fargate task. The current API owns the checkpointed agent loop, tool execution, account admission, and usage records. [API orchestration](../../../services/api/README.md)
{% /callout %}

### Optional Bedrock inference worker

Set `AGENT_NATIVE_WORKER_CONFIG` in the hosted stage to create a private Fargate service for individual Bedrock Claude calls. The JSON config requires `cpu`, `memory`, `desiredCount`, `concurrency`, and `natsSeedSecretArn`. The service uses the API image with a separate entry point, a Claude-invocation task role, and a dedicated NATS credential. Configure the matching `NATS_AGENT_WORKER_NKEY_PUBLIC` in the signed registration and enable `ANTHROPIC_USE_AWS_BEDROCK_INFERENCE`. The worker accepts the platform Bedrock route. Customer API keys, customer sign-in, and other inference providers require their existing execution paths. [Worker configuration and local Compose](../../../services/api/README.md#native-bedrock-inference-worker)

### Optional hosted agent runners

Set `AGENT_RUNNER_HOSTED_CONFIG` to enable the separate private EC2 runner fleet. Its ECS daemon reserves host resources for participant containers and drains the host on scale-in. The deployment supplies the AMI, digest-pinned images, sandbox limits, fleet capacity, and any allowed sandbox egress. Each instance needs its own enrolled NATS identity. Instance enrollment and secret provisioning must be arranged before scale-out hosts can accept work. [Hosted runner configuration contract](../../../infrastructure/pulumi/src/resources/hosted-agent-runner-config.ts) · [Runner enrollment](../../../packages/lixpi/nats-subject-registry/README.md#agent-runner-enrollment)

External Codex profiles support customer API keys and customer sign-in. External Claude Code profiles require a customer API key. Lixpi-metered external execution is unavailable. The API filters launch choices against the profile and the account's selected mode, so a missing credential or unsupported mode leaves the launch unavailable. [Trusted agent runners](../../../services/api/README.md#trusted-agent-runners)

### Optional built-in agent script sandbox

Set `AGENT_NATIVE_SANDBOX_RUNNER_ID` and `AGENT_NATIVE_SANDBOX_PROFILE_ID` to select an enrolled Lixpi-hosted runner profile for the built-in agent's private scratch tools. The designated runner uses its existing signed NATS control subject and the selected profile stays out of external participant launch choices. Provision its identity and add the intended accounts to the runner's customer allowlist before enabling the API settings. Commands run with networking disabled, a non-root user, a read-only root filesystem and bounded local scratch. [Profile and tool configuration](../../../services/api/README.md#built-in-agent-private-scratch)

## Web Client Deployment

[`web-ui.ts`](../../../infrastructure/pulumi/src/resources/web-ui.ts) provides the shared static-SPA resource. The main UI wrapper creates the apex and `www` aliases, while [`web-ui-user-portal.ts`](../../../infrastructure/pulumi/src/resources/web-ui-user-portal.ts) creates an independent bucket and distribution with only the `user-portal.<domain>` alias. Both serve static assets.

The shared resource accepts `artifactManagement: 'external'` when another deployment pipeline owns asset production and publication. For the portal, set `USER_PORTAL_ARTIFACT_MANAGEMENT=external`. Pulumi still manages the bucket, distribution, and DNS, but omits its Docker build, S3 upload, and invalidation commands. The default `infrastructure` mode follows the build flow below. An external publisher must upload a complete artifact and invalidate changed entry paths; the public source does not select or load additional modules.

```mermaid
%%{init: {'theme': 'base', 'themeVariables': { 'noteBkgColor': '#82B2C0', 'noteTextColor': '#1a3a47', 'noteBorderColor': '#5a9aad', 'actorBkg': '#F6C7B3', 'actorBorder': '#d4956a', 'actorTextColor': '#5a3a2a', 'actorLineColor': '#d4956a', 'signalColor': '#d4956a', 'signalTextColor': '#5a3a2a', 'labelBoxBkgColor': '#F6C7B3', 'labelBoxBorderColor': '#d4956a', 'labelTextColor': '#5a3a2a', 'loopTextColor': '#5a3a2a', 'activationBorderColor': '#9DC49D', 'activationBkgColor': '#9DC49D', 'sequenceNumberColor': '#5a3a2a'}}}%%
sequenceDiagram
    participant Pulumi
    participant Docker
    participant S3
    participant CF as CloudFront
    participant R53 as Route53

    rect rgb(220, 236, 233)
        Note over Pulumi, R53: PHASE 1 - BUILD — Run Vite build in a container
        Pulumi->>Docker: docker build web-ui image with VITE_* env
        activate Docker
        Docker->>Docker: pnpm run build → dist/
        Docker-->>Pulumi: dist/ extracted
        deactivate Docker
    end

    rect rgb(195, 222, 221)
        Note over Pulumi, R53: PHASE 2 - UPLOAD
        Pulumi->>S3: aws s3 sync dist/ s3://bucket --delete
        activate S3
        S3-->>Pulumi: ok
        deactivate S3
    end

    rect rgb(242, 234, 224)
        Note over Pulumi, R53: PHASE 3 - PUBLISH
        Pulumi->>CF: Distribution (HTTP/3, global edge, SPA fallback)
        activate CF
        Pulumi->>R53: Alias A records for apex + www
        Pulumi->>CF: create-invalidation /*
        CF-->>Pulumi: propagated
        deactivate CF
    end
```

Some things to note:

- **403 and 404 → index.html with 200** — this turns CloudFront into a proper SPA host; client-side routing handles deep links.
- **HTTP/3 + `PriceClass_All`** — edge locations worldwide, with the latest protocol for low-latency connections.
- **`VITE_NATS_SERVER` is baked at build time** — the SPA knows which NATS cluster to connect to from the HTML it was served.
- **Build state is isolated per SPA**: each Docker builder, extracted `dist` directory, S3 bucket, invalidation, and CloudFront distribution has a service-specific name.
- **Authentication remains one SSO system**: the portal receives its own redirect URI but uses the same Auth0 tenant, client ID, and audience. The Auth0 dashboard must allow the portal callback, logout, and web-origin URLs.

## DynamoDB

[`db/DynamoDB-tables.ts`](../../../infrastructure/pulumi/src/resources/db/DynamoDB-tables.ts) defines the application tables through a shared table-definition function (`getTableDefinitions()`). The same definitions are reused by [`local-dynamodb-init.ts`](../../../infrastructure/pulumi/src/local-dynamodb-init.ts) to bootstrap DynamoDB Local for development, so local and cloud schemas stay aligned. The environment file sets `LOCAL_DYNAMODB_FORCE_RECREATE`, `false` in a generated file, to preserve existing tables and account fixtures. Explicitly setting it to `true` recreates application tables and deletes their records; each recreation logs the table's item count. Without that setting, the standalone [table reconciler](../../../infrastructure/pulumi/src/local-dynamodb-table-reconciler.ts) retains its interactive prompt and noninteractive recreation behavior. The [fixed mock account loader](../../../services/localauth0/README.md#automatic-initialization) runs after table preparation only in local mock mode. It creates its admission table when absent and never resets it.

Highlights:

| Table | Hash / Range | Indexes | Notes |
|-------|--------------|---------|-------|
| `USERS` | `userId` | — | |
| `WORKSPACES` / `WORKSPACES_META` | `workspaceId` | — | Split for hot canvas state vs cold meta |
| `WORKSPACES_ACCESS_LIST` | `userId / workspaceId` | LSI on createdAt, updatedAt | |
| `ASSETS` | `assetId` | — | Aggregate identity, documents, media, lineage, state, and counters |
| `ASSETS_META` | `scopeAndOwner / assetId` | LSI on updatedAt | Scope/principal list projections |
| `ASSETS_ACCESS_LIST` | `assetId / principalId` | — | Point authorization and grant cleanup |
| `ASSET_REFERENCES` | `assetId / referenceKey` | — | Workspace placements and catalog lifetime references |
| `BLOBS` | `blobKey` | — | Organization-qualified immutable-object registry |
| `BLOB_REFERENCES` | `blobKey / referenceKey` | — | Idempotent Asset/Capability ownership of Blob objects |
| `CAPABILITIES` | `capabilityId` | — | Capability authority row and current manifest pointer |
| `CAPABILITIES_META` | `scopeAndOwner / searchKey` | — | Scope and principal catalog projections |
| `CAPABILITIES_ACCESS_LIST` | `capabilityId / principalId` | — | Explicit Capability grants |
| `CAPABILITY_RUNS` | `runId / workspaceId` | — | Sealed run index, state, and event-stream coordinates |
| `AI_TOKENS_USAGE_TRANSACTIONS` | `userId / transactionProcessedAt` | LSI x4 (document, model, org, formatted date) | Provider usage metrics |
| `AI_MODELS_LIST` | `provider / model` | — | Provider/model registry |

The six Asset/Blob tables have no GSIs; `ASSETS_META.updatedAt` is their only secondary index. Capability tables use their primary keys without GSIs. All real-AWS stacks enable DynamoDB **streams** with `NEW_AND_OLD_IMAGES` (skipped only for local DynamoDB). **Deletion protection** is additionally enabled on production stacks only. Retired document/thread/media-library table definitions exist only inside the explicit staged-removal helper and are excluded from the normal resource set.

## How Services Communicate — End to End

This is the per-request picture for an AI chat message, showing every hop on AWS. It's a concrete version of the abstract diagram in [System Architecture](../SYSTEM-ARCHITECTURE.md), with the infrastructure pieces filled in.

```mermaid
%%{init: {'theme': 'base', 'themeVariables': { 'noteBkgColor': '#82B2C0', 'noteTextColor': '#1a3a47', 'noteBorderColor': '#5a9aad', 'actorBkg': '#F6C7B3', 'actorBorder': '#d4956a', 'actorTextColor': '#5a3a2a', 'actorLineColor': '#d4956a', 'signalColor': '#d4956a', 'signalTextColor': '#5a3a2a', 'labelBoxBkgColor': '#F6C7B3', 'labelBoxBorderColor': '#d4956a', 'labelTextColor': '#5a3a2a', 'loopTextColor': '#5a3a2a', 'activationBorderColor': '#9DC49D', 'activationBkgColor': '#9DC49D', 'sequenceNumberColor': '#5a3a2a'}}}%%
sequenceDiagram
    participant Browser
    participant CF as CloudFront
    participant R53 as Route53
    participant NATS as NATS (ECS EC2 + EBS)
    participant Admission as Embedded Go admission
    participant API as api + LLM workflow (Fargate)
    participant DDB as DynamoDB
    participant AI as AI Provider

    rect rgb(220, 236, 233)
        Note over Browser, AI: PHASE 1 - BOOTSTRAP — Load the SPA
        Browser->>CF: GET {domain} (or www.{domain})
        activate CF
        CF-->>Browser: index.html + JS bundle (edge cached)
        deactivate CF
    end

    rect rgb(195, 222, 221)
        Note over Browser, AI: PHASE 2 - AUTH + CONNECT
        Browser->>R53: Resolve nats.{domain}
        activate R53
        R53-->>Browser: public IPs of NATS tasks
        deactivate R53
        Browser->>NATS: WSS :443 with JWT
        activate NATS
        NATS->>Admission: Encrypted signed callout request
        activate Admission
        Admission-->>NATS: Encrypted signed permissions
        deactivate Admission
        NATS-->>Browser: Connected
    end

    rect rgb(242, 234, 224)
        Note over Browser, AI: PHASE 3 - REQUEST — Send a chat message
        Browser->>NATS: publish ai.interaction.chat.sendMessage
        NATS->>API: route to api queue group
        activate API
        API->>DDB: Load AI model metadata + workspace context
        activate DDB
        DDB-->>API: records
        deactivate DDB
        API->>API: llmModule.process() — invoke LangGraph workflow in-process
    end

    rect rgb(246, 199, 179)
        Note over Browser, AI: PHASE 4 - LLM WORK
        API->>AI: Streamed completion request via vendor SDK
        activate AI
    end

    rect rgb(200, 220, 228)
        Note over Browser, AI: PHASE 5 - STREAM BACK
        loop Token Streaming
            AI-->>API: chunk
            API->>NATS: publish canonical receiveMessage.{scopeId}.{pipelineId}
            API->>NATS: relay to receiveMessage.{userIdToken}.{scopeId}.{pipelineId}
            NATS-->>Browser: authorized chunk
        end
        deactivate AI
        deactivate API
        deactivate NATS
    end
```

Two things to note:

1. **AI events flow from API to NATS through authorized relays.** The API does the setup work (DynamoDB lookup, context enrichment, auth), then runs the LangGraph workflow in-process. Live pipeline events publish to an internal canonical subject and are relayed to a tokenized browser subject only after authorization; AI chat text is mirrored into internal ProseMirror document steps with authorized replay/live relays. Streaming latency is dominated by the AI provider, not by Lixpi's infrastructure.
2. **Scale-out is drop-in.** Add a second `api` task and NATS starts splitting `ai.interaction.chat.sendMessage` messages between the two workers automatically. No load balancer config to update.

## Related Pages

| Page | What it covers |
|------|----------------|
| [NATS Cluster](NATS-CLUSTER.md) | The NATS cluster internals: ports, CloudMap discovery, the Lambda sidecar for public access, Caddy-in-Lambda TLS, and the auth-callout security boundary |
| [Scaling & Operations](SCALING-AND-OPERATIONS.md) | Horizontal scaling, capacity ceilings, failure modes, environments and stacks, operational workflow, and observability |
| [System Architecture](../SYSTEM-ARCHITECTURE.md) | The runtime architecture, queue groups, subject conventions, and design decisions |
| [Authentication](../AUTHENTICATION.md) | The conceptual dual-auth model and the NATS auth callout |
