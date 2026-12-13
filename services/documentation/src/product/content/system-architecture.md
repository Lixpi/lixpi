# System architecture

A researcher can ask two agents to compare experiments, close the workspace and come back to their reports. The browser draws the canvas and edits documents. The API keeps the assignments and results, and runners execute the work. **NATS connects them** so an investigation can continue while every browser is offline.

## The service network

The browser addresses a message to a named channel, or **subject**, over a secure WebSocket. It can send the same request whether one API process or several are listening. The API can dispatch an agent to a hosted runner or to a customer's infrastructure near the files and models it needs.

```lixpi-canvas
{
  "title": "Workspace services and the NATS network",
  "description": "A browser sends a command to NATS. The API records the work and dispatches it through NATS to a runner or file worker. The model registry updates its own catalog independently.",
  "nodes": [
    {
      "id": "hosted",
      "title": "Hosted runners",
      "summary": "Lixpi runs agents on a **separate private EC2 fleet**. Each enrolled runner advertises its capacity and isolates each workload.",
      "detail": "Enrolled controllers advertise profiles and capacity, then supervise leased workloads.",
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
      "id": "customer",
      "title": "Customer runners",
      "summary": "A runner uses the customer's **Docker engine** to run tasks near local files and models.",
      "detail": "A customer can supply execution capacity while using the same dispatch and reporting protocol as a hosted runner.",
      "icon": "code",
      "service": {
        "provider": "Customer infrastructure"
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
      "id": "registry",
      "title": "AI model registry",
      "summary": "The registry merges model data, writes its own **catalog table** and publishes an event when the catalog changes.",
      "detail": "Fetches and merges catalog data before publishing catalog changes.",
      "shapeId": "cloud/aws/architecture-service-icons/containers/arch_aws-fargate_64",
      "service": {
        "provider": "AWS · ECS / Fargate"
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
      "id": "clients",
      "title": "Browser applications",
      "summary": "The workspace and portal send **requests** and receive live events over a secure WebSocket.",
      "detail": "Both applications connect directly to NATS. File bytes travel over HTTPS.",
      "icon": "lixpi",
      "service": {
        "provider": "Lixpi"
      },
      "position": {
        "x": 0,
        "y": 276
      },
      "dimensions": {
        "width": 320,
        "height": 148
      }
    },
    {
      "id": "nats",
      "title": "NATS cluster",
      "summary": "NATS routes **requests and events**. JetStream keeps jobs, steps and files on EBS.",
      "detail": "Each broker hosts a NATS server. JetStream supplies durable streams and Object Store.",
      "shapeId": "messaging/synadia/logos/nats",
      "service": {
        "provider": "NATS · EC2 brokers"
      },
      "position": {
        "x": 440,
        "y": 276
      },
      "dimensions": {
        "width": 320,
        "height": 148
      }
    },
    {
      "id": "api",
      "title": "Application API",
      "summary": "API replicas in **private subnets** save changes, dispatch tasks and build snapshots.",
      "detail": "The API handles application requests, coordinates dispatch and projects conversation records into documents.",
      "shapeId": "cloud/aws/architecture-service-icons/containers/arch_aws-fargate_64",
      "service": {
        "provider": "AWS · ECS / Fargate"
      },
      "position": {
        "x": 880,
        "y": 276
      },
      "dimensions": {
        "width": 320,
        "height": 148
      }
    },
    {
      "id": "nex",
      "title": "NEX file worker",
      "summary": "NEX converts documents and processes files. It reads and writes **Blobs** in the organization's storage.",
      "detail": "The worker reads originals and writes immutable renditions. The API owns Asset state and retries.",
      "shapeId": "cloud/aws/architecture-service-icons/containers/arch_aws-fargate_64",
      "service": {
        "provider": "AWS · ECS / Fargate"
      },
      "position": {
        "x": 440,
        "y": 532
      },
      "dimensions": {
        "width": 320,
        "height": 168
      }
    },
    {
      "id": "records",
      "title": "DynamoDB records",
      "summary": "The API uses **conditional transactions** to save Assets, conversations, document references and execution records in DynamoDB.",
      "detail": "The API applies conditional transactions to Asset, conversation, execution and document reference records.",
      "shapeId": "cloud/aws/architecture-service-icons/database/arch_amazon-dynamodb_64",
      "service": {
        "provider": "AWS · DynamoDB"
      },
      "position": {
        "x": 880,
        "y": 532
      },
      "dimensions": {
        "width": 320,
        "height": 168
      }
    }
  ],
  "edges": [
    {
      "source": "clients",
      "target": "nats",
      "kind": "forward",
      "label": "WebSocket",
      "bidirectional": true
    },
    {
      "source": "nats",
      "target": "api",
      "kind": "forward",
      "label": "RPC + events",
      "bidirectional": true
    },
    {
      "source": "nats",
      "target": "customer",
      "kind": "forward",
      "label": "Run control",
      "bidirectional": true
    },
    {
      "source": "nats",
      "target": "nex",
      "kind": "forward",
      "label": "File jobs",
      "bidirectional": true
    },
    {
      "source": "api",
      "target": "records",
      "kind": "forward",
      "label": "Read / write",
      "bidirectional": true
    },
    {
      "source": "nats",
      "target": "hosted",
      "kind": "forward",
      "label": "Dispatch",
      "bidirectional": true
    },
    {
      "source": "registry",
      "target": "nats",
      "kind": "forward",
      "label": "Catalog events"
    }
  ],
  "columns": [
    [
      "hosted",
      "clients"
    ],
    [
      "customer",
      "nats",
      "nex"
    ],
    [
      "registry",
      "api",
      "records"
    ]
  ]
}
```

Three kinds of traffic share this network. A request needs a reply from one handler. A live update such as a collaborator's cursor position can reach many viewers and quickly becomes obsolete. A document edit or an accepted job must survive a disconnect. Lixpi uses ordinary NATS messaging for the first two cases and **JetStream** for work that needs acknowledgement or replay.

The distinction lets each part of the system grow independently. More API replicas can share requests, additional runners can execute independent tasks, and new brokers can take connections and host stream replicas. [Distributed architecture](./distributed-architecture.md) explains how horizontal scaling works, what stays ordered and how to limit the cost of handling a burst.

## From a request to a result

Suppose two agents are checking why a benchmark score changed. The API records their assignments in DynamoDB and publishes work through JetStream. A Lixpi agent can compare run records while Codex reads the scoring code. Each agent can finish independently. The API saves both reports in the session so the lead can retrieve them even if it was busy when they arrived.

[Agent orchestration](./agent-orchestration.md) follows that investigation through dispatch, execution and handoff. The [Capabilities guide](./capabilities.md) explains how the agents use Tools, Skills and Artifacts. The [ProseMirror transaction system](./prosemirror-transactions.md) lets a backend job edit a document without an open editor. A returning browser loads a snapshot and replays the steps it missed.

## One identity for retained work

A canvas node is a placement. An **Asset** gives a document, conversation, file or Capability Artifact a stable identity. Two workspaces can place the same Asset without copying its content. The workspace owns the geometry, connections and presentation. The Asset points to the current versions of its documents and renditions.

```lixpi-canvas
{
  "title": "Placement, identity, ownership and bytes",
  "description": "A workspace refers to an Asset by ID. A Blob Reference keeps a particular version of its bytes alive, even if someone removes a placement from the canvas.",
  "nodes": [
    {
      "id": "placement",
      "title": "Canvas placement",
      "summary": "Each **workspace revision** records an Asset's position on the canvas and links the placement to its Asset ID.",
      "detail": "Geometry, connections and local presentation live on the workspace graph.",
      "icon": "lixpi",
      "service": {
        "provider": "Workspace graph"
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
      "id": "reference",
      "title": "Asset Reference",
      "summary": "A reference records **workspace membership**. A conditional write updates it together with the related counters.",
      "detail": "Placement and membership changes commit with their related counters and projections.",
      "shapeId": "cloud/aws/architecture-service-icons/database/arch_amazon-dynamodb_64",
      "service": {
        "provider": "DynamoDB reference"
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
      "id": "asset",
      "title": "Asset",
      "summary": "A document, conversation or file keeps a **stable Asset ID** as its current document pointers change.",
      "detail": "The Asset keeps its revision and pointers to its documents and renditions.",
      "shapeId": "cloud/aws/architecture-service-icons/database/arch_amazon-dynamodb_64",
      "service": {
        "provider": "DynamoDB record"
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
      "id": "bytes",
      "title": "Object Store bytes",
      "summary": "Each organization stores immutable bytes under their **content hash** in its own bucket.",
      "detail": "Organization buckets retain bytes for files, snapshots and other sealed content.",
      "shapeId": "messaging/synadia/logos/nats",
      "service": {
        "provider": "NATS Object Store"
      },
      "position": {
        "x": 0,
        "y": 276
      },
      "dimensions": {
        "width": 320,
        "height": 148
      }
    },
    {
      "id": "blob",
      "title": "Blob record",
      "summary": "A Blob's **organization and SHA-256 hash** identify the bytes its record tracks.",
      "detail": "The organization and SHA-256 identity locates immutable bytes. Metadata tracks size, type and lifecycle.",
      "shapeId": "cloud/aws/architecture-service-icons/database/arch_amazon-dynamodb_64",
      "service": {
        "provider": "DynamoDB metadata"
      },
      "position": {
        "x": 440,
        "y": 276
      },
      "dimensions": {
        "width": 320,
        "height": 148
      }
    },
    {
      "id": "retention",
      "title": "Blob Reference",
      "summary": "A **Blob Reference** keeps bytes alive while an Asset or another owner needs them.",
      "detail": "The reference preserves the relationship independently of canvas placement and supports safe cleanup.",
      "shapeId": "cloud/aws/architecture-service-icons/database/arch_amazon-dynamodb_64",
      "service": {
        "provider": "DynamoDB reference"
      },
      "position": {
        "x": 880,
        "y": 276
      },
      "dimensions": {
        "width": 320,
        "height": 148
      }
    }
  ],
  "edges": [
    {
      "source": "placement",
      "target": "reference",
      "kind": "forward",
      "label": "Placement"
    },
    {
      "source": "reference",
      "target": "asset",
      "kind": "forward",
      "label": "Asset ID"
    },
    {
      "source": "asset",
      "target": "retention",
      "kind": "forward",
      "label": "Retain Blob"
    },
    {
      "source": "retention",
      "target": "blob",
      "kind": "forward",
      "label": "Blob key"
    },
    {
      "source": "blob",
      "target": "bytes",
      "kind": "forward",
      "label": "Read bytes"
    }
  ],
  "columns": [
    [
      "placement",
      "bytes"
    ],
    [
      "reference",
      "blob"
    ],
    [
      "asset",
      "retention"
    ]
  ]
}
```

Attaching an Asset commits the placement, membership reference, counts and projections together. A full canvas save cannot silently change membership. Removing a placement, deleting the Asset and collecting unreferenced bytes are separate operations.

The workspace graph has its own revisions and operation receipts. Browsers render gestures locally and submit changes to the API. Independent targets can change in parallel. A lease coordinates competing edits to one target, and a person can take priority over an agent. Presence updates carry selections, carets and followed views while each viewer keeps their own camera and panels. A canvas connection supplies context. Executable task dependencies belong to the [swarm's assignments](./agent-swarms.md#how-reports-become-inputs).

## Browser delivery and storage

CloudFront serves the workspace and account portal from separate S3 origins. The browser transfers files, workspace archives and document snapshots over HTTPS through the API. The API resolves Blob references in DynamoDB and reads the bytes from JetStream Object Store. NEX uses LibreOffice and Poppler to convert documents into renditions. The API tracks the resulting Asset state and retries.

[Certificate management](./certificate-management.md) traces the separate HTTPS and WebSocket connections from local development to AWS. [Authentication and permissions](./authentication-and-permissions.md) follows a signed-in user from the first connection to a specific document edit.
