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
      "summary": "Lixpi operates a separate execution fleet.",
      "detail": "Enrolled controllers advertise profiles and capacity, then supervise leased workloads.",
      "shapeId": "cloud/aws/architecture-service-icons/compute/arch_amazon-ec2_64",
      "service": {
        "provider": "AWS · EC2",
        "metadata": [
          {
            "label": "Placement",
            "value": "Private runner fleet"
          },
          {
            "label": "Execution",
            "value": "Isolated workloads"
          }
        ]
      },
      "position": {
        "x": 0,
        "y": 0
      },
      "dimensions": {
        "width": 320,
        "height": 192
      }
    },
    {
      "id": "customer",
      "title": "Customer runners",
      "summary": "Run where approved customer resources live.",
      "detail": "Customer controllers enroll with an approved identity and route grants. File access follows runner policy.",
      "icon": "code",
      "service": {
        "provider": "Customer infrastructure",
        "metadata": [
          {
            "label": "Runtime",
            "value": "Docker engine"
          },
          {
            "label": "Identity",
            "value": "Runner enrollment"
          }
        ]
      },
      "position": {
        "x": 440,
        "y": 0
      },
      "dimensions": {
        "width": 320,
        "height": 192
      }
    },
    {
      "id": "registry",
      "title": "AI model registry",
      "summary": "Owns the model catalog and its table.",
      "detail": "Fetches and merges catalog data before publishing catalog changes.",
      "shapeId": "cloud/aws/architecture-service-icons/containers/arch_aws-fargate_64",
      "service": {
        "provider": "AWS · ECS / Fargate",
        "metadata": [
          {
            "label": "Storage",
            "value": "Model catalog table"
          },
          {
            "label": "Publication",
            "value": "Catalog events"
          }
        ]
      },
      "position": {
        "x": 880,
        "y": 0
      },
      "dimensions": {
        "width": 320,
        "height": 192
      }
    },
    {
      "id": "clients",
      "title": "Browser applications",
      "summary": "Research workspace and account portal.",
      "detail": "Both browser applications use scoped NATS subjects for requests and live events.",
      "icon": "lixpi",
      "service": {
        "provider": "Lixpi",
        "metadata": [
          {
            "label": "Interface",
            "value": "Canvas + documents"
          },
          {
            "label": "Transport",
            "value": "Secure WebSocket"
          }
        ]
      },
      "position": {
        "x": 0,
        "y": 300
      },
      "dimensions": {
        "width": 320,
        "height": 192
      }
    },
    {
      "id": "nats",
      "title": "NATS cluster",
      "summary": "Routes scoped traffic and retains work.",
      "detail": "The embedded broker verifies each connection. JetStream supplies replay logs, work queues and Object Store.",
      "shapeId": "messaging/synadia/logos/nats",
      "service": {
        "provider": "NATS · EC2 brokers",
        "metadata": [
          {
            "label": "Admission",
            "value": "Embedded verifier"
          },
          {
            "label": "Persistence",
            "value": "JetStream + EBS"
          }
        ]
      },
      "position": {
        "x": 440,
        "y": 300
      },
      "dimensions": {
        "width": 320,
        "height": 192
      }
    },
    {
      "id": "api",
      "title": "Application API",
      "summary": "Authorizes operations and commits state.",
      "detail": "Replicas own application decisions, dispatch, document authority and transcript projection.",
      "shapeId": "cloud/aws/architecture-service-icons/containers/arch_aws-fargate_64",
      "service": {
        "provider": "AWS · ECS / Fargate",
        "metadata": [
          {
            "label": "Placement",
            "value": "Private subnet"
          },
          {
            "label": "Authority",
            "value": "Per operation"
          }
        ]
      },
      "position": {
        "x": 880,
        "y": 300
      },
      "dimensions": {
        "width": 320,
        "height": 192
      }
    },
    {
      "id": "nex",
      "title": "NEX file worker",
      "summary": "Runs document conversion and file processing.",
      "detail": "The workload reads originals and writes immutable renditions. The API owns Asset state and retries.",
      "shapeId": "cloud/aws/architecture-service-icons/containers/arch_aws-fargate_64",
      "service": {
        "provider": "AWS · ECS / Fargate",
        "metadata": [
          {
            "label": "Workload",
            "value": "File conversion"
          },
          {
            "label": "Storage",
            "value": "Organization Blobs"
          }
        ]
      },
      "position": {
        "x": 440,
        "y": 600
      },
      "dimensions": {
        "width": 320,
        "height": 192
      }
    },
    {
      "id": "records",
      "title": "DynamoDB records",
      "summary": "Retains committed application state.",
      "detail": "The API applies conditional transactions to Asset, conversation, execution and document reference records.",
      "shapeId": "cloud/aws/architecture-service-icons/database/arch_amazon-dynamodb_64",
      "service": {
        "provider": "AWS · DynamoDB",
        "metadata": [
          {
            "label": "Owns",
            "value": "Application records"
          },
          {
            "label": "Writes",
            "value": "Conditional transactions"
          }
        ]
      },
      "position": {
        "x": 880,
        "y": 600
      },
      "dimensions": {
        "width": 320,
        "height": 192
      }
    }
  ],
  "edges": [
    {
      "source": "clients",
      "target": "nats",
      "kind": "forward",
      "sourcePort": "right",
      "targetPort": "left",
      "label": {
        "text": "NATS WebSocket\nRequests + events",
        "x": 326,
        "y": 307,
        "width": 108
      },
      "bidirectional": true
    },
    {
      "source": "nats",
      "target": "api",
      "kind": "forward",
      "sourcePort": "right",
      "targetPort": "left",
      "label": {
        "text": "NATS commands\nReplies + events",
        "x": 766,
        "y": 307,
        "width": 108
      },
      "bidirectional": true
    },
    {
      "source": "nats",
      "target": "customer",
      "kind": "forward",
      "sourcePort": "top",
      "targetPort": "bottom",
      "label": {
        "text": "Runner dispatch\nand control",
        "x": 613,
        "y": 207,
        "width": 82
      },
      "bidirectional": true
    },
    {
      "source": "nats",
      "target": "nex",
      "kind": "forward",
      "sourcePort": "bottom",
      "targetPort": "top",
      "label": {
        "text": "Conversion jobs\nand Blob access",
        "x": 613,
        "y": 515,
        "width": 148
      },
      "bidirectional": true
    },
    {
      "source": "api",
      "target": "records",
      "kind": "forward",
      "sourcePort": "bottom",
      "targetPort": "top",
      "label": {
        "text": "Read + commit\nApplication records",
        "x": 1053,
        "y": 515,
        "width": 145
      },
      "bidirectional": true
    },
    {
      "source": "nats",
      "target": "hosted",
      "kind": "forward",
      "sourcePort": "top",
      "targetPort": "bottom",
      "label": {
        "text": "Hosted dispatch\nand callbacks",
        "x": 182,
        "y": 199,
        "width": 140
      },
      "bidirectional": true,
      "bendPoints": [
        {
          "x": 490,
          "y": 250
        },
        {
          "x": 160,
          "y": 250
        }
      ],
      "sourceOffset": 0.15625
    },
    {
      "source": "registry",
      "target": "nats",
      "kind": "forward",
      "sourcePort": "bottom",
      "targetPort": "top",
      "label": {
        "text": "Publish\ncatalog changes",
        "x": 820,
        "y": 248,
        "width": 140
      },
      "bendPoints": [
        {
          "x": 945,
          "y": 235
        },
        {
          "x": 710,
          "y": 235
        }
      ],
      "sourceOffset": 0.203125,
      "targetOffset": 0.84375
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
      "summary": "Issues the browser login token.",
      "detail": "Auth0 provides production sign-in. LocalAuth0 implements the development identity flow.",
      "service": {
        "provider": "Auth0 / LocalAuth0",
        "metadata": [
          {
            "label": "Production",
            "value": "Auth0"
          },
          {
            "label": "Development",
            "value": "LocalAuth0"
          }
        ]
      },
      "position": {
        "x": 0,
        "y": 0
      },
      "dimensions": {
        "width": 320,
        "height": 192
      }
    },
    {
      "id": "cdn",
      "title": "CloudFront",
      "summary": "Delivers the static browser applications.",
      "detail": "Each application has its own distribution and origin.",
      "shapeId": "cloud/aws/architecture-service-icons/networking-content-delivery/arch_amazon-cloudfront_64",
      "service": {
        "provider": "AWS · CloudFront",
        "metadata": [
          {
            "label": "Deployment",
            "value": "One per application"
          },
          {
            "label": "Origin",
            "value": "S3 application bucket"
          }
        ]
      },
      "position": {
        "x": 440,
        "y": 0
      },
      "dimensions": {
        "width": 320,
        "height": 192
      }
    },
    {
      "id": "static",
      "title": "Application assets",
      "summary": "Stores versioned browser bundles.",
      "detail": "The workspace and account portal use separate origins and bucket contents.",
      "shapeId": "cloud/aws/architecture-service-icons/storage/arch_amazon-simple-storage-service_64",
      "service": {
        "provider": "AWS · S3",
        "metadata": [
          {
            "label": "Contents",
            "value": "Application files"
          },
          {
            "label": "Isolation",
            "value": "Separate buckets"
          }
        ]
      },
      "position": {
        "x": 880,
        "y": 0
      },
      "dimensions": {
        "width": 320,
        "height": 192
      }
    },
    {
      "id": "browser",
      "title": "Browser applications",
      "summary": "Loads the application and opens a session.",
      "detail": "Browser login supplies the JWT used for NATS admission. The browser reads and uploads content through API HTTPS endpoints.",
      "icon": "lixpi",
      "service": {
        "provider": "Lixpi",
        "metadata": [
          {
            "label": "Live traffic",
            "value": "NATS WebSocket"
          },
          {
            "label": "File transport",
            "value": "API HTTPS"
          }
        ]
      },
      "position": {
        "x": 0,
        "y": 300
      },
      "dimensions": {
        "width": 320,
        "height": 192
      }
    },
    {
      "id": "api",
      "title": "Application API",
      "summary": "Authorizes transfers and snapshots.",
      "detail": "File uploads, downloads, snapshots and workspace archives use API HTTP routes. The API resolves live bytes through Object Store.",
      "shapeId": "cloud/aws/architecture-service-icons/containers/arch_aws-fargate_64",
      "service": {
        "provider": "AWS · ECS / Fargate",
        "metadata": [
          {
            "label": "Access",
            "value": "Per Asset or workspace"
          },
          {
            "label": "Storage",
            "value": "NATS Object Store"
          }
        ]
      },
      "position": {
        "x": 440,
        "y": 300
      },
      "dimensions": {
        "width": 320,
        "height": 192
      }
    },
    {
      "id": "nats",
      "title": "NATS + Object Store",
      "summary": "Routes live traffic and stores immutable bytes.",
      "detail": "Broker admission scopes client subjects. Object Store keeps organization file and package bytes.",
      "shapeId": "messaging/synadia/logos/nats",
      "service": {
        "provider": "NATS · JetStream",
        "metadata": [
          {
            "label": "Traffic",
            "value": "Commands and events"
          },
          {
            "label": "Data",
            "value": "Organization Blobs"
          }
        ]
      },
      "position": {
        "x": 440,
        "y": 600
      },
      "dimensions": {
        "width": 320,
        "height": 192
      }
    },
    {
      "id": "ebs",
      "title": "Broker storage",
      "summary": "Persists broker stream and object data.",
      "detail": "Each broker mounts its encrypted retained volume. Replacing a host requires controlled storage recovery.",
      "shapeId": "cloud/aws/architecture-service-icons/storage/arch_amazon-elastic-block-store_64",
      "service": {
        "provider": "AWS · EBS",
        "metadata": [
          {
            "label": "Volume",
            "value": "Retained per broker"
          },
          {
            "label": "Data",
            "value": "JetStream files"
          }
        ]
      },
      "position": {
        "x": 880,
        "y": 600
      },
      "dimensions": {
        "width": 320,
        "height": 192
      }
    }
  ],
  "edges": [
    {
      "source": "browser",
      "target": "identity",
      "kind": "forward",
      "sourcePort": "top",
      "targetPort": "bottom",
      "label": {
        "text": "Sign in\nLogin JWT",
        "x": 73,
        "y": 215,
        "width": 74
      },
      "bidirectional": true
    },
    {
      "source": "browser",
      "target": "cdn",
      "kind": "forward",
      "sourcePort": "top",
      "targetPort": "left",
      "label": {
        "text": "Load workspace or\naccount portal",
        "x": 225,
        "y": 210,
        "width": 136
      },
      "bidirectional": true,
      "bendPoints": [
        {
          "x": 245,
          "y": 261
        },
        {
          "x": 383,
          "y": 261
        },
        {
          "x": 383,
          "y": 96
        }
      ],
      "sourceOffset": 0.765625
    },
    {
      "source": "cdn",
      "target": "static",
      "kind": "forward",
      "sourcePort": "right",
      "targetPort": "left",
      "label": {
        "text": "Fetch static origin",
        "x": 766,
        "y": 45,
        "width": 108
      },
      "bidirectional": true
    },
    {
      "source": "browser",
      "target": "api",
      "kind": "forward",
      "sourcePort": "right",
      "targetPort": "left",
      "label": {
        "text": "HTTPS files +\ndocument snapshots",
        "x": 326,
        "y": 326,
        "width": 108
      },
      "bidirectional": true
    },
    {
      "source": "browser",
      "target": "nats",
      "kind": "forward",
      "sourcePort": "bottom",
      "targetPort": "left",
      "label": {
        "text": "Secure WebSocket\nCommands + events",
        "x": 238,
        "y": 506,
        "width": 152
      },
      "bidirectional": true,
      "bendPoints": [
        {
          "x": 205,
          "y": 557
        },
        {
          "x": 381,
          "y": 557
        },
        {
          "x": 381,
          "y": 696
        }
      ],
      "sourceOffset": 0.640625
    },
    {
      "source": "api",
      "target": "nats",
      "kind": "forward",
      "sourcePort": "bottom",
      "targetPort": "top",
      "label": {
        "text": "Read + write\nObject Store",
        "x": 613,
        "y": 515,
        "width": 148
      },
      "bidirectional": true
    },
    {
      "source": "nats",
      "target": "ebs",
      "kind": "forward",
      "sourcePort": "right",
      "targetPort": "left",
      "label": {
        "text": "Persist JetStream files",
        "x": 766,
        "y": 645,
        "width": 108
      }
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
      "summary": "Present the appropriate credential.",
      "detail": "The browser presents a login JWT. Services and runners use registered identities and, where configured, native NKey proof.",
      "service": {
        "provider": "Browser, service or runner",
        "metadata": [
          {
            "label": "Browser",
            "value": "Login JWT"
          },
          {
            "label": "Service",
            "value": "Registered identity"
          }
        ]
      },
      "position": {
        "x": 0,
        "y": 0
      },
      "dimensions": {
        "width": 320,
        "height": 192
      }
    },
    {
      "id": "dispatcher",
      "title": "Admission dispatcher",
      "summary": "Verify against the pinned policy.",
      "detail": "The embedded dispatcher manages a fixed admission deadline and requests a verification decision.",
      "shapeId": "messaging/synadia/logos/nats",
      "service": {
        "provider": "Accepting NATS broker",
        "metadata": [
          {
            "label": "Bootstrap",
            "value": "Restricted in-process scope"
          },
          {
            "label": "Policy",
            "value": "Signed registration"
          }
        ]
      },
      "position": {
        "x": 440,
        "y": 0
      },
      "dimensions": {
        "width": 320,
        "height": 192
      }
    },
    {
      "id": "local",
      "title": "Local verifier",
      "summary": "Try local verification first.",
      "detail": "A bounded worker returns an allow, denial or operational failure. A credential denial is terminal.",
      "service": {
        "provider": "Embedded Go worker",
        "metadata": [
          {
            "label": "Capacity",
            "value": "Bounded verification slots"
          },
          {
            "label": "Denials",
            "value": "Terminal"
          }
        ]
      },
      "position": {
        "x": 880,
        "y": 0
      },
      "dimensions": {
        "width": 320,
        "height": 192
      }
    },
    {
      "id": "grant",
      "title": "Admitted connection",
      "summary": "Apply the account and subject grant.",
      "detail": "The client socket remains on the accepting broker. The broker enforces the granted publish and subscribe permissions.",
      "shapeId": "messaging/synadia/logos/nats",
      "service": {
        "provider": "NATS connection",
        "metadata": [
          {
            "label": "Scope",
            "value": "Account + subjects"
          },
          {
            "label": "Lifetime",
            "value": "Accepted socket"
          }
        ]
      },
      "position": {
        "x": 0,
        "y": 300
      },
      "dimensions": {
        "width": 320,
        "height": 192
      }
    },
    {
      "id": "peer",
      "title": "Peer verification",
      "summary": "Use compatible available peer capacity.",
      "detail": "The dispatcher consults signed membership and keeps the same deadline and registration snapshot.",
      "shapeId": "messaging/synadia/logos/nats",
      "service": {
        "provider": "Eligible broker peer",
        "metadata": [
          {
            "label": "Fallback",
            "value": "Operational failure only"
          },
          {
            "label": "Deadline",
            "value": "Original request"
          }
        ]
      },
      "position": {
        "x": 880,
        "y": 300
      },
      "dimensions": {
        "width": 320,
        "height": 192
      }
    },
    {
      "id": "api",
      "title": "Application request",
      "summary": "Check the workspace, Asset and operation.",
      "detail": "An admitted subject can reach a handler. That handler still authorizes the requested resource and effect.",
      "shapeId": "cloud/aws/architecture-service-icons/containers/arch_aws-fargate_64",
      "service": {
        "provider": "Application API",
        "metadata": [
          {
            "label": "Identity",
            "value": "Authenticated actor"
          },
          {
            "label": "Authority",
            "value": "Resource-specific checks"
          }
        ]
      },
      "position": {
        "x": 0,
        "y": 600
      },
      "dimensions": {
        "width": 320,
        "height": 192
      }
    }
  ],
  "edges": [
    {
      "source": "identity",
      "target": "dispatcher",
      "kind": "forward",
      "sourcePort": "right",
      "targetPort": "left",
      "label": {
        "text": "Connection\nchallenge",
        "x": 326,
        "y": 45,
        "width": 108
      },
      "bidirectional": true
    },
    {
      "source": "dispatcher",
      "target": "local",
      "kind": "forward",
      "sourcePort": "right",
      "targetPort": "left",
      "label": {
        "text": "Local verification",
        "x": 766,
        "y": 45,
        "width": 108
      },
      "bidirectional": true
    },
    {
      "source": "dispatcher",
      "target": "peer",
      "kind": "forward",
      "sourcePort": "bottom",
      "targetPort": "left",
      "label": {
        "text": "Deadline-bound\npeer RPC",
        "x": 685,
        "y": 215,
        "width": 120
      },
      "bidirectional": true,
      "bendPoints": [
        {
          "x": 670,
          "y": 266
        },
        {
          "x": 820,
          "y": 266
        },
        {
          "x": 820,
          "y": 396
        }
      ],
      "sourceOffset": 0.71875
    },
    {
      "source": "dispatcher",
      "target": "grant",
      "kind": "forward",
      "sourcePort": "bottom",
      "targetPort": "top",
      "label": {
        "text": "Install account +\nsubject permissions",
        "x": 257,
        "y": 220,
        "width": 140
      },
      "bendPoints": [
        {
          "x": 505,
          "y": 271
        },
        {
          "x": 160,
          "y": 271
        }
      ],
      "sourceOffset": 0.203125
    },
    {
      "source": "grant",
      "target": "api",
      "kind": "forward",
      "sourcePort": "bottom",
      "targetPort": "top",
      "label": {
        "text": "Authorized subject\nRequest / reply",
        "x": 173,
        "y": 515,
        "width": 148
      },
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
      "summary": "Positions an Asset in the workspace.",
      "detail": "Geometry, connections and local presentation live on the workspace graph.",
      "icon": "lixpi",
      "service": {
        "provider": "Workspace graph",
        "metadata": [
          {
            "label": "Links",
            "value": "Asset ID"
          },
          {
            "label": "Version",
            "value": "Workspace revision"
          }
        ]
      },
      "position": {
        "x": 0,
        "y": 0
      },
      "dimensions": {
        "width": 320,
        "height": 192
      }
    },
    {
      "id": "reference",
      "title": "Asset Reference",
      "summary": "Records an Asset’s use in a workspace.",
      "detail": "Placement and membership changes commit with their related counters and projections.",
      "shapeId": "cloud/aws/architecture-service-icons/database/arch_amazon-dynamodb_64",
      "service": {
        "provider": "DynamoDB reference",
        "metadata": [
          {
            "label": "Scope",
            "value": "Workspace membership"
          },
          {
            "label": "Changes",
            "value": "Conditional commit"
          }
        ]
      },
      "position": {
        "x": 440,
        "y": 0
      },
      "dimensions": {
        "width": 320,
        "height": 192
      }
    },
    {
      "id": "asset",
      "title": "Asset",
      "summary": "Gives retained work a stable product identity.",
      "detail": "The Asset record governs revision, access and pointers to its documents or renditions.",
      "shapeId": "cloud/aws/architecture-service-icons/database/arch_amazon-dynamodb_64",
      "service": {
        "provider": "DynamoDB record",
        "metadata": [
          {
            "label": "Examples",
            "value": "Document, conversation, file"
          },
          {
            "label": "Owns",
            "value": "Current document pointers"
          }
        ]
      },
      "position": {
        "x": 880,
        "y": 0
      },
      "dimensions": {
        "width": 320,
        "height": 192
      }
    },
    {
      "id": "bytes",
      "title": "Object Store bytes",
      "summary": "Stores immutable bytes by content hash.",
      "detail": "Organization buckets retain bytes for files, snapshots and other sealed content.",
      "shapeId": "messaging/synadia/logos/nats",
      "service": {
        "provider": "NATS Object Store",
        "metadata": [
          {
            "label": "Key",
            "value": "Content hash"
          },
          {
            "label": "Scope",
            "value": "Organization bucket"
          }
        ]
      },
      "position": {
        "x": 0,
        "y": 300
      },
      "dimensions": {
        "width": 320,
        "height": 192
      }
    },
    {
      "id": "blob",
      "title": "Blob record",
      "summary": "Describes stored content.",
      "detail": "The organization and SHA-256 identity locates immutable bytes. Metadata tracks size, type and lifecycle.",
      "shapeId": "cloud/aws/architecture-service-icons/database/arch_amazon-dynamodb_64",
      "service": {
        "provider": "DynamoDB metadata",
        "metadata": [
          {
            "label": "Identity",
            "value": "Organization + SHA-256"
          },
          {
            "label": "Lifecycle",
            "value": "Retain or collect"
          }
        ]
      },
      "position": {
        "x": 440,
        "y": 300
      },
      "dimensions": {
        "width": 320,
        "height": 192
      }
    },
    {
      "id": "retention",
      "title": "Blob Reference",
      "summary": "Connects the content owner to its Blob.",
      "detail": "The reference preserves the relationship independently of canvas placement and supports safe cleanup.",
      "shapeId": "cloud/aws/architecture-service-icons/database/arch_amazon-dynamodb_64",
      "service": {
        "provider": "DynamoDB reference",
        "metadata": [
          {
            "label": "Owner",
            "value": "Asset or retained consumer"
          },
          {
            "label": "Purpose",
            "value": "Content lifetime"
          }
        ]
      },
      "position": {
        "x": 880,
        "y": 300
      },
      "dimensions": {
        "width": 320,
        "height": 192
      }
    }
  ],
  "edges": [
    {
      "source": "placement",
      "target": "reference",
      "kind": "forward",
      "sourcePort": "right",
      "targetPort": "left",
      "label": {
        "text": "Commit placement\n+ reference",
        "x": 326,
        "y": 26,
        "width": 108
      }
    },
    {
      "source": "reference",
      "target": "asset",
      "kind": "forward",
      "sourcePort": "right",
      "targetPort": "left",
      "label": {
        "text": "Resolve Asset ID",
        "x": 766,
        "y": 45,
        "width": 108
      }
    },
    {
      "source": "asset",
      "target": "retention",
      "kind": "forward",
      "sourcePort": "bottom",
      "targetPort": "top",
      "label": {
        "text": "Retain content\nreference",
        "x": 1053,
        "y": 215,
        "width": 145
      }
    },
    {
      "source": "retention",
      "target": "blob",
      "kind": "forward",
      "sourcePort": "left",
      "targetPort": "right",
      "label": {
        "text": "Resolve Blob key",
        "x": 766,
        "y": 345,
        "width": 108
      }
    },
    {
      "source": "blob",
      "target": "bytes",
      "kind": "forward",
      "sourcePort": "left",
      "targetPort": "right",
      "label": {
        "text": "Fetch immutable\nbytes",
        "x": 326,
        "y": 326,
        "width": 108
      }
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
      "summary": "Apply changes locally while submitting steps.",
      "detail": "The editor retains pending steps with identities, base version and authority context.",
      "service": {
        "provider": "Browser · ProseMirror",
        "metadata": [
          {
            "label": "Precondition",
            "value": "Workspace edit lease"
          },
          {
            "label": "Identity",
            "value": "Client step ID"
          }
        ]
      },
      "position": {
        "x": 0,
        "y": 0
      },
      "dimensions": {
        "width": 320,
        "height": 192
      }
    },
    {
      "id": "api",
      "title": "Document authority",
      "summary": "Validate access, lease and current version.",
      "detail": "The API replays pending canonical steps and checks the proposed change against the shared document schema.",
      "shapeId": "cloud/aws/architecture-service-icons/containers/arch_aws-fargate_64",
      "service": {
        "provider": "API",
        "metadata": [
          {
            "label": "Validation",
            "value": "Lease and schema"
          },
          {
            "label": "Concurrency",
            "value": "Expected version"
          }
        ]
      },
      "position": {
        "x": 440,
        "y": 0
      },
      "dimensions": {
        "width": 320,
        "height": 192
      }
    },
    {
      "id": "log",
      "title": "Canonical step log",
      "summary": "Append accepted steps in order.",
      "detail": "Deduplication and expected stream sequences protect individual appends. A batch can be partially accepted.",
      "shapeId": "messaging/synadia/logos/nats",
      "service": {
        "provider": "NATS JetStream",
        "metadata": [
          {
            "label": "Retention",
            "value": "Bounded"
          },
          {
            "label": "Identity",
            "value": "Message ID + sequence"
          }
        ]
      },
      "position": {
        "x": 880,
        "y": 0
      },
      "dimensions": {
        "width": 320,
        "height": 192
      }
    },
    {
      "id": "editors",
      "title": "Participating editors",
      "summary": "Apply echoes and rebase pending local work.",
      "detail": "Resume returns ordered steps or the settled snapshot. Echo identities retire pending local steps.",
      "service": {
        "provider": "Browser · ProseMirror",
        "metadata": [
          {
            "label": "Replay",
            "value": "Resume protocol"
          },
          {
            "label": "Conflict",
            "value": "Rebase and resubmit"
          }
        ]
      },
      "position": {
        "x": 0,
        "y": 300
      },
      "dimensions": {
        "width": 320,
        "height": 192
      }
    },
    {
      "id": "relay",
      "title": "Authorized relay",
      "summary": "Publish accepted steps to allowed viewers.",
      "detail": "The API relays canonical progress through scoped document event subjects.",
      "shapeId": "messaging/synadia/logos/nats",
      "service": {
        "provider": "API + NATS",
        "metadata": [
          {
            "label": "Audience",
            "value": "Per user and document"
          },
          {
            "label": "Recovery",
            "value": "Retained step replay"
          }
        ]
      },
      "position": {
        "x": 440,
        "y": 300
      },
      "dimensions": {
        "width": 320,
        "height": 192
      }
    },
    {
      "id": "settle",
      "title": "Snapshot settlement",
      "summary": "Store a snapshot and advance the Asset.",
      "detail": "Replay yields content-addressed bytes. Conditional persistence advances the pointer and associated references.",
      "shapeId": "cloud/aws/architecture-service-icons/database/arch_amazon-dynamodb_64",
      "service": {
        "provider": "Object Store + DynamoDB",
        "metadata": [
          {
            "label": "Bytes",
            "value": "Immutable snapshot"
          },
          {
            "label": "Write",
            "value": "Conditional Asset update"
          }
        ]
      },
      "position": {
        "x": 880,
        "y": 300
      },
      "dimensions": {
        "width": 320,
        "height": 192
      }
    }
  ],
  "edges": [
    {
      "source": "editor",
      "target": "api",
      "kind": "forward",
      "sourcePort": "right",
      "targetPort": "left",
      "label": {
        "text": "Submit identified\nProseMirror steps",
        "x": 326,
        "y": 7,
        "width": 108
      }
    },
    {
      "source": "api",
      "target": "log",
      "kind": "forward",
      "sourcePort": "right",
      "targetPort": "left",
      "label": {
        "text": "Append approved\nsteps",
        "x": 766,
        "y": 26,
        "width": 108
      }
    },
    {
      "source": "log",
      "target": "settle",
      "kind": "forward",
      "sourcePort": "bottom",
      "targetPort": "top",
      "label": {
        "text": "Replay over prior\nsnapshot",
        "x": 1053,
        "y": 215,
        "width": 145
      }
    },
    {
      "source": "log",
      "target": "relay",
      "kind": "forward",
      "sourcePort": "bottom",
      "targetPort": "top",
      "label": {
        "text": "Relay accepted\nstep envelopes",
        "x": 754,
        "y": 219,
        "width": 140
      },
      "bendPoints": [
        {
          "x": 935,
          "y": 270
        },
        {
          "x": 600,
          "y": 270
        }
      ],
      "sourceOffset": 0.171875
    },
    {
      "source": "relay",
      "target": "editors",
      "kind": "forward",
      "sourcePort": "left",
      "targetPort": "right",
      "label": {
        "text": "Publish scoped\ndocument events",
        "x": 326,
        "y": 326,
        "width": 108
      }
    },
    {
      "source": "editors",
      "target": "editor",
      "kind": "forward",
      "sourcePort": "top",
      "targetPort": "bottom",
      "label": {
        "text": "Rebase pending\nsteps",
        "x": 173,
        "y": 215,
        "width": 148
      }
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
      "summary": "Retain the authorized application result.",
      "detail": "Conversation messages and admitted canvas document mutations preserve their own application evidence.",
      "service": {
        "provider": "API-owned work",
        "metadata": [
          {
            "label": "Inputs",
            "value": "Messages or typed edit"
          },
          {
            "label": "Authority",
            "value": "Current owner or grant"
          }
        ]
      },
      "position": {
        "x": 0,
        "y": 0
      },
      "dimensions": {
        "width": 320,
        "height": 192
      }
    },
    {
      "id": "project",
      "title": "Headless document engine",
      "summary": "Build valid steps and snapshot bytes.",
      "detail": "The projector assembles the transcript or applies the typed mutation with the same shared schema as clients.",
      "service": {
        "provider": "Shared ProseMirror schemas",
        "metadata": [
          {
            "label": "Output",
            "value": "Versioned steps"
          },
          {
            "label": "Snapshot",
            "value": "Content-addressed JSON"
          }
        ]
      },
      "position": {
        "x": 440,
        "y": 0
      },
      "dimensions": {
        "width": 320,
        "height": 192
      }
    },
    {
      "id": "commit",
      "title": "State and outbox commit",
      "summary": "Advance the pointer with pending publication.",
      "detail": "The API conditionally commits Asset state and the step publication record together.",
      "shapeId": "cloud/aws/architecture-service-icons/database/arch_amazon-dynamodb_64",
      "service": {
        "provider": "DynamoDB + Blob references",
        "metadata": [
          {
            "label": "Commit",
            "value": "One conditional transaction"
          },
          {
            "label": "Outbox",
            "value": "Pending step publication"
          }
        ]
      },
      "position": {
        "x": 880,
        "y": 0
      },
      "dimensions": {
        "width": 320,
        "height": 192
      }
    },
    {
      "id": "display",
      "title": "Document views",
      "summary": "Apply the ordinary document step stream.",
      "detail": "Transcript and supported workspace views recover through the document authority resume protocol.",
      "icon": "lixpi",
      "service": {
        "provider": "Workspace and conversation UI",
        "metadata": [
          {
            "label": "Render",
            "value": "ProseMirror"
          },
          {
            "label": "Resume",
            "value": "Versioned steps"
          }
        ]
      },
      "position": {
        "x": 0,
        "y": 300
      },
      "dimensions": {
        "width": 320,
        "height": 192
      }
    },
    {
      "id": "steps",
      "title": "Canonical steps",
      "summary": "Retain and relay steps in order.",
      "detail": "Deterministic identities and expected sequence checks support publication retries.",
      "shapeId": "messaging/synadia/logos/nats",
      "service": {
        "provider": "NATS JetStream",
        "metadata": [
          {
            "label": "Replay",
            "value": "Bounded log"
          },
          {
            "label": "Relay",
            "value": "Authorized user feeds"
          }
        ]
      },
      "position": {
        "x": 440,
        "y": 300
      },
      "dimensions": {
        "width": 320,
        "height": 192
      }
    },
    {
      "id": "publish",
      "title": "Outbox publisher",
      "summary": "Drain the committed publication record.",
      "detail": "Publication recognizes steps already accepted by the stream before releasing the outbox record.",
      "shapeId": "cloud/aws/architecture-service-icons/containers/arch_aws-fargate_64",
      "service": {
        "provider": "Application API",
        "metadata": [
          {
            "label": "Input",
            "value": "Committed step batch"
          },
          {
            "label": "Recovery",
            "value": "Duplicate-safe retry"
          }
        ]
      },
      "position": {
        "x": 880,
        "y": 300
      },
      "dimensions": {
        "width": 320,
        "height": 192
      }
    }
  ],
  "edges": [
    {
      "source": "output",
      "target": "project",
      "kind": "forward",
      "sourcePort": "right",
      "targetPort": "left",
      "label": {
        "text": "Apply scoped\nresult",
        "x": 326,
        "y": 45,
        "width": 108
      }
    },
    {
      "source": "project",
      "target": "commit",
      "kind": "forward",
      "sourcePort": "right",
      "targetPort": "left",
      "label": {
        "text": "Commit snapshot\n+ step record",
        "x": 766,
        "y": 26,
        "width": 108
      }
    },
    {
      "source": "commit",
      "target": "publish",
      "kind": "forward",
      "sourcePort": "bottom",
      "targetPort": "top",
      "label": {
        "text": "Drain committed\npublication",
        "x": 1053,
        "y": 215,
        "width": 145
      }
    },
    {
      "source": "publish",
      "target": "steps",
      "kind": "forward",
      "sourcePort": "left",
      "targetPort": "right",
      "label": {
        "text": "Publish identified\nsteps",
        "x": 766,
        "y": 326,
        "width": 108
      }
    },
    {
      "source": "steps",
      "target": "display",
      "kind": "forward",
      "sourcePort": "left",
      "targetPort": "right",
      "label": {
        "text": "Relay + replay\nversioned steps",
        "x": 326,
        "y": 326,
        "width": 108
      }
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
      "summary": "Check the actor, context and recipient.",
      "detail": "The API normalizes input and acknowledges only after the turn and its dispatch intent are committed.",
      "shapeId": "cloud/aws/architecture-service-icons/containers/arch_aws-fargate_64",
      "service": {
        "provider": "Application API",
        "metadata": [
          {
            "label": "Request",
            "value": "Conversation submit"
          },
          {
            "label": "Deduplication",
            "value": "Client message ID"
          }
        ]
      },
      "position": {
        "x": 0,
        "y": 0
      },
      "dimensions": {
        "width": 320,
        "height": 192
      }
    },
    {
      "id": "outbox",
      "title": "Accepted transaction",
      "summary": "Commit the turn and due work together.",
      "detail": "The same transaction records the user message, event, idempotent acknowledgement and canonical dispatch.",
      "shapeId": "cloud/aws/architecture-service-icons/database/arch_amazon-dynamodb_64",
      "service": {
        "provider": "DynamoDB",
        "metadata": [
          {
            "label": "Commit",
            "value": "Command + due outbox"
          },
          {
            "label": "Recovery",
            "value": "Stored dispatch record"
          }
        ]
      },
      "position": {
        "x": 440,
        "y": 0
      },
      "dimensions": {
        "width": 320,
        "height": 192
      }
    },
    {
      "id": "queue",
      "title": "JetStream work queue",
      "summary": "Carry durable dispatch to API consumers.",
      "detail": "The dispatcher removes the due row after JetStream confirms publication. The consumer reloads the stored record.",
      "shapeId": "messaging/synadia/logos/nats",
      "service": {
        "provider": "NATS JetStream",
        "metadata": [
          {
            "label": "Delivery",
            "value": "Work queue"
          },
          {
            "label": "Retry",
            "value": "Canonical dispatch identity"
          }
        ]
      },
      "position": {
        "x": 880,
        "y": 0
      },
      "dimensions": {
        "width": 320,
        "height": 192
      }
    },
    {
      "id": "result",
      "title": "Callback authority",
      "summary": "Apply authorized results and checkpoints.",
      "detail": "The API checks current ownership and continuation before accepting tool effects and other callbacks.",
      "shapeId": "cloud/aws/architecture-service-icons/containers/arch_aws-fargate_64",
      "service": {
        "provider": "Application API",
        "metadata": [
          {
            "label": "Retains",
            "value": "Checkpoints + receipts"
          },
          {
            "label": "Projects",
            "value": "Conversation document"
          }
        ]
      },
      "position": {
        "x": 0,
        "y": 300
      },
      "dimensions": {
        "width": 320,
        "height": 192
      }
    },
    {
      "id": "placement",
      "title": "Runner assignment",
      "summary": "Select an eligible runner and persist it.",
      "detail": "Placement considers customer, model route, environment and load. The runner admits a single execution nonce for the invocation.",
      "icon": "code",
      "service": {
        "provider": "API directory + trusted runner",
        "metadata": [
          {
            "label": "Dispatch",
            "value": "Scoped NATS manifest"
          },
          {
            "label": "Fence",
            "value": "Invocation + execution nonce"
          }
        ]
      },
      "position": {
        "x": 440,
        "y": 300
      },
      "dimensions": {
        "width": 320,
        "height": 192
      }
    },
    {
      "id": "owner",
      "title": "Conversation owner",
      "summary": "Acquire the lease and advance the epoch.",
      "detail": "Current account and workspace access supplement the owner and continuation fences. A prior graph exit needs reconciliation before new ownership.",
      "shapeId": "cloud/aws/architecture-service-icons/database/arch_amazon-dynamodb_64",
      "service": {
        "provider": "API + DynamoDB",
        "metadata": [
          {
            "label": "Ownership",
            "value": "Renewable lease"
          },
          {
            "label": "Recovery",
            "value": "Confirmed predecessor exit"
          }
        ]
      },
      "position": {
        "x": 880,
        "y": 300
      },
      "dimensions": {
        "width": 320,
        "height": 192
      }
    }
  ],
  "edges": [
    {
      "source": "command",
      "target": "outbox",
      "kind": "forward",
      "sourcePort": "right",
      "targetPort": "left",
      "label": {
        "text": "Conditional\nacceptance",
        "x": 326,
        "y": 45,
        "width": 108
      }
    },
    {
      "source": "outbox",
      "target": "queue",
      "kind": "forward",
      "sourcePort": "right",
      "targetPort": "left",
      "label": {
        "text": "Publish due\nwork",
        "x": 766,
        "y": 45,
        "width": 108
      }
    },
    {
      "source": "queue",
      "target": "owner",
      "kind": "forward",
      "sourcePort": "bottom",
      "targetPort": "top",
      "label": {
        "text": "Reload dispatch\nand take lease",
        "x": 1053,
        "y": 215,
        "width": 145
      }
    },
    {
      "source": "owner",
      "target": "placement",
      "kind": "forward",
      "sourcePort": "left",
      "targetPort": "right",
      "label": {
        "text": "Persist runner\nassignment",
        "x": 766,
        "y": 345,
        "width": 108
      }
    },
    {
      "source": "placement",
      "target": "result",
      "kind": "forward",
      "sourcePort": "left",
      "targetPort": "right",
      "label": {
        "text": "Typed callbacks",
        "x": 326,
        "y": 345,
        "width": 108
      },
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
      "summary": "Accept work on the private runner fleet.",
      "detail": "Lixpi operates enrolled controllers on EC2 with configured profiles and finite execution slots.",
      "shapeId": "cloud/aws/architecture-service-icons/compute/arch_amazon-ec2_64",
      "service": {
        "provider": "AWS · EC2",
        "metadata": [
          {
            "label": "Policy",
            "value": "Hosted enrollment"
          },
          {
            "label": "Capacity",
            "value": "Advertised slots"
          }
        ]
      },
      "position": {
        "x": 0,
        "y": 0
      },
      "dimensions": {
        "width": 320,
        "height": 192
      }
    },
    {
      "id": "api",
      "title": "API placement",
      "summary": "Choose from enrolled eligible runtimes.",
      "detail": "Route, environment, account eligibility and capacity constrain selection. Native work uses an authenticated participant binding.",
      "shapeId": "cloud/aws/architecture-service-icons/containers/arch_aws-fargate_64",
      "service": {
        "provider": "Application API",
        "metadata": [
          {
            "label": "Directory",
            "value": "Scoped runner inventory"
          },
          {
            "label": "Dispatch",
            "value": "NATS control subjects"
          }
        ]
      },
      "position": {
        "x": 440,
        "y": 0
      },
      "dimensions": {
        "width": 320,
        "height": 192
      }
    },
    {
      "id": "customer",
      "title": "Customer placement",
      "summary": "Run near customer-approved files and models.",
      "detail": "An enrolled customer controller checks allowed roots and retains its local workload state.",
      "icon": "code",
      "service": {
        "provider": "Customer Docker engine",
        "metadata": [
          {
            "label": "Policy",
            "value": "Customer enrollment"
          },
          {
            "label": "Resources",
            "value": "Approved grant roots"
          }
        ]
      },
      "position": {
        "x": 880,
        "y": 0
      },
      "dimensions": {
        "width": 320,
        "height": 192
      }
    },
    {
      "id": "graph",
      "title": "Built-in environment",
      "summary": "Run isolated graph workers over a Unix socket.",
      "detail": "Shared and dedicated environments use one-invocation graph workers. The trusted runner keeps network and credentials.",
      "icon": "lixpi",
      "service": {
        "provider": "Lixpi runtime",
        "metadata": [
          {
            "label": "Process",
            "value": "Deep Agents graph"
          },
          {
            "label": "Boundary",
            "value": "Private Unix socket"
          }
        ]
      },
      "position": {
        "x": 0,
        "y": 300
      },
      "dimensions": {
        "width": 320,
        "height": 192
      }
    },
    {
      "id": "controller",
      "title": "Trusted runner",
      "summary": "Reserve capacity and supervise workloads.",
      "detail": "Each controller enforces leases and limits, controls its engine and keeps durable local ownership state.",
      "icon": "code",
      "service": {
        "provider": "Enrolled controller",
        "metadata": [
          {
            "label": "Control",
            "value": "Docker and local state"
          },
          {
            "label": "Expiry",
            "value": "Stop exact workload"
          }
        ]
      },
      "position": {
        "x": 440,
        "y": 300
      },
      "dimensions": {
        "width": 320,
        "height": 192
      }
    },
    {
      "id": "native",
      "title": "Native environment",
      "summary": "Run a bound Claude, Codex or custom workload.",
      "detail": "Shared or dedicated placement contains the adapter and its runtime. An attempt receives a distinct grant for application tools.",
      "icon": "code",
      "service": {
        "provider": "Runner-managed environment",
        "metadata": [
          {
            "label": "Execution",
            "value": "Bound participant"
          },
          {
            "label": "Tools",
            "value": "Attempt-scoped MCP"
          }
        ]
      },
      "position": {
        "x": 880,
        "y": 300
      },
      "dimensions": {
        "width": 320,
        "height": 192
      }
    },
    {
      "id": "provider",
      "title": "Configured inference",
      "summary": "Execute requests on supported model routes.",
      "detail": "The trusted runner makes built-in inference requests. A native harness uses its separately configured provider session.",
      "service": {
        "provider": "Provider or local endpoint",
        "metadata": [
          {
            "label": "Built-in",
            "value": "Trusted runner"
          },
          {
            "label": "Native",
            "value": "Harness account"
          }
        ]
      },
      "position": {
        "x": 0,
        "y": 600
      },
      "dimensions": {
        "width": 320,
        "height": 192
      }
    },
    {
      "id": "scratch",
      "title": "File and scratch boundary",
      "summary": "Apply the current lease and file grants.",
      "detail": "Scratch commands use a controlled sandbox. The runner checks allowed roots and per-file claims for granted writes.",
      "icon": "code",
      "service": {
        "provider": "Runner-managed sandbox",
        "metadata": [
          {
            "label": "Customer files",
            "value": "Explicit grants"
          },
          {
            "label": "Writes",
            "value": "Claims + tickets"
          }
        ]
      },
      "position": {
        "x": 440,
        "y": 600
      },
      "dimensions": {
        "width": 320,
        "height": 192
      }
    },
    {
      "id": "native-inference",
      "title": "Native provider session",
      "summary": "Keep native credentials with trusted processes.",
      "detail": "The native adapter uses its configured account or route. Native provider calls stay outside built-in model authorization.",
      "service": {
        "provider": "Claude, Codex or adapter",
        "metadata": [
          {
            "label": "Identity",
            "value": "Bound harness account"
          },
          {
            "label": "Metering",
            "value": "Native provider"
          }
        ]
      },
      "position": {
        "x": 880,
        "y": 600
      },
      "dimensions": {
        "width": 320,
        "height": 192
      }
    }
  ],
  "edges": [
    {
      "source": "api",
      "target": "hosted",
      "kind": "forward",
      "sourcePort": "left",
      "targetPort": "right",
      "label": {
        "text": "Hosted inventory\nand controls",
        "x": 326,
        "y": 26,
        "width": 108
      },
      "bidirectional": true
    },
    {
      "source": "api",
      "target": "customer",
      "kind": "forward",
      "sourcePort": "right",
      "targetPort": "left",
      "label": {
        "text": "Customer inventory\nand controls",
        "x": 766,
        "y": 26,
        "width": 108
      },
      "bidirectional": true
    },
    {
      "source": "api",
      "target": "controller",
      "kind": "forward",
      "sourcePort": "bottom",
      "targetPort": "top",
      "label": {
        "text": "Scoped dispatch\nto selected runner",
        "x": 613,
        "y": 215,
        "width": 148
      },
      "bidirectional": true
    },
    {
      "source": "controller",
      "target": "graph",
      "kind": "forward",
      "sourcePort": "left",
      "targetPort": "right",
      "label": {
        "text": "Invoke graph\nUnix socket",
        "x": 326,
        "y": 345,
        "width": 108
      },
      "bidirectional": true
    },
    {
      "source": "controller",
      "target": "native",
      "kind": "forward",
      "sourcePort": "right",
      "targetPort": "left",
      "label": {
        "text": "Prepare and\nbind workload",
        "x": 766,
        "y": 345,
        "width": 108
      },
      "bidirectional": true
    },
    {
      "source": "controller",
      "target": "provider",
      "kind": "forward",
      "sourcePort": "bottom",
      "targetPort": "top",
      "label": {
        "text": "Built-in\ninference",
        "x": 218,
        "y": 506,
        "width": 140
      },
      "bidirectional": true,
      "bendPoints": [
        {
          "x": 515,
          "y": 557
        },
        {
          "x": 160,
          "y": 557
        }
      ],
      "sourceOffset": 0.234375
    },
    {
      "source": "controller",
      "target": "scratch",
      "kind": "forward",
      "sourcePort": "bottom",
      "targetPort": "top",
      "label": {
        "text": "Apply sandbox\nlease + grants",
        "x": 678,
        "y": 515,
        "width": 148
      },
      "sourceOffset": 0.703125,
      "targetOffset": 0.703125
    },
    {
      "source": "native",
      "target": "native-inference",
      "kind": "forward",
      "sourcePort": "bottom",
      "targetPort": "top",
      "label": {
        "text": "Native model\nrequests",
        "x": 1053,
        "y": 515,
        "width": 145
      },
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
      "summary": "Interpret the instruction and choose tools.",
      "detail": "Deep Agents runs with a LangGraph checkpointer, scoped tools, approved Skills and private scratch.",
      "icon": "lixpi",
      "service": {
        "provider": "Isolated invocation worker",
        "metadata": [
          {
            "label": "Environment",
            "value": "No network or credentials"
          },
          {
            "label": "Transport",
            "value": "Private Unix socket"
          }
        ]
      },
      "position": {
        "x": 0,
        "y": 0
      },
      "dimensions": {
        "width": 320,
        "height": 192
      }
    },
    {
      "id": "runner",
      "title": "Trusted runner",
      "summary": "Handle provider transport and typed callbacks.",
      "detail": "A registered runner hosts the invocation and drains active requests and settlements before clean exit.",
      "icon": "code",
      "service": {
        "provider": "Enrolled execution host",
        "metadata": [
          {
            "label": "Lifecycle",
            "value": "Execution lease"
          },
          {
            "label": "Authority",
            "value": "Registered routes"
          }
        ]
      },
      "position": {
        "x": 440,
        "y": 0
      },
      "dimensions": {
        "width": 320,
        "height": 192
      }
    },
    {
      "id": "provider",
      "title": "Inference endpoint",
      "summary": "Run the request on the admitted model route.",
      "detail": "Provider credentials stay in the trusted runner. Customer-local routes stay within their runner placement.",
      "service": {
        "provider": "Built-in inference route",
        "metadata": [
          {
            "label": "Route",
            "value": "Hosted or runner-local"
          },
          {
            "label": "Submission",
            "value": "Trusted runner"
          }
        ]
      },
      "position": {
        "x": 880,
        "y": 0
      },
      "dimensions": {
        "width": 320,
        "height": 192
      }
    },
    {
      "id": "tools",
      "title": "Scoped tool operations",
      "summary": "Validate and apply application operations.",
      "detail": "Typed handlers check the current action, concrete arguments and admitted sources before any application effect.",
      "service": {
        "provider": "API & Capability services",
        "metadata": [
          {
            "label": "Inputs",
            "value": "Typed arguments"
          },
          {
            "label": "Access",
            "value": "Current scope"
          }
        ]
      },
      "position": {
        "x": 0,
        "y": 300
      },
      "dimensions": {
        "width": 320,
        "height": 192
      }
    },
    {
      "id": "authority",
      "title": "API callbacks",
      "summary": "Authorize model calls and application effects.",
      "detail": "Checkpoint, scratch and tool operations stay scoped to the invocation. Hosted metered requests use API-created authorization receipts.",
      "shapeId": "cloud/aws/architecture-service-icons/containers/arch_aws-fargate_64",
      "service": {
        "provider": "Scoped NATS callback channels",
        "metadata": [
          {
            "label": "Fence",
            "value": "Owner + continuation"
          },
          {
            "label": "Inference",
            "value": "Authorize and settle usage"
          }
        ]
      },
      "position": {
        "x": 440,
        "y": 300
      },
      "dimensions": {
        "width": 320,
        "height": 192
      }
    },
    {
      "id": "checkpoint",
      "title": "Execution records",
      "summary": "Retain checkpoints, model receipts and results.",
      "detail": "Large checkpoint and result payloads use retained Blob references. A saved response can be reused without another provider call.",
      "shapeId": "cloud/aws/architecture-service-icons/database/arch_amazon-dynamodb_64",
      "service": {
        "provider": "DynamoDB + Blob references",
        "metadata": [
          {
            "label": "Progress",
            "value": "LangGraph checkpoints"
          },
          {
            "label": "Effects",
            "value": "Model and tool receipts"
          }
        ]
      },
      "position": {
        "x": 880,
        "y": 300
      },
      "dimensions": {
        "width": 320,
        "height": 192
      }
    }
  ],
  "edges": [
    {
      "source": "graph",
      "target": "runner",
      "kind": "forward",
      "sourcePort": "right",
      "targetPort": "left",
      "label": {
        "text": "Unix socket\nTyped requests",
        "x": 326,
        "y": 45,
        "width": 108
      },
      "bidirectional": true
    },
    {
      "source": "runner",
      "target": "provider",
      "kind": "forward",
      "sourcePort": "right",
      "targetPort": "left",
      "label": {
        "text": "Submit admitted\nmodel request",
        "x": 766,
        "y": 26,
        "width": 108
      },
      "bidirectional": true
    },
    {
      "source": "runner",
      "target": "authority",
      "kind": "forward",
      "sourcePort": "bottom",
      "targetPort": "top",
      "label": {
        "text": "Scoped NATS\ncallbacks",
        "x": 613,
        "y": 215,
        "width": 148
      },
      "bidirectional": true
    },
    {
      "source": "authority",
      "target": "tools",
      "kind": "forward",
      "sourcePort": "left",
      "targetPort": "right",
      "label": {
        "text": "Validate and invoke\nallowed operation",
        "x": 326,
        "y": 307,
        "width": 108
      },
      "bidirectional": true
    },
    {
      "source": "authority",
      "target": "checkpoint",
      "kind": "forward",
      "sourcePort": "right",
      "targetPort": "left",
      "label": {
        "text": "Read + commit\nexecution state",
        "x": 766,
        "y": 345,
        "width": 108
      },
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
      "summary": "Record the binding, attempt and grant.",
      "detail": "The API validates the runner, workspace, session generation and active participant attempt.",
      "shapeId": "cloud/aws/architecture-service-icons/database/arch_amazon-dynamodb_64",
      "service": {
        "provider": "Application API",
        "metadata": [
          {
            "label": "Identity",
            "value": "Authenticated binding"
          },
          {
            "label": "Ownership",
            "value": "Attempt epoch + lease"
          }
        ]
      },
      "position": {
        "x": 0,
        "y": 0
      },
      "dimensions": {
        "width": 320,
        "height": 192
      }
    },
    {
      "id": "host",
      "title": "Runner manager",
      "summary": "Prepare and supervise the bound workload.",
      "detail": "Native NATS and supported Synadia Agents delivery resolve to the same fenced execution path.",
      "icon": "code",
      "service": {
        "provider": "Enrolled runner",
        "metadata": [
          {
            "label": "Delivery",
            "value": "Bound participant offer"
          },
          {
            "label": "Start",
            "value": "Scoped execution grant"
          }
        ]
      },
      "position": {
        "x": 440,
        "y": 0
      },
      "dimensions": {
        "width": 320,
        "height": 192
      }
    },
    {
      "id": "harness",
      "title": "Native adapter",
      "summary": "Drive the configured harness and return results.",
      "detail": "Claude Code uses stream JSON and Codex uses its app server. A custom workload negotiates the supported adapter protocol.",
      "icon": "code",
      "service": {
        "provider": "Isolated participant workload",
        "metadata": [
          {
            "label": "Native options",
            "value": "Claude Code or Codex"
          },
          {
            "label": "Extension",
            "value": "Custom adapter"
          }
        ]
      },
      "position": {
        "x": 880,
        "y": 0
      },
      "dimensions": {
        "width": 320,
        "height": 192
      }
    },
    {
      "id": "api",
      "title": "Application tool checks",
      "summary": "Validate the effect under current permission.",
      "detail": "The participant execution endpoint can reauthorize resources, schema, attempt state and specific tool arguments.",
      "shapeId": "cloud/aws/architecture-service-icons/containers/arch_aws-fargate_64",
      "service": {
        "provider": "API participant MCP endpoints",
        "metadata": [
          {
            "label": "Grant",
            "value": "Current execution only"
          },
          {
            "label": "Effects",
            "value": "Fenced API operations"
          }
        ]
      },
      "position": {
        "x": 0,
        "y": 300
      },
      "dimensions": {
        "width": 320,
        "height": 192
      }
    },
    {
      "id": "relay",
      "title": "Scoped MCP relay",
      "summary": "Relay application tools for a supported binding.",
      "detail": "Native and built-in tool authority converge at the API, while the runner enforces the active attempt channel.",
      "service": {
        "provider": "Runner-owned relay",
        "metadata": [
          {
            "label": "Discovery",
            "value": "Authorized tool schemas"
          },
          {
            "label": "Calls",
            "value": "Attempt-scoped"
          }
        ]
      },
      "position": {
        "x": 440,
        "y": 300
      },
      "dimensions": {
        "width": 320,
        "height": 192
      }
    },
    {
      "id": "provider",
      "title": "Native provider session",
      "summary": "Use the configured native account and route.",
      "detail": "The native provider relationship is independent of built-in model-call and usage receipts.",
      "service": {
        "provider": "Harness provider route",
        "metadata": [
          {
            "label": "Account",
            "value": "Verified runner binding"
          },
          {
            "label": "Inference",
            "value": "Native harness"
          }
        ]
      },
      "position": {
        "x": 880,
        "y": 300
      },
      "dimensions": {
        "width": 320,
        "height": 192
      }
    }
  ],
  "edges": [
    {
      "source": "ledger",
      "target": "host",
      "kind": "forward",
      "sourcePort": "right",
      "targetPort": "left",
      "label": {
        "text": "Scoped offer\nand attempt grant",
        "x": 326,
        "y": 26,
        "width": 108
      },
      "bidirectional": true
    },
    {
      "source": "host",
      "target": "harness",
      "kind": "forward",
      "sourcePort": "right",
      "targetPort": "left",
      "label": {
        "text": "Start bound\nnative turn",
        "x": 766,
        "y": 45,
        "width": 108
      },
      "bidirectional": true
    },
    {
      "source": "harness",
      "target": "provider",
      "kind": "forward",
      "sourcePort": "bottom",
      "targetPort": "top",
      "label": {
        "text": "Native model\nrequests",
        "x": 1053,
        "y": 215,
        "width": 145
      },
      "bidirectional": true
    },
    {
      "source": "harness",
      "target": "relay",
      "kind": "forward",
      "sourcePort": "bottom",
      "targetPort": "top",
      "label": {
        "text": "MCP tool calls\nwhen supported",
        "x": 753,
        "y": 220,
        "width": 140
      },
      "bidirectional": true,
      "bendPoints": [
        {
          "x": 930,
          "y": 271
        },
        {
          "x": 600,
          "y": 271
        }
      ],
      "sourceOffset": 0.15625
    },
    {
      "source": "relay",
      "target": "api",
      "kind": "forward",
      "sourcePort": "left",
      "targetPort": "right",
      "label": {
        "text": "Check scope\nand arguments",
        "x": 326,
        "y": 345,
        "width": 108
      },
      "bidirectional": true
    },
    {
      "source": "api",
      "target": "ledger",
      "kind": "forward",
      "sourcePort": "top",
      "targetPort": "bottom",
      "label": {
        "text": "Current attempt\nand access",
        "x": 173,
        "y": 215,
        "width": 148
      },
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
      "summary": "Assign a task under the current session scope.",
      "detail": "A lead or person may assign top-level work. A participant may split the work assigned to it.",
      "service": {
        "provider": "Session participant or person",
        "metadata": [
          {
            "label": "Authority",
            "value": "Lead revision or task scope"
          },
          {
            "label": "Instruction",
            "value": "Objective + limits"
          }
        ]
      },
      "position": {
        "x": 0,
        "y": 0
      },
      "dimensions": {
        "width": 320,
        "height": 192
      }
    },
    {
      "id": "task",
      "title": "Task and assignment",
      "summary": "Record responsibility and the target participant.",
      "detail": "The API retains the task ID, lineage, recipient and intent. An independent assignment can request an allowed sibling.",
      "shapeId": "cloud/aws/architecture-service-icons/database/arch_amazon-dynamodb_64",
      "service": {
        "provider": "API session ledger",
        "metadata": [
          {
            "label": "Identity",
            "value": "Stable task ID"
          },
          {
            "label": "Delivery",
            "value": "Durable intent"
          }
        ]
      },
      "position": {
        "x": 440,
        "y": 0
      },
      "dimensions": {
        "width": 320,
        "height": 192
      }
    },
    {
      "id": "attempt",
      "title": "Participant attempt",
      "summary": "Execute an admitted attempt under its lease.",
      "detail": "The selected participant receives the authorized task context. Binding and attempt identity constrain every later callback.",
      "icon": "code",
      "service": {
        "provider": "Built-in or native harness",
        "metadata": [
          {
            "label": "Ownership",
            "value": "Current attempt"
          },
          {
            "label": "Scope",
            "value": "Admitted context"
          }
        ]
      },
      "position": {
        "x": 880,
        "y": 0
      },
      "dimensions": {
        "width": 320,
        "height": 192
      }
    },
    {
      "id": "pickup",
      "title": "Report pickup",
      "summary": "Wake the delegator when execution is available.",
      "detail": "A departed delegator can leave pending reports for the current lead. Busy workers retain the wake until they can receive it.",
      "service": {
        "provider": "Durable wake intent",
        "metadata": [
          {
            "label": "Recipient",
            "value": "Delegator or lead"
          },
          {
            "label": "Recovery",
            "value": "Paged report references"
          }
        ]
      },
      "position": {
        "x": 0,
        "y": 300
      },
      "dimensions": {
        "width": 320,
        "height": 192
      }
    },
    {
      "id": "inbox",
      "title": "Report inbox",
      "summary": "Retain accepted report references.",
      "detail": "Reports committed before pickup can share a wake. The pickup names the report references instead of copying all content.",
      "shapeId": "cloud/aws/architecture-service-icons/database/arch_amazon-dynamodb_64",
      "service": {
        "provider": "API report delivery",
        "metadata": [
          {
            "label": "Index",
            "value": "Report sequence"
          },
          {
            "label": "Delivery",
            "value": "Persistent across disconnect"
          }
        ]
      },
      "position": {
        "x": 440,
        "y": 300
      },
      "dimensions": {
        "width": 320,
        "height": 192
      }
    },
    {
      "id": "report",
      "title": "Attempt settlement",
      "summary": "Accept the report from the current attempt.",
      "detail": "The API checks the task, participant, lease, session and ownership before committing results.",
      "shapeId": "cloud/aws/architecture-service-icons/containers/arch_aws-fargate_64",
      "service": {
        "provider": "API execution authority",
        "metadata": [
          {
            "label": "Receipt",
            "value": "Fenced completion"
          },
          {
            "label": "Return",
            "value": "Task report"
          }
        ]
      },
      "position": {
        "x": 880,
        "y": 300
      },
      "dimensions": {
        "width": 320,
        "height": 192
      }
    }
  ],
  "edges": [
    {
      "source": "lead",
      "target": "task",
      "kind": "forward",
      "sourcePort": "right",
      "targetPort": "left",
      "label": {
        "text": "Accept scoped\nassignment",
        "x": 326,
        "y": 45,
        "width": 108
      }
    },
    {
      "source": "task",
      "target": "attempt",
      "kind": "forward",
      "sourcePort": "right",
      "targetPort": "left",
      "label": {
        "text": "Deliver pending\nintent",
        "x": 766,
        "y": 26,
        "width": 108
      }
    },
    {
      "source": "attempt",
      "target": "report",
      "kind": "forward",
      "sourcePort": "bottom",
      "targetPort": "top",
      "label": {
        "text": "Submit report\nwith attempt identity",
        "x": 1053,
        "y": 215,
        "width": 145
      }
    },
    {
      "source": "report",
      "target": "inbox",
      "kind": "forward",
      "sourcePort": "left",
      "targetPort": "right",
      "label": {
        "text": "Commit report\nand wake intent",
        "x": 766,
        "y": 326,
        "width": 108
      }
    },
    {
      "source": "inbox",
      "target": "pickup",
      "kind": "forward",
      "sourcePort": "left",
      "targetPort": "right",
      "label": {
        "text": "Deliver retained\nreferences",
        "x": 326,
        "y": 326,
        "width": 108
      }
    },
    {
      "source": "pickup",
      "target": "lead",
      "kind": "forward",
      "sourcePort": "top",
      "targetPort": "bottom",
      "label": {
        "text": "Wake report\nrecipient",
        "x": 173,
        "y": 215,
        "width": 148
      }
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
      "summary": "Run a scoped attempt on the first objective.",
      "detail": "The separately assigned worker runs under its own attempt and can progress while another task is active.",
      "icon": "code",
      "service": {
        "provider": "Participant execution",
        "metadata": [
          {
            "label": "Input",
            "value": "First task objective"
          },
          {
            "label": "Authority",
            "value": "Current attempt"
          }
        ]
      },
      "position": {
        "x": 0,
        "y": 0
      },
      "dimensions": {
        "width": 320,
        "height": 192
      }
    },
    {
      "id": "report-a",
      "title": "Completed report A",
      "summary": "Retain the first accepted result.",
      "detail": "The report identity belongs to a specific completed task and attempt.",
      "shapeId": "cloud/aws/architecture-service-icons/database/arch_amazon-dynamodb_64",
      "service": {
        "provider": "API session ledger",
        "metadata": [
          {
            "label": "Identity",
            "value": "First task + report sequence"
          },
          {
            "label": "State",
            "value": "Completed"
          }
        ]
      },
      "position": {
        "x": 440,
        "y": 0
      },
      "dimensions": {
        "width": 320,
        "height": 192
      }
    },
    {
      "id": "task-b",
      "title": "Independent task B",
      "summary": "Run a separate attempt on the next objective.",
      "detail": "An unrelated ready assignment can progress while other work waits for report inputs.",
      "icon": "code",
      "service": {
        "provider": "Participant execution",
        "metadata": [
          {
            "label": "Input",
            "value": "Second task objective"
          },
          {
            "label": "Authority",
            "value": "Current attempt"
          }
        ]
      },
      "position": {
        "x": 0,
        "y": 300
      },
      "dimensions": {
        "width": 320,
        "height": 192
      }
    },
    {
      "id": "report-b",
      "title": "Completed report B",
      "summary": "Retain the second accepted result.",
      "detail": "The synthesis task waits for a completed report from each named prerequisite.",
      "shapeId": "cloud/aws/architecture-service-icons/database/arch_amazon-dynamodb_64",
      "service": {
        "provider": "API session ledger",
        "metadata": [
          {
            "label": "Identity",
            "value": "Second task + report sequence"
          },
          {
            "label": "State",
            "value": "Completed"
          }
        ]
      },
      "position": {
        "x": 440,
        "y": 300
      },
      "dimensions": {
        "width": 320,
        "height": 192
      }
    },
    {
      "id": "synthesis",
      "title": "Synthesis task",
      "summary": "Interpret the original question with pinned inputs.",
      "detail": "The API waits for each prerequisite and retains the exact report sequence for retries and handoff.",
      "service": {
        "provider": "Session workflow inputs",
        "metadata": [
          {
            "label": "Readiness",
            "value": "All prerequisite reports"
          },
          {
            "label": "Recovery",
            "value": "Pinned report sequences"
          }
        ]
      },
      "position": {
        "x": 880,
        "y": 150
      },
      "dimensions": {
        "width": 320,
        "height": 192
      }
    }
  ],
  "edges": [
    {
      "source": "task-a",
      "target": "report-a",
      "kind": "forward",
      "sourcePort": "right",
      "targetPort": "left",
      "label": {
        "text": "Commit first\nresult",
        "x": 326,
        "y": 45,
        "width": 108
      }
    },
    {
      "source": "task-b",
      "target": "report-b",
      "kind": "forward",
      "sourcePort": "right",
      "targetPort": "left",
      "label": {
        "text": "Commit second\nresult",
        "x": 326,
        "y": 326,
        "width": 108
      }
    },
    {
      "source": "report-a",
      "target": "synthesis",
      "kind": "forward",
      "sourcePort": "right",
      "targetPort": "left",
      "label": {
        "text": "Pin first\nreport sequence",
        "x": 770,
        "y": 26,
        "width": 96
      },
      "bendPoints": [
        {
          "x": 835,
          "y": 96
        },
        {
          "x": 835,
          "y": 198
        }
      ],
      "targetOffset": 0.25
    },
    {
      "source": "report-b",
      "target": "synthesis",
      "kind": "forward",
      "sourcePort": "right",
      "targetPort": "left",
      "label": {
        "text": "Pin second\nreport sequence",
        "x": 770,
        "y": 409,
        "width": 96
      },
      "bendPoints": [
        {
          "x": 835,
          "y": 396
        },
        {
          "x": 835,
          "y": 294
        }
      ],
      "targetOffset": 0.75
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
      "summary": "Record new instructions or loss of ownership.",
      "detail": "The API preserves the same task identity while recording the reason and the predecessor attempt.",
      "shapeId": "cloud/aws/architecture-service-icons/database/arch_amazon-dynamodb_64",
      "service": {
        "provider": "API session ledger",
        "metadata": [
          {
            "label": "Trigger",
            "value": "Steer or lease expiry"
          },
          {
            "label": "Retains",
            "value": "Task + predecessor ID"
          }
        ]
      },
      "position": {
        "x": 0,
        "y": 0
      },
      "dimensions": {
        "width": 320,
        "height": 192
      }
    },
    {
      "id": "fence",
      "title": "Predecessor authority",
      "summary": "Fence old writes and request interruption.",
      "detail": "An expired lease or revised continuation blocks stale callbacks. Exact invocation or attempt identity scopes the stop request.",
      "icon": "code",
      "service": {
        "provider": "API + trusted runner",
        "metadata": [
          {
            "label": "Fence",
            "value": "Lease, epoch or generation"
          },
          {
            "label": "Stop",
            "value": "Exact invocation or attempt"
          }
        ]
      },
      "position": {
        "x": 440,
        "y": 0
      },
      "dimensions": {
        "width": 320,
        "height": 192
      }
    },
    {
      "id": "exit",
      "title": "Exit evidence",
      "summary": "Confirm the predecessor outcome.",
      "detail": "The API matches exit evidence to the tracked invocation or attempt before allowing successor execution.",
      "service": {
        "provider": "Runner receipt + API reconciliation",
        "metadata": [
          {
            "label": "Identity",
            "value": "Attempt or execution nonce"
          },
          {
            "label": "Checks",
            "value": "Exit and settlement"
          }
        ]
      },
      "position": {
        "x": 880,
        "y": 0
      },
      "dimensions": {
        "width": 320,
        "height": 192
      }
    },
    {
      "id": "effects",
      "title": "Retained effects",
      "summary": "Inspect checkpoints and operation receipts.",
      "detail": "The next attempt can reuse verified results. An uncertain external effect must be reconciled before repeating it.",
      "shapeId": "cloud/aws/architecture-service-icons/database/arch_amazon-dynamodb_64",
      "service": {
        "provider": "DynamoDB + Blob references",
        "metadata": [
          {
            "label": "Progress",
            "value": "Retained checkpoint"
          },
          {
            "label": "Effects",
            "value": "Operation receipts"
          }
        ]
      },
      "position": {
        "x": 880,
        "y": 300
      },
      "dimensions": {
        "width": 320,
        "height": 192
      }
    },
    {
      "id": "successor",
      "title": "Successor attempt",
      "summary": "Resume with a new execution identity.",
      "detail": "The next attempt receives the correction or a recovery instruction and retains the original task’s authority and applied limits.",
      "icon": "code",
      "service": {
        "provider": "Eligible participant",
        "metadata": [
          {
            "label": "Task",
            "value": "Existing task ID"
          },
          {
            "label": "Execution",
            "value": "Fresh attempt"
          }
        ]
      },
      "position": {
        "x": 440,
        "y": 300
      },
      "dimensions": {
        "width": 320,
        "height": 192
      }
    },
    {
      "id": "unresolved",
      "title": "Uncertain operation",
      "summary": "Keep unverified effects unresolved.",
      "detail": "A lost response does not establish that the external request failed. Recovery can keep verified work while waiting for evidence.",
      "service": {
        "provider": "API operation state",
        "metadata": [
          {
            "label": "Trigger",
            "value": "Unclear submission outcome"
          },
          {
            "label": "Action",
            "value": "Reconcile before retry"
          }
        ]
      },
      "position": {
        "x": 880,
        "y": 600
      },
      "dimensions": {
        "width": 320,
        "height": 192
      }
    }
  ],
  "edges": [
    {
      "source": "correction",
      "target": "fence",
      "kind": "forward",
      "sourcePort": "right",
      "targetPort": "left",
      "label": {
        "text": "Persist correction\nor loss",
        "x": 326,
        "y": 26,
        "width": 108
      }
    },
    {
      "source": "fence",
      "target": "exit",
      "kind": "forward",
      "sourcePort": "right",
      "targetPort": "left",
      "label": {
        "text": "Request stop\n+ reconcile",
        "x": 766,
        "y": 45,
        "width": 108
      },
      "bidirectional": true
    },
    {
      "source": "exit",
      "target": "effects",
      "kind": "forward",
      "sourcePort": "bottom",
      "targetPort": "top",
      "label": {
        "text": "Inspect verified\nprior work",
        "x": 1053,
        "y": 215,
        "width": 145
      }
    },
    {
      "source": "effects",
      "target": "successor",
      "kind": "forward",
      "sourcePort": "left",
      "targetPort": "right",
      "label": {
        "text": "Continue verified\nwork",
        "x": 766,
        "y": 326,
        "width": 108
      }
    },
    {
      "source": "effects",
      "target": "unresolved",
      "kind": "forward",
      "sourcePort": "bottom",
      "targetPort": "top",
      "label": {
        "text": "Hold uncertain\neffect",
        "x": 1053,
        "y": 515,
        "width": 145
      }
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
      "summary": "Own related behavior and published contracts.",
      "detail": "A module packages domain rules, entry registrations, Tool and Skill resources and any Artifact types.",
      "service": {
        "provider": "Module catalog",
        "metadata": [
          {
            "label": "Registers",
            "value": "Owned package references"
          },
          {
            "label": "Host binding",
            "value": "Typed infrastructure ports"
          }
        ]
      },
      "position": {
        "x": 440,
        "y": 0
      },
      "dimensions": {
        "width": 320,
        "height": 192
      }
    },
    {
      "id": "tool",
      "title": "Tool packages",
      "summary": "Bind typed inputs to allowlisted actions.",
      "detail": "A package can declare dependencies, bindings and conditions. The workflow runner executes independent ready steps concurrently.",
      "service": {
        "provider": "Manifest-backed package",
        "metadata": [
          {
            "label": "Entry",
            "value": "Typed arguments"
          },
          {
            "label": "Execution",
            "value": "Allowlisted action DAG"
          }
        ]
      },
      "position": {
        "x": 0,
        "y": 300
      },
      "dimensions": {
        "width": 320,
        "height": 192
      }
    },
    {
      "id": "skill",
      "title": "Skill packages",
      "summary": "Supply authorized instructions and resources.",
      "detail": "Skills use sealed package resources. A turn can retain a frozen bundle of permitted paths and bytes.",
      "service": {
        "provider": "Manifest-backed package",
        "metadata": [
          {
            "label": "Content",
            "value": "Instructions + resources"
          },
          {
            "label": "Identity",
            "value": "Sealed package"
          }
        ]
      },
      "position": {
        "x": 440,
        "y": 300
      },
      "dimensions": {
        "width": 320,
        "height": 192
      }
    },
    {
      "id": "expert",
      "title": "Domain expert",
      "summary": "Run bounded reasoning or an owned workflow.",
      "detail": "The expert declares its inputs, available tools and execution scope. The host intersects that scope with the caller’s authority.",
      "service": {
        "provider": "Invocation registration",
        "metadata": [
          {
            "label": "Runtime",
            "value": "Agent or workflow"
          },
          {
            "label": "Authority",
            "value": "Narrowed from caller"
          }
        ]
      },
      "position": {
        "x": 880,
        "y": 300
      },
      "dimensions": {
        "width": 320,
        "height": 192
      }
    },
    {
      "id": "registry",
      "title": "Invocation registry",
      "summary": "Expose the entries available to this turn.",
      "detail": "Current tools, experts and Skill resources depend on admitted context, application authority and the turn’s active execution scope.",
      "shapeId": "cloud/aws/architecture-service-icons/containers/arch_aws-fargate_64",
      "service": {
        "provider": "Conversation host",
        "metadata": [
          {
            "label": "Discovery",
            "value": "Tools, Skills and experts"
          },
          {
            "label": "Access",
            "value": "Current invocation"
          }
        ]
      },
      "position": {
        "x": 440,
        "y": 600
      },
      "dimensions": {
        "width": 320,
        "height": 192
      }
    },
    {
      "id": "execute",
      "title": "Application authority",
      "summary": "Check the requested operation before effects.",
      "detail": "The API verifies current ownership, permission and concrete arguments before invoking the registered handler.",
      "shapeId": "cloud/aws/architecture-service-icons/containers/arch_aws-fargate_64",
      "service": {
        "provider": "API authority + typed ports",
        "metadata": [
          {
            "label": "Inputs",
            "value": "Typed tool arguments"
          },
          {
            "label": "Checks",
            "value": "Resources + operation"
          }
        ]
      },
      "position": {
        "x": 440,
        "y": 900
      },
      "dimensions": {
        "width": 320,
        "height": 192
      }
    },
    {
      "id": "artifact",
      "title": "Artifacts and runs",
      "summary": "Keep typed domain results and run history.",
      "detail": "Artifact types define schemas and document presentation. An Artifact instance is an Asset. A Capability Run retains execution state.",
      "shapeId": "cloud/aws/architecture-service-icons/database/arch_amazon-dynamodb_64",
      "service": {
        "provider": "Asset + Capability Run records",
        "metadata": [
          {
            "label": "Artifact",
            "value": "Instance of registered type"
          },
          {
            "label": "Run",
            "value": "Execution and results"
          }
        ]
      },
      "position": {
        "x": 880,
        "y": 900
      },
      "dimensions": {
        "width": 320,
        "height": 192
      }
    }
  ],
  "edges": [
    {
      "source": "module",
      "target": "tool",
      "kind": "forward",
      "sourcePort": "left",
      "targetPort": "top",
      "label": {
        "text": "Own Tool\npackages",
        "x": 256,
        "y": 126,
        "width": 108
      },
      "bendPoints": [
        {
          "x": 377,
          "y": 96
        },
        {
          "x": 377,
          "y": 247
        },
        {
          "x": 160,
          "y": 247
        }
      ]
    },
    {
      "source": "module",
      "target": "skill",
      "kind": "forward",
      "sourcePort": "bottom",
      "targetPort": "top",
      "label": {
        "text": "Own sealed\nSkill resources",
        "x": 613,
        "y": 215,
        "width": 148
      }
    },
    {
      "source": "module",
      "target": "expert",
      "kind": "forward",
      "sourcePort": "right",
      "targetPort": "top",
      "label": {
        "text": "Register domain\nexperts",
        "x": 837,
        "y": 126,
        "width": 140
      },
      "bendPoints": [
        {
          "x": 824,
          "y": 96
        },
        {
          "x": 824,
          "y": 245
        },
        {
          "x": 1040,
          "y": 245
        }
      ]
    },
    {
      "source": "tool",
      "target": "registry",
      "kind": "forward",
      "sourcePort": "bottom",
      "targetPort": "left",
      "label": {
        "text": "Expose Tool\nschema",
        "x": 266,
        "y": 505,
        "width": 140
      },
      "bendPoints": [
        {
          "x": 160,
          "y": 556
        },
        {
          "x": 379,
          "y": 556
        },
        {
          "x": 379,
          "y": 696
        }
      ]
    },
    {
      "source": "skill",
      "target": "registry",
      "kind": "forward",
      "sourcePort": "bottom",
      "targetPort": "top",
      "label": {
        "text": "Read authorized\nSkill context",
        "x": 613,
        "y": 515,
        "width": 148
      }
    },
    {
      "source": "expert",
      "target": "registry",
      "kind": "forward",
      "sourcePort": "bottom",
      "targetPort": "right",
      "label": {
        "text": "Expose expert\nentry",
        "x": 805,
        "y": 505,
        "width": 140
      },
      "bendPoints": [
        {
          "x": 1040,
          "y": 556
        },
        {
          "x": 824,
          "y": 556
        },
        {
          "x": 824,
          "y": 696
        }
      ]
    },
    {
      "source": "registry",
      "target": "execute",
      "kind": "forward",
      "sourcePort": "bottom",
      "targetPort": "top",
      "label": {
        "text": "Validate proposed\noperation",
        "x": 613,
        "y": 815,
        "width": 148
      }
    },
    {
      "source": "execute",
      "target": "artifact",
      "kind": "forward",
      "sourcePort": "right",
      "targetPort": "left",
      "label": {
        "text": "Record run or\ntyped Asset",
        "x": 766,
        "y": 945,
        "width": 108
      }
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
      "summary": "Require sustained low load and healthy replicas.",
      "detail": "The controller checks EC2 state, complete metrics, CPU, headroom and zone coverage. It selects at most one candidate.",
      "service": {
        "provider": "Serialized scale-in controller",
        "metadata": [
          {
            "label": "Input",
            "value": "Complete low-load samples"
          },
          {
            "label": "Zone safety",
            "value": "Keep a host in each zone"
          }
        ]
      },
      "position": {
        "x": 0,
        "y": 0
      },
      "dimensions": {
        "width": 320,
        "height": 192
      }
    },
    {
      "id": "fence",
      "title": "Exclude new placement",
      "summary": "Fence one broker and confirm the leader sees it.",
      "detail": "The retirement marker persists across task restarts. A constrained placement probe verifies the metadata leader’s view.",
      "shapeId": "messaging/synadia/logos/nats",
      "service": {
        "provider": "NATS placement fence",
        "metadata": [
          {
            "label": "Scope",
            "value": "Named broker"
          },
          {
            "label": "Proof",
            "value": "Placement exclusion"
          }
        ]
      },
      "position": {
        "x": 440,
        "y": 0
      },
      "dimensions": {
        "width": 320,
        "height": 192
      }
    },
    {
      "id": "move",
      "title": "Evacuate data",
      "summary": "Move streams and consumers off the candidate.",
      "detail": "NATS transfers assignments onto surviving peers. The controller waits for no remaining local assignments and healthy replicas.",
      "shapeId": "messaging/synadia/logos/nats",
      "service": {
        "provider": "JetStream evacuation",
        "metadata": [
          {
            "label": "Moves",
            "value": "Streams + consumers"
          },
          {
            "label": "Gate",
            "value": "Zero local assignments"
          }
        ]
      },
      "position": {
        "x": 880,
        "y": 0
      },
      "dimensions": {
        "width": 320,
        "height": 192
      }
    },
    {
      "id": "terminate",
      "title": "Terminate the host",
      "summary": "Remove the specific EC2 instance.",
      "detail": "The controller rechecks the group minimum. EBS remains retained for controlled recovery and later cleanup.",
      "shapeId": "cloud/aws/architecture-service-icons/compute/arch_amazon-ec2_64",
      "service": {
        "provider": "AWS · EC2 Auto Scaling",
        "metadata": [
          {
            "label": "Target",
            "value": "Verified instance ID"
          },
          {
            "label": "Disk",
            "value": "Retained EBS"
          }
        ]
      },
      "position": {
        "x": 0,
        "y": 300
      },
      "dimensions": {
        "width": 320,
        "height": 192
      }
    },
    {
      "id": "verify",
      "title": "Verify removal",
      "summary": "Observe disabled JetStream and settled membership.",
      "detail": "A later controller pass verifies the candidate is disabled and every surviving broker excludes it from metadata membership.",
      "shapeId": "messaging/synadia/logos/nats",
      "service": {
        "provider": "Post-removal observation",
        "metadata": [
          {
            "label": "Wait",
            "value": "Later controller pass"
          },
          {
            "label": "Proof",
            "value": "All surviving views agree"
          }
        ]
      },
      "position": {
        "x": 440,
        "y": 300
      },
      "dimensions": {
        "width": 320,
        "height": 192
      }
    },
    {
      "id": "membership",
      "title": "Remove the peer",
      "summary": "Commit removal from JetStream metadata.",
      "detail": "If the candidate is metadata leader it steps down first. The controller keeps the instance protected until removal is observed.",
      "shapeId": "messaging/synadia/logos/nats",
      "service": {
        "provider": "JetStream membership",
        "metadata": [
          {
            "label": "Admission",
            "value": "Evacuation complete"
          },
          {
            "label": "Protection",
            "value": "Until verified removal"
          }
        ]
      },
      "position": {
        "x": 880,
        "y": 300
      },
      "dimensions": {
        "width": 320,
        "height": 192
      }
    }
  ],
  "edges": [
    {
      "source": "observe",
      "target": "fence",
      "kind": "forward",
      "sourcePort": "right",
      "targetPort": "left",
      "label": {
        "text": "Persist retirement\ncandidate",
        "x": 326,
        "y": 26,
        "width": 108
      }
    },
    {
      "source": "fence",
      "target": "move",
      "kind": "forward",
      "sourcePort": "right",
      "targetPort": "left",
      "label": {
        "text": "Prove placement\nexclusion",
        "x": 766,
        "y": 26,
        "width": 108
      }
    },
    {
      "source": "move",
      "target": "membership",
      "kind": "forward",
      "sourcePort": "bottom",
      "targetPort": "top",
      "label": {
        "text": "Verify replica\nhealth + drain",
        "x": 1053,
        "y": 215,
        "width": 145
      }
    },
    {
      "source": "membership",
      "target": "verify",
      "kind": "forward",
      "sourcePort": "left",
      "targetPort": "right",
      "label": {
        "text": "Observe peer\nexclusion",
        "x": 766,
        "y": 345,
        "width": 108
      }
    },
    {
      "source": "verify",
      "target": "terminate",
      "kind": "forward",
      "sourcePort": "left",
      "targetPort": "right",
      "label": {
        "text": "Verify safe\ntermination",
        "x": 326,
        "y": 345,
        "width": 108
      }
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
