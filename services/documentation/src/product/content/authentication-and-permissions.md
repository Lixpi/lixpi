# Authentication and permissions

Two colleagues can both sign in and send a `workspace.get` request, yet only one can open a particular workspace. The identity provider establishes **who signed in**. NATS decides **which messages that connection can send and receive**. The API decides **what the person can do with the requested resource**.

## Sign-in and file access

The workspace and account portal use Auth0 in production and LocalAuth0 in local development. Both issue signed access tokens. The browser presents its token to the broker when it connects and sends a current token with protected API requests.

```lixpi-canvas
{
  "title": "How a browser reaches workspace data",
  "description": "CloudFront delivers the applications. After sign-in the browser presents its access token to the NATS broker for messaging and to the API for HTTPS transfers.",
  "nodes": [
    {
      "id": "identity",
      "title": "Identity",
      "summary": "**Auth0** issues the access token in production. LocalAuth0 issues one for development.",
      "detail": "The workspace and portal use the identity provider configured for the environment.",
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
      "summary": "Each **CloudFront distribution** serves one application's files from S3.",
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
      "summary": "The browser presents its **access token** for WebSocket admission and for API file requests.",
      "detail": "The client sends its token to the broker when it connects and to the API on protected requests.",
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
      "summary": "The API checks access to the **workspace or Asset** before it retrieves the bytes.",
      "detail": "The file routes authenticate each request and resolve the referenced content after authorization.",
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
      "summary": "The broker limits **message subjects**. JetStream Object Store holds each organization's Blobs.",
      "detail": "A browser requests bytes from the API. Storage operations use the service's own permissions.",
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
      "label": "Sign in",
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

An HTTPS download takes a different path from a NATS command. The API verifies the bearer token on the HTTP request and checks access to the Asset before reading a rendition or snapshot. An upload requires editor or owner access to the destination workspace. An archive import also checks organization membership. The browser never needs the broker's storage credentials.

[Certificate management](./certificate-management.md) explains how clients verify the server they contact. The access token identifies the caller to that server.

## NATS admission, routing and isolation

Each broker embeds the NATS server, an admission dispatcher and a bounded pool of verification workers. When a client connects, the server pauses admission and sends a signed, encrypted authorization request to the dispatcher. The dispatcher takes a snapshot of the current registration policy and tries a local verifier first.

```lixpi-canvas
{
  "title": "Connection admission and request authority",
  "description": "The accepting broker retains the socket. Verification may run locally or on an eligible peer. Once the broker admits the connection, NATS routes the messages its grant allows.",
  "nodes": [
    {
      "id": "identity",
      "title": "Connection identity",
      "summary": "Browsers send **access tokens**. Machine clients prove control of a registered key.",
      "detail": "Runners sign their own service tokens. Native NKey clients sign the broker's nonce.",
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
      "summary": "The dispatcher pins a **signed policy** and sets one deadline for the verification attempt.",
      "detail": "The embedded dispatcher uses a restricted connection for the broker's encrypted authorization callout.",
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
      "summary": "A **bounded pool** checks credentials first. A denial ends the attempt.",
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
      "summary": "The broker grants an **account** and sets publish and subscribe permissions.",
      "detail": "Browser grants last at most 60 seconds and cannot outlive the access token.",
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
      "summary": "After a **local failure**, a peer can help within the same deadline. Denials stand.",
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
      "summary": "The API checks the **caller's rights** on the requested workspace or Asset.",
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
      "label": "Credentials",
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

If the local pool is busy, unavailable or times out, the dispatcher can ask a compatible peer with a free slot to finish the check. Signed membership announcements tell it which peers qualify. The peer must use the same policy revision and meet the original deadline. A credential denial ends the attempt. The accepting broker keeps the socket, so a peer can help with verification but cannot take over a lost connection.

### How each client proves its identity

| Client | What the broker verifies | What determines the grant |
| --- | --- | --- |
| Workspace or portal | The RS256 signature against the provider's public keys, the issuer, audience, subject and token lifetime | The browser policy expands the verified user ID into user-specific subjects and a reply inbox. |
| API or enrolled runner | The Ed25519 signature on a self-issued service token and an exact match between its issuer, subject and registration | The signed service profile names the account and allowed subjects. Each runner has its own identity. |
| Native NEX, backup or operator client | The client signs a fresh challenge from the broker with its NKey. | The registration for that key restricts the client to its assigned role. |

The broker caches the provider's public keys. If it cannot obtain the key needed to verify a browser token, it cannot admit that browser. Service tokens use registered keys and can be verified independently of the identity provider.

A browser's connection grant expires **after 60 seconds or at token expiry, whichever comes first**. The server closes the expired connection. Reconnecting runs admission again with the current token. Service tokens and native NKey clients follow their own policies.

### Where subject permissions come from

The shared `@lixpi/nats-subject-registry` package declares request subjects, event subscriptions, queue groups and permission templates. For example, an editor may publish to `asset.document.submitSteps` and receive updates addressed to its own identity. A subscription grant alone gives it no right to publish those updates.

Deployment tooling signs a registration manifest. The API submits it at startup and the broker validates its authority, owner, version and allowed accounts before storing it in JetStream. A service proves possession of its own key. The registration authority signs the permissions it can claim. The dispatcher uses a separate bootstrap identity restricted to an in-process connection.

A NATS account separates subjects and stored streams. Application organizations share the `AUTH` account, so subject restrictions and resource checks still matter inside it. NEX control traffic has its own account. System administration, admission and registration use separate restricted identities.

## What the API checks on each request

For protected browser commands, the API verifies the request token, replaces any caller-supplied user identity with the verified subject and removes the raw token before calling the handler. A valid connection can therefore carry a request that the API rejects.

In standalone deployments, the first verified sign-in with a real provider creates a user, a personal organization and an owner membership together. An incomplete or conflicting existing record stops setup. LocalAuth0 uses a development fixture. Deployments with hosted account admission enabled consult that service instead and reject requests when the required decision is unavailable.

### From workspace access to a document edit

Suppose someone has editor access to a parent workspace and a viewer grant on one child workspace. **The strongest grant wins** across the workspace and its ancestors, so the editor can still change that workspace. Opening a document inside it requires another decision.

| Operation | Required checks |
| --- | --- |
| Open the canvas | The API resolves the strongest viewer, editor or owner grant on the workspace or an ancestor. |
| Create a workspace | A root workspace requires organization membership. Creating a child requires editor or owner access to its parent. |
| Open an Asset | The caller must belong to its organization. The API then checks ownership, the Asset's scope, a reference from an accessible workspace or a direct Asset grant. |
| Start editing | The caller needs an editable workspace and permission to edit the Asset. The API checks those rights before granting an edit lease. |
| Submit document steps | The API checks the workspace and Asset, document role, lease holder and version. Provenance stays read-only. The server owns the Deep Agents transcript. |
| Keep receiving updates | The document relay rechecks access and caches its decision for five seconds. A change in access can take that long to reach a live delivery check. |

Someone with a workspace grant can therefore see the canvas while lacking the organization membership needed to open an Asset on it. Two authorized editors can also have different outcomes when one holds the edit lease. The [ProseMirror guide](./prosemirror-transactions.md#two-ways-to-commit-a-change) follows a permitted change through publication and storage.

## What an agent can do

Runner enrollment identifies a machine. The API also checks the customer, the required execution profile, available capacity and the resources the task may use. A signed dispatch binds work to a particular execution. A participant's grant covers its current attempt, so a late report from an earlier attempt cannot complete its replacement.

The [runner](./agent-harnesses.md#runner-placement-and-isolation) enforces the execution boundary. The [Capabilities guide](./capabilities.md) explains how Tools and Artifacts carry the caller's permissions into an operation.
