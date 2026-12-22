# Authentication and permissions

Two colleagues can both sign in and send a `workspace.get` request, yet only one can open a particular workspace. The identity provider establishes **who signed in**. NATS decides **which messages that connection can send and receive**. The API decides **what the person can do with the requested resource**.

## Sign-in and file access

The workspace and account portal use Auth0 in production and LocalAuth0 in local development. Both issue signed access tokens. The browser presents its token to the broker when it connects and sends a current token with protected API requests.

Opening the portal from the workspace takes you to a different origin. Each application keeps its own token cache. The redirect carries a **one-use continuation marker**. The destination application uses the shared Auth0 login session to obtain its own tokens. Neither access nor refresh tokens travel in the redirect.

```lixpi-canvas
{
  "title": "How a browser reaches workspace data in production",
  "description": "Start with the browser. After sign-in, the application presents a token on the NATS connection and with each protected request. To download a file, the browser asks the API over HTTPS. Only the API follows the storage path shown here.",
  "nodes": [
    {
      "id": "static",
      "title": "Web builds",
      "summary": "Separate **versioned builds** supply the workspace and portal.",
      "detail": "The workspace and account portal use separate origins and bucket contents.",
      "shapeId": "cloud/aws/architecture-service-icons/storage/arch_amazon-simple-storage-service_64",
      "service": { "provider": "AWS · S3" },
      "grid": { "column": 0, "row": 0 }
    },
    {
      "id": "cdn",
      "title": "CloudFront",
      "summary": "Each distribution serves **one application** from its S3 origin.",
      "detail": "Each application has its own distribution and origin.",
      "shapeId": "cloud/aws/architecture-service-icons/networking-content-delivery/arch_amazon-cloudfront_64",
      "service": { "provider": "AWS · CloudFront" },
      "grid": { "column": 1, "row": 0 }
    },
    {
      "id": "identity",
      "title": "Sign-in",
      "summary": "A shared login lets each origin obtain **its own token**.",
      "detail": "The destination uses the shared login session when it sees the one-use continuation marker.",
      "service": { "provider": "Auth0" },
      "grid": { "column": 2, "row": 0 }
    },
    {
      "id": "browser",
      "title": "Browser apps",
      "summary": "Send the **access token** on CONNECT and with protected requests.",
      "detail": "The browser presents a token to the broker for admission and includes one with each protected API request.",
      "service": { "provider": "Lixpi" },
      "icon": "lixpi",
      "grid": { "column": 1, "row": 1 }
    },
    {
      "id": "nats",
      "title": "NATS broker",
      "summary": "Route only **permitted subjects** and return replies.",
      "detail": "A connection grant controls publish and subscribe access. Only the API authorizes a specific Asset read.",
      "shapeId": "messaging/synadia/logos/nats",
      "service": { "provider": "Secure WebSocket" },
      "grid": { "column": 0, "row": 1 }
    },
    {
      "id": "api",
      "title": "Application API",
      "summary": "Check the token and **Asset rights** before looking up file bytes.",
      "detail": "The file routes authenticate each request and resolve the referenced content after authorization.",
      "shapeId": "cloud/aws/architecture-service-icons/containers/arch_aws-fargate_64",
      "service": { "provider": "AWS · ECS / Fargate" },
      "grid": { "column": 1, "row": 2 }
    },
    {
      "id": "lookup",
      "title": "File metadata",
      "summary": "The rendition hash identifies the **Blob record** and storage key.",
      "detail": "The API resolves the hash within the organization before reading the object.",
      "shapeId": "cloud/aws/architecture-service-icons/database/arch_amazon-dynamodb_64",
      "service": { "provider": "AWS · DynamoDB" },
      "grid": { "column": 0, "row": 2 }
    },
    {
      "id": "bytes",
      "title": "Object Store",
      "summary": "Return the **file bytes** under the API service identity.",
      "detail": "The browser receives the bytes over HTTPS without storage credentials.",
      "shapeId": "messaging/synadia/logos/nats",
      "service": { "provider": "NATS · JetStream" },
      "grid": { "column": 2, "row": 2 }
    }
  ],
  "edges": [
    { "source": "browser", "target": "cdn", "kind": "forward", "label": "Web app", "bidirectional": true },
    { "source": "cdn", "target": "static", "kind": "forward", "label": "Assets", "bidirectional": true },
    { "source": "browser", "target": "identity", "kind": "forward", "label": "Login / token", "bidirectional": true },
    { "source": "browser", "target": "nats", "kind": "forward", "label": "WebSocket", "bidirectional": true },
    { "source": "browser", "target": "api", "kind": "forward", "label": "HTTPS file", "bidirectional": true },
    { "source": "nats", "target": "api", "kind": "forward", "label": "RPC / reply", "bidirectional": true },
    { "source": "api", "target": "lookup", "kind": "forward", "label": "Find Blob", "bidirectional": true },
    { "source": "api", "target": "bytes", "kind": "forward", "label": "Read bytes", "bidirectional": true }
  ],
  "columns": [["static", "nats", "lookup"], ["cdn", "browser", "api"], ["identity", "bytes"]]
}
```

An HTTPS download takes a different path from a NATS command. The API verifies the bearer token on the HTTP request and checks access to the Asset before reading a rendition or snapshot. An upload requires editor or owner access to the destination workspace. An archive import also checks organization membership. The browser never needs the broker's storage credentials.

[Certificate management](./certificate-management.md) explains how clients verify the server they contact. The access token identifies the caller to that server.

## NATS admission, routing and isolation

Each broker embeds the NATS server, an admission dispatcher and a bounded pool of verification workers. When a client connects, the server pauses admission and sends a signed, encrypted authorization request to the dispatcher. The dispatcher takes a snapshot of the current registration policy and tries a local verifier first.

```lixpi-canvas
{
  "title": "From a browser connection to an API request",
  "description": "The broker holds the socket while its dispatcher checks the browser token. A denial ends the attempt. Only an admitted connection can send a permitted request, and the API checks that request separately.",
  "nodes": [
    {
      "id": "identity",
      "title": "Browser",
      "summary": "Connect with an **access token**. Send a current token on requests.",
      "detail": "Other clients use service tokens or sign a fresh challenge with an NKey.",
      "service": { "provider": "Workspace or portal" },
      "icon": "lixpi",
      "grid": { "column": 0, "row": 0 }
    },
    {
      "id": "broker",
      "title": "Accepting broker",
      "summary": "Hold the socket. Apply **account and subject permissions** on success.",
      "detail": "The server pauses admission while the signed and encrypted callout is in flight.",
      "shapeId": "messaging/synadia/logos/nats",
      "service": { "provider": "NATS server" },
      "grid": { "column": 1, "row": 0 }
    },
    {
      "id": "api",
      "title": "Application API",
      "summary": "Verify the **request token** and check the target resource.",
      "detail": "An admitted subject can reach a handler. That handler still authorizes the requested resource and effect.",
      "shapeId": "cloud/aws/architecture-service-icons/containers/arch_aws-fargate_64",
      "service": { "provider": "Protected command" },
      "grid": { "column": 2, "row": 0 }
    },
    {
      "id": "dispatcher",
      "title": "Admission dispatcher",
      "summary": "Pin **one policy revision** and deadline. Try local verification first.",
      "detail": "The embedded dispatcher uses a restricted connection for the broker's encrypted authorization callout.",
      "shapeId": "messaging/synadia/logos/nats",
      "service": { "provider": "Inside the accepting broker" },
      "grid": { "column": 1, "row": 1 }
    },
    {
      "id": "local",
      "title": "Local verifier",
      "summary": "Check signature, issuer, audience and lifetime. **Denial is final**.",
      "detail": "A bounded worker returns an allow, denial or operational failure. A credential denial is terminal.",
      "service": { "provider": "Embedded Go worker" },
      "grid": { "column": 0, "row": 1 }
    },
    {
      "id": "peer",
      "title": "Peer verifier",
      "summary": "Only **capacity or operational failure** allows a peer check.",
      "detail": "The dispatcher consults signed membership and keeps the same deadline and registration snapshot.",
      "shapeId": "messaging/synadia/logos/nats",
      "service": { "provider": "Eligible broker peer" },
      "grid": { "column": 2, "row": 1 }
    }
  ],
  "edges": [
    { "source": "identity", "target": "broker", "kind": "forward", "label": "Connect / RPC", "bidirectional": true },
    { "source": "broker", "target": "dispatcher", "kind": "forward", "label": "Callout / grant", "bidirectional": true },
    { "source": "dispatcher", "target": "local", "kind": "forward", "label": "Token check", "bidirectional": true },
    { "source": "dispatcher", "target": "peer", "kind": "forward", "label": "Fallback", "bidirectional": true },
    { "source": "broker", "target": "api", "kind": "forward", "label": "RPC + token", "bidirectional": true }
  ],
  "columns": [["identity", "local"], ["broker", "dispatcher"], ["api", "peer"]]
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

A browser's connection grant lasts **at most 60 seconds** and ends earlier if its token expires. Where hosted account admission is enabled, the broker also needs a current decision from that service. It can deny the connection or shorten the grant.

When a grant expires, the broker closes the connection. Reconnecting runs admission again with the current token. A registration change applies to future admissions. It does not immediately disconnect existing clients. The API checks request tokens independently. Service tokens and native NKey clients follow their own policies.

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

Someone with a workspace grant can therefore see the canvas while lacking the organization membership needed to open an Asset on it. The scope of the Asset matters too. A second workspace can reference a workspace-scoped Asset and let an authorized viewer read it, but only its owning workspace can edit it.

**An edit lease belongs to a workspace.** Two authorized editors in the same workspace can hold it together. For an Asset editable from either of two workspaces, a live lease in the first makes an edit request from the second fail with `LEASE_HELD`. The [ProseMirror guide](./prosemirror-transactions.md#two-ways-to-commit-a-change) follows a permitted change through publication and storage.

## What an agent can do

Runner enrollment identifies a machine. The API also checks the customer, the required execution profile, available capacity and the resources the task may use. A signed dispatch binds work to a particular execution. A participant's grant covers its current attempt, so a late report from an earlier attempt cannot complete its replacement.

The [runner](./agent-harnesses.md#runner-placement-and-isolation) enforces the execution boundary. The [Capabilities guide](./capabilities.md) explains how Tools and Artifacts carry the caller's permissions into an operation.
