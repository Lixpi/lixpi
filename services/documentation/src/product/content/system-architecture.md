# System architecture

Lixpi is an ML companion for investigations that span documents, code, evidence and conversations. Its workspace keeps that material connected while agents inspect it, carry out authorized work and return results. A person can redirect a task, change the lead agent or resume an investigation without making the browser the owner of execution.

Three foundations make this possible: NATS transports commands, events and durable work; the document authority turns human and agent changes into versioned ProseMirror transactions; and the orchestration system retains accepted work, execution ownership and results independently of the process running an agent. Assets and content-addressed Blobs connect those foundations to the same retained work record.

The diagrams describe different views of this architecture. Service maps show connections, transaction diagrams show commit order, and execution diagrams show who is allowed to act. A relationship drawn on the workspace provides context. It does not, by itself, schedule an experiment or establish that a research conclusion is valid.

## The service network

The browser connects directly to NATS over secure WebSocket. API replicas receive application requests, check access and update authoritative records. Enrolled runners use the same message network for scoped dispatch, control and callbacks. A runner can be hosted by Lixpi or attached to customer infrastructure; the placement changes, while its enrollment and execution contracts remain explicit.

```lixpi-canvas
{
  "title": "Workspace services and the NATS network",
  "description": "NATS connects browser applications, API replicas, enrolled runners and file workers. The model registry publishes catalog changes and owns its table separately from application records.",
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
      "summary": "An **enrolled runner** uses the customer’s Docker engine to run tasks near the files and models the customer approves.",
      "detail": "Customer controllers enroll with an approved identity and route grants. File access follows runner policy.",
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
      "summary": "The research canvas, documents and account portal use a **secure WebSocket** for requests and events.",
      "detail": "Both browser applications use scoped NATS subjects for requests and live events.",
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
      "summary": "An **embedded verifier** admits clients. NATS routes scoped traffic and stores streams on EBS with **JetStream**.",
      "detail": "The embedded broker verifies each connection. JetStream supplies replay logs, work queues and Object Store.",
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
      "summary": "The API runs in a **private subnet**. It checks access for each operation before saving changes.",
      "detail": "Replicas own application decisions, dispatch, document authority and transcript projection.",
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
      "summary": "The worker converts documents and processes files. It reads and writes **Blobs** in the organization’s storage.",
      "detail": "The workload reads originals and writes immutable renditions. The API owns Asset state and retries.",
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

HTTP has a separate job. The browser uses HTTPS for file transfer and document snapshot bytes, while NATS carries control requests and live updates. Static application files can be delivered through S3 and CloudFront. S3 also holds infrastructure backups; live organization Blob bytes reside in NATS Object Store.

Supporting services have narrower responsibilities. NEX starts the file-conversion workload, including document conversion through LibreOffice and Poppler. Its worker reads authorized Blob bytes and returns results; the API owns the resulting Asset state and retries. The separate model registry publishes the model catalogue. Neither service coordinates a conversation or occupies the centre of the request path.

## Browser delivery and storage

```lixpi-canvas
{
  "title": "Browser sign-in, delivery and durable bytes",
  "description": "CloudFront serves application files from S3. The browser uses NATS for control traffic and the API for live file bytes and document snapshots.",
  "nodes": [
    {
      "id": "identity",
      "title": "Identity",
      "summary": "**Auth0** issues the browser’s login token in production. **LocalAuth0** does the same in development.",
      "detail": "Auth0 provides production sign-in. LocalAuth0 implements the development identity flow.",
      "service": {
        "provider": "Auth0 / LocalAuth0"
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
      "id": "cdn",
      "title": "CloudFront",
      "summary": "CloudFront serves each app’s static files from its own S3 bucket through a **dedicated distribution**.",
      "detail": "Each application has its own distribution and origin.",
      "shapeId": "cloud/aws/architecture-service-icons/networking-content-delivery/arch_amazon-cloudfront_64",
      "service": {
        "provider": "AWS · CloudFront"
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
      "id": "static",
      "title": "Application assets",
      "summary": "**Separate S3 buckets** hold versioned builds of the workspace and the account portal.",
      "detail": "The workspace and account portal use separate origins and bucket contents.",
      "shapeId": "cloud/aws/architecture-service-icons/storage/arch_amazon-simple-storage-service_64",
      "service": {
        "provider": "AWS · S3"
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
      "id": "browser",
      "title": "Browser applications",
      "summary": "The app opens a **NATS WebSocket** session with the login JWT and transfers files over HTTPS via the API.",
      "detail": "Browser login supplies the JWT used for NATS admission. The browser reads and uploads content through API HTTPS endpoints.",
      "icon": "lixpi",
      "service": {
        "provider": "Lixpi"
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
      "id": "api",
      "title": "Application API",
      "summary": "The API checks access to the Asset or workspace before moving files or snapshots through **NATS Object Store**.",
      "detail": "File uploads, downloads, snapshots and workspace archives use API HTTP routes. The API resolves live bytes through Object Store.",
      "shapeId": "cloud/aws/architecture-service-icons/containers/arch_aws-fargate_64",
      "service": {
        "provider": "AWS · ECS / Fargate"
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
      "id": "nats",
      "title": "NATS + Object Store",
      "summary": "NATS routes live commands and events. **Object Store** keeps each organization’s Blobs as immutable bytes.",
      "detail": "Broker admission scopes client subjects. Object Store keeps organization file and package bytes.",
      "shapeId": "messaging/synadia/logos/nats",
      "service": {
        "provider": "NATS · JetStream"
      },
      "position": {
        "x": 440,
        "y": 512
      },
      "dimensions": {
        "width": 320,
        "height": 168
      }
    },
    {
      "id": "ebs",
      "title": "Broker storage",
      "summary": "Each broker writes JetStream files for streams and objects to its own **encrypted EBS volume**. The volume outlives the host.",
      "detail": "Each broker mounts its encrypted retained volume. Replacing a host requires controlled storage recovery.",
      "shapeId": "cloud/aws/architecture-service-icons/storage/arch_amazon-elastic-block-store_64",
      "service": {
        "provider": "AWS · EBS"
      },
      "position": {
        "x": 880,
        "y": 512
      },
      "dimensions": {
        "width": 320,
        "height": 168
      }
    }
  ],
  "edges": [
    {
      "source": "browser",
      "target": "identity",
      "kind": "forward",
      "label": "Sign-in JWT",
      "bidirectional": true
    },
    {
      "source": "browser",
      "target": "cdn",
      "kind": "forward",
      "label": "Web app",
      "bidirectional": true
    },
    {
      "source": "cdn",
      "target": "static",
      "kind": "forward",
      "label": "Static files",
      "bidirectional": true
    },
    {
      "source": "browser",
      "target": "api",
      "kind": "forward",
      "label": "HTTPS files",
      "bidirectional": true
    },
    {
      "source": "browser",
      "target": "nats",
      "kind": "forward",
      "label": "WebSocket",
      "bidirectional": true
    },
    {
      "source": "api",
      "target": "nats",
      "kind": "forward",
      "label": "Blob access",
      "bidirectional": true
    },
    {
      "source": "nats",
      "target": "ebs",
      "kind": "forward",
      "label": "Stream files"
    }
  ],
  "columns": [
    [
      "identity",
      "browser"
    ],
    [
      "cdn",
      "api",
      "nats"
    ],
    [
      "static",
      "ebs"
    ]
  ]
}
```

## NATS admission, routing and isolation

Each broker embeds the upstream NATS server and Lixpi's admission dispatcher, bounded verification workers and signed-registration store access. A browser presents its login JWT. A service or runner proves a registered identity, including native NKey challenge-response where configured. Admission turns that identity into an account and subject permissions; the broker then enforces them on normal traffic.

```lixpi-canvas
{
  "title": "Connection admission and request authority",
  "description": "The accepting broker retains the socket. Verification may run locally or on an eligible peer. A granted connection then uses ordinary NATS routing.",
  "nodes": [
    {
      "id": "identity",
      "title": "Connection identity",
      "summary": "Browsers present a **login JWT**. Services and runners use registered identities and may also need NKey proof.",
      "detail": "The browser presents a login JWT. Services and runners use registered identities and, where configured, native NKey proof.",
      "service": {
        "provider": "Browser, service or runner"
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
      "id": "dispatcher",
      "title": "Admission dispatcher",
      "summary": "The dispatcher starts with limited in-process access and pins the **signed registration policy** for each check.",
      "detail": "The embedded dispatcher manages a fixed admission deadline and requests a verification decision.",
      "shapeId": "messaging/synadia/logos/nats",
      "service": {
        "provider": "Accepting NATS broker"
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
      "id": "local",
      "title": "Local verifier",
      "summary": "A **bounded pool** checks credentials locally first. A denial ends the attempt without a peer retry.",
      "detail": "A bounded worker returns an allow, denial or operational failure. A credential denial is terminal.",
      "service": {
        "provider": "Embedded Go worker"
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
      "id": "grant",
      "title": "Admitted connection",
      "summary": "The broker enforces **account and subject permissions** for as long as the client socket stays open.",
      "detail": "The client socket remains on the accepting broker. The broker enforces the granted publish and subscribe permissions.",
      "shapeId": "messaging/synadia/logos/nats",
      "service": {
        "provider": "NATS connection"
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
      "id": "peer",
      "title": "Peer verification",
      "summary": "Only an **operational failure** lets a compatible peer with a free slot try within the original deadline.",
      "detail": "The dispatcher consults signed membership and keeps the same deadline and registration snapshot.",
      "shapeId": "messaging/synadia/logos/nats",
      "service": {
        "provider": "Eligible broker peer"
      },
      "position": {
        "x": 880,
        "y": 256
      },
      "dimensions": {
        "width": 320,
        "height": 148
      }
    },
    {
      "id": "api",
      "title": "Application request",
      "summary": "The API checks whether the **authenticated actor** may perform this operation on the workspace or Asset.",
      "detail": "An admitted subject can reach a handler. That handler still authorizes the requested resource and effect.",
      "shapeId": "cloud/aws/architecture-service-icons/containers/arch_aws-fargate_64",
      "service": {
        "provider": "Application API"
      },
      "position": {
        "x": 0,
        "y": 512
      },
      "dimensions": {
        "width": 320,
        "height": 148
      }
    }
  ],
  "edges": [
    {
      "source": "identity",
      "target": "dispatcher",
      "kind": "forward",
      "label": "Challenge",
      "bidirectional": true
    },
    {
      "source": "dispatcher",
      "target": "local",
      "kind": "forward",
      "label": "Local check",
      "bidirectional": true
    },
    {
      "source": "dispatcher",
      "target": "peer",
      "kind": "forward",
      "label": "Peer RPC",
      "bidirectional": true
    },
    {
      "source": "dispatcher",
      "target": "grant",
      "kind": "forward",
      "label": "Permissions"
    },
    {
      "source": "grant",
      "target": "api",
      "kind": "forward",
      "label": "API request",
      "bidirectional": true
    }
  ],
  "columns": [
    [
      "identity",
      "grant",
      "api"
    ],
    [
      "dispatcher"
    ],
    [
      "local",
      "peer"
    ]
  ]
}
```

Admission prefers a local verification slot. If that worker is busy, unavailable or times out, the dispatcher can select an eligible peer with available capacity. Signed membership announcements describe node identity, policy compatibility and utilization. Attempts remain bounded by the original deadline; stale peers and late replies cannot extend it. An explicit credential denial ends the attempt. Peer verification returns a decision, not a replacement connection: the client's socket stays on the accepting broker.

NATS accounts separate subject and storage namespaces. Application organizations share AUTH and are isolated through subject grants and application authorization; an organization is not a separate NATS account. NEX control traffic uses its own account. System administration, admission bootstrap and signed registration have separate restricted identities.

| Traffic | Mechanism | What the application must still do |
| --- | --- | --- |
| Interactive commands | Core NATS request/reply; queue groups where declared | Authorize the operation and handle retries with its concurrency contract. |
| Live workspace and document updates | Authorized per-user event subjects | Resume from retained state when an event is missed. |
| Accepted conversation work | JetStream work queue backed by a DynamoDB outbox | Re-read the stored command and acquire current execution ownership. |
| Document changes | Bounded canonical step streams | Settle snapshots and retain the Asset's current document pointer. |
| Files and snapshots | Native Object Store | Keep Blob references and application access checks consistent. |

## One identity for retained work

A canvas node is a placement. An Asset is the stable identity of a document, conversation, uploaded file or Capability Artifact. Several placements can refer to the same Asset without copying its content. A workspace owns geometry, connections and local presentation; it does not become the owner of every document or byte displayed inside it.

```lixpi-canvas
{
  "title": "Placement, identity, ownership and bytes",
  "description": "A workspace places Assets by reference. Asset records and Blob references describe access and lifetime. Object Store keeps the content addressed by hash.",
  "nodes": [
    {
      "id": "placement",
      "title": "Canvas placement",
      "summary": "Each **workspace revision** records an Asset’s position on the canvas and links the placement to its Asset ID.",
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
      "detail": "The Asset record governs revision, access and pointers to its documents or renditions.",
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
      "summary": "The **organization and SHA-256 hash** identify a Blob. Its record tracks when to keep or collect it.",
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
      "summary": "A **Blob Reference** ties the bytes to an Asset or another owner. The content survives as long as an owner needs it.",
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

Attaching an Asset commits the placement and reference changes together with the relevant Asset counts and projections. A full canvas save cannot silently change Asset membership. Removing a placement, deleting an Asset and collecting unreferenced bytes are different operations. Thin listing and search projections keep browsing bounded; selecting an item still requires authorization against the actual Asset.

The workspace graph has its own collaboration revisions and operation receipts. A browser renders gestures locally, then submits graph changes to the API. Remote revisions preserve each viewer's local camera and panel state. Presence can carry selections, carets and the followed participant's view without making those transient updates the durable graph. Target leases coordinate competing mutations: independent targets can progress concurrently, while shared targets require ownership. Human intervention can preempt an agent's target lease.

## ProseMirror as the document transaction system

Lixpi uses structured documents for more than editable notes. Content, titles, metadata, conversation transcripts, provenance and Capability Artifacts have registered document kinds. A kind defines its schema and version. The browser and headless API use the same schema, so the server can validate and apply the same step representation that editors produce.

A human editor first acquires the Asset's edit lease and resumes its document. The lease belongs to a workspace, allowing editors in that workspace to collaborate while another workspace cannot independently acquire the same write right. Local edits appear immediately, but their steps remain pending until the authority observes acceptance. Each step has an identity for deduplication and recognition of the sender's own echo.

```lixpi-canvas
{
  "title": "Human edits and snapshot settlement",
  "description": "Client steps enter the canonical log before settlement. Editors replay accepted steps while the API advances the retained snapshot independently.",
  "nodes": [
    {
      "id": "editor",
      "title": "Optimistic editor",
      "summary": "With a **workspace edit lease**, the editor applies changes locally and assigns an ID to each step before sending it.",
      "detail": "The editor retains pending steps with identities, base version and authority context.",
      "service": {
        "provider": "Browser · ProseMirror"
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
      "title": "Document authority",
      "summary": "The API checks access, the edit lease and the document schema. It accepts steps only against the **expected version**.",
      "detail": "The API replays pending canonical steps and checks the proposed change against the shared document schema.",
      "shapeId": "cloud/aws/architecture-service-icons/containers/arch_aws-fargate_64",
      "service": {
        "provider": "API"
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
      "id": "log",
      "title": "Canonical step log",
      "summary": "JetStream appends steps to a **bounded log**. Message IDs prevent duplicates and sequence checks keep the steps in order.",
      "detail": "Deduplication and expected stream sequences protect individual appends. A batch can be partially accepted.",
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
        "height": 168
      }
    },
    {
      "id": "editors",
      "title": "Participating editors",
      "summary": "An echo clears the matching local step. On resume, editors replay missed steps, then **rebase and resubmit** pending edits.",
      "detail": "Resume returns ordered steps or the settled snapshot. Echo identities retire pending local steps.",
      "service": {
        "provider": "Browser · ProseMirror"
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
      "title": "Authorized relay",
      "summary": "The API checks each user’s access to the document before relaying steps. Viewers can **replay retained steps** on reconnect.",
      "detail": "The API relays canonical progress through scoped document event subjects.",
      "shapeId": "messaging/synadia/logos/nats",
      "service": {
        "provider": "API + NATS"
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
      "id": "settle",
      "title": "Snapshot settlement",
      "summary": "Replay produces an **immutable snapshot**. A conditional write advances the Asset’s document pointer and updates its references.",
      "detail": "Replay yields content-addressed bytes. Conditional persistence advances the pointer and associated references.",
      "shapeId": "cloud/aws/architecture-service-icons/database/arch_amazon-dynamodb_64",
      "service": {
        "provider": "Object Store + DynamoDB"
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
      "source": "editor",
      "target": "api",
      "kind": "forward",
      "label": "Submit steps"
    },
    {
      "source": "api",
      "target": "log",
      "kind": "forward",
      "label": "Append steps"
    },
    {
      "source": "log",
      "target": "settle",
      "kind": "forward",
      "label": "Replay steps"
    },
    {
      "source": "log",
      "target": "relay",
      "kind": "forward",
      "label": "Accepted steps"
    },
    {
      "source": "relay",
      "target": "editors",
      "kind": "forward",
      "label": "Edit events"
    },
    {
      "source": "editors",
      "target": "editor",
      "kind": "forward",
      "label": "Rebase"
    }
  ],
  "columns": [
    [
      "editor",
      "editors"
    ],
    [
      "api",
      "relay"
    ],
    [
      "log",
      "settle"
    ]
  ]
}
```

The document version orders ProseMirror changes. JetStream sequence numbers locate events and protect appends. The Asset revision guards changes to the whole record. Lease identities establish who can write. These counters serve different purposes and cannot be substituted for one another. A submitted batch can be partially accepted because steps are appended individually; acceptance means appended to the log, not yet settled into a snapshot.

On a version conflict, the client resumes, rebases and resubmits. If an acknowledgement was lost after publication, replay returns the client's own message IDs so it can retire those steps without applying them twice. Pending local edits are not discarded by replacing the entire document with a snapshot. Conversation editors explicitly recover on reconnect; other editors use the same resume protocol when they detect gaps or submission conflicts.

Settlement replays the accepted log over the previous snapshot, stores the resulting JSON as a content-addressed Blob, then conditionally updates the Asset pointer, references and projections. Incorporated steps can later be purged. The step log has bounded retention, so snapshot settlement is a required durability step, not just a cache optimization. Its recovery behavior must be considered separately from successful message delivery.

## Agent changes join the same document history

Server-authored changes take the reverse commit order. An agent's accepted message or document mutation is first retained under application ownership. The API constructs the resulting document, writes its snapshot Blob, and atomically advances the Asset pointer with pending step-publication records. Only then does it publish deterministic steps for clients to consume.

```lixpi-canvas
{
  "title": "Server-authored document projection",
  "description": "The API commits an updated snapshot and records the steps it has yet to publish. Readers consume the published steps through the document authority.",
  "nodes": [
    {
      "id": "output",
      "title": "Accepted text or edit",
      "summary": "The API saves a message or typed edit only when the **current owner** or a valid grant authorizes it.",
      "detail": "Conversation messages and admitted canvas document mutations preserve their own application evidence.",
      "service": {
        "provider": "API-owned work"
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
      "id": "project",
      "title": "Headless document engine",
      "summary": "The server uses the editor’s **ProseMirror schema** to produce versioned steps and a JSON snapshot keyed by content hash.",
      "detail": "The projector assembles the transcript or applies the typed mutation with the same shared schema as clients.",
      "service": {
        "provider": "Shared ProseMirror schemas"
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
      "id": "commit",
      "title": "State and outbox commit",
      "summary": "One **conditional transaction** advances the Asset pointer and records the steps awaiting publication in the outbox.",
      "detail": "The API conditionally commits Asset state and the step publication record together.",
      "shapeId": "cloud/aws/architecture-service-icons/database/arch_amazon-dynamodb_64",
      "service": {
        "provider": "DynamoDB + Blob references"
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
      "id": "display",
      "title": "Document views",
      "summary": "**ProseMirror** applies the shared step stream and resumes from the last document version.",
      "detail": "Transcript and supported workspace views recover through the document authority resume protocol.",
      "icon": "lixpi",
      "service": {
        "provider": "Workspace and conversation UI"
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
      "id": "steps",
      "title": "Canonical steps",
      "summary": "A **bounded log** keeps steps in order for replay. The API relays them to authorized user feeds.",
      "detail": "Deterministic identities and expected sequence checks support publication retries.",
      "shapeId": "messaging/synadia/logos/nats",
      "service": {
        "provider": "NATS JetStream"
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
      "id": "publish",
      "title": "Outbox publisher",
      "summary": "The publisher retries a committed batch safely. It skips **steps the stream already accepted**.",
      "detail": "Publication recognizes steps already accepted by the stream before releasing the outbox record.",
      "shapeId": "cloud/aws/architecture-service-icons/containers/arch_aws-fargate_64",
      "service": {
        "provider": "Application API"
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
      "source": "output",
      "target": "project",
      "kind": "forward",
      "label": "Apply result"
    },
    {
      "source": "project",
      "target": "commit",
      "kind": "forward",
      "label": "Save snapshot"
    },
    {
      "source": "commit",
      "target": "publish",
      "kind": "forward",
      "label": "Drain outbox"
    },
    {
      "source": "publish",
      "target": "steps",
      "kind": "forward",
      "label": "Publish steps"
    },
    {
      "source": "steps",
      "target": "display",
      "kind": "forward",
      "label": "Step replay"
    }
  ],
  "columns": [
    [
      "output",
      "display"
    ],
    [
      "project",
      "steps"
    ],
    [
      "commit",
      "publish"
    ]
  ]
}
```

Assistant text is not a separate ephemeral transcript beside the document. Streaming chunks become retained conversation messages and native document steps. The first text is flushed promptly; later chunks are batched, and tool or model boundaries drain pending text. Execution status and task events remain separate from document content, so a status update does not masquerade as a document edit.

The publication outbox bridges DynamoDB and JetStream without pretending they share one transaction. Recovery recognizes already-published step identities and drains pending publication before dependent work proceeds. Conversation readers and other authorized editors consume those changes through the same document relay and resume contracts.

## From an accepted command to running work

Acceptance, dispatch, execution and completion are distinct states. The API accepts a user command by committing its turn, message, event, idempotency receipt and dispatch intent together. An acknowledgement of acceptance does not claim a runner has started or that the work has completed.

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

The dispatcher removes an outbox entry only after JetStream confirms publication. Consumers re-read the canonical dispatch record and recheck the account before acting. For built-in graph work, the API reconciles an expired predecessor invocation before acquiring a new owner lease and epoch. It then selects an enrolled runner using customer identity, supported route, environment and reported capacity, and persists the assignment before dispatch. Session intents are routed separately: native delivery uses the participant's already-bound runner and its own attempt grant rather than acquiring the built-in graph owner for every native turn.

The API owner lease protects application decisions. The runner's execution lease protects the lifetime of a workload. A session generation can invalidate old activity; an ownership epoch prevents an older owner from committing; an invocation nonce and execution nonce distinguish the dispatch and accepted execution. A participant attempt adds its own binding and grant. More replicas increase capacity, but they do not remove these per-execution boundaries.

Checkpoints retain graph progress and pending operations. Operation receipts retain what an external action has already done. Recovery needs both: a checkpoint alone cannot prove that a provider call was never submitted. Before opening a successor, the API reconciles the prior runner invocation with its exit evidence. A submitted action with an unresolved outcome must be reconciled rather than blindly replayed.

## Runner placement and isolation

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

## Built-in agent orchestration

The built-in Lixpi agent runs a Deep Agents graph with LangGraph checkpointing inside a runner-managed environment. The graph interprets instructions, selects registered tools, uses authorized Skills and requests delegation. The API remains responsible for accepted conversation state, resource authorization and application effects.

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

The runner preloads the built-in environment, then uses an isolated invocation worker with an empty process environment. The graph has no provider credentials, NATS connection, network access or Docker socket. It communicates with the runner through a private Unix socket and typed requests. The runner performs provider calls and relays application callbacks to the API. Hosted built-in model calls use API-created authorization and usage receipts; the API records results and measured usage.

Scratch commands run in a controlled sandbox. Where customer files are granted, the runner validates allowed roots and access mode; writable access uses per-file claims and tickets so stale holders cannot keep writing after authority is lost. Runner configuration, credentials and the Docker socket are outside those file grants.

The runner renews its execution lease independently and stops the exact workload when that lease expires, including during a control-plane disconnection. A stop receipt is issued only after the workload has gone and its stopped state is retained. Provider-result and usage settlement acknowledgements are drained before a clean exit is certified. These mechanisms bound execution; they do not imply that every external provider operation can be cancelled after submission.

## Native and custom harnesses

Claude Code and Codex use runner-managed environments with their own native execution adapters. They participate in the same Lixpi conversation and task records, but their provider sessions are not the built-in graph's provider path. The runner binds a participant to a workload, then admits each attempt under a scoped execution grant. Supported Synadia Agents delivery and native NATS delivery resolve into the same attempt ledger.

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

Native text deltas for addressed conversation replies are retained against the current attempt and projected into the same conversation document. Delegated task executions complete through reports rather than this reply-text path. Approvals and questions carry the attempt's identity; an old answer cannot authorize a newer execution. Native child activity can be recorded as observations beneath its verified parent, but observing a child does not make it a Lixpi participant or give it session-command permissions.

Custom harnesses negotiate a supported adapter contract before binding. Shared and dedicated environments are explicit placement choices. A file grant can force a dedicated environment. The execution abstraction is a contract for identity, delivery, lifecycle and results, while each harness retains its own reasoning and inference machinery.

## Delegation, correction and lead handoff

A session distinguishes participants, tasks, assignments and execution attempts. The lead routes unaddressed work and coordinates reports. A task is the durable unit of responsibility; changing or retrying its execution does not require pretending it is a new task.

```lixpi-canvas
{
  "title": "Assignment, execution and report pickup",
  "description": "Task IDs survive reassignments and retries. The API queues an intent, admits one current attempt and retains reports for later pickup.",
  "nodes": [
    {
      "id": "lead",
      "title": "Lead or delegator",
      "summary": "The lead sets an objective and limits under the **current lead revision**. A delegator can assign only work within its own task.",
      "detail": "A lead or person may assign top-level work. A participant may split the work assigned to it.",
      "service": {
        "provider": "Session participant or person"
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
      "id": "task",
      "title": "Task and assignment",
      "summary": "The API saves the **stable task ID**, responsible participant and delivery intent together so the assignment survives a disconnect.",
      "detail": "The API retains the task ID, lineage, recipient and intent. An independent assignment can request an allowed sibling.",
      "shapeId": "cloud/aws/architecture-service-icons/database/arch_amazon-dynamodb_64",
      "service": {
        "provider": "API session ledger"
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
      "id": "attempt",
      "title": "Participant attempt",
      "summary": "The participant works within the **admitted context** while its attempt holds the lease. Callbacks identify that attempt.",
      "detail": "The selected participant receives the authorized task context. Binding and attempt identity constrain every later callback.",
      "icon": "code",
      "service": {
        "provider": "Built-in or native harness"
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
      "id": "pickup",
      "title": "Report pickup",
      "summary": "When capacity opens, the API wakes the delegator or current lead. They can fetch **report references** a page at a time.",
      "detail": "A departed delegator can leave pending reports for the current lead. Busy workers retain the wake until they can receive it.",
      "service": {
        "provider": "Durable wake intent"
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
      "id": "inbox",
      "title": "Report inbox",
      "summary": "The inbox indexes accepted report references by **sequence number** and keeps them across disconnects.",
      "detail": "Reports committed before pickup can share a wake. The pickup names the report references instead of copying all content.",
      "shapeId": "cloud/aws/architecture-service-icons/database/arch_amazon-dynamodb_64",
      "service": {
        "provider": "API report delivery"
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
      "id": "report",
      "title": "Attempt settlement",
      "summary": "The API verifies ownership and accepts a task report only from the **current attempt**. A receipt records completion.",
      "detail": "The API checks the task, participant, lease, session and ownership before committing results.",
      "shapeId": "cloud/aws/architecture-service-icons/containers/arch_aws-fargate_64",
      "service": {
        "provider": "API execution authority"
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
      "source": "lead",
      "target": "task",
      "kind": "forward",
      "label": "Assign task"
    },
    {
      "source": "task",
      "target": "attempt",
      "kind": "forward",
      "label": "Send intent"
    },
    {
      "source": "attempt",
      "target": "report",
      "kind": "forward",
      "label": "Report"
    },
    {
      "source": "report",
      "target": "inbox",
      "kind": "forward",
      "label": "Report + wake"
    },
    {
      "source": "inbox",
      "target": "pickup",
      "kind": "forward",
      "label": "References"
    },
    {
      "source": "pickup",
      "target": "lead",
      "kind": "forward",
      "label": "Wake lead"
    }
  ],
  "columns": [
    [
      "lead",
      "pickup"
    ],
    [
      "task",
      "inbox"
    ],
    [
      "attempt",
      "report"
    ]
  ]
}
```

Delegation can target a participant, a domain expert or another workspace conversation. Each route carries explicit context and limits. Expert delegation narrows the caller's allowance. Read-only delegation can retain reasoning and private scratch while withholding workspace mutation rights. A child cannot widen its parent's granted tool families, admitted sources or file access.

Reports enter a durable inbox and wake the delegator. Delivery survives a busy or disconnected recipient, and the lead can inherit reports from a departed delegator. Acknowledging a message does not itself start another substantive turn.

Tasks can depend on earlier tasks assigned by the same delegator. A synthesis task retains the original question, waits for its prerequisites' completed reports and pins the exact report sequences it consumes. Retries and handoff reuse those inputs, while unrelated ready tasks can continue. This is an implemented agent-task dependency mechanism; the scientific meaning of a research dependency still belongs to the domain using it.

```lixpi-canvas
{
  "title": "Parallel tasks feed a versioned synthesis",
  "description": "Independent tasks can progress concurrently. Synthesis waits for all declared prerequisites, then pins the exact report identities for recovery and handoff.",
  "nodes": [
    {
      "id": "task-a",
      "title": "Independent task A",
      "summary": "Task A’s **current attempt** tackles the first objective within its own scope. It can run alongside task B.",
      "detail": "The separately assigned worker runs under its own attempt and can progress while another task is active.",
      "icon": "code",
      "service": {
        "provider": "Participant execution"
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
      "id": "report-a",
      "title": "Completed report A",
      "summary": "The API keeps the first accepted result with its **task ID and report sequence** and records completion.",
      "detail": "The report identity belongs to a specific completed task and attempt.",
      "shapeId": "cloud/aws/architecture-service-icons/database/arch_amazon-dynamodb_64",
      "service": {
        "provider": "API session ledger"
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
      "id": "task-b",
      "title": "Independent task B",
      "summary": "Task B’s **current attempt** tackles the second objective within its own scope. It can proceed while task A is still running.",
      "detail": "An unrelated ready assignment can progress while other work waits for report inputs.",
      "icon": "code",
      "service": {
        "provider": "Participant execution"
      },
      "position": {
        "x": 0,
        "y": 256
      },
      "dimensions": {
        "width": 320,
        "height": 168
      }
    },
    {
      "id": "report-b",
      "title": "Completed report B",
      "summary": "The API keeps the second accepted result with its **task ID and report sequence** and records completion.",
      "detail": "The synthesis task waits for a completed report from each named prerequisite.",
      "shapeId": "cloud/aws/architecture-service-icons/database/arch_amazon-dynamodb_64",
      "service": {
        "provider": "API session ledger"
      },
      "position": {
        "x": 440,
        "y": 256
      },
      "dimensions": {
        "width": 320,
        "height": 168
      }
    },
    {
      "id": "synthesis",
      "title": "Synthesis task",
      "summary": "Synthesis uses every required report to answer the original question. Retries reuse the **same report sequences**.",
      "detail": "The API waits for each prerequisite and retains the exact report sequence for retries and handoff.",
      "service": {
        "provider": "Session workflow inputs"
      },
      "position": {
        "x": 880,
        "y": 123
      },
      "dimensions": {
        "width": 320,
        "height": 168
      }
    }
  ],
  "edges": [
    {
      "source": "task-a",
      "target": "report-a",
      "kind": "forward",
      "label": "First result"
    },
    {
      "source": "task-b",
      "target": "report-b",
      "kind": "forward",
      "label": "Second result"
    },
    {
      "source": "report-a",
      "target": "synthesis",
      "kind": "forward",
      "label": "Pin report A"
    },
    {
      "source": "report-b",
      "target": "synthesis",
      "kind": "forward",
      "label": "Pin report B"
    }
  ],
  "columns": [
    [
      "task-a",
      "task-b"
    ],
    [
      "report-a",
      "report-b"
    ],
    [
      "synthesis"
    ]
  ]
}
```

Correction records new direction against the same task, interrupts the predecessor and waits for its termination or reconciliation before a successor executes. The next attempt receives the correction and the obligation to inspect prior effects. A late predecessor result may be retained as provisional evidence; it does not automatically override the corrected task.

Lead promotion checks eligibility and an expected lead revision. The new revision controls future routing and lead-only actions; existing task ownership still has its own fences. If a lead disappears, policy can pause the session or permit takeover by an eligible participant after lease grace and predecessor checks. Handoff draws on retained tasks, reports and history rather than relying on the old process's memory.

```lixpi-canvas
{
  "title": "Recovery keeps the task and proves the predecessor",
  "description": "A corrected task or expired attempt first revokes the predecessor’s authority. A successor can execute after the relevant exit and operation state have been reconciled.",
  "nodes": [
    {
      "id": "correction",
      "title": "Correction or expiry",
      "summary": "New instructions or a lease expiry trigger recovery. The API keeps the **original task ID** and records the previous attempt’s ID.",
      "detail": "The API preserves the same task identity while recording the reason and the predecessor attempt.",
      "shapeId": "cloud/aws/architecture-service-icons/database/arch_amazon-dynamodb_64",
      "service": {
        "provider": "API session ledger"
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
      "id": "fence",
      "title": "Predecessor authority",
      "summary": "The API rejects stale writes by lease, epoch or generation. It asks the runner to stop **only the named invocation or attempt**.",
      "detail": "An expired lease or revised continuation blocks stale callbacks. Exact invocation or attempt identity scopes the stop request.",
      "icon": "code",
      "service": {
        "provider": "API + trusted runner"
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
      "id": "exit",
      "title": "Exit evidence",
      "summary": "The API confirms exit and settlement against the **attempt ID or execution nonce** before another worker takes over.",
      "detail": "The API matches exit evidence to the tracked invocation or attempt before allowing successor execution.",
      "service": {
        "provider": "Runner receipt + API reconciliation"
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
      "id": "effects",
      "title": "Retained effects",
      "summary": "Recovery checks the **saved checkpoint** and operation receipts to see which results the next attempt can reuse.",
      "detail": "The next attempt can reuse verified results. An uncertain external effect must be reconciled before repeating it.",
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
    },
    {
      "id": "successor",
      "title": "Successor attempt",
      "summary": "A **fresh attempt** resumes the existing task under a new execution identity. The original permissions and limits still apply.",
      "detail": "The next attempt receives the correction or a recovery instruction and retains the original task’s authority and applied limits.",
      "icon": "code",
      "service": {
        "provider": "Eligible participant"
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
      "id": "unresolved",
      "title": "Uncertain operation",
      "summary": "A lost reply leaves the outcome unknown. **Verify the result** before retrying the operation.",
      "detail": "A lost response does not establish that the external request failed. Recovery can keep verified work while waiting for evidence.",
      "service": {
        "provider": "API operation state"
      },
      "position": {
        "x": 880,
        "y": 552
      },
      "dimensions": {
        "width": 320,
        "height": 148
      }
    }
  ],
  "edges": [
    {
      "source": "correction",
      "target": "fence",
      "kind": "forward",
      "label": "Record change"
    },
    {
      "source": "fence",
      "target": "exit",
      "kind": "forward",
      "label": "Stop request",
      "bidirectional": true
    },
    {
      "source": "exit",
      "target": "effects",
      "kind": "forward",
      "label": "Verify effects"
    },
    {
      "source": "effects",
      "target": "successor",
      "kind": "forward",
      "label": "Resume"
    },
    {
      "source": "effects",
      "target": "unresolved",
      "kind": "forward",
      "label": "Hold for review"
    }
  ],
  "columns": [
    [
      "correction"
    ],
    [
      "fence",
      "successor"
    ],
    [
      "exit",
      "effects",
      "unresolved"
    ]
  ]
}
```

## Tools, Skills, Artifacts and context

Capabilities supply domain behavior through registered contracts. A conversational tool registration describes an operation and its argument schema. A manifest-backed Tool package can compose allowlisted actions into dependent steps; the Capability workflow runner executes independent ready steps concurrently. A Skill supplies instructions and resources. An Artifact type defines a result schema and document presentation, and each retained instance is an Asset of that type. A Capability module owns these related pieces, while consuming services provide infrastructure through typed ports.

```lixpi-canvas
{
  "title": "Capability contracts, invocation and retained results",
  "description": "The host registers module entries and supplies its infrastructure through typed ports. The invocation can read a Skill, invoke a typed Tool or delegate to an expert under current authority.",
  "nodes": [
    {
      "id": "module",
      "title": "Capability module",
      "summary": "The module owns its behavior and public contracts. It registers its packages and uses **typed ports** for host services.",
      "detail": "A module packages domain rules, entry registrations, Tool and Skill resources and any Artifact types.",
      "service": {
        "provider": "Module catalog"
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
      "id": "tool",
      "title": "Tool packages",
      "summary": "A Tool maps typed arguments to a **directed acyclic graph** of allowed actions. Independent steps can run in parallel.",
      "detail": "A package can declare dependencies, bindings and conditions. The workflow runner executes independent ready steps concurrently.",
      "service": {
        "provider": "Manifest-backed package"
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
      "id": "skill",
      "title": "Skill packages",
      "summary": "A **sealed Skill package** supplies authorized instructions and resources. A turn can pin the exact files it uses.",
      "detail": "Skills use sealed package resources. A turn can retain a frozen bundle of permitted paths and bytes.",
      "service": {
        "provider": "Manifest-backed package"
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
      "id": "expert",
      "title": "Domain expert",
      "summary": "An expert runs a focused agent or its own workflow. The host narrows its scope to the **caller’s permissions**.",
      "detail": "The expert declares its inputs, available tools and execution scope. The host intersects that scope with the caller’s authority.",
      "service": {
        "provider": "Invocation registration"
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
      "id": "registry",
      "title": "Invocation registry",
      "summary": "The registry exposes only the **Tools, Skills and experts** this invocation can use on the current turn.",
      "detail": "Current tools, experts and Skill resources depend on admitted context, application authority and the turn’s active execution scope.",
      "shapeId": "cloud/aws/architecture-service-icons/containers/arch_aws-fargate_64",
      "service": {
        "provider": "Conversation host"
      },
      "position": {
        "x": 440,
        "y": 552
      },
      "dimensions": {
        "width": 320,
        "height": 148
      }
    },
    {
      "id": "execute",
      "title": "Application authority",
      "summary": "The API checks the **typed arguments**, requested operation and resource access before applying changes.",
      "detail": "The API verifies current ownership, permission and concrete arguments before invoking the registered handler.",
      "shapeId": "cloud/aws/architecture-service-icons/containers/arch_aws-fargate_64",
      "service": {
        "provider": "API authority + typed ports"
      },
      "position": {
        "x": 440,
        "y": 808
      },
      "dimensions": {
        "width": 320,
        "height": 168
      }
    },
    {
      "id": "artifact",
      "title": "Artifacts and runs",
      "summary": "An **Artifact** is an instance of a registered type. A **Capability Run** records execution history and results.",
      "detail": "Artifact types define schemas and document presentation. An Artifact instance is an Asset. A Capability Run retains execution state.",
      "shapeId": "cloud/aws/architecture-service-icons/database/arch_amazon-dynamodb_64",
      "service": {
        "provider": "Asset + Capability Run records"
      },
      "position": {
        "x": 880,
        "y": 808
      },
      "dimensions": {
        "width": 320,
        "height": 168
      }
    }
  ],
  "edges": [
    {
      "source": "module",
      "target": "tool",
      "kind": "forward",
      "label": "Tools"
    },
    {
      "source": "module",
      "target": "skill",
      "kind": "forward",
      "label": "Skills"
    },
    {
      "source": "module",
      "target": "expert",
      "kind": "forward",
      "label": "Experts"
    },
    {
      "source": "tool",
      "target": "registry",
      "kind": "forward",
      "label": "Tool schema"
    },
    {
      "source": "skill",
      "target": "registry",
      "kind": "forward",
      "label": "Skill context"
    },
    {
      "source": "expert",
      "target": "registry",
      "kind": "forward",
      "label": "Expert entry"
    },
    {
      "source": "registry",
      "target": "execute",
      "kind": "forward",
      "label": "Validate"
    },
    {
      "source": "execute",
      "target": "artifact",
      "kind": "forward",
      "label": "Save result"
    }
  ],
  "columns": [
    [
      "tool"
    ],
    [
      "module",
      "skill",
      "registry",
      "execute"
    ],
    [
      "expert",
      "artifact"
    ]
  ]
}
```

Built-in tool callbacks and native MCP calls converge on API-owned checks before effects occur. The current invocation controls which tools, experts and resources are available. Skill instructions, retrieved documents and tool outputs provide context; they cannot grant new human authorization. Invalid arguments return typed diagnostics that the agent can correct before execution.

Context resolution is authoritative on the server. Explicit reference chips select admitted inputs; discovery or mixed modes can admit workspace-visible sources under their rules. The API expands documents and Artifact references only after access checks. A browser-supplied Asset ID or Blob address is not sufficient authority, and a model cannot make an arbitrary identifier admissible by including it in tool arguments.

Long-running work does not require every process to retain the complete investigation in memory. Bounded history pages, graph checkpoints, retained tool results and source references reconstruct the needed working context. Built-in compaction creates a new summary through the admitted model route, or reuses a retained summary without another model call. Metered hosted calls have provider-usage authorization and receipts; local routes have their own admission path. A checkpointed clarification pauses at a specific continuation; the matching answer resumes that execution with completed operations and limits intact. An unrelated instruction follows the normal queue or correction contract.

These abstractions support the ML companion's work with code, documents and evidence. Research-specific meaning still belongs to the domain: an execution marked complete says that the operation completed, not that an experiment establishes a valid comparison. A canvas relationship records a connection without inventing an evaluation protocol or an external compute integration.

## Scaling without losing ownership

Lixpi separates capacity that can grow from state that must remain ordered. Brokers can accept more connections, API replicas can handle eligible queued requests, and runners can execute independent work concurrently. Documents, task attempts and external effects retain their ordering and ownership rules throughout that expansion.

| Layer | Scaling mechanism | Boundary that stays authoritative |
| --- | --- | --- |
| Broker admission | Local verification slots and bounded peer fallback | Original connection deadline, signed policy and accepting socket. |
| Message routing | Cluster routes and declared queue groups | Subject grants; not every request declares a queue group. |
| API request handling | Replicas serving shared durable records | Conditional revisions, idempotency receipts and resource authorization. |
| Conversation work | JetStream consumers and runner placement by route and capacity | One current owner epoch and one admitted execution identity. |
| Agent execution | Independent workers, shared or dedicated environments | Workload leases, file grants, provider receipts and attempt-scoped callbacks. |
| Collaborative editing | Independent documents and targets progress in parallel | Per-document step order and edit leases; per-target mutation ownership. |
| Browsing retained work | Thin projections, paged history and lazy content loading | Authoritative Asset access and immutable Blob identities. |

The hosted broker deployment starts with three EC2 hosts across availability zones, each with retained EBS storage. Configured minimum, desired and maximum counts allow expansion beyond three. CPU target tracking can add capacity when the maximum permits it. New hosts add capacity for new connections and stream placements; existing sockets and every existing stream do not automatically redistribute. Scale-in is controlled because terminating a broker can destroy availability even when aggregate CPU is low.

```lixpi-canvas
{
  "title": "Broker retirement and JetStream evacuation",
  "description": "CPU target tracking can add EC2 hosts when configured bounds allow. Removing a broker follows a serialized retirement protocol that protects placement, replicas and zone coverage.",
  "nodes": [
    {
      "id": "observe",
      "title": "Select a retirement candidate",
      "summary": "The controller needs complete samples, sustained low load and healthy replicas. It keeps **a host in every zone**.",
      "detail": "The controller checks EC2 state, complete metrics, CPU, headroom and zone coverage. It selects at most one candidate.",
      "service": {
        "provider": "Serialized scale-in controller"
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
      "id": "fence",
      "title": "Exclude new placement",
      "summary": "The controller blocks new assignments to **one named broker** and checks that the metadata leader honors the restriction.",
      "detail": "The retirement marker persists across task restarts. A constrained placement probe verifies the metadata leader’s view.",
      "shapeId": "messaging/synadia/logos/nats",
      "service": {
        "provider": "NATS placement fence"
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
      "id": "move",
      "title": "Evacuate data",
      "summary": "JetStream moves streams and consumers to peers. The controller waits for **zero local assignments** and healthy replicas.",
      "detail": "NATS transfers assignments onto surviving peers. The controller waits for no remaining local assignments and healthy replicas.",
      "shapeId": "messaging/synadia/logos/nats",
      "service": {
        "provider": "JetStream evacuation"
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
      "id": "terminate",
      "title": "Terminate the host",
      "summary": "The controller verifies the EC2 instance ID before terminating that host. It **retains the EBS volume** for recovery.",
      "detail": "The controller rechecks the group minimum. EBS remains retained for controlled recovery and later cleanup.",
      "shapeId": "cloud/aws/architecture-service-icons/compute/arch_amazon-ec2_64",
      "service": {
        "provider": "AWS · EC2 Auto Scaling"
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
      "id": "verify",
      "title": "Verify removal",
      "summary": "On a later pass, the controller verifies that JetStream is disabled and **every surviving broker** excludes the retired peer.",
      "detail": "A later controller pass verifies the candidate is disabled and every surviving broker excludes it from metadata membership.",
      "shapeId": "messaging/synadia/logos/nats",
      "service": {
        "provider": "Post-removal observation"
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
      "id": "membership",
      "title": "Remove the peer",
      "summary": "Once the broker is empty, the controller removes it from JetStream metadata and **protects the host** until it verifies removal.",
      "detail": "If the candidate is metadata leader it steps down first. The controller keeps the instance protected until removal is observed.",
      "shapeId": "messaging/synadia/logos/nats",
      "service": {
        "provider": "JetStream membership"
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
      "source": "observe",
      "target": "fence",
      "kind": "forward",
      "label": "Mark retiring"
    },
    {
      "source": "fence",
      "target": "move",
      "kind": "forward",
      "label": "Confirm fence"
    },
    {
      "source": "move",
      "target": "membership",
      "kind": "forward",
      "label": "Drain replicas"
    },
    {
      "source": "membership",
      "target": "verify",
      "kind": "forward",
      "label": "Verify peers"
    },
    {
      "source": "verify",
      "target": "terminate",
      "kind": "forward",
      "label": "Terminate"
    }
  ],
  "columns": [
    [
      "observe",
      "terminate"
    ],
    [
      "fence",
      "verify"
    ],
    [
      "move",
      "membership"
    ]
  ]
}
```

After membership removal, a later controller cycle verifies that every surviving broker no longer lists the peer and that JetStream is disabled on the retiring node before terminating its instance. Pre-removal replica health alone is not sufficient to pass that final gate.

Replication is configured per stream or Object Store; a three-node cluster does not imply every stream has three replicas. Object Store defaults and explicit replicated queues must be distinguished from streams whose configuration differs. A majority acknowledgement is not proof that every replica has caught up. Retained EBS survives a task restart, while a replacement host still needs controlled storage recovery.

Infrastructure backups snapshot AUTH streams and durable consumers to versioned, encrypted S3 storage with checksums and completion markers. Restoration uses an empty isolated target, verifies the snapshots and then checks application references against DynamoDB. These stores do not share a cross-system transaction or a coordinated recovery point. Backup age, replica lag, disk capacity, provider reachability and successful application replay matter separately from a healthy process count.

## Recovery and human control

| Situation | Retained evidence and recovery path |
| --- | --- |
| A browser misses a document event | Resume from its cursor or a settled snapshot, apply accepted steps and rebase pending local edits. |
| Dispatch publication is interrupted | The due outbox retains accepted work until JetStream confirms it; duplicate delivery reuses the stored command identity. |
| An API owner disappears | Reconcile the expired predecessor invocation before admitting a new owner epoch; stale callbacks remain fenced. |
| A runner loses control connectivity | Its local execution lease still expires and stops the workload; completion needs retained exit evidence. |
| A provider response is uncertain | The call receipt distinguishes an unsubmitted request from a submitted but unresolved one; reconcile before another paid attempt. |
| A user corrects an active task | Keep the task identity, record the correction, stop or reconcile the predecessor, then continue with prior effects visible. |
| A participant or lead leaves | Retained assignments and report inboxes support delivery, pause or policy-controlled handoff. |
| Access changes during a run | Current authorization, generation and attempt checks can reject an operation that was allowed earlier. |

These are implementation contracts, not throughput or recovery-time measurements. Whole-system recovery still depends on retained document settlement, actual stream replication, runner exit evidence and reconciliation of external effects. Unfinished work remains inspectable, and continuation depends on current authority and evidence of what has already happened.
